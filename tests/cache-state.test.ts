import assert from "node:assert/strict";
import test from "node:test";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { Api, Model } from "@earendil-works/pi-ai";
import type { SessionEntry } from "@earendil-works/pi-coding-agent";
import { builtinLifetime, cacheState, isVirtualModel, resolveEffectiveModel, resolveMessageModel } from "../cache-state.ts";

const claude = { provider: "anthropic", id: "claude", api: "anthropic-messages" } as Model<Api>;
const chain = { provider: "chain", id: "compact", api: "pi-virtual" } as Model<Api>;
const bridge = { provider: "claude-bridge", id: "claude-haiku-5-5", api: "claude-bridge" } as Model<Api>;
const findModel = (models: Array<Model<Api>>) => (provider: string, id: string) => models.find((model) => model.provider === provider && model.id === id);

const throwingFind = (): Model<Api> | undefined => {
	throw new Error("the catalog is not consulted for a physical selection");
};

const assistantReply = (id: string, api: string, provider: string, model: string, timestamp: number, usage: { cacheRead?: number; cacheWrite?: number; cacheWrite1h?: number }, stopReason = "stop") =>
	({
		type: "message",
		id,
		parentId: null,
		timestamp: "",
		message: { role: "assistant", content: [], api, provider, model, timestamp, stopReason, usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 }, ...usage } },
	}) as SessionEntry;

const reply = (id: string, timestamp: number, usage: { cacheRead?: number; cacheWrite?: number; cacheWrite1h?: number }, stopReason = "stop") =>
	assistantReply(id, "anthropic-messages", "anthropic", "claude", timestamp, usage, stopReason);

const physicalReply = (id: string, provider: string, model: string, timestamp: number, usage: { cacheRead?: number; cacheWrite?: number; cacheWrite1h?: number }, stopReason = "stop") =>
	assistantReply(id, "openai-completions", provider, model, timestamp, usage, stopReason);

test("a model is virtual exactly when its api is pi-virtual, on any pi version", () => {
	assert.equal(isVirtualModel(chain), true);
	assert.equal(isVirtualModel(claude), false);
	assert.equal(isVirtualModel(bridge), false);
});

test("a physical selection is used as-is, without reading the branch", () => {
	assert.equal(resolveEffectiveModel(claude, [], throwingFind), claude);
	assert.equal(resolveEffectiveModel(claude, [reply("a", 1, { cacheRead: 500 })], throwingFind), claude);
	assert.equal(resolveEffectiveModel(undefined, [reply("a", 1, { cacheRead: 500 })], throwingFind), undefined);
});

const compaction = { type: "compaction", id: "c", parentId: null, timestamp: "" } as SessionEntry;

const lifetime = (model: Model<Api>, entries: Array<SessionEntry>) => cacheState(model, entries).lifetime;

const kimiLifetime = (model: Model<Api>) => cacheState(model, [reply("a", 1, { cacheRead: 500 })]).lifetime;

test("under a virtual selection the latest successful assistant message decides the model", () => {
	const deepseek = { provider: "opencode-go", id: "deepseek-v4.1-flash", api: "openai-completions", promptCache: { short: 300, long: 300 } } as Model<Api>;

	const branch = [
		reply("a", 1000, { cacheRead: 500 }),
		physicalReply("b", "opencode-go", "deepseek-v4.1-flash", 2000, { cacheRead: 500 }),
	];

	const find = findModel([claude, deepseek]);
	const seen: Array<[string, string]> = [];

	const recording = (provider: string, id: string) => {
		seen.push([provider, id]);

		return find(provider, id);
	};

	const resolved = resolveEffectiveModel(chain, branch, recording);

	assert.equal(resolved, deepseek);
	assert.deepEqual(seen, [["opencode-go", "deepseek-v4.1-flash"]]);
	const state = resolved && cacheState(resolved, branch);

	assert.deepEqual(state?.lifetime, { ms: 300_000, source: "declared by the model" });
	assert.equal(state?.expiresAt, 302_000);
});

test("replies that errored, aborted, or never routed do not decide the model", () => {
	const deepseek = { provider: "opencode-go", id: "deepseek-v4.1-flash", api: "openai-completions" } as Model<Api>;
	const find = findModel([claude, deepseek]);

	const failed = [
		physicalReply("a", "opencode-go", "deepseek-v4.1-flash", 1000, { cacheRead: 500 }),
		reply("b", 2000, { cacheRead: 500 }, "error"),
		physicalReply("c", "opencode-go", "deepseek-v4.1-flash", 3000, { cacheRead: 500 }, "aborted"),
	];

	assert.equal(resolveEffectiveModel(chain, failed, find), deepseek);
	assert.equal(resolveEffectiveModel(chain, [reply("a", 1000, { cacheRead: 500 }, "error")], find), chain);

	const unrouted = {
		type: "message",
		id: "a",
		parentId: null,
		timestamp: "",
		message: { role: "assistant", content: [], api: "pi-virtual", provider: "chain", model: "compact", timestamp: 1000, stopReason: "stop", usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } },
	} as SessionEntry;

	assert.equal(resolveEffectiveModel(chain, [unrouted], find), chain);
});

test("with no assistant message yet the virtual selection stands, with no clock and no throw", () => {
	const find = findModel([claude]);

	assert.equal(resolveEffectiveModel(chain, [], find), chain);
	assert.deepEqual(cacheState(chain, []), { lifetime: undefined, cached: false, expiresAt: undefined, replied: false });
	assert.deepEqual(cacheState(resolveEffectiveModel(chain, [], find) ?? chain, []), { lifetime: undefined, cached: false, expiresAt: undefined, replied: false });
});

test("the starting assistant message names the request's physical model", () => {
	const find = findModel([bridge, claude]);

	const started: AgentMessage = {
		role: "assistant",
		content: [],
		api: "claude-bridge",
		provider: "claude-bridge",
		model: "claude-haiku-5-5",
		timestamp: 1000,
		stopReason: "stop",
		usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
	};

	assert.equal(resolveMessageModel(started, find), bridge);
	assert.equal(resolveMessageModel({ role: "user", content: "hi", timestamp: 1000 }, find), undefined);
	assert.equal(resolveMessageModel({ role: "assistant", content: [], api: "pi-virtual", provider: "chain", model: "compact", timestamp: 1000, stopReason: "stop", usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } }, find), undefined);
	assert.equal(resolveMessageModel(started, findModel([claude])), undefined);
});

test("under a virtual selection routed to the bridge the branch resolves the bridge model", () => {
	const branch = [physicalReply("a", "claude-bridge", "claude-haiku-5-5", 1000, { cacheRead: 500 })];
	const resolved = resolveEffectiveModel(chain, branch, findModel([bridge]));

	assert.equal(resolved, bridge);
	assert.equal(resolved?.api, "claude-bridge");
});

test("the cache expires a lifetime after the latest cached request or cache-warming refresh, and resets at compaction", () => {
	const declared = { ...claude, promptCache: { short: 300, long: 300 } } as Model<Api>;
	const warm = { type: "usage", id: "w", parentId: null, timestamp: new Date(200_000).toISOString(), kind: "cache_warm" } as SessionEntry;
	const cached = reply("a", 1000, { cacheRead: 500 });

	assert.deepEqual(cacheState(declared, [cached]), { lifetime: { ms: 300_000, source: "declared by the model" }, cached: true, expiresAt: 301_000, replied: true });
	assert.equal(cacheState(declared, [cached, warm]).expiresAt, 500_000);
	assert.deepEqual(cacheState(declared, [reply("a", 1000, {})]), { lifetime: { ms: 300_000, source: "declared by the model" }, cached: false, expiresAt: undefined, replied: true });
	assert.equal(cacheState(declared, [cached, reply("b", 9000, {}, "error")]).expiresAt, 301_000);
	assert.deepEqual(cacheState(declared, [cached, compaction]), { lifetime: { ms: 300_000, source: "declared by the model" }, cached: false, expiresAt: undefined, replied: false });
});

test("the lifetime is the tier the latest write reported, the model's figure for that tier, or OpenAI's minimum", () => {
	const long = reply("a", 1, { cacheWrite: 500, cacheWrite1h: 500 });

	assert.deepEqual(lifetime(claude, [long]), { ms: 3_600_000, source: "reported by the provider" });
	assert.deepEqual(lifetime(claude, [long, reply("b", 2, { cacheWrite: 40, cacheWrite1h: 0 })]), { ms: 300_000, source: "reported by the provider" });
	assert.deepEqual(lifetime(claude, [long, reply("b", 2, { cacheRead: 500 })]), { ms: 3_600_000, source: "reported by the provider" }, "a turn that only read keeps the tier");
	assert.deepEqual(cacheState(claude, [reply("a", 1, { cacheWrite: 500 })]), { lifetime: undefined, cached: true, expiresAt: undefined, replied: true });
	assert.deepEqual(lifetime(claude, [reply("a", 1, { cacheWrite: 500, cacheWrite1h: 500 }, "error")]), { ms: 3_600_000, source: "reported by the provider" }, "a failed turn still reports the tier it wrote");
	assert.equal(lifetime(claude, [long, compaction]), undefined);
	const declared = { ...claude, promptCache: { short: 60, long: 7200 } } as Model<Api>;
	assert.deepEqual(lifetime(declared, [long]), { ms: 7_200_000, source: "declared by the model" });
	const gpt = { provider: "openai", id: "gpt-6-luna", api: "openai-responses", compat: { supportsExplicitPromptCacheMode: true } } as Model<Api>;
	assert.deepEqual(lifetime(gpt, [reply("a", 1, { cacheRead: 500 })]), { ms: 1_800_000, source: "OpenAI's minimum" });
});

test("opencode-go DeepSeek compacts at 29 minutes with no declared lifetime", () => {
	const deepseek = { provider: "opencode-go", id: "deepseek-v4.1-flash", api: "openai-completions" } as Model<Api>;

	assert.deepEqual(lifetime(deepseek, [reply("a", 1000, { cacheRead: 500 })]), { ms: 1_760_000, source: "measured for this fork" });
});

test("the other measured opencode-go models compact at their minute", () => {
	const cached = [reply("a", 1000, { cacheRead: 500 })];

	assert.deepEqual(lifetime({ provider: "opencode-go", id: "gpt-6-luna", api: "openai-responses" } as Model<Api>, cached), { ms: 1_760_000, source: "measured for this fork" });
	assert.deepEqual(lifetime({ provider: "opencode-go", id: "gpt-5.6-luna", api: "openai-responses" } as Model<Api>, cached), { ms: 1_760_000, source: "measured for this fork" });
	assert.deepEqual(lifetime({ provider: "opencode-go", id: "muse-spark-1.3-contributor", api: "openai-completions" } as Model<Api>, cached), { ms: 1_700_000, source: "measured for this fork" });
});

test("every Codex seat model compacts at 29 minutes", () => {
	const cached = [reply("a", 1000, { cacheRead: 500 })];

	assert.deepEqual(lifetime({ provider: "openai-codex", id: "gpt-6.1-sol", api: "openai-responses" } as Model<Api>, cached), { ms: 1_760_000, source: "measured for this fork" });
	assert.deepEqual(lifetime({ provider: "codex-arivan", id: "gpt-6.1-sol", api: "openai-responses" } as Model<Api>, cached), { ms: 1_760_000, source: "measured for this fork" });
	assert.deepEqual(lifetime({ provider: "codex-bradley", id: "gpt-6.1-sol", api: "openai-responses" } as Model<Api>, cached), { ms: 1_760_000, source: "measured for this fork" });
	assert.deepEqual(lifetime({ provider: "openai-codex", id: "some-future-model", api: "openai-responses" } as Model<Api>, cached), { ms: 1_760_000, source: "measured for this fork" }, "the wildcard covers models the catalog adds later");
});

test("claude-bridge compacts at 58 minutes on the long tier and keeps a reported 5-minute cache", () => {
	const haiku = { provider: "claude-bridge", id: "claude-haiku-5-5", api: "claude-bridge" } as Model<Api>;
	const before = process.env.PI_CACHE_RETENTION;

	try {
		process.env.PI_CACHE_RETENTION = "long";
		assert.deepEqual(lifetime(haiku, [reply("a", 1000, { cacheRead: 500 })]), { ms: 3_500_000, source: "measured for this fork" });
		assert.deepEqual(lifetime(haiku, [reply("a", 1, { cacheWrite: 500, cacheWrite1h: 500 })]), { ms: 3_500_000, source: "measured for this fork" });
		assert.deepEqual(
			lifetime(haiku, [reply("a", 1, { cacheWrite: 40, cacheWrite1h: 0 })]),
			{ ms: 300_000, source: "reported by the provider" },
			"only the long tier is built in, so a reported 5-minute cache keeps its 5 minutes",
		);
	} finally {
		if (before === undefined) {delete process.env.PI_CACHE_RETENTION;}
		else {process.env.PI_CACHE_RETENTION = before;}
	}
});

test("built-in lifetimes leave the 20-second lead, so compaction starts at the rule's minute", () => {
	const cached = [reply("a", 1000, { cacheRead: 500 })];
	const deepseek = { provider: "opencode-go", id: "deepseek-v4.1-flash", api: "openai-completions" } as Model<Api>;
	const spark = { provider: "opencode-go", id: "muse-spark-1.3-contributor", api: "openai-completions" } as Model<Api>;
	const before = process.env.PI_CACHE_RETENTION;

	try {
		process.env.PI_CACHE_RETENTION = "long";
		const bridge = { provider: "claude-bridge", id: "claude-haiku-5-5", api: "claude-bridge" } as Model<Api>;
		const minutes = (model: Model<Api>) => (lifetime(model, cached)?.ms ?? 0) - 20_000;

		assert.equal(minutes(deepseek), 29 * 60_000);
		assert.equal(minutes(spark), 28 * 60_000);
		assert.equal(minutes(bridge), 58 * 60_000);
	} finally {
		if (before === undefined) {delete process.env.PI_CACHE_RETENTION;}
		else {process.env.PI_CACHE_RETENTION = before;}
	}
});

test("a declared promptCache still wins over the built-in time", () => {
	const deepseek = { provider: "opencode-go", id: "deepseek-v4.1-flash", api: "openai-completions", promptCache: { short: 60, long: 7200 } } as Model<Api>;
	const long = reply("a", 1, { cacheWrite: 500, cacheWrite1h: 500 });
	const before = process.env.PI_CACHE_RETENTION;

	try {
		assert.deepEqual(lifetime(deepseek, [long]), { ms: 7_200_000, source: "declared by the model" });
		delete process.env.PI_CACHE_RETENTION;
		assert.deepEqual(lifetime(deepseek, [reply("a", 1000, { cacheRead: 500 })]), { ms: 60_000, source: "declared by the model" });
		process.env.PI_CACHE_RETENTION = "long";
		assert.deepEqual(lifetime(deepseek, [reply("a", 1000, { cacheRead: 500 })]), { ms: 7_200_000, source: "declared by the model" });
	} finally {
		if (before === undefined) {delete process.env.PI_CACHE_RETENTION;}
		else {process.env.PI_CACHE_RETENTION = before;}
	}
});

test("builtinLifetime reports the built-in time per tier, with no declared promptCache", () => {
	const deepseek = { provider: "opencode-go", id: "deepseek-v4.1-flash", api: "openai-completions" } as Model<Api>;

	assert.deepEqual(builtinLifetime(deepseek, "short"), { ms: 1_760_000, source: "measured for this fork" });
	assert.deepEqual(builtinLifetime(deepseek, "long"), { ms: 1_760_000, source: "measured for this fork" });

	const spark = { provider: "opencode-go", id: "muse-spark-1.3-contributor", api: "openai-completions" } as Model<Api>;

	assert.deepEqual(builtinLifetime(spark, "long"), { ms: 1_700_000, source: "measured for this fork" });

	const haiku = { provider: "claude-bridge", id: "claude-haiku-5-5", api: "claude-bridge" } as Model<Api>;

	assert.deepEqual(builtinLifetime(haiku, "long"), { ms: 3_500_000, source: "measured for this fork" });
	assert.equal(builtinLifetime(haiku, "short"), undefined);

	const grok = { provider: "opencode-go", id: "grok-4.7", api: "openai-responses" } as Model<Api>;

	assert.equal(builtinLifetime(grok, "short"), undefined);
	assert.equal(builtinLifetime(grok, "long"), undefined);
});

test("a model in none of the rules behaves as today", () => {
	const other = { provider: "opencode-go", id: "grok-4.7", api: "openai-responses" } as Model<Api>;

	assert.equal(lifetime(other, [reply("a", 1, { cacheRead: 500 })]), undefined);
	assert.deepEqual(lifetime(other, [reply("a", 1, { cacheWrite: 500, cacheWrite1h: 500 })]), { ms: 3_600_000, source: "reported by the provider" });
});

test("under a Chain the built-in time comes from the resolved physical model", () => {
	const deepseek = { provider: "opencode-go", id: "deepseek-v4.1-flash", api: "openai-completions" } as Model<Api>;
	const branch = [physicalReply("b", "opencode-go", "deepseek-v4.1-flash", 2000, { cacheRead: 500 })];
	const resolved = resolveEffectiveModel(chain, branch, findModel([claude, deepseek]));

	assert.equal(resolved, deepseek);
	assert.deepEqual(resolved && lifetime(resolved, branch), { ms: 1_760_000, source: "measured for this fork" });
});

test("Kimi K3 on Moonshot's API caches for 5 minutes, or 1 hour when Pi asks for the longer cache", () => {
	const kimi = { provider: "moonshotai", id: "kimi-k3", api: "openai-completions", baseUrl: "https://api.moonshot.ai/v1" } as Model<Api>;
	const before = process.env.PI_CACHE_RETENTION;

	try {
		delete process.env.PI_CACHE_RETENTION;
		assert.deepEqual(kimiLifetime(kimi), { ms: 300_000, source: "Kimi's default" });
		process.env.PI_CACHE_RETENTION = "long";
		assert.deepEqual(kimiLifetime(kimi), { ms: 3_600_000, source: "Kimi's 1-hour option" });
		assert.deepEqual(kimiLifetime({ ...kimi, compat: { supportsLongCacheRetention: false } }), { ms: 300_000, source: "Kimi's default" });
		assert.equal(kimiLifetime({ ...kimi, id: "kimi-k2.6" }), undefined);
		assert.equal(kimiLifetime({ ...kimi, provider: "opencode-go", baseUrl: "https://opencode.ai/zen/go/v1" }), undefined);
	} finally {
		if (before === undefined) {delete process.env.PI_CACHE_RETENTION;}
		else {process.env.PI_CACHE_RETENTION = before;}
	}
});
