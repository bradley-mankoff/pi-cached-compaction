import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { AgentMessage, ThinkingLevel } from "@earendil-works/pi-agent-core";
import type { Api, AssistantMessage, Context, Model, ModelsSimpleStreamOptions } from "@earendil-works/pi-ai";
import type {
	BeforeProviderRequestEvent,
	BeforeProviderRequestEventResult,
	ContextEventResult,
	ContextWithSystemEvent,
	EntryRenderer,
	ExtensionAPI,
	ExtensionContext,
	ExtensionHandler,
	MessageEndEvent,
	MessageEndEventResult,
	MessageStartEvent,
	RegisteredCommand,
	SessionBeforeCompactEvent,
	SessionBeforeCompactResult,
	SessionEntry,
} from "@earendil-works/pi-coding-agent";
import cachedCompaction from "../index.ts";
import { readTraces } from "../trace.ts";
import type { TraceRecord } from "../trace.ts";

type ContextHandler = ExtensionHandler<ContextWithSystemEvent, ContextEventResult>;

type BeforeProviderRequestHandler = ExtensionHandler<BeforeProviderRequestEvent, BeforeProviderRequestEventResult>;

type MessageStartHandler = ExtensionHandler<MessageStartEvent>;

type MessageEndHandler = ExtensionHandler<MessageEndEvent, MessageEndEventResult>;

type SessionBeforeCompactHandler = ExtensionHandler<SessionBeforeCompactEvent, SessionBeforeCompactResult>;

interface CompactOutcome {
	compacted: boolean;
	reasoning: ThinkingLevel | undefined;
	records: Array<TraceRecord>;
}

interface CompactionHarness {
	ctx: ExtensionContext;
	userMessage: AgentMessage;
	contextHandler: ContextHandler;
	beforeProviderRequestHandler: BeforeProviderRequestHandler;
	messageStartHandler: MessageStartHandler;
	messageEndHandler: MessageEndHandler;
	compact: () => Promise<CompactOutcome>;
}

interface HarnessOptions {
	model: Model<Api>;
	assistantMessage: AssistantMessage;
	sessionLevel: ThinkingLevel;
	sessionId: string;
	onSummaryRequest?: (options: ModelsSimpleStreamOptions | undefined, model: Model<Api>) => void;
}

function testModel(api: Api, provider: string, id: string): Model<Api> {
	return {
		api,
		baseUrl: "https://test.example",
		contextWindow: 100_000,
		cost: { input: 1, output: 2, cacheRead: 3, cacheWrite: 4 },
		id,
		input: ["text"],
		maxTokens: 10_000,
		name: "Test Model",
		promptCache: { short: 300, long: 3600 },
		provider,
		reasoning: true,
	};
}

// The claude-bridge model every bridge scenario sends through, named once so a scenario differs
// only where it passes a different id, for the other-model final message.
function bridgeModel(id = "claude-haiku-5-5"): Model<Api> {
	return testModel("claude-bridge", "claude-bridge", id);
}

// An assistant reply for the given model, as it sits in the session entries. The bridge scenarios
// pass bridgeModel() here too, so they differ only in the level they pass, or pass none for the
// fallback case.
function assistantMessage(model: Model<Api>, thinkingLevel?: ThinkingLevel): AssistantMessage {
	const message: AssistantMessage = {
		role: "assistant",
		content: [{ type: "text", text: "done" }],
		timestamp: Date.now(),
		api: model.api,
		provider: model.provider,
		model: model.id,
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

	if (thinkingLevel !== undefined) {message.thinkingLevel = thinkingLevel;}

	return message;
}

// One harness for every capture-and-compact scenario in this file: it owns the temporary trace
// folder and the PI_CODING_AGENT_DIR pointing at it, the session entries ending in the given
// assistant reply, the fake ctx and pi, the compact event, and the trace read. A scenario drives
// the events through the typed handlers and finishes with compact(); the trace records are read
// while the temporary folder is still in place, then the folder and the old env value are restored.
// What stays local to each test is the provider-specific part: the model, the reply, the session
// level, and, for the payload path, how the fake provider re-encodes the summary request.
async function withCompactionHarness<T>(options: HarnessOptions, run: (harness: CompactionHarness) => Promise<T>): Promise<T> {
	const dir = mkdtempSync(join(tmpdir(), "cached-compaction-thinking-"));
	const before = process.env.PI_CODING_AGENT_DIR;
	process.env.PI_CODING_AGENT_DIR = dir;

	try {
		const userMessage: AgentMessage = { role: "user", content: "fix the bug", timestamp: 1 };

		const entries = [
			{ type: "message", id: "u1", parentId: null, timestamp: "", message: userMessage },
			{ type: "message", id: "a1", parentId: "u1", timestamp: "", message: options.assistantMessage },
		] as Array<SessionEntry>;

		const response: AssistantMessage = {
			role: "assistant",
			content: [{ type: "text", text: "## Goal\nSummarized." }],
			api: options.model.api,
			provider: options.model.provider,
			model: options.model.id,
			usage: {
				input: 0,
				output: 10,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 10,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			stopReason: "stop",
			timestamp: Date.now(),
		};

		let seenReasoning: ThinkingLevel | undefined;
		let contextHandler: ContextHandler | undefined;
		let beforeProviderRequestHandler: BeforeProviderRequestHandler | undefined;
		let messageStartHandler: MessageStartHandler | undefined;
		let messageEndHandler: MessageEndHandler | undefined;
		let sessionBeforeCompactHandler: SessionBeforeCompactHandler | undefined;

		function testOn(event: "context_with_system", handler: ContextHandler): () => void;
		function testOn(event: "before_provider_request", handler: BeforeProviderRequestHandler): () => void;
		function testOn(event: "message_start", handler: MessageStartHandler): () => void;
		function testOn(event: "message_end", handler: MessageEndHandler): () => void;
		function testOn(event: "session_before_compact", handler: SessionBeforeCompactHandler): () => void;
		function testOn(
			event: string,
			handler: ContextHandler | BeforeProviderRequestHandler | MessageStartHandler | MessageEndHandler | SessionBeforeCompactHandler,
		): () => void {
			if (event === "context_with_system") {
				contextHandler = handler as ContextHandler;
			} else if (event === "before_provider_request") {
				beforeProviderRequestHandler = handler as BeforeProviderRequestHandler;
			} else if (event === "message_start") {
				messageStartHandler = handler as MessageStartHandler;
			} else if (event === "message_end") {
				messageEndHandler = handler as MessageEndHandler;
			} else if (event === "session_before_compact") {
				sessionBeforeCompactHandler = handler as SessionBeforeCompactHandler;
			}

			return () => {};
		}

		const ctx = {
			cwd: dir,
			hasUI: false,
			model: options.model,
			sessionManager: {
				getBranch: (): Array<SessionEntry> => entries,
				getSessionId: (): string => options.sessionId,
				getSessionFile: (): string | undefined => join(dir, "sessions", `${options.sessionId}.jsonl`),
			} as ExtensionContext["sessionManager"],
			modelRegistry: {
				find: (_provider: string, _modelId: string): Model<Api> | undefined => options.model,
				streamSimple: (streamModel: Model<Api>, _context: Context, streamOptions?: ModelsSimpleStreamOptions) => {
					seenReasoning = streamOptions?.reasoning;
					options.onSummaryRequest?.(streamOptions, streamModel);

					return { result: () => Promise.resolve(response) };
				},
			} as ExtensionContext["modelRegistry"],
		} as ExtensionContext;

		const pi = {
			on: testOn,
			getThinkingLevel: (): ThinkingLevel => options.sessionLevel,
			registerEntryRenderer: <T>(_customType: string, _renderer: EntryRenderer<T>): void => {},
			registerCommand: (_name: string, _options: Omit<RegisteredCommand, "name" | "sourceInfo">): void => {},
			appendEntry: <T>(_customType: string, _data?: T): void => {},
		} as ExtensionAPI;

		cachedCompaction(pi);

		assert.ok(contextHandler);
		assert.ok(beforeProviderRequestHandler);
		assert.ok(messageStartHandler);
		assert.ok(messageEndHandler);
		assert.ok(sessionBeforeCompactHandler);

		const compactHandler = sessionBeforeCompactHandler;

		const harness: CompactionHarness = {
			ctx,
			userMessage,
			contextHandler,
			beforeProviderRequestHandler,
			messageStartHandler,
			messageEndHandler,
			compact: async (): Promise<CompactOutcome> => {
				const compactResult = (await compactHandler(
					{
						type: "session_before_compact",
						preparation: {
							firstKeptEntryId: "u1",
							messagesToSummarize: [userMessage],
							turnPrefixMessages: [],
							isSplitTurn: false,
							tokensBefore: 1000,
							settings: { enabled: true, reserveTokens: 10_000, keepRecentTokens: 1000 },
							fileOps: { read: new Set<string>(), written: new Set<string>(), edited: new Set<string>() },
						},
						branchEntries: entries,
						reason: "manual",
						willRetry: false,
						signal: new AbortController().signal,
					},
					ctx,
				)) as SessionBeforeCompactResult | undefined;

				// The trace path follows PI_CODING_AGENT_DIR at read time too, so the records are read
				// here, while it still points at this run's temporary folder.
				const records = readTraces(options.sessionId, 10);

				return {
					compacted: compactResult !== undefined && "compaction" in compactResult,
					reasoning: seenReasoning,
					records,
				};
			},
		};

		return await run(harness);
	} finally {
		if (before === undefined) {delete process.env.PI_CODING_AGENT_DIR;}
		else {process.env.PI_CODING_AGENT_DIR = before;}

		rmSync(dir, { recursive: true, force: true });
	}
}

// A Chain entry sends the physical request at high while the session stays off. The provider payload
// below is that request as an Anthropic mid-conversation model sends it: the top-level effort stays
// pinned at low and the sent level travels in the trailing system marker.
test("a captured request sent at high while the session is off compacts at high with a matching prefix", async () => {
	const userTurn = { role: "user", content: [{ type: "text", text: "hi" }] };

	const capturedPayload = {
		model: "m",
		thinking: { type: "adaptive" },
		output_config: { effort: "low" },
		messages: [userTurn, { role: "system", content: [], output_config: { effort: "high" } }],
	};

	// The fake provider re-encodes the summary request the way the real one would: the history
	// marker stays at the level the conversation used, while the trailing marker carries the
	// level the summary was asked for. A summary asked for at the session level (off) encodes
	// disabled thinking instead, which no longer matches the captured prefix.
	const encodeSummaryParams = (reasoning: ThinkingLevel | undefined) => {
		if (reasoning === undefined || reasoning === "off") {
			return {
				model: "m",
				thinking: { type: "disabled" },
				messages: [userTurn, { role: "user", content: "summarize the above" }],
			};
		}

		return {
			model: "m",
			thinking: { type: "adaptive" },
			output_config: { effort: "low" },
			messages: [
				userTurn,
				{ role: "system", content: [], output_config: { effort: "high" } },
				{ role: "user", content: "summarize the above" },
				{ role: "system", content: [], output_config: { effort: reasoning } },
			],
		};
	};

	const model = testModel("anthropic-messages", "test", "m");

	const outcome = await withCompactionHarness(
		{
			model,
			assistantMessage: assistantMessage(model),
			sessionLevel: "off",
			sessionId: "thinking-seam-session",
			onSummaryRequest: (streamOptions, streamModel) => {
				void streamOptions?.onPayload?.(encodeSummaryParams(streamOptions?.reasoning), streamModel);
			},
		},
		async (harness) => {
			await harness.contextHandler({ type: "context_with_system", messages: [harness.userMessage] }, harness.ctx);
			await harness.beforeProviderRequestHandler({ type: "before_provider_request", payload: capturedPayload }, harness.ctx);

			return harness.compact();
		},
	);

	assert.ok(outcome.compacted, "the cached path compacts instead of falling back to Pi");
	assert.equal(outcome.reasoning, "high");
	assert.equal(outcome.records.length, 1);

	const compact = outcome.records[0];

	assert.ok(compact && compact.event === "compact");
	assert.equal(compact.request?.thinking, "high");
});

// Under a Chain the session stays off while each routed request goes out at its Chain entry level.
// A claude-bridge request sends no payload for before_provider_request to read back, so the level the
// request went out at is read from the final assistant message at message_end: the partial message at
// message_start carries no thinkingLevel, and the agent loop stamps it on the final message.
test("a claude-bridge turn whose final message is at high while the session is off compacts at high through the bridge fork", async () => {
	const outcome = await compactAfterBridgeTurn(assistantMessage(bridgeModel(), "high"), "off");

	assert.ok(outcome.compacted, "the cached path compacts instead of falling back to Pi");
	assert.equal(outcome.reasoning, "high");
	assert.equal(outcome.traceThinking, "high");
	assert.equal(outcome.bridgeFork, true);
});

test("a claude-bridge turn whose final message carries no thinking level falls back to the session thinking level", async () => {
	const outcome = await compactAfterBridgeTurn(assistantMessage(bridgeModel()), "low");

	assert.ok(outcome.compacted, "the cached path compacts instead of falling back to Pi");
	assert.equal(outcome.reasoning, "low");
	assert.equal(outcome.traceThinking, "low");
});

// The level comes only from the final message: a partial that somehow carries one at
// message_start must not be captured, so a level-less final still falls back to the session.
test("a claude-bridge partial carrying a level does not set the captured level when the final message carries none", async () => {
	const outcome = await compactAfterBridgeTurn(
		assistantMessage(bridgeModel()),
		"low",
		assistantMessage(bridgeModel(), "high"),
	);

	assert.ok(outcome.compacted, "the cached path compacts instead of falling back to Pi");
	assert.equal(outcome.reasoning, "low");
	assert.equal(outcome.traceThinking, "low");
});

// Only the captured turn's final message sets the level: a final message naming another
// model must not overwrite the bridge capture, so the summary falls back to the session.
test("a claude-bridge final message from another model does not overwrite the captured thinking level", async () => {
	const outcome = await compactAfterBridgeTurn(assistantMessage(bridgeModel("another-model"), "high"), "low");

	assert.ok(outcome.compacted, "the cached path compacts instead of falling back to Pi");
	assert.equal(outcome.reasoning, "low");
	assert.equal(outcome.traceThinking, "low");
});

// Drives the real bridge event order: context_with_system, then message_start with the partial
// assistant message, then message_end with the final assistant message, then
// session_before_compact, and reports what the summary request was asked for. The bridge path
// sends with the fork header and no payload prefix, so the fake summary provider needs no
// payload matching. The partial defaults to the level-less message real claude-bridge turns
// produce at message_start.
async function compactAfterBridgeTurn(
	finalMessage: AssistantMessage,
	sessionLevel: ThinkingLevel,
	partialMessage: AssistantMessage = assistantMessage(bridgeModel()),
): Promise<{ compacted: boolean; reasoning: ThinkingLevel | undefined; traceThinking: string | undefined; bridgeFork: boolean | undefined }> {
	return withCompactionHarness(
		{
			model: bridgeModel(),
			assistantMessage: finalMessage,
			sessionLevel,
			sessionId: "bridge-thinking-session",
		},
		async (harness) => {
			await harness.contextHandler({ type: "context_with_system", messages: [harness.userMessage] }, harness.ctx);
			await harness.messageStartHandler({ type: "message_start", message: partialMessage }, harness.ctx);
			await harness.messageEndHandler({ type: "message_end", message: finalMessage }, harness.ctx);

			const outcome = await harness.compact();
			const compact = outcome.records[0];
			const compactRequest = compact?.event === "compact" ? compact.request : undefined;

			return {
				compacted: outcome.compacted,
				reasoning: outcome.reasoning,
				traceThinking: compactRequest?.thinking,
				bridgeFork: compactRequest?.bridgeFork,
			};
		},
	);
}
