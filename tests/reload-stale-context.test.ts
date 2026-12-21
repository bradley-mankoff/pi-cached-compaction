import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { AssistantMessage, Model } from "@earendil-works/pi-ai";
import type {
	AgentSettledEvent,
	BeforeProviderRequestEvent,
	BeforeProviderRequestEventResult,
	CompactOptions,
	ContextWithSystemEvent,
	EntryRenderer,
	ExtensionAPI,
	ExtensionContext,
	ExtensionHandler,
	RegisteredCommand,
	SessionCompactEvent,
	SessionEntry,
	SessionShutdownEvent,
	SessionStartEvent,
} from "@earendil-works/pi-coding-agent";
import { COUNTDOWN_STATUS_KEY } from "../footer-countdown.ts";
import { isPlainObject } from "../cached-request.ts";
import type { Payload } from "../cached-request.ts";
import cachedCompaction from "../index.ts";

// Pi's words for a discarded extension context: after a reload or a session replacement, every
// use of the old context fails with this error. The fake context below throws it once its
// discard switch flips, and records each such use so a test can say whether the add-on touched
// the discarded context again.
const STALE_CONTEXT_MESSAGE =
	"This extension ctx is stale after session replacement or reload. Do not use a captured pi or command ctx after ctx.newSession(), ctx.fork(), ctx.switchSession(), or ctx.reload().";

type Handler =
	| ExtensionHandler<SessionStartEvent>
	| ExtensionHandler<SessionShutdownEvent>
	| ExtensionHandler<SessionCompactEvent>
	| ExtensionHandler<AgentSettledEvent>
	| ExtensionHandler<BeforeProviderRequestEvent, BeforeProviderRequestEventResult>
	| ExtensionHandler<ContextWithSystemEvent>;

interface SessionHarness {
	start: (reason: SessionStartEvent["reason"]) => Promise<void>;
	shutdown: (reason: SessionShutdownEvent["reason"]) => Promise<void>;
	settle: () => Promise<void>;
	request: (transcript: Array<AgentMessage>, payload: Payload) => Promise<Payload>;
	compacted: () => Promise<void>;
	discard: () => void;
	staleCalls: Array<string>;
	statuses: Array<string>;
	compactions: Array<CompactOptions>;
	cards: Array<unknown>;
}

const model = {
	api: "anthropic-messages",
	baseUrl: "https://test.example",
	contextWindow: 200_000,
	cost: { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 },
	id: "m",
	input: ["text"],
	maxTokens: 8192,
	name: "Test Model",
	promptCache: { short: 300, long: 3600 },
	provider: "test",
	reasoning: true,
} as Model<"anthropic-messages">;

function assistantAt(timestamp: number): SessionEntry {
	const message: AssistantMessage = {
		role: "assistant",
		content: [{ type: "text", text: "done" }],
		timestamp,
		api: "anthropic-messages",
		provider: "test",
		model: "m",
		usage: {
			input: 10,
			output: 5,
			cacheRead: 40,
			cacheWrite: 20,
			totalTokens: 75,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: "stop",
	};

	return { type: "message", id: "a1", parentId: "u1", timestamp: new Date(timestamp).toISOString(), message };
}

function userAt(timestamp: number) {
	const message: AgentMessage = { role: "user", content: "hello", timestamp };
	const entry: SessionEntry = { type: "message", id: "u1", parentId: null, timestamp: new Date(timestamp).toISOString(), message };

	return { entry, message };
}

// The 15 seconds that are left when the assistant reply below is 285 seconds old against the
// model's 300-second short cache: inside the add-on's expiry lead time, so the next timer tick
// compacts before expiry when its other conditions hold.
const EXPIRY_REMAINING_MS = 300_000 - 285_000;

function expiringBranch() {
	const assistantTimestamp = Date.now() - (300_000 - EXPIRY_REMAINING_MS);
	const user = userAt(assistantTimestamp - 1000);
	const entries: Array<SessionEntry> = [user.entry, assistantAt(assistantTimestamp)];
	const transcript: Array<AgentMessage> = [user.message];

	return { entries, transcript };
}

function requestPayload(): Payload {
	return { model: "m", messages: [{ role: "user", content: "hello" }] };
}

// One pi session as the extension sees it, with a discard switch on its context. Discarding
// stands in for pi invalidating the context at a reload or a session replacement: from then on
// every property read and method call on the context records itself and throws pi's stale
// context error, exactly as pi's own context getters and methods do.
function openSession(dir: string, entries: Array<SessionEntry>, sessionId: string): SessionHarness {
	const handlers = new Map<string, Handler>();
	const staleCalls: Array<string> = [];
	const statuses: Array<string> = [];
	const compactions: Array<CompactOptions> = [];
	const cards: Array<unknown> = [];
	let discarded = false;

	const guard = (name: string): void => {
		if (!discarded) {return;}

		staleCalls.push(name);
		throw new Error(STALE_CONTEXT_MESSAGE);
	};

	const sessionManager = {
		getBranch: (): Array<SessionEntry> => entries,
		getSessionId: (): string => sessionId,
		getSessionFile: (): string | undefined => join(dir, "sessions", `${sessionId}.jsonl`),
	};

	const modelRegistry: Pick<ExtensionContext["modelRegistry"], "find" | "getAll" | "isUsingOAuth"> = {
		find: (provider: string, id: string): Model<"anthropic-messages"> | undefined => (model.provider === provider && model.id === id ? model : undefined),
		getAll: (): Array<Model<"anthropic-messages">> => [model],
		isUsingOAuth: (): boolean => false,
	};

	const ui = {
		setStatus: (key: string, text: string | undefined): void => {
			if (key === COUNTDOWN_STATUS_KEY && text !== undefined) {statuses.push(text);}
		},
		notify: (): void => {},
		theme: { fg: (_tone: string, text: string): string => text },
	};

	const ctx = {
		cwd: dir,
		hasUI: true,
		isProjectTrusted: (): boolean => {
			guard("isProjectTrusted");

			return false;
		},
		isIdle: (): boolean => {
			guard("isIdle");

			return true;
		},
		hasPendingMessages: (): boolean => {
			guard("hasPendingMessages");

			return false;
		},
		getContextUsage: () => {
			guard("getContextUsage");

			return { tokens: 5000, contextWindow: model.contextWindow, percent: null };
		},
		compact: (options?: CompactOptions): void => {
			guard("compact");
			compactions.push(options ?? {});
		},
		sessionManager: sessionManager as ExtensionContext["sessionManager"],
		modelRegistry: modelRegistry as ExtensionContext["modelRegistry"],
		model,
	} as ExtensionContext;

	// Pi's real context resolves these through getters that assert the context is still live, so
	// the fake does the same: reading the property is itself the use that fails once discarded.
	const guardedProperties = {
		cwd: (): string => dir,
		hasUI: (): boolean => true,
		sessionManager: () => sessionManager,
		modelRegistry: () => modelRegistry,
		model: () => model,
		ui: () => ui,
	};

	for (const [name, value] of Object.entries(guardedProperties)) {
		Object.defineProperty(ctx, name, {
			get: () => {
				guard(name);

				return value();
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
		appendEntry: <T>(_customType: string, data?: T): void => {
			cards.push(data);
		},
	} as ExtensionAPI;

	cachedCompaction(pi);

	return {
		staleCalls,
		statuses,
		compactions,
		cards,
		discard: (): void => {
			discarded = true;
		},
		start: async (reason: SessionStartEvent["reason"]): Promise<void> => {
			const handler = handlers.get("session_start") as ExtensionHandler<SessionStartEvent>;

			await handler({ type: "session_start", reason }, ctx);
		},
		shutdown: async (reason: SessionShutdownEvent["reason"]): Promise<void> => {
			const handler = handlers.get("session_shutdown") as ExtensionHandler<SessionShutdownEvent>;

			await handler({ type: "session_shutdown", reason }, ctx);
		},
		settle: async (): Promise<void> => {
			const handler = handlers.get("agent_settled") as ExtensionHandler<AgentSettledEvent>;

			await handler({ type: "agent_settled", aborted: false }, ctx);
		},
		request: async (transcript: Array<AgentMessage>, payload: Payload): Promise<Payload> => {
			const contextHandler = handlers.get("context_with_system") as ExtensionHandler<ContextWithSystemEvent>;

			await contextHandler({ type: "context_with_system", messages: transcript }, ctx);

			const handler = handlers.get("before_provider_request") as ExtensionHandler<BeforeProviderRequestEvent, BeforeProviderRequestEventResult>;
			const result = await handler({ type: "before_provider_request", payload }, ctx);

			return isPlainObject(result) ? result : payload;
		},
		compacted: async (): Promise<void> => {
			const handler = handlers.get("session_compact") as ExtensionHandler<SessionCompactEvent>;

			await handler(
				{
					type: "session_compact",
					compactionEntry: {
						type: "compaction",
						id: "c1",
						parentId: null,
						timestamp: new Date().toISOString(),
						summary: "summary",
						firstKeptEntryId: "a1",
						tokensBefore: 1000,
					},
					fromExtension: false,
					reason: "manual",
					willRetry: false,
				},
				ctx,
			);
		},
	};
}

const sleep = (ms: number): Promise<void> =>
	new Promise((resolve) => {
		setTimeout(resolve, ms);
	});

// A temporary agent directory holding the settings every session in a test reads: the short
// 300-second cache, compaction before expiry from 1000 tokens, and Pi's automatic compaction on.
async function withAgentDir(body: (dir: string) => Promise<void>): Promise<void> {
	const dir = mkdtempSync(join(tmpdir(), "pcc-reload-stale-context-"));
	const before = process.env.PI_CODING_AGENT_DIR;

	process.env.PI_CODING_AGENT_DIR = dir;
	writeFileSync(
		join(dir, "settings.json"),
		JSON.stringify({
			compaction: { enabled: true },
			cachedCompaction: { cacheRetention: "short", compactBeforeExpiry: true, minContextTokens: 1000, countdown: "remaining" },
		}),
	);

	try {
		await body(dir);
	} finally {
		if (before === undefined) {delete process.env.PI_CODING_AGENT_DIR;}
		else {process.env.PI_CODING_AGENT_DIR = before;}

		rmSync(dir, { recursive: true });
	}
}

test("stopping the countdown after its context is discarded touches no context method and raises no error", async () => {
	await withAgentDir(async (dir) => {
		const first = openSession(dir, [assistantAt(Date.now())], "first");

		await first.start("startup");
		assert.ok(first.statuses.length > 0, "the countdown is showing before the discard");

		// The reload discards the first context; stopping the old timer from here on must not
		// need that context, because pi has already taken it away.
		first.discard();
		await first.shutdown("reload");
		await sleep(1200);

		assert.deepEqual(first.staleCalls, [], "no tick or stop after the discard used the discarded context");
	});
});

test("a tick that finds its context discarded stops quietly and ticks no more", async () => {
	await withAgentDir(async (dir) => {
		const first = openSession(dir, [assistantAt(Date.now())], "first");

		await first.start("startup");
		first.discard();

		// One interval passes: this tick is the one that learns the context is gone.
		await sleep(1200);
		const callsWhenStopped = first.staleCalls.length;

		await sleep(1200);
		assert.equal(first.staleCalls.length, callsWhenStopped, "the timer stopped instead of ticking against the discarded context again");
	});
});

test("after a reload the new instance shows its countdown on the new context", async () => {
	await withAgentDir(async (dir) => {
		const first = openSession(dir, [assistantAt(Date.now())], "first");

		await first.start("startup");
		first.discard();
		await first.shutdown("reload");

		const second = openSession(dir, [assistantAt(Date.now())], "second");

		await second.start("reload");
		assert.ok(second.statuses.some((status) => status.includes("⏱ 5m")), `the new context shows the countdown, got ${JSON.stringify(second.statuses)}`);

		await second.shutdown("quit");
	});
});

test("an instance whose session has ended never arms its countdown again, even when it receives another session_start", async () => {
	await withAgentDir(async (dir) => {
		const first = openSession(dir, [assistantAt(Date.now())], "first");

		await first.start("startup");
		assert.ok(first.statuses.length > 0, "the countdown is showing before the shutdown");

		await first.shutdown("reload");
		const statusCountWhenEnded = first.statuses.length;

		// Pi gives a replacement session a new extension instance, so this same ended instance
		// must stay ended: a later session_start on it arms no timer and clears no guard that
		// callbacks captured from its session rely on.
		await first.start("reload");
		assert.equal(first.statuses.length, statusCountWhenEnded, "the ended instance showed no countdown again");
	});
});

test("compaction at cache expiry after a reload compacts on the live second context, never the discarded first", async () => {
	await withAgentDir(async (dir) => {
		const first = openSession(dir, [assistantAt(Date.now())], "first");

		await first.start("startup");
		first.discard();
		await first.shutdown("reload");
		const staleCallsAfterReload = first.staleCalls.length;

		const branch = expiringBranch();
		const second = openSession(dir, branch.entries, "second");

		await second.start("reload");
		await second.request(branch.transcript, requestPayload());
		await second.settle();

		assert.equal(second.compactions.length, 1, "the live second context compacts at cache expiry");
		assert.equal(first.compactions.length, 0, "the discarded first context is never asked to compact");
		assert.equal(first.staleCalls.length, staleCallsAfterReload, "nothing used the discarded first context after the reload");

		await second.shutdown("quit");
	});
});

test("a compaction error callback fired after a reload does not restart the old timer or throw", async () => {
	await withAgentDir(async (dir) => {
		const branch = expiringBranch();
		const first = openSession(dir, branch.entries, "first");

		await first.start("startup");
		await first.request(branch.transcript, requestPayload());
		await first.settle();
		assert.equal(first.compactions.length, 1, "expiry compaction was requested before the reload");

		const { onError } = first.compactions[0];
		assert.ok(onError, "the compaction request carried an error callback");

		// Pi tells the old instance to stop, then discards its context; the callback pi captured
		// with the compaction request can still fire after that discard.
		await first.shutdown("reload");
		first.discard();
		const staleCallsBeforeCallback = first.staleCalls.length;

		assert.doesNotThrow(() => onError(new Error("compaction failed")), "the captured callback does not throw on the discarded context");

		await sleep(1200);
		assert.equal(first.staleCalls.length, staleCallsBeforeCallback, "the callback did not restart the old timer against the discarded context");
	});
});

test("a compaction card deferred from before a reload is not shown after it", async () => {
	await withAgentDir(async (dir) => {
		const first = openSession(dir, [assistantAt(Date.now())], "first");

		await first.start("startup");
		await first.compacted();

		// The card is deferred to a later turn of the event loop; the reload lands before it.
		await first.shutdown("reload");
		first.discard();
		await sleep(50);

		assert.equal(first.cards.length, 0, "no card is shown through the discarded session's extension API");
	});
});
