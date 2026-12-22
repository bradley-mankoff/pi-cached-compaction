import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after, before } from "node:test";
import { isDeepStrictEqual } from "node:util";
import { normalizeContext } from "@earendil-works/pi-ai";
import type { Api, Context, Model, Provider, SimpleStreamOptions } from "@earendil-works/pi-ai";
import { builtinModels, getBuiltinModels, getBuiltinProviders } from "@earendil-works/pi-ai/providers/all";
// oxlint-disable-next-line import/no-namespace -- Pi 1.7 exports no googleAiUltraProvider, so a named import would stop this test file loading there.
import * as piAiProvidersAll from "@earendil-works/pi-ai/providers/all";
import type {
	BeforeProviderRequestEvent,
	BeforeProviderRequestEventResult,
	ExtensionAPI,
	ExtensionContext,
	EntryRenderer,
	ExtensionHandler,
	RegisteredCommand,
	SessionEntry,
	SessionStartEvent,
} from "@earendil-works/pi-coding-agent";
import { isPlainObject, payloadApi } from "../cached-request.ts";
import type { Payload, PayloadApi, PayloadValue } from "../cached-request.ts";
import cachedCompaction from "../index.ts";

// This file tests each session's own choice, so a PI_CACHE_RETENTION from the shell must not win,
// and an empty agent folder keeps a developer's settings (such as cacheRetention "short") from
// turning the long-session tests into short ones that pass without a rewrite.
const shellRetention = process.env.PI_CACHE_RETENTION;
const agentDir = mkdtempSync(join(tmpdir(), "pcc-catalog-"));
const shellAgentDir = process.env.PI_CODING_AGENT_DIR;

before(() => {
	delete process.env.PI_CACHE_RETENTION;
	process.env.PI_CODING_AGENT_DIR = agentDir;
});

after(() => {
	if (shellRetention === undefined) {delete process.env.PI_CACHE_RETENTION;}
	else {process.env.PI_CACHE_RETENTION = shellRetention;}

	if (shellAgentDir === undefined) {delete process.env.PI_CODING_AGENT_DIR;}
	else {process.env.PI_CODING_AGENT_DIR = shellAgentDir;}

	rmSync(agentDir, { recursive: true, force: true });
});

// pi-ai's whole shipped chat catalog, not a hand-built list: three review rounds each found a
// provider a hand-built catalog lacked, so every model pi-ai ships is a case here. Every API's
// own payload is captured the same way, at the provider's onPayload hook just before the request
// would be sent (see piPayload below), so no API is stood in for by a hand-built payload.
const catalog = getBuiltinProviders().flatMap((provider) => getBuiltinModels(provider)) as Array<Model<Api>>;

// The provider implementations build payloads without auth. `builtinModels()` registers every
// built-in provider but google-ai-ultra, whose models are still in the catalog above, so where
// that provider exists it is registered here. Pi 1.7 exports no google-ai-ultra provider and
// ships no models for it, so the read below finds none there and the registration is skipped.
const googleAiUltraProvider = (piAiProvidersAll as { googleAiUltraProvider?: (options: { clientId: string; clientSecret: string }) => Provider }).googleAiUltraProvider;
const piModels = builtinModels();

if (googleAiUltraProvider) {piModels.setProvider(googleAiUltraProvider({ clientId: "test", clientSecret: "test" }));}

// The Codex API reads its account id from the token, so a test token carries one.
const CODEX_TOKEN = ["e30", Buffer.from(JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: "account" } })).toString("base64url"), "sig"].join(".");

// Azure needs an endpoint before it builds a payload; none of these sends a request.
const CAPTURE_ENV = { AZURE_OPENAI_BASE_URL: "https://example.openai.azure.com" };

const CAPTURE_CONTEXT = {
	messages: [
		{ role: "system", content: "You are Pi.", timestamp: 0 },
		{ role: "user", content: "hi", timestamp: 0 },
	],
} as Context;

// No system prompt and no system message: Anthropic Messages then writes no top-level system
// array, so its payload has the same shape as Chat Completions and payloadApi cannot tell them
// apart from the shape alone.
const NO_SYSTEM_CONTEXT = { messages: [{ role: "user", content: "hi", timestamp: 0 }] } as Context;

// The payload Pi itself builds for one model, captured at the provider's onPayload hook, which
// runs just before the request is sent: the same hook pi uses to hand the add-on its payload.
// A short session passes no cacheRetention, as a real session does not: each API then resolves
// its own default (Chat Completions "short", pi-messages unset), and the add-on must leave that
// exactly as built.
async function piPayload(model: Model<Api>, cacheRetention: "long" | undefined, context: Context = CAPTURE_CONTEXT): Promise<Payload> {
	const provider = piModels.getProvider(model.provider);

	assert.ok(provider, `${model.provider} is a built-in provider`);

	let captured: Payload | undefined;

	const options: SimpleStreamOptions = {
		apiKey: model.api === "openai-codex-responses" ? CODEX_TOKEN : "sk-test",
		// google-interactions reads its OAuth token from the header, and builds the payload after it.
		headers: model.api === "google-interactions" ? { authorization: "Bearer test" } : undefined,
		cacheRetention,
		sessionId: "session",
		env: CAPTURE_ENV,
		onPayload: (payload) => {
			if (isPlainObject(payload)) {captured = payload;}

			throw new Error("captured");
		},
	};

	await provider.streamSimple(model, normalizeContext(context), options).result();
	assert.ok(captured, `${model.provider}/${model.id} builds a payload`);

	return captured;
}

interface SessionHarness {
	start: () => Promise<void>;
	use: (model: Model<Api>) => void;
	request: (payload: Payload) => Promise<Payload>;
}

// One pi session, as the extension sees it: the events it subscribes to, a context with the
// fields its handlers touch, and the calls a scenario drives. The model can change between
// requests, so one session covers the whole catalog.
function openSession(hasUI: boolean): SessionHarness {
	type Handler = ExtensionHandler<SessionStartEvent> | ExtensionHandler<BeforeProviderRequestEvent, BeforeProviderRequestEventResult>;

	const handlers = new Map<string, Handler>();

	const ctx = {
		cwd: "/tmp/project",
		hasUI,
		isProjectTrusted: (): boolean => false,
		model: catalog[0],
		sessionManager: {
			getBranch: (): Array<SessionEntry> => [],
			getSessionId: (): string => "session",
			getSessionFile: (): string | undefined => undefined,
		} as ExtensionContext["sessionManager"],
		modelRegistry: {
			find: (provider: string, modelId: string): Model<Api> | undefined => catalog.find((entry) => entry.provider === provider && entry.id === modelId),
			getAll: (): Array<Model<Api>> => catalog,
			isUsingOAuth: (_model: Model<Api>): boolean => false,
		},
	} as ExtensionContext;

	if (hasUI) {
		Object.defineProperty(ctx, "ui", {
			value: {
				setStatus: (): void => {},
				notify: (): void => {},
				theme: { fg: (_tone: string, text: string): string => text },
			},
		});
	}

	const pi = {
		on: (event: string, handler: Handler): (() => void) => {
			handlers.set(event, handler);

			return () => {};
		},
		getThinkingLevel: (): "off" => "off",
		registerEntryRenderer: <T>(_customType: string, _renderer: EntryRenderer<T>): void => {},
		registerCommand: (_name: string, _options: Omit<RegisteredCommand, "name" | "sourceInfo">): void => {},
		appendEntry: <T>(_customType: string, _data?: T): void => {},
	} as ExtensionAPI;

	cachedCompaction(pi);

	return {
		start: async (): Promise<void> => {
			const handler = handlers.get("session_start") as ExtensionHandler<SessionStartEvent>;

			await handler({ type: "session_start", reason: "startup" }, ctx);
		},
		use: (next: Model<Api>): void => {
			ctx.model = next;
		},
		request: async (payload: Payload): Promise<Payload> => {
			const handler = handlers.get("before_provider_request") as ExtensionHandler<BeforeProviderRequestEvent, BeforeProviderRequestEventResult>;
			const result = await handler({ type: "before_provider_request", payload }, ctx);

			// Pi keeps the payload when a handler returns undefined.
			return isPlainObject(result) ? result : payload;
		},
	};
}

// The cache fields the add-on can add or change, by path, with their exact value. A field Pi's
// long payload does not have at that path and value is one the add-on must not send.
const CACHE_FIELDS = new Set(["cache_control", "cachePoint", "prompt_cache_breakpoint", "prompt_cache_retention", "prompt_cache_options", "prompt_cache_key", "promptCacheKey", "cacheRetention"]);

function cacheFields(value: PayloadValue, path = "", found = new Set<string>()): Set<string> {
	if (Array.isArray(value)) {
		value.forEach((item, index) => cacheFields(item, `${path}[${index}]`, found));

		return found;
	}

	if (!isPlainObject(value)) {return found;}

	for (const [key, field] of Object.entries(value)) {
		const at = path === "" ? key : `${path}.${key}`;

		if (CACHE_FIELDS.has(key) && field !== undefined) {found.add(`${at}=${JSON.stringify(field)}`);}

		cacheFields(field, at, found);
	}

	return found;
}

function explicitPromptCache(model: Model<Api>): boolean {
	const compat = model.compat as { supportsExplicitPromptCacheMode?: boolean } | undefined;

	return model.api === "openai-responses" && compat?.supportsExplicitPromptCacheMode === true;
}

function kimiOnMoonshot(model: Model<Api>): boolean {
	return model.api === "openai-completions" && /^https:\/\/api\.moonshot\.(ai|cn)\//.test(model.baseUrl) && model.id.startsWith("kimi-k3");
}

// The add-on has two features of its own beyond Pi's lifetime fields, both documented in the
// README: a 12-hour shared system prompt on OpenAI Responses models that take an explicit
// prompt-cache mode, and Kimi K3's 1-hour option on Moonshot.
function ownFeature(field: string, model: Model<Api>): boolean {
	const at = field.indexOf("=");
	const key = field.slice(0, at);
	const value = field.slice(at + 1);

	if (explicitPromptCache(model)) {
		if (key.endsWith("prompt_cache_breakpoint") && value === '{"mode":"explicit","ttl":"12h"}') {return true;}

		if (key === "prompt_cache_key" && /^"pi-[0-9a-f]{40}"$/.test(value)) {return true;}
	}

	return kimiOnMoonshot(model) && key === "prompt_cache_options" && value === '{"mode":"implicit","ttl":"1h"}';
}

// Fields Pi's long payload carries that one of the add-on's own features deliberately replaces:
// the shared-prompt key replaces Pi's session key on models that take the explicit cache mode.
function ownFeatureReplaces(field: string, model: Model<Api>): boolean {
	return explicitPromptCache(model) && field.startsWith("prompt_cache_key=");
}

// A copy of the add-on's table of which APIs write each payload shape (cached-request.ts), kept
// here because the short list is computed from it. It is a copy, not independent evidence: the
// pinned short list beside this test is what catches a wrong entry, because an entry wrong here
// and in the add-on would move models on or off the short list and the pin would then fail.
const BUILDING_APIS: Record<PayloadApi, ReadonlyArray<string>> = {
	"anthropic-messages": ["anthropic-messages"],
	"openai-responses": ["openai-responses", "azure-openai-responses", "openai-codex-responses", "google-interactions"],
	"openai-completions": ["openai-completions", "mistral-conversations", "anthropic-messages"],
	"bedrock-converse-stream": ["bedrock-converse-stream"],
	"pi-messages": ["pi-messages"],
};

function buildsPayload(model: Model<Api>, body: PayloadApi): boolean {
	return BUILDING_APIS[body].includes(model.api);
}

// Every catalog entry that could have built this payload: it has the payload's model id and its
// API writes the payload's shape.
function candidatesFor(model: Model<Api>, body: PayloadApi): Array<Model<Api>> {
	return catalog.filter((entry) => entry.id === model.id && buildsPayload(entry, body));
}

// Pi's own rule for the longer cache, from the catalog entry alone (pi-ai's compat field, then
// the API, then Chat Completions' host detection).
function modelSupportsLongCache(model: Model<Api>): boolean {
	const declared = (model.compat as { supportsLongCacheRetention?: boolean } | undefined)?.supportsLongCacheRetention;

	if (declared !== undefined) {return declared;}

	if (model.api === "openai-completions") {
		const url = model.baseUrl ?? "";

		return !(
			model.provider === "together" || url.includes("api.together.ai") || url.includes("api.together.xyz") ||
			model.provider === "cloudflare-workers-ai" || url.includes("api.cloudflare.com") ||
			model.provider === "cloudflare-ai-gateway" || url.includes("gateway.ai.cloudflare.com") ||
			model.provider === "nvidia" || url.includes("integrate.api.nvidia.com") ||
			model.provider === "ant-ling" || url.includes("api.ant-ling.com")
		);
	}

	return ["anthropic-messages", "openai-responses", "bedrock-converse-stream", "pi-messages"].includes(model.api);
}

// The facts the rewrite reads from a model, each named so a short list entry can say which one its
// entries disagree on. ChatGPT sign-in is false here: the harness passes an API key and no OAuth.
const CACHE_FACTS: ReadonlyArray<[string, (model: Model<Api>) => string]> = [
	["the API", (model) => model.api],
	["the longer cache", (model) => String(modelSupportsLongCache(model))],
	["the session key", (model) => ((model.compat as { promptCacheKeyMode?: string } | undefined)?.promptCacheKeyMode === "disabled" ? "none" : "session")],
	["OpenAI's explicit cache mode", (model) => String(explicitPromptCache(model))],
	["Kimi's 1-hour option", (model) => String(kimiOnMoonshot(model))],
];

// Why a long session keeps Pi's 5-minute payload: the shape names no API, or under a Chain no
// entry builds it or the entries that do are not interchangeable. A directly selected model is the
// request's model, so only its own API decides. The README states these reasons in plain words.
function keepsShortReason(model: Model<Api>, body: PayloadApi | undefined, selection: "direct" | "chain"): string | undefined {
	if (body === undefined) {return "the payload's shape names no API";}

	if (selection === "direct") {return undefined;}

	const candidates = candidatesFor(model, body);

	if (candidates.length === 0) {return "no catalog entry builds this shape";}

	const apis = [...new Set(candidates.map((entry) => entry.api))];

	if (apis.length > 1) {return `its id is served on ${apis.join(" and ")}, which write different cache fields`;}

	const disagreeing: Array<string> = [];

	for (const [name, fact] of CACHE_FACTS) {
		if (new Set(candidates.map((entry) => fact(entry))).size > 1) {disagreeing.push(name);}
	}

	return disagreeing.length > 0 ? `its entries disagree on ${disagreeing.join(", ")}` : undefined;
}

interface CatalogPass {
	key: string;
	name: string;
	selection: "direct" | "chain";
	context: Context;
}

const chain = { provider: "chain", id: "compact", api: "pi-virtual" } as Model<Api>;

const PASSES: Array<CatalogPass> = [
	{ key: "direct-system", name: "direct selection, with a system prompt", selection: "direct", context: CAPTURE_CONTEXT },
	{ key: "direct-no-system", name: "direct selection, no system prompt", selection: "direct", context: NO_SYSTEM_CONTEXT },
	{ key: "chain-system", name: "Chain selection, with a system prompt", selection: "chain", context: CAPTURE_CONTEXT },
	{ key: "chain-no-system", name: "Chain selection, no system prompt", selection: "chain", context: NO_SYSTEM_CONTEXT },
];

function describeDifference(sent: Payload, base: Payload): string {
	const sentFields = cacheFields(sent);
	const baseFields = cacheFields(base);
	const missing = [...baseFields].filter((field) => !sentFields.has(field));
	const unexpected = [...sentFields].filter((field) => !baseFields.has(field));

	return `missing ${missing.join(", ") || "none"}; unexpected ${unexpected.join(", ") || "none"}`;
}

// The short list is pinned so a change to the rule, or to the copied BUILDING_APIS table above,
// fails a test someone must accept: an entry wrong in both tables would otherwise move models on
// or off the list with no failure. Re-pin after an intended change with
// UPDATE_CATALOG_SHORT_LIST=1 node --experimental-strip-types --test tests/cache-lifetime-catalog.test.ts
// Re-pinned for pi 1.11.0, verified against its builtin catalog (1,752 entries): the direct
// passes gained google/gemini-helium and opencode/gemini-helium, both google-generative-ai
// entries in 1.11.0 whose Pi payload shape names no API, so they keep the short payload when
// directly selected as well as under a Chain. The Chain passes also gained entries 1.11.0 adds
// (for example azure/gpt-6-luna-healthcare) and lost ids it no longer serves (for example
// azure/gpt-5) or serves only in a form whose entries now agree. The long- and short-session
// payload tests in this file pass unchanged at 1.11.0, so no new entry needed a runtime change.
const SHORT_LIST_FILE = new URL("./cache-lifetime-catalog.short-list.json", import.meta.url);

async function shortList(pass: CatalogPass): Promise<Array<string>> {
	const ids: Array<string> = [];

	for (const model of catalog) {
		const body = payloadApi(await piPayload(model, undefined, pass.context));

		if (keepsShortReason(model, body, pass.selection) !== undefined) {ids.push(`${model.provider}/${model.id}`);}
	}

	return ids.sort();
}

test("the models that keep Pi's short payload are exactly the pinned short list, in every pass", async () => {
	const computed: Record<string, Array<string>> = {};

	for (const pass of PASSES) {computed[pass.key] = await shortList(pass);}

	if (process.env.UPDATE_CATALOG_SHORT_LIST === "1") {
		writeFileSync(SHORT_LIST_FILE, `${JSON.stringify(computed, undefined, "\t")}\n`);

		return;
	}

	const pinned = JSON.parse(readFileSync(SHORT_LIST_FILE, "utf8")) as Record<string, Array<string>>;

	for (const pass of PASSES) {
		const expected = pinned[pass.key];

		assert.ok(expected, `${pass.key} is pinned in ${SHORT_LIST_FILE.pathname}`);

		const added = computed[pass.key].filter((id) => !expected.includes(id));
		const removed = expected.filter((id) => !computed[pass.key].includes(id));

		assert.ok(added.length === 0 && removed.length === 0, `${pass.name}: now short ${added.join(", ") || "none"}; no longer short ${removed.join(", ") || "none"}`);
	}
});

async function longProblems(pass: CatalogPass): Promise<Array<string>> {
	const session = openSession(true);

	await session.start();

	const problems: Array<string> = [];

	for (const model of catalog) {
		const base = await piPayload(model, undefined, pass.context);
		const long = await piPayload(model, "long", pass.context);
		const body = payloadApi(base);

		session.use(pass.selection === "chain" ? chain : model);

		const sent = await session.request(base);
		const reason = keepsShortReason(model, body, pass.selection);

		if (reason !== undefined) {
			if (!isDeepStrictEqual(sent, base)) {problems.push(`${model.provider}/${model.id} (${model.api}, ${reason}): sent ${describeDifference(sent, base)}`);}

			continue;
		}

		const sentFields = cacheFields(sent);
		const asBuilt = cacheFields(base);
		const expected = new Set([...cacheFields(long)].filter((field) => !ownFeatureReplaces(field, model)));
		const missing = [...expected].filter((field) => !sentFields.has(field));
		const unexpected = [...sentFields].filter((field) => !expected.has(field) && !asBuilt.has(field) && !ownFeature(field, model));

		if (missing.length > 0 || unexpected.length > 0) {
			problems.push(`${model.provider}/${model.id} (${model.api}): missing ${missing.join(", ") || "none"}; unexpected ${unexpected.join(", ") || "none"}`);
		}
	}

	return problems;
}

for (const pass of PASSES) {
	test(`a long session sends Pi's long cache fields for every catalog model: ${pass.name}`, async () => {
		const problems = await longProblems(pass);

		assert.equal(problems.length, 0, `the add-on's cache fields differ from Pi's long ones:\n${problems.join("\n")}`);
	});
}

test("a short session sends exactly Pi's request for every catalog model, in every pass", async () => {
	const session = openSession(false);

	await session.start();

	for (const pass of PASSES) {
		for (const model of catalog) {
			const base = await piPayload(model, undefined, pass.context);

			session.use(pass.selection === "chain" ? chain : model);
			assert.deepEqual(await session.request(base), base, `${model.provider}/${model.id} (${model.api}): ${pass.name}`);
		}
	}
});

test("an Azure Responses request keeps Pi's payload when its model id also exists on OpenAI", async () => {
	const azure = catalog.find((model) => model.api === "azure-openai-responses" && catalog.some((other) => other.provider === "openai" && other.api === "openai-responses" && other.id === model.id));

	assert.ok(azure, "the catalog has an Azure model whose id OpenAI also serves");

	const session = openSession(true);

	await session.start();
	session.use(azure);

	const payload = await piPayload(azure, undefined);

	assert.deepEqual(await session.request(payload), payload, "Azure builds the Responses shape but takes no Responses cache fields");
});

test("a Mistral request keeps Pi's payload when its model id also exists on a Chat Completions model", async () => {
	const mistral = catalog.find((model) => model.api === "mistral-conversations" && catalog.some((other) => other.api === "openai-completions" && other.id === model.id));

	assert.ok(mistral, "the catalog has a Mistral model whose id a Chat Completions model also serves");

	const session = openSession(true);

	await session.start();
	session.use(mistral);

	const payload = await piPayload(mistral, undefined);

	assert.deepEqual(await session.request(payload), payload, "Mistral builds the messages shape but takes no Chat Completions cache fields");
});

test("under a Chain a request whose model id also exists on Azure keeps Pi's payload", async () => {
	const openai = catalog.find((model) => model.provider === "openai" && model.api === "openai-responses" && catalog.some((other) => other.api === "azure-openai-responses" && other.id === model.id));

	assert.ok(openai, "the catalog has an OpenAI Responses model whose id Azure also serves");

	const session = openSession(true);

	await session.start();
	session.use(chain);

	const payload = await piPayload(openai, undefined);

	assert.deepEqual(await session.request(payload), payload, "the request could go to Azure, which takes no Responses cache fields");
});
