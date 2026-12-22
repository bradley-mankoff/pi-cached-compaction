import assert from "node:assert/strict";
import test from "node:test";
import type { Api, Model } from "@earendil-works/pi-ai";
import { getBuiltinModels, getBuiltinProviders } from "@earendil-works/pi-ai/providers/all";
import type {
	AgentSettledEvent,
	BeforeProviderRequestEvent,
	BeforeProviderRequestEventResult,
	ContextWithSystemEvent,
	EntryRenderer,
	ExtensionAPI,
	ExtensionContext,
	ExtensionHandler,
	RegisteredCommand,
	SessionEntry,
	SessionStartEvent,
} from "@earendil-works/pi-coding-agent";
import { COUNTDOWN_STATUS_KEY } from "../footer-countdown.ts";
import { isPlainObject } from "../cached-request.ts";
import type { Payload } from "../cached-request.ts";
import cachedCompaction from "../index.ts";

type Handler =
	| ExtensionHandler<SessionStartEvent>
	| ExtensionHandler<BeforeProviderRequestEvent, BeforeProviderRequestEventResult>
	| ExtensionHandler<AgentSettledEvent>
	| ExtensionHandler<ContextWithSystemEvent>;

interface SessionHarness {
	start: () => Promise<void>;
	request: (payload: Payload, transcript?: ContextWithSystemEvent["messages"]) => Promise<Payload>;
	settle: () => Promise<void>;
	statuses: Array<string>;
}

interface SessionSetup {
	branch?: Array<SessionEntry>;
	catalog?: Array<Model<Api>>;
}

const anthropic = {
	api: "anthropic-messages",
	baseUrl: "https://api.anthropic.com",
	contextWindow: 200_000,
	cost: { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 },
	id: "claude-sonnet-5",
	input: ["text"],
	maxTokens: 8192,
	name: "Claude Sonnet 5",
	promptCache: { short: 300, long: 3600 },
	provider: "anthropic",
	reasoning: true,
} as Model<Api>;

// One pi session, as the extension sees it: the events it subscribes to, a context with the
// fields its handlers touch, and the two calls a scenario drives. Each call builds a fresh
// extension instance, as a new pi session does, while the process (and its environment) is shared.
function openSession(hasUI: boolean, model: Model<Api> = anthropic, oauth = false, setup: SessionSetup = {}): SessionHarness {
	const handlers = new Map<string, Handler>();
	const branch = setup.branch ?? [];
	const catalog = setup.catalog ?? [model];
	const statuses: Array<string> = [];

	const ctx = {
		cwd: "/tmp/project",
		hasUI,
		isProjectTrusted: (): boolean => false,
		model,
		sessionManager: {
			getBranch: (): Array<SessionEntry> => branch,
			getSessionId: (): string => "session",
			getSessionFile: (): string | undefined => undefined,
		} as ExtensionContext["sessionManager"],
		modelRegistry: {
			find: (provider: string, modelId: string): Model<Api> | undefined => catalog.find((entry) => entry.provider === provider && entry.id === modelId),
			getAll: (): Array<Model<Api>> => catalog,
			isUsingOAuth: (_model: Model<Api>): boolean => oauth,
		},
	} as ExtensionContext;

	if (hasUI) {
		Object.defineProperty(ctx, "ui", {
			value: {
				setStatus: (key: string, text: string | undefined): void => {
					if (key === COUNTDOWN_STATUS_KEY && text !== undefined) {statuses.push(text);}
				},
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
		statuses,
		start: async (): Promise<void> => {
			const handler = handlers.get("session_start") as ExtensionHandler<SessionStartEvent>;

			await handler({ type: "session_start", reason: "startup" }, ctx);
		},
		request: async (payload: Payload, transcript?: ContextWithSystemEvent["messages"]): Promise<Payload> => {
			if (transcript !== undefined) {
				const contextHandler = handlers.get("context_with_system") as ExtensionHandler<ContextWithSystemEvent>;

				await contextHandler({ type: "context_with_system", messages: transcript }, ctx);
			}

			const handler = handlers.get("before_provider_request") as ExtensionHandler<BeforeProviderRequestEvent, BeforeProviderRequestEventResult>;
			const result = await handler({ type: "before_provider_request", payload }, ctx);

			// Pi keeps the payload when a handler returns undefined.
			return isPlainObject(result) ? result : payload;
		},
		settle: async (): Promise<void> => {
			const handler = handlers.get("agent_settled") as ExtensionHandler<AgentSettledEvent>;

			await handler({ type: "agent_settled", aborted: false }, ctx);
		},
	};
}

// Stands in for Pi's request builder at the system edge: Pi reads PI_CACHE_RETENTION when it
// builds cache_control markers, so this fixture does too. The expected payloads below spell out
// the ttl each session should send instead of deriving it from the extension's code.
function cacheControl() {
	return process.env.PI_CACHE_RETENTION === "long" ? { type: "ephemeral" as const, ttl: "1h" as const } : { type: "ephemeral" as const };
}

function anthropicPayload() {
	return {
		model: "claude-sonnet-5",
		max_tokens: 1024,
		system: [{ type: "text", text: "system", cache_control: cacheControl() }],
		messages: [{ role: "user", content: [{ type: "text", text: "hello", cache_control: cacheControl() }] }],
	};
}

function marker(ttl?: "1h") {
	return ttl === undefined ? { type: "ephemeral" as const } : { type: "ephemeral" as const, ttl };
}

function expectedAnthropicPayload(ttl?: "1h") {
	const cacheControl = marker(ttl);

	return {
		model: "claude-sonnet-5",
		max_tokens: 1024,
		system: [{ type: "text", text: "system", cache_control: cacheControl }],
		messages: [{ role: "user", content: [{ type: "text", text: "hello", cache_control: cacheControl }] }],
	};
}

async function withEnvironment<T>(retention: string | undefined, run: () => Promise<T>): Promise<T> {
	const before = process.env.PI_CACHE_RETENTION;

	if (retention === undefined) {delete process.env.PI_CACHE_RETENTION;}
	else {process.env.PI_CACHE_RETENTION = retention;}

	try {
		return await run();
	} finally {
		if (before === undefined) {delete process.env.PI_CACHE_RETENTION;}
		else {process.env.PI_CACHE_RETENTION = before;}
	}
}

test("an interactive session started before a headless one sends its own cache lifetime, and the headless one the short lifetime", async () => {
	await withEnvironment(undefined, async () => {
		const interactive = openSession(true);
		const headless = openSession(false);

		await interactive.start();
		await headless.start();

		assert.deepEqual(await interactive.request(anthropicPayload()), expectedAnthropicPayload("1h"), "the session with a screen sends the 1-hour lifetime");
		assert.deepEqual(await headless.request(anthropicPayload()), expectedAnthropicPayload(), "the session with no screen sends the 5-minute lifetime");
	});
});

test("a headless session started before an interactive one keeps its own short lifetime", async () => {
	await withEnvironment(undefined, async () => {
		const interactive = openSession(true);
		const headless = openSession(false);

		await headless.start();
		await interactive.start();

		assert.deepEqual(await headless.request(anthropicPayload()), expectedAnthropicPayload(), "the session with no screen sends the 5-minute lifetime");
		assert.deepEqual(await interactive.request(anthropicPayload()), expectedAnthropicPayload("1h"), "the session with a screen sends the 1-hour lifetime");
	});
});

test("a headless session started after an interactive one sends the short lifetime, and neither session writes PI_CACHE_RETENTION", async () => {
	await withEnvironment(undefined, async () => {
		const interactive = openSession(true);

		await interactive.start();
		await interactive.request(anthropicPayload());
		assert.equal(process.env.PI_CACHE_RETENTION, undefined, "the interactive session leaves the process environment alone");

		const headless = openSession(false);

		await headless.start();
		assert.deepEqual(await headless.request(anthropicPayload()), expectedAnthropicPayload(), "the headless session is not handed the interactive session's 1-hour lifetime");
		assert.equal(process.env.PI_CACHE_RETENTION, undefined);
	});
});

test("a PI_CACHE_RETENTION you set yourself wins for every session and is never changed", async () => {
	await withEnvironment("short", async () => {
		const interactive = openSession(true);

		await interactive.start();
		assert.deepEqual(await interactive.request(anthropicPayload()), expectedAnthropicPayload(), "your short choice beats the screen");
		assert.equal(process.env.PI_CACHE_RETENTION, "short");
	});

	await withEnvironment("long", async () => {
		const headless = openSession(false);

		await headless.start();
		assert.deepEqual(await headless.request(anthropicPayload()), expectedAnthropicPayload("1h"), "your long choice beats the missing screen");
		assert.equal(process.env.PI_CACHE_RETENTION, "long");
	});
});

test("/new in an interactive session keeps the long lifetime", async () => {
	await withEnvironment(undefined, async () => {
		const session = openSession(true);

		await session.start();
		assert.deepEqual(await session.request(anthropicPayload()), expectedAnthropicPayload("1h"));

		// /new reloads and rebinds extensions for the new session (pi's extensions.md), so the next
		// session starts on a fresh extension instance in the same process.
		const next = openSession(true);

		await next.start();
		assert.deepEqual(await next.request(anthropicPayload()), expectedAnthropicPayload("1h"));
	});
});

const gpt = {
	api: "openai-responses",
	baseUrl: "https://api.openai.com/v1",
	compat: { supportsExplicitPromptCacheMode: true },
	contextWindow: 400_000,
	cost: { input: 1.25, output: 10, cacheRead: 0.125, cacheWrite: 1.25 },
	id: "gpt-5.6",
	input: ["text"],
	maxTokens: 128_000,
	name: "GPT-5.6",
	promptCache: { short: 1800, long: 1800 },
	provider: "openai",
	reasoning: true,
} as Model<Api>;

const gptTurn = { role: "user", content: [{ type: "input_text", text: "fix the bug" }] };

function gptPayload() {
	return { model: "gpt-5.6", prompt_cache_key: "session-1", input: [{ role: "developer", content: "You are Pi." }, gptTurn] };
}

test("the GPT-5.6+ shared prompt follows the session's lifetime", async () => {
	await withEnvironment(undefined, async () => {
		const interactive = openSession(true, gpt);
		const headless = openSession(false, gpt);

		await interactive.start();
		await headless.start();

		const shared = await interactive.request(gptPayload());
		const input = shared.input;

		assert.match(String(shared.prompt_cache_key), /^pi-[0-9a-f]{40}$/, "the shared prompt is keyed by the project, not the session");
		assert.deepEqual(shared.prompt_cache_options, { ttl: "30m" }, "the conversation keeps OpenAI's explicit 30-minute cache");
		assert.ok(Array.isArray(input));
		assert.deepEqual(input[0], { role: "developer", content: [{ type: "input_text", text: "You are Pi.", prompt_cache_breakpoint: { mode: "explicit", ttl: "12h" } }] });
		assert.deepEqual(await headless.request(gptPayload()), gptPayload(), "the headless session adds no 12-hour shared prompt");
	});
});

const gptRetention = { ...gpt, compat: undefined, id: "gpt-5.5", name: "GPT-5.5" } as Model<Api>;

function gptRetentionPayload() {
	return { model: "gpt-5.5", prompt_cache_key: "session-1", input: [gptTurn] };
}

test("an OpenAI Responses model without explicit cache mode sends 24-hour retention in a long session", async () => {
	await withEnvironment(undefined, async () => {
		const interactive = openSession(true, gptRetention);
		const headless = openSession(false, gptRetention);

		await interactive.start();
		await headless.start();

		assert.deepEqual(await interactive.request(gptRetentionPayload()), { ...gptRetentionPayload(), prompt_cache_retention: "24h" });
		assert.deepEqual(await headless.request(gptRetentionPayload()), gptRetentionPayload());
	});
});

test("an OpenAI Responses model signed in with ChatGPT gets no Responses cache fields and no shared prompt", async () => {
	await withEnvironment(undefined, async () => {
		const cases: Array<[Model<Api>, Payload]> = [
			[gpt, gptPayload()],
			[gptRetention, gptRetentionPayload()],
		];

		for (const [model, payload] of cases) {
			const session = openSession(true, model, true);

			await session.start();
			assert.deepEqual(await session.request(payload), payload, `${model.id} keeps Pi's request as built, because that API rejects those fields`);
		}
	});
});

const completions = {
	api: "openai-completions",
	baseUrl: "https://openrouter.ai/api/v1",
	compat: { cacheControlFormat: "anthropic" },
	contextWindow: 200_000,
	cost: { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 },
	id: "claude-sonnet-5",
	input: ["text"],
	maxTokens: 8192,
	name: "Claude Sonnet 5 on OpenRouter",
	promptCache: { short: 300, long: 3600 },
	provider: "openrouter",
	reasoning: true,
} as Model<Api>;

function completionsPayload() {
	return {
		model: "claude-sonnet-5",
		messages: [{ role: "user", content: [{ type: "text", text: "hello", cache_control: cacheControl() }] }],
	};
}

test("a Chat Completions model sends 24-hour retention, the session key and the 1-hour markers in a long session", async () => {
	await withEnvironment(undefined, async () => {
		const interactive = openSession(true, completions);
		const headless = openSession(false, completions);

		await interactive.start();
		await headless.start();

		assert.deepEqual(await interactive.request(completionsPayload()), {
			model: "claude-sonnet-5",
			prompt_cache_retention: "24h",
			prompt_cache_key: "session",
			messages: [{ role: "user", content: [{ type: "text", text: "hello", cache_control: marker("1h") }] }],
		});
		assert.deepEqual(await headless.request(completionsPayload()), completionsPayload());
	});
});

const bedrock = {
	api: "bedrock-converse-stream",
	baseUrl: "https://bedrock-runtime.us-east-1.amazonaws.com",
	contextWindow: 200_000,
	cost: { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 },
	id: "anthropic.claude-sonnet-5",
	input: ["text"],
	maxTokens: 8192,
	name: "Claude Sonnet 5 on Bedrock",
	promptCache: { short: 300, long: 3600 },
	provider: "bedrock",
	reasoning: true,
} as Model<Api>;

function bedrockPayload() {
	return {
		modelId: "anthropic.claude-sonnet-5",
		system: [{ text: "system" }, { cachePoint: { type: "default" } }],
		messages: [{ role: "user", content: [{ text: "hello" }, { cachePoint: { type: "default" } }] }],
	};
}

test("a Bedrock model sends the 1-hour cache points in a long session", async () => {
	await withEnvironment(undefined, async () => {
		const interactive = openSession(true, bedrock);
		const headless = openSession(false, bedrock);

		await interactive.start();
		await headless.start();

		assert.deepEqual(await interactive.request(bedrockPayload()), {
			modelId: "anthropic.claude-sonnet-5",
			system: [{ text: "system" }, { cachePoint: { type: "default", ttl: "1h" } }],
			messages: [{ role: "user", content: [{ text: "hello" }, { cachePoint: { type: "default", ttl: "1h" } }] }],
		});
		assert.deepEqual(await headless.request(bedrockPayload()), bedrockPayload());
	});
});

const kimi = {
	api: "openai-completions",
	baseUrl: "https://api.moonshot.ai/v1",
	contextWindow: 256_000,
	cost: { input: 0.6, output: 2.5, cacheRead: 0.15, cacheWrite: 0 },
	id: "kimi-k3",
	input: ["text"],
	maxTokens: 32_000,
	name: "Kimi K3",
	promptCache: { short: 300, long: 3600 },
	provider: "moonshotai",
	reasoning: true,
} as Model<Api>;

function kimiPayload() {
	return { model: "kimi-k3", messages: [{ role: "user", content: "hi" }] };
}

test("Kimi K3's 1-hour cache option follows the session's lifetime", async () => {
	await withEnvironment(undefined, async () => {
		const interactive = openSession(true, kimi);
		const headless = openSession(false, kimi);

		await interactive.start();
		await headless.start();

		assert.deepEqual(await interactive.request(kimiPayload()), { ...kimiPayload(), prompt_cache_retention: "24h", prompt_cache_options: { mode: "implicit", ttl: "1h" }, prompt_cache_key: "session" });
		assert.deepEqual(await headless.request(kimiPayload()), kimiPayload());
	});
});

test("a Kimi model whose compat opts out of the longer cache gets no 1-hour option", async () => {
	await withEnvironment(undefined, async () => {
		const session = openSession(true, { ...kimi, compat: { supportsLongCacheRetention: false } });

		await session.start();
		assert.deepEqual(await session.request(kimiPayload()), kimiPayload());
	});
});

const radius = {
	api: "pi-messages",
	baseUrl: "https://radius.example.test",
	contextWindow: 200_000,
	cost: { input: 1, output: 4, cacheRead: 0.1, cacheWrite: 1 },
	id: "muse-ember-1.1",
	input: ["text"],
	maxTokens: 32_000,
	name: "Muse Ember",
	provider: "radius",
} as Model<Api>;

function radiusPayload() {
	return {
		model: "muse-ember-1.1",
		context: { messages: [{ role: "user", content: "hi" }] },
		options: { temperature: 0.2, sessionId: "session" },
	};
}

test("a Chat Completions model that disables the prompt cache key sends none", async () => {
	await withEnvironment(undefined, async () => {
		const session = openSession(true, { ...completions, compat: { ...completions.compat, promptCacheKeyMode: "disabled" } });

		await session.start();
		assert.deepEqual(await session.request(completionsPayload()), {
			model: "claude-sonnet-5",
			prompt_cache_retention: "24h",
			messages: [{ role: "user", content: [{ type: "text", text: "hello", cache_control: marker("1h") }] }],
		});
	});
});

test("a pi-messages (Radius) request carries the session's long cache option, and an explicit one wins", async () => {
	await withEnvironment(undefined, async () => {
		const interactive = openSession(true, radius);
		const headless = openSession(false, radius);

		await interactive.start();
		await headless.start();

		assert.deepEqual(await interactive.request(radiusPayload()), { ...radiusPayload(), options: { ...radiusPayload().options, cacheRetention: "long" } });
		assert.deepEqual(await headless.request(radiusPayload()), radiusPayload(), "a session with no screen leaves the option unset");
		assert.deepEqual(
			await interactive.request({ ...radiusPayload(), options: { ...radiusPayload().options, cacheRetention: "short" } }),
			{ ...radiusPayload(), options: { ...radiusPayload().options, cacheRetention: "short" } },
			"a cacheRetention already on the request is never overwritten",
		);
	});
});

const chain = { provider: "chain", id: "compact", api: "pi-virtual" } as Model<Api>;

// The session branch records the reply the Chain routed last, which can be a different provider
// than the next request goes to.
function assistantReply(api: string, provider: string, model: string, timestamp = 1000, cacheRead = 0): SessionEntry {
	return {
		type: "message",
		id: `${provider}/${model}`,
		parentId: null,
		timestamp: "",
		message: {
			role: "assistant",
			content: [],
			api,
			provider,
			model,
			timestamp,
			stopReason: "stop",
			usage: { input: 1, output: 1, cacheRead, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
		},
	};
}

function longCompletionsPayload(): Payload {
	return {
		model: "claude-sonnet-5",
		prompt_cache_retention: "24h",
		prompt_cache_key: "session",
		messages: [{ role: "user", content: [{ type: "text", text: "hello", cache_control: marker("1h") }] }],
	};
}

// Each catalog here holds one entry for the request's model id. The second decision ties a
// request to a model only when every catalog entry with its id is built for the API the payload's
// shape names, so an entry on a second API would stop the rewrite; a Chain's cross-API ambiguity
// is covered by the whole-catalog test and the Chain test below. The branch reply still comes from
// another provider, which is what these tests rule out being used to pick the rewrite.
test("under a Chain an Anthropic request after a Chat Completions reply gets no Chat Completions fields", async () => {
	await withEnvironment(undefined, async () => {
		const session = openSession(true, chain, false, {
			branch: [assistantReply("openai-completions", "openrouter", "claude-sonnet-5")],
			catalog: [chain, anthropic],
		});

		await session.start();
		assert.deepEqual(await session.request(anthropicPayload()), expectedAnthropicPayload("1h"), "the payload's own shape picks Anthropic's rewrite");
	});
});

test("under a Chain a Chat Completions request after an Anthropic reply gets its 24-hour retention and session key", async () => {
	await withEnvironment(undefined, async () => {
		const session = openSession(true, chain, false, {
			branch: [assistantReply("anthropic-messages", "anthropic", "claude-sonnet-5")],
			catalog: [chain, completions],
		});

		await session.start();
		assert.deepEqual(await session.request(completionsPayload()), longCompletionsPayload(), "the payload's own shape picks the Chat Completions rewrite");
	});
});

test("under a Chain a Responses request after an Anthropic reply gets its 24-hour retention", async () => {
	await withEnvironment(undefined, async () => {
		const session = openSession(true, chain, false, {
			branch: [assistantReply("anthropic-messages", "anthropic", "claude-sonnet-5")],
			catalog: [chain, anthropic, gptRetention],
		});

		await session.start();
		assert.deepEqual(await session.request(gptRetentionPayload()), { ...gptRetentionPayload(), prompt_cache_retention: "24h" }, "the payload's own shape picks the Responses rewrite");
	});
});

test("a Chain trusts duplicate catalog entries that agree on every cache fact", async () => {
	await withEnvironment(undefined, async () => {
		// The same Claude model exists on several providers in pi-ai's catalog, so the id and API
		// alone leave more than one entry. Here they agree on every fact the rewrite reads.
		const duplicate = { ...anthropic, provider: "opencode", baseUrl: "https://opencode.ai/zen/v1" } as Model<Api>;
		const session = openSession(true, chain, false, { catalog: [chain, anthropic, duplicate] });

		await session.start();
		assert.deepEqual(await session.request(anthropicPayload()), expectedAnthropicPayload("1h"), "either duplicate names the same cache fields");
	});
});

test("a Chain sends the short lifetime when duplicate catalog entries disagree on a cache fact", async () => {
	await withEnvironment(undefined, async () => {
		const optedOut = { ...anthropic, provider: "opencode", baseUrl: "https://opencode.ai/zen/v1", compat: { supportsLongCacheRetention: false } } as Model<Api>;
		const session = openSession(true, chain, false, { catalog: [chain, anthropic, optedOut] });

		await session.start();
		assert.deepEqual(await session.request(anthropicPayload()), anthropicPayload(), "one duplicate may reject a field the other accepts, so none is sent");
	});
});

function gptRetentionSharedPayload(): Payload {
	return { model: "gpt-5.5", prompt_cache_key: "session-1", input: [{ role: "developer", content: "You are Pi." }, gptTurn] };
}

test("under a Chain a request to a model that takes the shared prompt gets it after another model's reply", async () => {
	await withEnvironment(undefined, async () => {
		const session = openSession(true, chain, false, {
			branch: [assistantReply("openai-responses", "openai", "gpt-5.5")],
			catalog: [chain, gpt, gptRetention],
		});

		await session.start();

		const sent = await session.request(gptPayload());

		assert.match(String(sent.prompt_cache_key), /^pi-[0-9a-f]{40}$/, "the request's own model takes the project-wide key");

		const [first] = Array.isArray(sent.input) ? sent.input : [];

		assert.deepEqual(first, { role: "developer", content: [{ type: "input_text", text: "You are Pi.", prompt_cache_breakpoint: { mode: "explicit", ttl: "12h" } }] });
	});
});

test("under a Chain a request to a model without the shared prompt keeps its own key after another model's reply", async () => {
	await withEnvironment(undefined, async () => {
		const session = openSession(true, chain, false, {
			branch: [assistantReply("openai-responses", "openai", "gpt-5.6")],
			catalog: [chain, gpt, gptRetention],
		});

		await session.start();

		assert.deepEqual(
			await session.request(gptRetentionSharedPayload()),
			{ ...gptRetentionSharedPayload(), prompt_cache_retention: "24h" },
			"the previous reply's shared prompt is not put on this request",
		);
	});
});

test("a Chain's first Anthropic request gets the long lifetime from the payload, with no reply to borrow a model from", async () => {
	await withEnvironment(undefined, async () => {
		const session = openSession(true, chain, false, { catalog: [chain, anthropic] });

		await session.start();
		assert.deepEqual(await session.request(anthropicPayload()), expectedAnthropicPayload("1h"));
	});
});

test("a Chain's first Chat Completions request gets the long lifetime from the payload, with no reply to borrow a model from", async () => {
	await withEnvironment(undefined, async () => {
		const session = openSession(true, chain, false, { catalog: [chain, completions] });

		await session.start();
		assert.deepEqual(await session.request(completionsPayload()), longCompletionsPayload());
	});
});

const optedOut = (model: Model<Api>) => ({ ...model, compat: { ...model.compat, supportsLongCacheRetention: false } }) as Model<Api>;

test("a model whose compat opts out of the longer cache keeps the short fields on every API", async () => {
	await withEnvironment(undefined, async () => {
		const cases: Array<[Model<Api>, Payload]> = [
			[optedOut(anthropic), anthropicPayload()],
			[optedOut(gpt), gptPayload()],
			[optedOut(gptRetention), gptRetentionPayload()],
			[optedOut(completions), completionsPayload()],
			[optedOut(bedrock), bedrockPayload()],
			[optedOut(radius), radiusPayload()],
		];

		for (const [model, payload] of cases) {
			const session = openSession(true, model);

			await session.start();
			assert.deepEqual(await session.request(payload), payload, `${model.api} keeps the short fields`);
		}
	});
});

const radiusClaude = { ...anthropic, api: "pi-messages", provider: "radius", baseUrl: "https://radius.example.test" } as Model<Api>;

test("under a Chain a Claude request gets the 1-hour markers when Radius serves the same id as pi-messages", async () => {
	await withEnvironment(undefined, async () => {
		const session = openSession(true, chain, false, { catalog: [chain, anthropic, radiusClaude] });

		await session.start();
		assert.deepEqual(
			await session.request(anthropicPayload()),
			expectedAnthropicPayload("1h"),
			"Radius's context-and-options body cannot be this Anthropic request, so it does not make the facts disagree",
		);
	});
});

function anthropicNoSystemPayload() {
	return {
		model: "claude-sonnet-5",
		max_tokens: 1024,
		messages: [{ role: "user", content: [{ type: "text", text: "hello", cache_control: cacheControl() }] }],
	};
}

function expectedAnthropicNoSystemPayload(ttl?: "1h") {
	return {
		model: "claude-sonnet-5",
		max_tokens: 1024,
		messages: [{ role: "user", content: [{ type: "text", text: "hello", cache_control: marker(ttl) }] }],
	};
}

test("an Anthropic request with no system prompt gets its 1-hour markers, not Chat Completions fields", async () => {
	await withEnvironment(undefined, async () => {
		const session = openSession(true, anthropic);

		await session.start();
		assert.deepEqual(
			await session.request(anthropicNoSystemPayload()),
			expectedAnthropicNoSystemPayload("1h"),
			"the messages shape does not turn Anthropic's body into a Chat Completions one",
		);
	});
});

test("under a Chain Kimi's countdown follows the short request it sent, not the moonshot model's 1-hour option", async () => {
	await withEnvironment(undefined, async () => {
		const kimiOpencode = { ...kimi, provider: "opencode-go", baseUrl: "https://opencode.ai/zen/go/v1" } as Model<Api>;

		const session = openSession(true, chain, false, {
			branch: [assistantReply("openai-completions", "moonshotai", "kimi-k3", Date.now(), 500)],
			catalog: [chain, kimi, kimiOpencode],
		});

		await session.start();
		assert.deepEqual(
			await session.request(kimiPayload(), []),
			kimiPayload(),
			"the moonshot and opencode entries disagree on the Kimi option, so the request keeps Pi's short payload",
		);

		await session.settle();
		assert.match(session.statuses.at(-1) ?? "", /^⏱ 5m$/, "the countdown follows the 5-minute request, not the moonshot model's 1-hour option");
	});
});

// Two catalog entries serve one id on the same API, and only opencode-go has a measured time for
// Muse Spark. The branch reply names opencode-go as the provider that answered, so the countdown
// must show its measured time whichever entry the catalog happens to list first.
const sparkMeta = {
	api: "openai-responses",
	contextWindow: 200_000,
	cost: { input: 1, output: 2, cacheRead: 0.1, cacheWrite: 1 },
	id: "muse-spark-1.3-contributor",
	input: ["text"],
	maxTokens: 32_000,
	name: "Muse Spark",
	provider: "meta",
	reasoning: true,
} as Model<Api>;

const sparkOpencode = { ...sparkMeta, provider: "opencode-go", baseUrl: "https://opencode.ai/inference/go/openai/v1" } as Model<Api>;

function sparkPayload(): Payload {
	return { model: "muse-spark-1.3-contributor", input: [{ role: "user", content: "hi" }] };
}

async function sparkCountdown(catalog: Array<Model<Api>>): Promise<string> {
	const session = openSession(true, chain, false, {
		branch: [assistantReply("openai-responses", "opencode-go", "muse-spark-1.3-contributor", Date.now(), 500)],
		catalog,
	});

	await session.start();
	// The session's first countdown already runs from the branch reply; only a countdown set
	// after this request shows which model the request's countdown reads.
	const before = session.statuses.length;

	await session.request(sparkPayload(), []);
	await session.settle();

	return session.statuses.slice(before).at(-1) ?? "";
}

test("under a Chain the countdown shows Muse Spark's measured time whichever same-API catalog entry comes first", async () => {
	await withEnvironment(undefined, async () => {
		assert.match(await sparkCountdown([chain, sparkMeta, sparkOpencode]), /^⏱ 28m$/, "opencode-go's measured time shows when meta is listed first");
		assert.match(await sparkCountdown([chain, sparkOpencode, sparkMeta]), /^⏱ 28m$/, "and when opencode-go is listed first");
	});
});

// At pi 1.11.0 the builtin catalog no longer serves muse-spark-1.3-contributor on any
// provider, so no real entry pair matches the measured rule's key (opencode-go plus that id,
// in cache-state.ts) and real entries cannot drive the countdown case above. What 1.11.0
// actually contains, verified against its builtin catalog: muse-spark-1.3 on meta and on
// opencode, both openai-responses, and no Spark entry at all on opencode-go. The synthetic
// case above keeps covering the countdown behaviour with entries that match the measured key.
test("the pi 1.11.0 catalog serves no Muse Spark contributor entry on any provider", () => {
	const all = getBuiltinProviders().flatMap((provider) => getBuiltinModels(provider)) as Array<Model<Api>>;

	assert.deepEqual(all.filter((model) => model.id === "muse-spark-1.3-contributor"), [], "1.11.0 serves no muse-spark-1.3-contributor entry on any provider");
});

test("the pi 1.11.0 catalog serves Muse Spark 1.3 on meta and opencode, both writing the Responses shape", () => {
	const all = getBuiltinProviders().flatMap((provider) => getBuiltinModels(provider)) as Array<Model<Api>>;
	const spark = all.filter((model) => model.id === "muse-spark-1.3");

	assert.deepEqual([...new Set(spark.map((model) => model.provider))].sort(), ["meta", "opencode"], "the real catalog serves Muse Spark 1.3 on meta and opencode");
	assert.ok(spark.every((model) => model.api === "openai-responses"), "both Muse Spark 1.3 entries write the Responses shape");
});
