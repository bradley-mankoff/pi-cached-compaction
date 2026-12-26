import { createHash } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { AgentMessage, ThinkingLevel } from "@earendil-works/pi-agent-core";
import { calculateCost, contentText } from "@earendil-works/pi-ai";
import type { Api, AssistantMessage, Model, ModelsSimpleStreamOptions, Usage } from "@earendil-works/pi-ai";
// oxlint-disable-next-line import/no-namespace -- Pi 1.7 exports no FooterComponent, so a named import would stop the add-on loading there.
import * as piCodingAgent from "@earendil-works/pi-coding-agent";
import { convertToLlm, getAgentDir, getLastAssistantUsage, getLatestCompactionEntry, keyHint } from "@earendil-works/pi-coding-agent";
import type { ExtensionAPI, ExtensionContext, SessionEntry } from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import { cacheState, hasExplicitPromptCache, isKimiOnMoonshot, isVirtualModel, promptCacheKeyDisabled, resolveEffectiveModel, resolveMessageModel, supportsLongCache } from "./cache-state.ts";
import type { CacheRetention, CacheState, CarriedCache } from "./cache-state.ts";
import { apiBuildsBody, carriedCacheTier, checkpointSummary, isPlainObject, keptStart, messageArrayKey, payloadApi, payloadModelId, piCompactionInput, summaryInstruction, summaryPayload, thinkingLevelFromPayload, trailingMessages, withCacheLifetime, withSharedPrefixCache } from "./cached-request.ts";
import type { CachedPrefix, CacheLifetime, Payload, PayloadApi, PrefixMismatch } from "./cached-request.ts";
import { autoCompactionEnabled, loadConfig } from "./config.ts";
import { countdownStatus, COUNTDOWN_STATUS_KEY, installFooterCountdown } from "./footer-countdown.ts";
import { appendTrace, comparison, describeTrace, formatDuration, formatRemaining, formatTokens, readTraces, traceDetails, tracePathLabel } from "./trace.ts";
import type { CompactTrace, TraceEvent, TraceRecord, TraceUsage, Trigger } from "./trace.ts";

interface CapturedRequest {
	transcript: Array<AgentMessage>;
	payload?: Payload;
	model: Model<Api>;
	at: number;
	// The level the captured request was sent with, read back from its payload, or from the final
	// assistant message on claude-bridge, which sends no payload to read: its partial message at
	// message_start carries no level, and the agent loop stamps it on the final message. Under a
	// Chain each entry sets the physical request's level while the session stays off, so the session
	// level would mismatch the cached prefix. Absent when neither names a level, and the summary
	// falls back to the session.
	thinkingLevel?: ThinkingLevel;
	// What the cache lifetime rewrite decided for this request: the tier its payload carries.
	// The countdown reads it, while the lifetime comes from the resolved model.
	carried?: CarriedCache;
}

interface CachedPath {
	request: CapturedRequest;
	prefix?: CachedPrefix;
	trailing: Array<AgentMessage>;
	cache: CacheState;
}

const BEFORE_MODEL_CHANGE_CHANNEL = "cached-compaction:before-model-change";

interface ModelRef {
	provider: string;
	id: string;
}

interface BeforeModelChangeResult {
	compacted: boolean;
	reason?: string;
}

interface BeforeModelChangeEvent {
	sessionId: string;
	from: ModelRef;
	to: ModelRef;
	waitFor: (promise: Promise<BeforeModelChangeResult>) => void;
}

function isModelRef(value: unknown): value is ModelRef {
	return isPlainObject(value) && typeof value.provider === "string" && value.provider.length > 0 && typeof value.id === "string" && value.id.length > 0;
}

function isBeforeModelChangeEvent(value: unknown): value is BeforeModelChangeEvent {
	return (
		isPlainObject(value) &&
		typeof value.sessionId === "string" &&
		value.sessionId.length > 0 &&
		isModelRef(value.from) &&
		isModelRef(value.to) &&
		typeof value.waitFor === "function"
	);
}

type CompactionDecision = { compact: true; contextTokens: number } | { compact: false; reason: string; contextTokens?: number };

function isChatModel(model: Model<Api> | undefined): model is Model<Api>;
function isChatModel(model: unknown): model is Model<Api>;
function isChatModel(model: unknown): model is Model<Api> {
	return isPlainObject(model) && typeof model.api === "string" && (model.type === undefined || model.type === "chat");
}

interface ModelsFileCompat {
	supportsExplicitPromptCacheMode?: boolean;
}

interface ModelsFileOverride {
	compat?: ModelsFileCompat;
}

interface ModelsFileProvider {
	modelOverrides?: Record<string, ModelsFileOverride>;
}

interface ModelsFile {
	providers?: Record<string, ModelsFileProvider>;
}

function isModelsFile(value: unknown): value is ModelsFile {
	return isPlainObject(value);
}

const CARD_TYPE = "cached-compaction";
const PREFIX_MISMATCH = "pi-cached-compaction: request prefix differs from the cached request";
const BRIDGE_API = "claude-bridge";
const FORK_REQUEST_HEADER = "x-claude-bridge-fork";
const EXPIRY_LEAD_MS = 20_000;
const OPENAI_PROMPT_CACHE_KEY_MAX_LENGTH = 64;

// Only OpenAI keeps tool_choice out of the cached prefix; elsewhere changing it costs cache.
function isOpenAiResponses(model: Model<Api>): boolean {
	return model.provider === "openai" && model.api === "openai-responses";
}

function findModel(ctx: ExtensionContext) {
	return (provider: string, id: string) => ctx.modelRegistry.find(provider, id);
}

// The model the add-on reasons about. Under a virtual selection (pi 1.8 chains) ctx.model names the
// virtual model, which declares no cache lifetime, so the physical model of the latest successful reply stands in.
// A caller comparing a selection other than the current one passes that selection explicitly.
function effectiveModel(ctx: ExtensionContext, entries: Array<SessionEntry>, selected: Model<Api> | undefined = ctx.model) {
	return resolveEffectiveModel(selected, entries, findModel(ctx));
}

// The physical model a selection stands for: a real catalog model itself, and under a virtual
// (Chain) selection the model of the last successful reply, resolved as the countdown resolves
// it. Undefined when no reply names one, because then there is no physical model to compare.
function physicalModel(selected: Model<Api> | undefined, ctx: ExtensionContext, entries: Array<SessionEntry>): Model<Api> | undefined {
	if (!isChatModel(selected)) {return undefined;}

	if (!isVirtualModel(selected)) {return selected;}

	const resolved = effectiveModel(ctx, entries, selected);

	return resolved !== undefined && !isVirtualModel(resolved) ? resolved : undefined;
}

// Whether the physical model is unchanged across a model change: the same provider and model id
// on both sides, even when the seat login behind them differs. A move into a Chain role that was
// not already selected forgets — from another Chain role, as before, and from a direct model
// alike — because no reply on the incoming role exists yet: the last reply belongs to the
// outgoing selection, so the incoming physical model cannot be established from it. Any side whose
// physical model cannot be determined forgets as well. The event type is named through the
// namespace import, like the FooterComponent read below, because Pi versions differ in their
// named exports.
function physicalModelUnchanged(event: piCodingAgent.ModelSelectEvent, ctx: ExtensionContext, entries: Array<SessionEntry>): boolean {
	const before = event.previousModel;
	const after = event.model;

	if (before === undefined) {return false;}

	if (isVirtualModel(after) && (!isVirtualModel(before) || before.provider !== after.provider || before.id !== after.id)) {return false;}

	const beforePhysical = physicalModel(before, ctx, entries);
	const afterPhysical = physicalModel(after, ctx, entries);

	return beforePhysical !== undefined && afterPhysical !== undefined && beforePhysical.provider === afterPhysical.provider && beforePhysical.id === afterPhysical.id;
}

// The facts the cache lifetime rewrite and the shared prompt read from a model: everything in a
// CacheLifetime but the session's own retention. Two catalog entries that share a model id are
// interchangeable exactly when these agree, because the request is rewritten the same way
// whichever of them the provider really serves.
type LifetimeFacts = Omit<CacheLifetime, "retention">;

// What one request's cache rewrite produced: the payload to send and the shared-prompt key it
// takes, both chosen from the request itself.
interface AppliedCache {
	payload: Payload;
	sharedKey: string | undefined;
	carried: CarriedCache;
}

function lifetimeFacts(model: Model<Api>, ctx: ExtensionContext): LifetimeFacts {
	return {
		supportsLong: supportsLongCache(model),
		sessionKey: sessionPromptCacheKey(model, ctx.sessionManager.getSessionId()),
		explicitPromptCache: hasExplicitPromptCache(model),
		chatGptSignIn: isChatGptSignIn(model, ctx),
		kimiOnMoonshot: isKimiOnMoonshot(model),
	};
}

function sameFacts(a: LifetimeFacts, b: LifetimeFacts): boolean {
	return a.supportsLong === b.supportsLong && a.sessionKey === b.sessionKey &&
		a.explicitPromptCache === b.explicitPromptCache && a.chatGptSignIn === b.chatGptSignIn &&
		a.kimiOnMoonshot === b.kimiOnMoonshot;
}

// The model a provider request actually goes to, tied to the request itself: pi-ai writes the
// model's id into every payload. The payload's shape alone cannot tie it down, because several
// APIs build the same shape: OpenAI Responses, Azure Responses, Codex and Google Interactions all
// build an input array, and Anthropic Messages (when it has no system prompt), Chat Completions
// and Mistral all build a messages array. So only entries whose API builds the shape are
// candidates, and the rewrite fails closed when they disagree on any fact it reads (the API is
// one: two APIs that build the same shape write different fields). Otherwise the payload is left
// exactly as Pi built it.
function requestModel(payload: Payload, body: PayloadApi | undefined, ctx: ExtensionContext): Model<Api> | undefined {
	const id = payloadModelId(payload);

	if (id === undefined || body === undefined) {return undefined;}

	// A session whose own model names this id is that model, and no other: under a Chain the
	// selection is virtual and has another id, so it falls through to the catalog. Its API only
	// has to build the payload's shape: an Anthropic Messages body with no system prompt has the
	// Chat Completions shape, and it keeps Anthropic's markers rather than Chat Completions' fields.
	const selected = ctx.model;

	if (selected?.id === id) {return isChatModel(selected) && apiBuildsBody(selected.api, body) ? selected : undefined;}

	// An entry on an API that cannot build this body (Radius's pi-messages for a messages payload,
	// Bedrock for an input array) is not a candidate and does not make the facts disagree.
	const candidates = [...new Set(ctx.modelRegistry.getAll().filter((model) => model.id === id && apiBuildsBody(model.api, body)))];
	const [first] = candidates;

	if (first === undefined) {return undefined;}

	const facts = lifetimeFacts(first, ctx);

	return candidates.every((model) => model.api === first.api && sameFacts(lifetimeFacts(model, ctx), facts)) ? first : undefined;
}

// OpenAI's own endpoint, signed in with ChatGPT, rejects prompt_cache_retention,
// prompt_cache_options and the 12-hour shared-prompt breakpoint, so that request is left as Pi
// built it. pi-ai decides this from the key's shape (openai-responses.js isChatGPTSignIn); the
// model registry tells the add-on whether the model is signed in with OAuth.
function isChatGptSignIn(model: Model<Api>, ctx: ExtensionContext): boolean {
	return model.provider === "openai" && model.baseUrl === "https://api.openai.com/v1" && ctx.modelRegistry.isUsingOAuth(model);
}

function sharedPrefixKey(model: Model<Api>, ctx: ExtensionContext, retention: CacheRetention): string | undefined {
	if (isChatGptSignIn(model, ctx) || !hasExplicitPromptCache(model) || retention !== "long" || !supportsLongCache(model)) {return undefined;}

	return `pi-${createHash("sha256").update(ctx.cwd).digest("hex").slice(0, 40)}`;
}

// The prompt_cache_key Pi sends for this session, clamped as Pi clamps it, or undefined when the
// model turns the key off.
function sessionPromptCacheKey(model: Model<Api>, sessionId: string): string | undefined {
	if (promptCacheKeyDisabled(model)) {return undefined;}

	const chars = Array.from(sessionId);

	return chars.length <= OPENAI_PROMPT_CACHE_KEY_MAX_LENGTH ? sessionId : chars.slice(0, OPENAI_PROMPT_CACHE_KEY_MAX_LENGTH).join("");
}

function traceUsage(usage: Usage): TraceUsage {
	return { input: usage.input, cacheRead: usage.cacheRead, cacheWrite: usage.cacheWrite, output: usage.output, cost: usage.cost.total };
}

// The cache lifetime you asked for in PI_CACHE_RETENTION, or undefined when you set none.
function userRetention(): CacheRetention | undefined {
	const user = process.env.PI_CACHE_RETENTION;

	if (user === undefined) {return undefined;}

	return user === "long" ? "long" : "short";
}

// The cache lifetime one session asks for. A value you set in PI_CACHE_RETENTION yourself wins
// and is never written; otherwise a session with a screen gets the longer cache when the config
// asks for it. Each session decides at its start and keeps the decision to itself, so a later
// session in the same process cannot inherit it. This is the one place a new rule (per role,
// from the measured idle times) or a mixed request would plug in.
function sessionRetention(preferLong: boolean, interactive: boolean): CacheRetention {
	return userRetention() ?? (preferLong && interactive ? "long" : "short");
}

// Pi's project settings count only in a trusted project; both readers of the compaction
// switch apply that one rule, and each handles an unreadable file in its own way.
function readAutoCompactionOn(ctx: ExtensionContext): boolean {
	return autoCompactionEnabled(ctx.isProjectTrusted() ? ctx.cwd : undefined);
}

export default function cachedCompaction(pi: ExtensionAPI) {
	const config = loadConfig();

	// This session's cache lifetime, set at its start. Nothing is written to the process environment.
	let retention: CacheRetention = userRetention() ?? "short";

	// Puts this session's lifetime on one provider request, including Kimi's own 1-hour option,
	// with the same fields Pi would have sent for it, and names the shared-prompt key the request
	// takes. Both the agent's requests and the add-on's summary request go through it, so they
	// always agree. The API and the model come from the payload, never from the session's
	// selection: under a Chain they can name another provider's model from an earlier turn. An
	// unknown model gets the short lifetime, since a field it might reject is worse than a cache
	// that expires sooner.
	const applyCache = (payload: Payload, ctx: ExtensionContext): AppliedCache => {
		const body = payloadApi(payload);
		const model = requestModel(payload, body, ctx);

		const lifetime: CacheLifetime = model
			? { retention, ...lifetimeFacts(model, ctx) }
			: { retention, supportsLong: false, sessionKey: undefined, explicitPromptCache: false, chatGptSignIn: false, kimiOnMoonshot: false };

		// The model's own API says which fields the body takes; the shape alone cannot, because
		// several APIs build each shape.
		const sent = withCacheLifetime(payload, model?.api ?? body, lifetime);

		return {
			payload: sent,
			sharedKey: model ? sharedPrefixKey(model, ctx, retention) : undefined,
			carried: { tier: carriedCacheTier(sent) },
		};
	};

	let pendingTranscript: Array<AgentMessage> | undefined;
	let captured: CapturedRequest | undefined;
	// True once this instance's session has ended, by its shutdown event or by a captured context
	// reporting itself stale. Work captured from the session checks it before touching that
	// context again; the next instance pi creates after a reload or a session replacement
	// starts with it false, and its own session_start arms the timer on its live context.
	let sessionEnded = false;
	let ticker: ReturnType<typeof setInterval> | undefined;
	let expiryCompaction = false;
	// The latest live context this instance was handed, kept for the event bus listener below:
	// pi.events handlers receive no context, so without it the add-on could not compact on the
	// context a sender's event belongs to. Cleared when this instance's session ends.
	let liveCtx: ExtensionContext | undefined;
	let compactionTrigger: Trigger | undefined;
	let decision: Extract<TraceRecord, { event: "compact" }> | undefined;
	let traceError: string | undefined;
	// The exact status handed to Pi's footer, kept so the wrapped footer can move it to the folder line.
	let shownStatusText: string | undefined;

	// Read through the namespace so Pi 1.7, which exports no FooterComponent, still loads the add-on.
	installFooterCountdown(piCodingAgent.FooterComponent, () => shownStatusText);

	const trace = <E extends TraceEvent>(ctx: ExtensionContext, event: E) => {
		const record = { ...event, at: new Date().toISOString(), session: ctx.sessionManager.getSessionId() };

		try {
			appendTrace(record);
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);

			if (ctx.hasUI && message !== traceError) {ctx.ui.notify(`pi-cached-compaction could not write ${tracePathLabel()}: ${message}`, "warning");}

			traceError = message;
		}

		return record;
	};

	pi.registerEntryRenderer<{ records: Array<TraceRecord> }>(CARD_TYPE, (entry, { expanded }, theme) => {
		const records = entry.data?.records;

		if (!records?.length) {return undefined;}

		const lines = [`${theme.fg("accent", "cached compaction")}${expanded ? "" : `  ${theme.fg("muted", "(")}${keyHint("app.tools.expand", "for details")}${theme.fg("muted", ")")}`}`];

		for (const record of records) {
			const line = describeTrace(record);
			const missed = record.event === "failed" || (record.event === "compact" && (record.outcome !== "cached" || record.response?.usage.cacheRead === 0));
			lines.push(missed ? theme.fg("warning", line) : line);
			const versus = record.event === "compact" ? comparison(record) : undefined;

			if (versus) {
				const text = `         ${versus.text}`;
				lines.push(versus.ratio <= 0.95 ? theme.fg("success", text) : versus.ratio >= 1.05 ? theme.fg("warning", text) : text);
			}

			if (expanded && record.event === "compact") {lines.push(...traceDetails(record).map((detail) => theme.fg("dim", `         ${detail}`)));}
		}

		if (expanded) {lines.push(theme.fg("dim", `log: ${tracePathLabel()}`));}

		return new Text(lines.join("\n"), 1, 0);
	});
	const showCard = (records: Array<TraceRecord>) => pi.appendEntry<{ records: Array<TraceRecord> }>(CARD_TYPE, { records });

	// Pi's stale-context error, named by its opening words so any longer explanation pi adds
	// after them still counts as the same error.
	const STALE_CONTEXT_ERROR_PREFIX = "This extension ctx is stale after session replacement or reload";

	const isStaleContextError = (cause: unknown): boolean => cause instanceof Error && cause.message.startsWith(STALE_CONTEXT_ERROR_PREFIX);

	// Ends this instance's session when `error` is pi reporting its captured context stale, and
	// says whether it did, so each catch below stops quietly in one line instead of repeating
	// the same stale check and flag assignment.
	const endSessionIfStale = (cause: unknown): boolean => {
		if (!isStaleContextError(cause)) {return false;}

		sessionEnded = true;

		return true;
	};

	// Stopping the timer needs no extension context: clearing the interval and our own record
	// of the shown status happen without touching one, so a stop can never fail because the
	// context has gone stale. Clearing the footer's status line does need a live context, so
	// callers that have one pass it; a stale one stops silently and leaves the line to pi's own
	// redraw for the session that replaces this one.
	const stopTimer = (ctx?: ExtensionContext) => {
		clearInterval(ticker);
		ticker = undefined;
		shownStatusText = undefined;

		if (ctx === undefined) {return;}

		try {
			if (ctx.hasUI) {ctx.ui.setStatus(COUNTDOWN_STATUS_KEY, undefined);}
		} catch (error) {
			if (!endSessionIfStale(error)) {throw error;}
		}
	};

	const forget = (ctx: ExtensionContext) => {
		pendingTranscript = undefined;
		captured = undefined;
		stopTimer(ctx);
	};

	// Whether a conversation is worth compacting now, decided once for both the timer that compacts
	// before the prompt cache expires and an add-on announcing a model change. Both need Pi's
	// Auto-compact on, Pi idle with no queued message, a known context size, and at least
	// minContextTokens. The timer also needs a usable cached path; before a move it does not,
	// because the model gone to has nothing cached either way and Pi's own compaction is the fallback.
	const decideCompaction = (ctx: ExtensionContext, { requireCachedPath }: { requireCachedPath: boolean }): CompactionDecision => {
		const contextTokens = ctx.getContextUsage()?.tokens ?? undefined;
		let compactionOn: boolean;

		try {
			compactionOn = readAutoCompactionOn(ctx);
		} catch (error) {
			return { compact: false, contextTokens, reason: `Pi's settings could not be read: ${error instanceof Error ? error.message : String(error)}` };
		}

		if (!compactionOn) {return { compact: false, contextTokens, reason: "automatic compaction is off in Pi's settings" };}

		if (!ctx.isIdle() || ctx.hasPendingMessages()) {return { compact: false, contextTokens, reason: "Pi is busy or has queued messages" };}

		if (contextTokens === undefined) {return { compact: false, contextTokens, reason: "the context size is unknown" };}

		if (contextTokens < config.minContextTokens) {
			return { compact: false, contextTokens, reason: `the context holds ${formatTokens(contextTokens)} tokens, under minContextTokens (${formatTokens(config.minContextTokens)})` };
		}

		if (requireCachedPath) {
			const branch = ctx.sessionManager.getBranch();
			const selected = effectiveModel(ctx, branch);
			const check = checkCachedPath(branch, isChatModel(selected) ? selected : undefined);

			if ("reason" in check) {return { compact: false, contextTokens, reason: check.reason };}
		}

		return { compact: true, contextTokens };
	};

	// After a failed compaction the countdown resumes, without a second attempt at expiry.
	const resumeCountdown = (ctx: ExtensionContext) => {
		try {
			if (ctx.isIdle()) {startTimer(ctx, false);}
		} catch (error) {
			if (!endSessionIfStale(error)) {throw error;}

			stopTimer();
		}
	};

	// The promise handed to a sender that is about to change the model. It never rejects: every
	// failure, including the sender cancelling the compaction with ctx.abort() at its own time
	// limit, resolves not compacted with the reason in plain words. ctx.compact's onComplete
	// fires only after Pi has put the compaction entry in the session, so compacted: true is
	// resolved no earlier than the entry exists.
	const compactForModelChange = (ctx: ExtensionContext, from: ModelRef, to: ModelRef): Promise<BeforeModelChangeResult> =>
		new Promise<BeforeModelChangeResult>((resolve) => {
			const fromLabel = `${from.provider}/${from.id}`;
			const toLabel = `${to.provider}/${to.id}`;

			const skip = (reason: string, contextTokens?: number) => {
				trace(ctx, { event: "before-model-change", action: "skip", reason, contextTokens, from: fromLabel, to: toLabel });
				resolve({ compacted: false, reason });
			};

			try {
				if (from.provider === to.provider && from.id === to.id) {
					skip("the model is not changing", ctx.getContextUsage()?.tokens ?? undefined);

					return;
				}

				const verdict = decideCompaction(ctx, { requireCachedPath: false });

				if (!verdict.compact) {
					skip(verdict.reason, verdict.contextTokens);

					return;
				}

				trace(ctx, { event: "before-model-change", action: "compact", contextTokens: verdict.contextTokens, from: fromLabel, to: toLabel });
				// Set the trigger before compact(), not in session_before_compact: Pi can refuse
				// this compaction before that event (for example when nothing sits outside the
				// kept recent part to summarize), and the failed handler reads this value.
				// Without it, that refusal would be logged as a person's own /compact.
				compactionTrigger = "before-model-change";
				stopTimer(ctx);
				ctx.compact({
					onComplete: () => {
						resolve({ compacted: true });
					},
					onError: (error) => {
						compactionTrigger = undefined;
						const message = error instanceof Error ? error.message : String(error);
						const reason = /cancel|abort/i.test(message) ? "the compaction was cancelled" : `the compaction failed: ${message}`;

						resolve({ compacted: false, reason });

						if (!sessionEnded) {resumeCountdown(ctx);}
					},
				});
			} catch (error) {
				// A synchronous throw here means no result or failed handler will clear the trigger.
				compactionTrigger = undefined;

				if (endSessionIfStale(error)) {
					resolve({ compacted: false, reason: "the session ended before the compaction could start" });
				} else {
					resolve({ compacted: false, reason: `the compaction could not start: ${error instanceof Error ? error.message : String(error)}` });
				}
			}
		});

	const compactBeforeExpiry = (ctx: ExtensionContext, remainingMs: number) => {
		if (!config.compactBeforeExpiry) {return;}

		const secondsLeft = Math.ceil(remainingMs / 1000);
		const verdict = decideCompaction(ctx, { requireCachedPath: true });

		if (!verdict.compact) {
			trace(ctx, { event: "expiry", action: "skip", reason: verdict.reason, secondsLeft, contextTokens: verdict.contextTokens });

			return;
		}

		const { contextTokens } = verdict;

		trace(ctx, { event: "expiry", action: "compact", secondsLeft, contextTokens });
		expiryCompaction = true;
		stopTimer(ctx);

		if (ctx.hasUI) {
			ctx.ui.notify(`Prompt cache expires in ${secondsLeft}s with ${formatTokens(contextTokens)} tokens of context. Compacting now, while the cache is warm.`, "info");
		}

		// These callbacks fire after this call returns, possibly after pi has discarded the
		// context they captured. A callback whose session has ended does nothing further: it
		// does not restart the timer against the discarded context and does not throw.
		ctx.compact({
			onComplete: () => {
				if (sessionEnded) {return;}

				expiryCompaction = false;
			},
			onError: () => {
				if (sessionEnded) {return;}

				expiryCompaction = false;
				resumeCountdown(ctx);
			},
		});
	};

	// The timer restarts only from an event carrying a live context, or from a compaction
	// callback that has checked its captured context is still live. An ended session's
	// instance never arms a timer again; pi creates a fresh instance, with this flag false,
	// for the session that replaces it.
	const startTimer = (ctx: ExtensionContext, compactAtExpiry = true) => {
		if (sessionEnded) {return;}

		stopTimer(ctx);

		if (sessionEnded) {return;}

		const readCache = () => {
			const branch = ctx.sessionManager.getBranch();
			const model = effectiveModel(ctx, branch);

			return isChatModel(model) ? cacheState(model, branch, retention, captured?.carried) : undefined;
		};

		let first: ReturnType<typeof readCache>;

		try {
			first = readCache();
		} catch (error) {
			if (!endSessionIfStale(error)) {throw error;}

			stopTimer();

			return;
		}

		if (first?.expiresAt === undefined || first.lifetime === undefined) {return;}

		let expiresAt = first.expiresAt;
		let lifetimeMs = first.lifetime.ms;
		let ticks = 0;
		let attempted = !compactAtExpiry;

		const tick = () => {
			if (sessionEnded) {
				stopTimer();

				return;
			}

			try {
				if (++ticks % 15 === 0 || expiresAt - Date.now() <= EXPIRY_LEAD_MS) {
					const state = readCache();

					if (state?.expiresAt !== undefined && state.lifetime !== undefined) {
						expiresAt = state.expiresAt;
						lifetimeMs = state.lifetime.ms;
					}
				}

				const remaining = expiresAt - Date.now();
				let autoCompactionOn: boolean;

				try {
					autoCompactionOn = readAutoCompactionOn(ctx);
				} catch (error) {
					// A stale context is not unreadable settings: let the outer catch end the session.
					if (isStaleContextError(error)) {throw error;}

					// Unreadable settings keep the countdown; compactBeforeExpiry reports the failure when it runs.
					autoCompactionOn = true;
				}

				const display = countdownStatus(autoCompactionOn, remaining, lifetimeMs, config.countdown);

				if (ctx.hasUI) {
					const statusText = display.tone === "plain" ? display.text : ctx.ui.theme.fg(display.tone, display.text);

					if (statusText !== shownStatusText) {
						shownStatusText = statusText;
						ctx.ui.setStatus(COUNTDOWN_STATUS_KEY, statusText);
					}
				}

				if (remaining <= 0) {
					clearInterval(ticker);
					ticker = undefined;
				} else if (remaining <= EXPIRY_LEAD_MS && !attempted) {
					attempted = true;
					compactBeforeExpiry(ctx, remaining);
				}
			} catch (error) {
				if (!endSessionIfStale(error)) {throw error;}

				// The captured context is gone: stop quietly, with no status update, no
				// compaction attempt, no rescheduling and no error, and never tick against
				// that context again. Only a live event on a live instance starts a timer.
				stopTimer();
			}
		};

		ticker = setInterval(tick, 1000);
		ticker.unref();
		tick();
	};

	pi.on("context_with_system", (event) => {
		pendingTranscript = [...event.messages];
	});
	pi.on("before_provider_request", (event, ctx) => {
		const transcript = pendingTranscript;
		pendingTranscript = undefined;

		if (!isPlainObject(event.payload)) {return;}

		const applied = applyCache(event.payload, ctx);
		let payload = applied.payload;

		if (applied.sharedKey) {payload = withSharedPrefixCache(payload, applied.sharedKey);}

		if (transcript) {
			const model = effectiveModel(ctx, ctx.sessionManager.getBranch());

			if (isChatModel(model)) {
				captured = { transcript, payload, model, at: Date.now(), thinkingLevel: thinkingLevelFromPayload(payload, model.thinkingLevelMap), carried: applied.carried };
			}
		}

		return payload === event.payload ? undefined : payload;
	});
	pi.on("message_start", (event, ctx) => {
		const transcript = pendingTranscript;
		pendingTranscript = undefined;

		if (!transcript || event.message.role !== "assistant") {return;}

		const candidate = resolveMessageModel(event.message, findModel(ctx)) ?? effectiveModel(ctx, ctx.sessionManager.getBranch());

		if (isChatModel(candidate) && candidate.api === BRIDGE_API) {captured = { transcript, model: candidate, at: Date.now() };}
	});
	// The bridge partial at message_start has no thinkingLevel in real pi; the agent loop stamps the
	// routed level on the final assistant message, so record it here on the capture made at the start.
	// A final message with no level leaves the capture as it was, and the summary falls back to the session.
	// Turn invariant: pi delivers one assistant message_start/message_end pair per turn, in order, and
	// the capture is made at that turn's start, before its end, so a bridge final message naming the
	// captured model is that turn's final message; the model check stops any other model's final
	// message from overwriting the captured turn's level.
	pi.on("message_end", (event) => {
		if (!captured || captured.model.api !== BRIDGE_API || event.message.role !== "assistant") {return;}

		if (event.message.api !== BRIDGE_API || event.message.provider !== captured.model.provider || event.message.model !== captured.model.id) {return;}

		if (event.message.thinkingLevel !== undefined) {captured.thinkingLevel = event.message.thinkingLevel;}
	});
	pi.on("session_start", (_event, ctx) => {
		if (sessionEnded) {return;}

		liveCtx = ctx;
		retention = sessionRetention(config.cacheRetention === "long", ctx.hasUI);
		startTimer(ctx);
	});
	pi.on("agent_start", (_event, ctx) => stopTimer(ctx));
	pi.on("agent_settled", (_event, ctx) => {
		liveCtx = ctx;
		startTimer(ctx);
	});
	pi.on("session_compact", (event, ctx) => {
		const entry = event.compactionEntry;

		const result = trace(ctx, {
			event: "result",
			trigger: compactionTrigger ?? event.reason,
			by: event.fromExtension ? "extension" : "pi",
			entryId: entry.id,
			tokensBefore: entry.tokensBefore,
			usage: entry.usage ? traceUsage(entry.usage) : undefined,
			summaryChars: entry.summary.length,
		});

		// Pi redraws the chat after this handler returns; appending now would put the card above the summary.
		// The deferred append goes through the extension API captured here, so a session that
		// has ended by the time it fires shows no card and raises no error.
		const records = decision ? [decision, result] : [result];
		setTimeout(() => {
			if (sessionEnded) {return;}

			try {
				showCard(records);
			} catch (error) {
				if (!endSessionIfStale(error)) {throw error;}
			}
		}, 0);
		decision = undefined;
		compactionTrigger = undefined;
		forget(ctx);
	});
	pi.on("session_compact_failed", (event, ctx) => {
		const failed = trace(ctx, { event: "failed", trigger: compactionTrigger ?? event.reason, aborted: event.aborted, error: event.errorMessage });

		if (decision) {showCard(decision.outcome === "cancelled" && event.aborted ? [decision] : [decision, failed]);}

		decision = undefined;
		compactionTrigger = undefined;
	});
	// A model change forgets the capture only when the physical model changed across it. A Chain
	// seat switch under the same physical model keeps the capture and its pending transcript and
	// leaves the countdown running on the same cache state; every other change forgets as before.
	pi.on("model_select", (event, ctx) => {
		if (physicalModelUnchanged(event, ctx, ctx.sessionManager.getBranch())) {return;}

		forget(ctx);
	});
	pi.on("session_tree", (_event, ctx) => {
		forget(ctx);
		startTimer(ctx);
	});
	// Stopping at shutdown needs no extension context: pi discards this instance's context
	// as the session ends, and the timer must stop without touching it.
	pi.on("session_shutdown", () => {
		sessionEnded = true;
		liveCtx = undefined;
		stopTimer();
	});

	// Another add-on that is about to change the model announces it here and waits for this
	// add-on's answer before moving. waitFor is called once, synchronously, before emit
	// returns, so a sender that hears no call knows nobody is listening and moves at once.
	// An event for another session, or one lacking the fields, is ignored without a call, so
	// the instance of the session it names is the only one that can answer. The optional chain
	// is for the stand-in `pi` in the other test files, which has no event bus.
	pi.events?.on(BEFORE_MODEL_CHANGE_CHANNEL, (data) => {
		if (sessionEnded) {return;}

		const ctx = liveCtx;

		if (!ctx || !isBeforeModelChangeEvent(data)) {return;}

		let sessionId: string;

		try {
			sessionId = ctx.sessionManager.getSessionId();
		} catch (error) {
			if (!endSessionIfStale(error)) {throw error;}

			return;
		}

		if (data.sessionId !== sessionId) {return;}

		data.waitFor(compactForModelChange(ctx, data.from, data.to));
	});

	const checkCachedPath = (entries: Array<SessionEntry>, model: Model<Api> | undefined): CachedPath | { reason: string } => {
		const request = captured;

		if (!request) {return { reason: "no request since the session started or compacted, or since the model or branch changed" };}

		if (model?.provider !== request.model.provider || model.id !== request.model.id) {return { reason: "the model changed since the last request" };}

		let prefix: CachedPrefix | undefined;

		if (request.payload) {
			const key = messageArrayKey(request.payload);

			if (!key) {return { reason: `${request.model.api} requests are not supported` };}

			prefix = { payload: request.payload, key };
		}

		const trailing = trailingMessages(entries, request.transcript);

		if ("reason" in trailing) {return { reason: `the conversation changed since the last request: ${trailing.reason}` };}

		const cache = cacheState(request.model, entries, retention, request.carried);

		if (!cache.cached) {return { reason: "the last request did not use the prompt cache" };}

		if (cache.expiresAt !== undefined && Date.now() >= cache.expiresAt) {return { reason: "the prompt cache has expired" };}

		return { request, prefix, trailing: trailing.messages, cache };
	};

	pi.on("session_before_compact", async (event, ctx) => {
		const fromExpiry = expiryCompaction;
		// compactForModelChange has already named its trigger; Pi's reason for it says "manual".
		const trigger: Trigger = fromExpiry ? "expiry" : compactionTrigger === "before-model-change" ? compactionTrigger : event.reason;
		compactionTrigger = trigger;
		const { preparation } = event;

		const model = effectiveModel(ctx, event.branchEntries);

		const record: CompactTrace = {
			event: "compact",
			trigger,
			model: model ? `${model.provider}/${model.id}` : "none",
			outcome: "cached",
			tokensBefore: preparation.tokensBefore,
			cwd: ctx.cwd,
			sessionFile: ctx.sessionManager.getSessionFile(),
		};

		const fallBack = (reason: string, mismatch?: PrefixMismatch) => {
			const diff = mismatch?.captured === undefined ? undefined : { captured: mismatch.captured, rebuilt: mismatch.rebuilt };
			decision = trace(ctx, { ...record, outcome: fromExpiry ? "cancelled" : "fallback", reason, mismatch: diff });

			return fromExpiry ? { cancel: true } : undefined;
		};

		if (event.reason === "overflow") {return fallBack("the last request overflowed the context window");}

		const check = checkCachedPath(event.branchEntries, model);

		if ("reason" in check) {return fallBack(check.reason);}

		const { request, prefix, trailing, cache } = check;
		const lastUsage = getLastAssistantUsage(event.branchEntries);
		record.lastRequest = {
			secondsAgo: Math.round((Date.now() - request.at) / 1000),
			messages: request.transcript.length,
			promptTokens: lastUsage && lastUsage.input + lastUsage.cacheRead + lastUsage.cacheWrite,
			newMessages: trailing.length,
		};
		record.cache = {
			lifetimeSeconds: cache.lifetime && cache.lifetime.ms / 1000,
			source: cache.lifetime?.source,
			expiresInSeconds: cache.expiresAt === undefined ? undefined : Math.round((cache.expiresAt - Date.now()) / 1000),
		};

		const kept = keptStart(event.branchEntries, preparation.firstKeptEntryId, [...request.transcript, ...trailing]);

		if (!kept) {return fallBack("no kept message in the request has text to mark where the summary ends");}

		const instruction: AgentMessage = {
			role: "user",
			content: [{ type: "text", text: summaryInstruction(kept, event.customInstructions) }],
			timestamp: Date.now(),
		};

		let mismatch: PrefixMismatch | undefined;
		const thinkingLevel = request.thinkingLevel ?? pi.getThinkingLevel();
		const controller = new AbortController();
		const disableTools = prefix !== undefined && isOpenAiResponses(request.model);
		const cacheNeutral = new Set(disableTools ? ["tool_choice"] : []);
		const requestInfo = { thinking: thinkingLevel, bridgeFork: prefix === undefined, toolChoiceNone: disableTools, sharedPrefix: false };
		record.request = requestInfo;
		const started = Date.now();
		const sent = [...request.transcript, ...trailing, instruction];
		let response: AssistantMessage;

		// No output limit of the add-on's own: pi-ai then applies the model's maxTokens, fitted to the
		// room left in the context window, as Pi's own compaction does. Capping at a share of
		// reserveTokens would stop a model that thinks at length (such as DeepSeek at high or max
		// thinking) on "length" before it writes the summary.
		const streamOptions: ModelsSimpleStreamOptions = {
			reasoning: thinkingLevel === "off" ? undefined : thinkingLevel,
			sessionId: ctx.sessionManager.getSessionId(),
			signal: AbortSignal.any([event.signal, controller.signal]),
		};

		if (disableTools) {streamOptions.toolChoice = "none";}

		if (prefix) {
			streamOptions.onPayload = (params) => {
				if (!isPlainObject(params)) {
					mismatch = { reason: "the provider payload is not an object" };
					throw new Error(PREFIX_MISMATCH);
				}

				// The summary request goes through streamSimple, which before_provider_request does
				// not see, so it gets the session's lifetime here, before the prefix is compared, and
				// its shared prompt is keyed from its own payload like the agent's requests.
				const applied = applyCache(params, ctx);
				const built = summaryPayload(applied.payload, prefix, applied.sharedKey, cacheNeutral);
				requestInfo.sharedPrefix = built.sharedPrefix;

				if ("reason" in built) {
					mismatch = built;
					throw new Error(PREFIX_MISMATCH);
				}

				return built.payload;
			};
		} else {
			streamOptions.headers = { [FORK_REQUEST_HEADER]: "1" };
			streamOptions.cacheRetention = "none";
		}

		try {
			response = await ctx.modelRegistry
				.streamSimple(request.model, { messages: convertToLlm(sent) }, streamOptions)
				.result();
		} catch (error) {
			return fallBack(`the summary request failed: ${error instanceof Error ? error.message : String(error)}`);
		}

		// A bridge query that called a tool waits for the result until aborted.
		if (response.stopReason === "toolUse") {controller.abort();}

		const summary = contentText(response.content).trim();
		record.response = {
			stopReason: response.stopReason,
			seconds: (Date.now() - started) / 1000,
			usage: traceUsage(response.usage),
			summaryChars: summary.length,
			error: mismatch ? undefined : response.errorMessage,
		};

		if (response.stopReason === "aborted") {
			decision = trace(ctx, { ...record, outcome: "cancelled", reason: "the compaction was aborted" });

			return { cancel: true };
		}

		if (mismatch) {return fallBack(mismatch.reason, mismatch);}

		if (response.stopReason === "error") {return fallBack(response.errorMessage ?? "the summary request failed");}

		if (response.stopReason === "length") {return fallBack("the summary hit the output limit");}

		if (response.stopReason === "toolUse") {return fallBack("the model called a tool instead of writing the summary");}

		if (!summary) {return fallBack("the model returned no summary text");}

		const latestDetails = getLatestCompactionEntry(event.branchEntries)?.details;
		const checkpoint = checkpointSummary(summary, preparation.fileOps, isPlainObject(latestDetails) ? latestDetails : undefined);
		const promptTokens = response.usage.input + response.usage.cacheRead + response.usage.cacheWrite;

		if (promptTokens > 0) {
			const piInput = piCompactionInput(preparation, sent, promptTokens);
			const piUsage: Usage = { ...response.usage, input: piInput, cacheRead: 0, cacheWrite: 0, cacheWrite1h: 0, cost: { ...response.usage.cost } };
			record.piEstimate = { input: piInput, cost: calculateCost(request.model, piUsage).total };
		}

		decision = trace(ctx, record);

		return {
			compaction: {
				summary: checkpoint.summary,
				firstKeptEntryId: preparation.firstKeptEntryId,
				tokensBefore: preparation.tokensBefore,
				usage: response.usage,
				details: { readFiles: checkpoint.readFiles, modifiedFiles: checkpoint.modifiedFiles },
			},
		};
	});

	pi.registerCommand("cached-compaction", {
		description: "Show the prompt cache state and this session's compaction log; `cache-flag` turns on OpenAI's cache options for GPT on opencode-go",
		handler: async (args, ctx) => {
			const flagless = ctx.modelRegistry.getAll().filter((m) => m.provider === "opencode-go" && m.api === "openai-responses" &&
				!("supportsExplicitPromptCacheMode" in (m.compat ?? {})) && hasExplicitPromptCache(ctx.modelRegistry.find("openai", m.id) ?? m)).map((m) => m.id);

			if (args.trim() === "cache-flag") {
				if (flagless.length === 0) {return ctx.ui.notify("Every opencode-go model that supports OpenAI's cache options already has the flag.", "info");}

				const path = join(getAgentDir(), "models.json");
				let file: ModelsFile;

				try {
					const parsed: unknown = JSON.parse(existsSync(path) ? readFileSync(path, "utf8") : "{}");

					if (!isModelsFile(parsed)) {
						return ctx.ui.notify(`${path} has comments or isn't valid JSON, so add the flag by hand as the README shows.`, "error");
					}

					file = parsed;
				} catch {
					return ctx.ui.notify(`${path} has comments or isn't valid JSON, so add the flag by hand as the README shows.`, "error");
				}

				const overrides = ((file.providers ??= {})["opencode-go"] ??= {}).modelOverrides ??= {};

				for (const id of flagless) {
					const override = (overrides[id] ??= {});
					const compat = (override.compat ??= {});
					compat.supportsExplicitPromptCacheMode = true;
				}

				writeFileSync(path, `${JSON.stringify(file, null, 2)}\n`);
				await ctx.modelRegistry.refresh({ providers: ["opencode-go"], allowNetwork: false });
				// setModel resets the thinking level.
				const current = ctx.model?.provider === "opencode-go" && flagless.includes(ctx.model.id) ? ctx.modelRegistry.find("opencode-go", ctx.model.id) : undefined;
				const level = pi.getThinkingLevel();

				if (current && (await pi.setModel(current))) {pi.setThinkingLevel(level);}

				return ctx.ui.notify(`Turned on OpenAI's cache options in ${path} for opencode-go/${flagless.join(", opencode-go/")}.`, "info");
			}

			const entries = ctx.sessionManager.getBranch();
			const model = effectiveModel(ctx, entries);
			const chatModel = isChatModel(model) ? model : undefined;
			const state = chatModel && cacheState(chatModel, entries, retention, captured?.carried);
			let cache = "lifetime unknown, so no countdown";

			if (model?.provider === "opencode-go" && flagless.includes(model.id)) {cache += "; run /cached-compaction cache-flag to get one";}

			if (state?.lifetime) {
				let left = state.replied ? "the last request did not use the prompt cache" : "no request since the session started or compacted";

				if (state.expiresAt !== undefined) {left = state.expiresAt > Date.now() ? `${formatRemaining(state.expiresAt - Date.now())} left` : "expired";}

				cache = `${left} (lifetime ${formatDuration(state.lifetime.ms)}, ${state.lifetime.source})`;
			}

			const check = checkCachedPath(entries, chatModel);

			const next = "reason" in check
				? `Pi's compaction, because ${check.reason}`
				: `cached path; last request ${formatDuration(Date.now() - check.request.at)} ago with ${check.request.transcript.length} messages, ${check.trailing.length} since. The request prefix is checked when it runs.`;

			let log: Array<string>;

			try {
				const records = readTraces(ctx.sessionManager.getSessionId(), 12);

				const lines = records.flatMap((record) => {
					const versus = record.event === "compact" ? comparison(record) : undefined;

					return versus ? [describeTrace(record), `         ${versus.text}`] : [describeTrace(record)];
				});

				log = records.length > 0 ? ["This session:", ...lines] : ["Nothing logged for this session yet."];
			} catch (error) {
				log = [`Could not read the log: ${error instanceof Error ? error.message : String(error)}`];
			}

			ctx.ui.notify(
				[
					`pi-cached-compaction · ${model ? `${model.provider}/${model.id}` : "no model"}`,
					`cache: ${cache}`,
					`next compaction: ${next}`,
					`before expiry: ${config.compactBeforeExpiry ? `on, from ${formatTokens(config.minContextTokens)} tokens of context` : "off"} · retention ${model?.api === BRIDGE_API ? "set by Claude Code" : retention}`,
					`log: ${tracePathLabel()}`,
					"",
					...log,
				].join("\n"),
				"info",
			);
		},
	});
}
