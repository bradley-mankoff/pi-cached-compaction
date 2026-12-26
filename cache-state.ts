import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { Api, Model } from "@earendil-works/pi-ai";
import type { SessionEntry } from "@earendil-works/pi-coding-agent";
import { isPlainObject } from "./cached-request.ts";

const REPORTED_TIER_SECONDS = { short: 300, long: 3600 } as const;

// The prompt cache lifetime a session asks for. Chosen once at the session's start, so two
// sessions in one process can differ.
export type CacheRetention = "short" | "long";

const OPENAI_MIN_LIFETIME_SECONDS = 1800;
const KIMI_TTL_SECONDS = { short: 300, long: 3600 } as const;

// Fork-only: idle minutes after which compaction starts, measured for this fork
// (docs/measured-compaction-times.md). The add-on compacts EXPIRY_LEAD_MS (20 s)
// before a lifetime ends, so each built-in lifetime is the compaction minute
// times 60 plus that lead: compaction starts at 29:00, 28:00 and 58:00.
const BUILTIN_SOURCE = "measured for this fork";
const BUILTIN_LEAD_SECONDS = 20;

interface BuiltinRule {
	/** Login names; one that ends in * stands for every login whose name begins so. */
	providers: ReadonlyArray<string>;
	models: ReadonlyArray<string> | "*";
	compactAfterMinutes: number;
	tiers: ReadonlyArray<"short" | "long">;
}

const BUILTIN_RULES: ReadonlyArray<BuiltinRule> = [
	{
		providers: ["opencode-go"],
		models: ["deepseek-v4.1-flash", "gpt-6-luna", "gpt-5.6-luna"],
		compactAfterMinutes: 29,
		tiers: ["short", "long"],
	},
	{
		providers: ["opencode-go"],
		models: ["muse-spark-1.3-contributor"],
		compactAfterMinutes: 28,
		tiers: ["short", "long"],
	},
	{
		// Pi's own ChatGPT login, and every one a person adds as codex-<name>.
		providers: ["openai-codex", "codex-*"],
		models: "*",
		compactAfterMinutes: 29,
		tiers: ["short", "long"],
	},
	{ providers: ["claude-bridge"], models: "*", compactAfterMinutes: 58, tiers: ["long"] },
];

function namesLogin(rule: BuiltinRule, login: string): boolean {
	return rule.providers.some((name) => (name.endsWith("*") ? login.startsWith(name.slice(0, -1)) : login === name));
}

function builtinLifetimeSeconds(model: Model<Api>, tier: "short" | "long"): number | undefined {
	for (const rule of BUILTIN_RULES) {
		if (!namesLogin(rule, model.provider) || !rule.tiers.includes(tier)) {continue;}

		if (rule.models !== "*" && !rule.models.includes(model.id)) {continue;}

		return rule.compactAfterMinutes * 60 + BUILTIN_LEAD_SECONDS;
	}

	return undefined;
}

// The built-in lifetime for one model and tier, for tools that compare Pi's
// resolved promptCache against the table (tools/check-lifetimes.mjs). A
// declared model.promptCache still wins in cacheState; this only reports.
export function builtinLifetime(model: Model<Api>, tier: "short" | "long"): CacheState["lifetime"] {
	const seconds = builtinLifetimeSeconds(model, tier);

	if (seconds === undefined) {return undefined;}

	return { ms: seconds * 1000, source: BUILTIN_SOURCE };
}

interface ExplicitPromptCacheCompat {
	supportsExplicitPromptCacheMode: boolean;
}

interface LongCacheRetentionCompat {
	supportsLongCacheRetention: boolean;
}

function isExplicitPromptCacheCompat(value: unknown): value is ExplicitPromptCacheCompat {
	return isPlainObject(value) && typeof value.supportsExplicitPromptCacheMode === "boolean";
}

function isLongCacheRetentionCompat(value: unknown): value is LongCacheRetentionCompat {
	return isPlainObject(value) && typeof value.supportsLongCacheRetention === "boolean";
}

interface PromptCacheKeyCompat {
	promptCacheKeyMode?: "auto" | "enabled" | "disabled";
}

function isPromptCacheKeyCompat(value: unknown): value is PromptCacheKeyCompat {
	return isPlainObject(value) && typeof value.promptCacheKeyMode === "string";
}

// Whether the model turns prompt_cache_key off, for proxies that reject the field.
export function promptCacheKeyDisabled(model: Model<Api>): boolean {
	return isPromptCacheKeyCompat(model.compat) && model.compat.promptCacheKeyMode === "disabled";
}

// pi 1.8 registers virtual (chain) models under this api, while pi 1.3 has no virtual models at all,
// so the add-on detects them by the api string instead of importing pi's isVirtualModel and stays loadable on both.
export const VIRTUAL_MODEL_API = "pi-virtual";

export function isVirtualModel(model: { api: string }): boolean {
	return model.api === VIRTUAL_MODEL_API;
}

export function resolveEffectiveModel(
	selected: Model<Api> | undefined,
	entries: Array<SessionEntry>,
	find: (provider: string, modelId: string) => Model<Api> | undefined,
): Model<Api> | undefined {
	if (selected === undefined || !isVirtualModel(selected)) {return selected;}

	for (let index = entries.length - 1; index >= 0; index--) {
		const entry = entries[index];

		if (entry.type !== "message" || entry.message.role !== "assistant") {continue;}

		// A failed request may not have reached the provider, and a failed routing names the virtual model.
		if (entry.message.stopReason === "error" || entry.message.stopReason === "aborted" || isVirtualModel(entry.message)) {continue;}

		const physical = find(entry.message.provider, entry.message.model);

		if (physical) {return physical;}
	}

	return selected;
}

export function resolveMessageModel(
	message: AgentMessage,
	find: (provider: string, modelId: string) => Model<Api> | undefined,
): Model<Api> | undefined {
	if (message.role !== "assistant" || isVirtualModel(message)) {return undefined;}

	return find(message.provider, message.model);
}

export function hasExplicitPromptCache(model: Model<Api>): boolean {
	return model.api === "openai-responses" && isExplicitPromptCacheCompat(model.compat) && model.compat.supportsExplicitPromptCacheMode === true;
}

export function isKimiOnMoonshot(model: Model<Api>): boolean {
	return model.api === "openai-completions" && /^https:\/\/api\.moonshot\.(ai|cn)\//.test(model.baseUrl) && model.id.startsWith("kimi-k3");
}

// Whether Pi would give this model the longer cache. Pi decides per API (pi-ai
// anthropic-messages.js, openai-responses.js, openai-completions.js): Anthropic and Responses
// models get it unless their compat opts out, Chat Completions models are auto-detected from the
// provider and URL unless compat says otherwise, Bedrock has no such gate, and pi-messages maps
// it straight to options.cacheRetention. An explicit compat value always wins, and false always
// means the short cache. The countdown follows the tier the last request carried (cacheState's
// carried argument), so this rule and the request agree.
export function supportsLongCache(model: Model<Api>): boolean {
	const declared = isLongCacheRetentionCompat(model.compat) ? model.compat.supportsLongCacheRetention : undefined;

	if (declared !== undefined) {return declared;}

	if (model.api === "openai-completions") {return detectsLongCache(model);}

	return model.api === "anthropic-messages" || model.api === "openai-responses" || model.api === "bedrock-converse-stream" || model.api === "pi-messages";
}

// pi-ai's auto-detection for Chat Completions when a model declares nothing: these hosts keep
// no long cache (openai-completions.js detectCompat in pi-ai 1.10).
function detectsLongCache(model: Model<Api>): boolean {
	const url = model.baseUrl ?? "";

	return !(
		model.provider === "together" || url.includes("api.together.ai") || url.includes("api.together.xyz") ||
		model.provider === "cloudflare-workers-ai" || url.includes("api.cloudflare.com") ||
		model.provider === "cloudflare-ai-gateway" || url.includes("gateway.ai.cloudflare.com") ||
		model.provider === "nvidia" || url.includes("integrate.api.nvidia.com") ||
		model.provider === "ant-ling" || url.includes("api.ant-ling.com")
	);
}

export interface CacheState {
	lifetime?: { ms: number; source: string };
	cached: boolean;
	expiresAt?: number;
	replied: boolean;
}

// What the last request actually carried, read back from the payload it sent: its cache tier.
export interface CarriedCache {
	tier: CacheRetention;
}

export function cacheState(model: Model<Api>, entries: Array<SessionEntry>, retention: CacheRetention, carried?: CarriedCache): CacheState {
	let refreshedAt: number | undefined;
	let reported: "short" | "long" | undefined;
	let replied = false;

	for (const entry of entries) {
		if (entry.type === "compaction") {
			refreshedAt = reported = undefined;
			replied = false;
		} else if (entry.type === "message" && entry.message.role === "assistant") {
			const { cacheRead, cacheWrite, cacheWrite1h } = entry.message.usage;

			if (cacheWrite > 0 && cacheWrite1h !== undefined) {reported = cacheWrite1h > 0 ? "long" : "short";}

			// A failed request may not have reached the cache.
			if (entry.message.stopReason === "error" || entry.message.stopReason === "aborted") {continue;}

			replied = true;
			refreshedAt = cacheRead + cacheWrite > 0 ? entry.message.timestamp : undefined;
		} else if (entry.type === "usage" && entry.kind === "cache_warm" && refreshedAt !== undefined) {
			refreshedAt = Math.max(refreshedAt, Date.parse(entry.timestamp));
		}
	}

	// The tier follows the request: what the provider reported wins, then what the last request
	// carried, then the session's choice. The lifetime stays the resolved model's, because the
	// request's rewrite may have named a catalog entry that is not the one that answered.
	const tier = reported ?? carried?.tier ?? retention;
	const declared = model.promptCache?.[tier];
	const builtin = builtinLifetimeSeconds(model, tier);
	let lifetime: CacheState["lifetime"];

	if (declared !== undefined) {lifetime = { ms: declared * 1000, source: "declared by the model" };}
	else if (builtin !== undefined) {lifetime = { ms: builtin * 1000, source: BUILTIN_SOURCE };}
	else if (reported) {lifetime = { ms: REPORTED_TIER_SECONDS[reported] * 1000, source: "reported by the provider" };}
	else if (hasExplicitPromptCache(model)) {lifetime = { ms: OPENAI_MIN_LIFETIME_SECONDS * 1000, source: "OpenAI's minimum" };}
	else if (isKimiOnMoonshot(model)) {
		// With no request yet, preview what the session would ask for: the longer cache only where the model takes it.
		const long = tier === "long" && (reported !== undefined || carried !== undefined || supportsLongCache(model));
		lifetime = { ms: KIMI_TTL_SECONDS[long ? "long" : "short"] * 1000, source: long ? "Kimi's 1-hour option" : "Kimi's default" };
	}

	const expiresAt = lifetime && refreshedAt !== undefined ? refreshedAt + lifetime.ms : undefined;

	return { lifetime, cached: refreshedAt !== undefined, expiresAt, replied };
}
