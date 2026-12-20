import type { AgentMessage, ThinkingLevel } from "@earendil-works/pi-agent-core";
import { contentText } from "@earendil-works/pi-ai";
import type { Api, Message, ThinkingLevelMap } from "@earendil-works/pi-ai";
import { buildSessionProjection, convertToLlm, estimateTokens, serializeConversation, sessionEntryToContextMessages } from "@earendil-works/pi-coding-agent";
import type { FileOperations, SessionBeforeCompactEvent, SessionEntry } from "@earendil-works/pi-coding-agent";

const CONTEXT_FREE_ENTRY_TYPES = new Set(["custom", "label", "session_info", "usage", "thinking_level_change"]);
const MESSAGE_ARRAY_KEYS = ["messages", "input"] as const;
const OUTPUT_LIMIT_KEYS = new Set(["max_tokens", "max_output_tokens", "max_completion_tokens"]);
const PI_PROMPT_CHARS = 1200;

export interface Payload {
	[key: string]: PayloadValue;
}

export type PayloadValue = string | number | boolean | null | undefined | Array<PayloadValue> | Payload;

export interface CachedPrefix {
	payload: Payload;
	key: string;
}

export function isPlainObject(value: PayloadValue): value is Payload;
export function isPlainObject(value: unknown): value is Payload;
export function isPlainObject(value: unknown): value is Payload {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isString(value: unknown): value is string {
	return typeof value === "string";
}

export function messageArrayKey(payload: Payload): string | undefined {
	return MESSAGE_ARRAY_KEYS.find((key) => Array.isArray(payload[key]));
}

const THINKING_LEVELS = new Set(["off", "minimal", "low", "medium", "high", "xhigh", "max"]);

function isThinkingLevel(value: string): value is ThinkingLevel {
	return THINKING_LEVELS.has(value);
}

function mappedThinkingLevel(value: string, thinkingLevelMap: ThinkingLevelMap | undefined): ThinkingLevel | undefined {
	if (thinkingLevelMap) {
		for (const [level, mapped] of Object.entries(thinkingLevelMap)) {
			if (mapped === value && isThinkingLevel(level)) {return level;}
		}
	}

	if (isThinkingLevel(value)) {return value;}

	// OpenRouter sends this provider value when the request runs without thinking.
	if (value === "none") {return "off";}

	return undefined;
}

// Providers that move the thinking level between messages keep the top-level effort field fixed: Anthropic
// models with supportsMidConvoEffort always send output_config { effort: "low" } while each reply's level
// travels in a trailing { role: "system", output_config: { effort } } message, and OpenAI Responses models
// with supportsMidConvoEffort pin reasoning.effort to "medium" while configuration_update items carry the
// level. Reading the fixed top-level field would report low (or medium) for every request, so when such
// markers are present the trailing one names the level that was sent.
interface MarkerLevel {
	/** The level the trailing effort marker names, when it maps to a pi level. */
	level: ThinkingLevel | undefined;
	/** Whether the payload carries mid-conversation effort markers at all. */
	present: boolean;
}

function markerThinkingLevel(payload: Payload, thinkingLevelMap: ThinkingLevelMap | undefined): MarkerLevel {
	let level: ThinkingLevel | undefined;
	let present = false;

	for (const key of MESSAGE_ARRAY_KEYS) {
		const items = payload[key];

		if (!Array.isArray(items)) {continue;}

		for (const item of items) {
			if (!isPlainObject(item)) {continue;}

			let effort: unknown;

			if (item.role === "system" && isPlainObject(item.output_config)) {effort = item.output_config.effort;}
			else if (item.type === "configuration_update" && isPlainObject(item.reasoning)) {effort = item.reasoning.effort;}
			else {continue;}

			present = true;

			if (isString(effort)) {
				const mapped = mappedThinkingLevel(effort, thinkingLevelMap);

				if (mapped) {level = mapped;}
			}
		}
	}

	return { level, present };
}

// The level a captured request was sent with, read back from the provider payload. Under a Chain
// (a pi 1.8 virtual model) each entry sets the physical request's level while the session stays off,
// so the session level no longer names the level the cache prefix was written with. Providers encode
// the level under different fields; an explicit off marker still counts when no level is present.
// Mid-conversation effort markers name the sent level; only when none is present do the top-level
// fields apply, since those stay pinned to a fixed value on such payloads.
// Returns undefined when the payload names no level, and the caller falls back to the session level.
export function thinkingLevelFromPayload(payload: Payload, thinkingLevelMap?: ThinkingLevelMap): ThinkingLevel | undefined {
	const marker = markerThinkingLevel(payload, thinkingLevelMap);

	if (marker.level) {return marker.level;}

	const effort = payload.reasoning_effort;
	const nested = !marker.present && isPlainObject(payload.reasoning) ? payload.reasoning.effort : undefined;
	const output = !marker.present && isPlainObject(payload.output_config) ? payload.output_config.effort : undefined;
	const camel = payload.reasoningEffort;
	const thinking = payload.thinking;

	for (const candidate of [effort, nested, output, camel, isString(thinking) ? thinking : undefined]) {
		if (isString(candidate)) {
			const level = mappedThinkingLevel(candidate, thinkingLevelMap);

			if (level) {return level;}
		}
	}

	if (isPlainObject(thinking) && thinking.type === "disabled") {return "off";}

	if (payload.enable_thinking === false) {return "off";}

	if (isPlainObject(payload.reasoning) && payload.reasoning.enabled === false) {return "off";}

	return undefined;
}

function sameMessage(a: AgentMessage, b: AgentMessage): boolean {
	// Pi stamps a custom message's entry when it saves it, which can be after it was sent.
	if (a.role === "custom" && b.role === "custom") {return a.customType === b.customType && JSON.stringify(a.content) === JSON.stringify(b.content);}

	if (a.role !== b.role || a.timestamp !== b.timestamp) {return false;}

	return a.role !== "toolResult" || b.role !== "toolResult" || a.toolCallId === b.toolCallId;
}

function entryMessage(entry: SessionEntry): AgentMessage | undefined {
	if (entry.type === "message") {return entry.message;}

	if (entry.type === "custom_message") {return sessionEntryToContextMessages(entry)[0];}

	return undefined;
}

export function trailingMessages(entries: Array<SessionEntry>, transcript: Array<AgentMessage>): { messages: Array<AgentMessage> } | { reason: string } {
	const last = transcript.findLast((message) => message.role !== "system");

	const index = !last
		? -1
		: last.role === "custom"
			? entries.findIndex((entry) => entry.type === "custom_message" && Date.parse(entry.timestamp) >= last.timestamp && sameMessage(sessionEntryToContextMessages(entry)[0], last))
			: entries.findLastIndex((entry) => entry.type === "message" && sameMessage(entry.message, last));

	if (index === -1) {return { reason: "its last message is no longer on this branch" };}

	const messages: Array<AgentMessage> = [];

	for (const entry of entries.slice(index + 1)) {
		const message = entryMessage(entry);

		if (message) {messages.push(message);}
		else if (entry.type === "compaction" && transcript.some((message) => message.role === "compactionSummary" && message.timestamp === Date.parse(entry.timestamp))) {continue;}
		else if (!CONTEXT_FREE_ENTRY_TYPES.has(entry.type)) {return { reason: `a ${entry.type} entry came after it` };}
	}

	return { messages };
}

function canonical(value: PayloadValue): string {
	// Pi moves the cache breakpoint to the newest message on every request.
	return JSON.stringify(value, (key: string, field: PayloadValue) => (key === "cache_control" ? undefined : field)) ?? "undefined";
}

export interface PrefixMismatch {
	reason: string;
	captured?: string;
	rebuilt?: string;
}

function difference(reason: string, captured: string, rebuilt: string): PrefixMismatch {
	let at = 0;

	while (at < captured.length && captured[at] === rebuilt[at]) {at++;}

	const from = Math.max(0, at - 40);

	return { reason, captured: captured.slice(from, at + 160), rebuilt: rebuilt.slice(from, at + 160) };
}

function prefixMismatch(captured: Payload, rebuilt: Payload, key: string, cacheNeutral: ReadonlySet<string>): PrefixMismatch | undefined {
	for (const field of new Set([...Object.keys(captured), ...Object.keys(rebuilt)])) {
		if (field === key || OUTPUT_LIMIT_KEYS.has(field) || cacheNeutral.has(field)) {continue;}

		const [was, now] = [canonical(captured[field]), canonical(rebuilt[field])];

		if (was !== now) {return difference(`request field "${field}" differs`, was, now);}
	}

	const before = captured[key];
	const after = rebuilt[key];

	if (!Array.isArray(before) || !Array.isArray(after)) {return { reason: `request has no "${key}" array` };}

	let end = before.length;

	// The active effort trails the cache breakpoint, and the next request moves it after the new turns.
	while (end > 0 && isTrailingEffort(before[end - 1])) {end--;}

	if (after.length <= end) {return { reason: "request is shorter than the cached one" };}

	for (let index = 0; index < end; index++) {
		const [was, now] = [canonical(before[index]), canonical(after[index])];

		if (was !== now) {return difference(`message ${index} differs`, was, now);}
	}

	return undefined;
}

function isTrailingEffort(item: unknown): item is Payload {
	return isPlainObject(item) && (item.role === "system" || item.type === "configuration_update");
}

export function withSharedPrefixCache(payload: Payload, cacheKey: string) {
	const input = payload.input;

	if (!isString(payload.prompt_cache_key) || !Array.isArray(input)) {return payload;}

	const [first, ...rest] = input;

	if (!isPlainObject(first) || first.role !== "developer" || !isString(first.content)) {return payload;}

	const content = [{ type: "input_text", text: first.content, prompt_cache_breakpoint: { mode: "explicit", ttl: "12h" } }];

	return { ...payload, prompt_cache_key: cacheKey, input: [{ ...first, content }, ...rest] };
}

export function withKimiLongCache(payload: Payload) {
	if ("prompt_cache_options" in payload) {return payload;}

	return { ...payload, prompt_cache_options: { mode: "implicit", ttl: "1h" } };
}

// Whether any marker object under `key`, nested anywhere in the payload, carries `ttl`.
function hasMarkerTtl(value: PayloadValue, key: string, ttl: string): boolean {
	if (Array.isArray(value)) {return value.some((item) => hasMarkerTtl(item, key, ttl));}

	if (!isPlainObject(value)) {return false;}

	const marker = value[key];

	if (isPlainObject(marker) && marker.ttl === ttl) {return true;}

	return Object.values(value).some((field) => hasMarkerTtl(field, key, ttl));
}

// The cache tier a built request carries, read back from the fields Pi and the add-on write: a
// 1-hour ttl on a cache marker, OpenAI's retention or options field, or pi-messages' long option.
// The countdown follows this rather than the session's choice, so a request that kept Pi's short
// payload (an id shared by models that disagree, say) counts down the short cache it asked for.
export function carriedCacheTier(payload: Payload): "short" | "long" {
	const options = payload.prompt_cache_options;

	if (payload.prompt_cache_retention === "24h" || (isPlainObject(options) && isString(options.ttl))) {return "long";}

	if (isPlainObject(payload.options) && payload.options.cacheRetention === "long") {return "long";}

	return hasMarkerTtl(payload, "cache_control", "1h") || hasMarkerTtl(payload, "cachePoint", "1h") ? "long" : "short";
}

// Rewrites the ttl of every marker object under `key`, nested anywhere in the payload, and returns
// the payload unchanged, by reference, when no marker needs the new ttl.
function withMarkerTtl(payload: Payload, key: string, ttl: "1h"): Payload {
	const rewrite = (value: PayloadValue): PayloadValue => {
		if (Array.isArray(value)) {
			let changed = false;

			const items = value.map((item) => {
				const next = rewrite(item);

				if (next !== item) {changed = true;}

				return next;
			});

			return changed ? items : value;
		}

		if (!isPlainObject(value)) {return value;}

		let changed = false;
		const next: Payload = {};

		for (const [field, marker] of Object.entries(value)) {
			if (field === key && isPlainObject(marker) && marker.ttl !== ttl) {
				next[field] = { ...marker, ttl };
				changed = true;
				continue;
			}

			const rewritten = rewrite(marker);

			if (rewritten !== marker) {changed = true;}

			next[field] = rewritten;
		}

		return changed ? next : value;
	};

	const rewritten = rewrite(payload);

	return isPlainObject(rewritten) ? rewritten : payload;
}

export interface CacheLifetime {
	/** The lifetime this session chose at its start. */
	retention: "short" | "long";
	/** Whether the model may use the longer lifetime (cache-state supportsLongCache). */
	supportsLong: boolean;
	/** The prompt_cache_key Pi sends for this session, or undefined when the model disables it. */
	sessionKey: string | undefined;
	/** Whether the model takes prompt_cache_options instead of prompt_cache_retention. */
	explicitPromptCache: boolean;
	/** Whether the request goes to OpenAI's own endpoint signed in with ChatGPT, which rejects the Responses cache fields. */
	chatGptSignIn: boolean;
	/** Whether the model is Kimi K3 on Moonshot, which has its own 1-hour cache option. */
	kimiOnMoonshot: boolean;
}

export type PayloadApi = "anthropic-messages" | "openai-responses" | "openai-completions" | "bedrock-converse-stream" | "pi-messages";

// The APIs that build each payload kind payloadApi reads. A kind is not unique to one API, so an
// entry on an API outside this list cannot be the request's model and must not make its facts
// disagree: Radius's pi-messages body is not an Anthropic request, and Bedrock's modelId body is
// not an input array.
const BUILDING_APIS: Record<PayloadApi, ReadonlyArray<string>> = {
	"anthropic-messages": ["anthropic-messages"],
	"openai-responses": ["openai-responses", "azure-openai-responses", "openai-codex-responses", "google-interactions"],
	"openai-completions": ["openai-completions", "mistral-conversations", "anthropic-messages"],
	"bedrock-converse-stream": ["bedrock-converse-stream"],
	"pi-messages": ["pi-messages"],
};

export function apiBuildsBody(api: string, body: PayloadApi): boolean {
	return BUILDING_APIS[body].includes(api);
}

// The API a provider request is built for, read from the payload's shape rather than from the
// session's selected model: under a Chain the selection is virtual and the latest reply can name a
// different provider than the next request goes to. The shape narrows the API but does not name
// one: OpenAI Responses, Azure Responses and Codex all write an input array, and Anthropic
// Messages, Chat Completions and Mistral Conversations all write a messages array (Anthropic adds
// a top-level system array only when there is a system prompt). Each signal is a field pi-ai
// writes for that API: the Responses input array, pi-messages' context and options objects,
// Bedrock's modelId, Anthropic's top-level system array (it moves the system prompt out of
// messages), and the Chat Completions messages array.
export function payloadApi(payload: Payload): PayloadApi | undefined {
	if (Array.isArray(payload.input)) {return "openai-responses";}

	if (isPlainObject(payload.context) && isPlainObject(payload.options)) {return "pi-messages";}

	if (isString(payload.modelId)) {return "bedrock-converse-stream";}

	if (Array.isArray(payload.messages)) {return Array.isArray(payload.system) ? "anthropic-messages" : "openai-completions";}

	return undefined;
}

// The model id pi-ai writes into a payload: `model` for every API but Bedrock, which uses `modelId`.
export function payloadModelId(payload: Payload): string | undefined {
	const id = payload.model ?? payload.modelId;

	return isString(id) ? id : undefined;
}

// The fields Pi's resolveCacheRetention sets for a long session, per API: the cache_control ttl on
// Anthropic-style markers (anthropic-messages and Chat Completions), Bedrock's cachePoint ttl,
// Responses' prompt_cache_options or prompt_cache_retention, Chat Completions'
// prompt_cache_retention and prompt_cache_key, and pi-messages' options.cacheRetention. The add-on
// no longer writes PI_CACHE_RETENTION, so Pi builds every request short; this puts the session's
// own choice back on it. `api` is the API the request is built for: the model's own API when the
// caller identified it, and the shape payloadApi read otherwise. The caller passes a model only
// when every model the payload could be for builds that shape and they agree on the facts below,
// so a field never reaches a provider that rejects it. A short session, an unknown payload, or a
// model that opted out is left exactly as Pi built it: Pi's own compat rule already kept its
// fields short, and a PI_CACHE_RETENTION you set yourself stays untouched. ChatGPT sign-in on
// OpenAI's endpoint keeps Pi's request too, because that API rejects the Responses cache fields.
export function withCacheLifetime(payload: Payload, api: Api | undefined, lifetime: CacheLifetime): Payload {
	if (api === undefined || lifetime.retention !== "long" || !lifetime.supportsLong) {return payload;}

	// Pi writes its cache_control markers from the process environment when it builds a request.
	let next = withMarkerTtl(payload, "cache_control", "1h");

	// Bedrock marks its cache with cachePoint objects instead of cache_control.
	next = withMarkerTtl(next, "cachePoint", "1h");

	if (api === "openai-responses") {
		if (!lifetime.chatGptSignIn) {next = withResponsesLifetime(next, lifetime.explicitPromptCache);}
	} else if (api === "openai-completions") {next = withCompletionsLifetime(next, lifetime.sessionKey);}
	else if (api === "pi-messages") {next = withPiMessagesLifetime(next);}

	// Kimi K3 on Moonshot takes its own 1-hour option alongside the OpenAI fields.
	if (lifetime.kimiOnMoonshot) {next = withKimiLongCache(next);}

	return next;
}

function withResponsesLifetime(payload: Payload, explicit: boolean): Payload {
	const { prompt_cache_retention: _retention, prompt_cache_options: _options, ...rest } = payload;

	// GPT-5.6+ takes an explicit per-request option, and older models take retention.
	return explicit ? { ...rest, prompt_cache_options: { ttl: "30m" } } : { ...rest, prompt_cache_retention: "24h" };
}

function withCompletionsLifetime(payload: Payload, sessionKey: string | undefined): Payload {
	let next: Payload = { ...payload, prompt_cache_retention: "24h" };

	// In a long session Pi also sends the session key to hosts other than OpenAI's own.
	if (next.prompt_cache_key === undefined && sessionKey !== undefined) {next = { ...next, prompt_cache_key: sessionKey };}

	return next;
}

// pi-messages maps PI_CACHE_RETENTION=long to options.cacheRetention, and the add-on no longer
// sets it. Put the session's choice back without overriding an option already on the request.
function withPiMessagesLifetime(payload: Payload): Payload {
	const options = payload.options;

	if (!isPlainObject(options) || options.cacheRetention !== undefined) {return payload;}

	return { ...payload, options: { ...options, cacheRetention: "long" } };
}

export function summaryPayload(
	params: Payload,
	prefix: CachedPrefix,
	sharedKey: string | undefined,
	cacheNeutral: ReadonlySet<string>,
): { sharedPrefix: boolean } & ({ payload: Payload } | PrefixMismatch) {
	const shared = sharedKey ? withSharedPrefixCache(params, sharedKey) : params;
	const sharedPrefix = shared !== params;
	const missing = Object.keys(prefix.payload).filter((field) => !(field in shared));
	const payload = { ...shared, ...Object.fromEntries(missing.map((field) => [field, prefix.payload[field]])) };
	const mismatch = prefixMismatch(prefix.payload, payload, prefix.key, cacheNeutral);

	return mismatch ? { ...mismatch, sharedPrefix } : { payload, sharedPrefix };
}

function messagePreview(message: Message): string | undefined {
	let text: string | undefined;

	if (message.role === "user") {
		text = contentText(message.content);
	} else if (message.role === "assistant") {
		text = message.content
			.flatMap((block) => (block.type === "text" ? [block.text] : block.type === "toolCall" ? [`[tool call: ${block.name} ${JSON.stringify(block.arguments)}]`] : []))
			.join("\n");
	}

	text = text?.trim();

	if (!text) {return undefined;}

	return text.length > 400 ? `${text.slice(0, 400)}…` : text;
}

export interface KeptStart {
	text: string;
	fromEnd: number;
	count: number;
}

export function keptStart(entries: Array<SessionEntry>, firstKeptEntryId: string, conversation: Array<AgentMessage>): KeptStart | undefined {
	const projected = buildSessionProjection(entries).entries;
	const start = projected.findIndex((entry) => entry.sourceEntry.id === firstKeptEntryId);

	if (start === -1) {return undefined;}

	const sent = conversation.filter((message) => convertToLlm([message]).length > 0);
	let at = -1;

	for (const message of projected.slice(start).flatMap((entry) => entry.messages)) {
		at = sent.findLastIndex((candidate) => sameMessage(candidate, message));

		if (at !== -1) {break;}
	}

	if (at === -1) {return undefined;}

	const previews = convertToLlm(sent.slice(at)).map(messagePreview);
	const text = previews[0];

	return text ? { text, fromEnd: previews.filter((preview) => preview === text).length, count: previews.length } : undefined;
}

export function summaryInstruction(kept: KeptStart, customInstructions: string | undefined): string {
	const repeated = kept.fromEnd > 1 ? ` Several kept messages begin with this text: it is number ${kept.fromEnd} of them, counting back from the end.` : "";
	const toolCalls = kept.text.includes("[tool call: ") ? " Tool calls are written as [tool call: name arguments]." : "";
	const focus = customInstructions?.trim() ? `\n\nAdditional focus: ${customInstructions.trim()}` : "";

	return `Stop working on the task and do not call any tools. Write a structured context checkpoint summary of the earlier part of the conversation above. Another LLM will continue the work from your summary, followed by the last ${kept.count} messages of the conversation, which stay in context verbatim.

The kept messages start with the message that begins with the text below.${repeated}${toolCalls}

<kept-start>
${kept.text}
</kept-start>

Summarize only the messages before it, as if the conversation ended right there. Done lists only work finished before it. Whatever happens from that message on, including its tool calls, their results, and later replies, has not happened as far as your summary knows: leave it out, or list it under Next Steps if it was already planned.

If the conversation starts with an earlier summary, fold it into the new one: keep its facts, move finished items to Done, and update Next Steps.

Use this EXACT format:

## Goal
[What is the user trying to accomplish? Can be multiple items if the session covers different tasks.]

## Constraints & Preferences
- [Any constraints, preferences, or requirements mentioned by user]
- [Or "(none)" if none were mentioned]

## Progress
### Done
- [x] [Completed tasks/changes]

### In Progress
- [ ] [Current work]

### Blocked
- [Issues preventing progress, if any]

## Key Decisions
- **[Decision]**: [Brief rationale]

## Next Steps
1. [Ordered list of what should happen next]

## Critical Context
- [Any data, examples, or references needed to continue]
- [Or "(none)" if not applicable]

Keep each section concise. Preserve exact file paths, function names, and error messages. Reply with the summary only, and stop it right before the message that begins with the <kept-start> text.${focus}`;
}

function requestChars(messages: Array<AgentMessage>): number {
	return serializeConversation(convertToLlm(messages)).length + PI_PROMPT_CHARS;
}

// Pi's chars/4 estimate is scaled by how the provider counted the summary request's messages.
export function piCompactionInput(
	{ messagesToSummarize, turnPrefixMessages, isSplitTurn, previousSummary }: SessionBeforeCompactEvent["preparation"],
	sent: Array<AgentMessage>,
	sentTokens: number,
): number {
	const splitTurn = isSplitTurn && turnPrefixMessages.length > 0;
	let chars = splitTurn ? requestChars(turnPrefixMessages) : 0;

	if (!splitTurn || messagesToSummarize.length > 0) {chars += requestChars(messagesToSummarize) + (previousSummary?.length ?? 0);}

	const estimated = sent.reduce((sum, message) => sum + estimateTokens(message), 0);

	return Math.ceil((chars / 4) * (sentTokens / estimated));
}

export interface CheckpointDetails {
	readFiles?: PayloadValue;
	modifiedFiles?: PayloadValue;
}

function addStringFiles(target: Set<string>, value: PayloadValue): void {
	if (Array.isArray(value)) {for (const file of value) {if (isString(file)) {target.add(file);}}}
}

// Pi carries file lists forward only from its own compactions, so this merges the previous `details`.
export function checkpointSummary(text: string, fileOps: FileOperations, previousDetails: CheckpointDetails | undefined) {
	const read = new Set(fileOps.read);
	const modified = new Set([...fileOps.written, ...fileOps.edited]);

	addStringFiles(read, previousDetails?.readFiles);
	addStringFiles(modified, previousDetails?.modifiedFiles);

	const readFiles = [...read].filter((file) => !modified.has(file)).sort();
	const modifiedFiles = [...modified].sort();

	const sections = [
		text.replaceAll(/<(read-files|modified-files)>[\s\S]*?<\/\1>/g, "").trim(),
		readFiles.length > 0 ? `<read-files>\n${readFiles.join("\n")}\n</read-files>` : "",
		modifiedFiles.length > 0 ? `<modified-files>\n${modifiedFiles.join("\n")}\n</modified-files>` : "",
	];

	return { summary: sections.filter(Boolean).join("\n\n"), readFiles, modifiedFiles };
}
