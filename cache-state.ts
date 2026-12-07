import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { Api, Model } from "@earendil-works/pi-ai";
import type { SessionEntry } from "@earendil-works/pi-coding-agent";
import { isPlainObject } from "./cached-request.ts";

const REPORTED_TIER_SECONDS = { short: 300, long: 3600 } as const;
const OPENAI_MIN_LIFETIME_SECONDS = 1800;
const KIMI_TTL_SECONDS = { short: 300, long: 3600 } as const;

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

export interface CacheState {
	lifetime?: { ms: number; source: string };
	cached: boolean;
	expiresAt?: number;
	replied: boolean;
}

export function cacheState(model: Model<Api>, entries: Array<SessionEntry>): CacheState {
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

	const declared = model.promptCache?.[reported ?? (process.env.PI_CACHE_RETENTION === "long" ? "long" : "short")];
	let lifetime: CacheState["lifetime"];

	if (declared !== undefined) {lifetime = { ms: declared * 1000, source: "declared by the model" };}
	else if (reported) {lifetime = { ms: REPORTED_TIER_SECONDS[reported] * 1000, source: "reported by the provider" };}
	else if (hasExplicitPromptCache(model)) {lifetime = { ms: OPENAI_MIN_LIFETIME_SECONDS * 1000, source: "OpenAI's minimum" };}
	else if (isKimiOnMoonshot(model)) {
		const long = process.env.PI_CACHE_RETENTION === "long" && (!isLongCacheRetentionCompat(model.compat) || model.compat.supportsLongCacheRetention !== false);
		lifetime = { ms: KIMI_TTL_SECONDS[long ? "long" : "short"] * 1000, source: long ? "Kimi's 1-hour option" : "Kimi's default" };
	}

	const expiresAt = lifetime && refreshedAt !== undefined ? refreshedAt + lifetime.ms : undefined;

	return { lifetime, cached: refreshedAt !== undefined, expiresAt, replied };
}
