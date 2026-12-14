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

// A Chain entry sends the physical request at high while the session stays off. The provider payload
// below is that request as an Anthropic mid-conversation model sends it: the top-level effort stays
// pinned at low and the sent level travels in the trailing system marker.
test("a captured request sent at high while the session is off compacts at high with a matching prefix", async () => {
	const dir = mkdtempSync(join(tmpdir(), "cached-compaction-thinking-"));
	const before = process.env.PI_CODING_AGENT_DIR;
	process.env.PI_CODING_AGENT_DIR = dir;

	try {
		const userMessage: AgentMessage = { role: "user", content: "fix the bug", timestamp: 1 };

		const assistantMessage: AgentMessage = {
			role: "assistant",
			content: [{ type: "text", text: "done" }],
			timestamp: Date.now(),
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

		const entries = [
			{ type: "message", id: "u1", parentId: null, timestamp: "", message: userMessage },
			{ type: "message", id: "a1", parentId: "u1", timestamp: "", message: assistantMessage },
		] as Array<SessionEntry>;

		const userTurn = { role: "user", content: [{ type: "text", text: "hi" }] };

		const capturedPayload = {
			model: "m",
			thinking: { type: "adaptive" },
			output_config: { effort: "low" },
			messages: [userTurn, { role: "system", content: [], output_config: { effort: "high" } }],
		};

		const model: Model<Api> | undefined = {
			api: "anthropic-messages",
			baseUrl: "https://test.example",
			contextWindow: 100_000,
			cost: { input: 1, output: 2, cacheRead: 3, cacheWrite: 4 },
			id: "m",
			input: ["text"],
			maxTokens: 10_000,
			name: "Test Model",
			promptCache: { short: 300, long: 3600 },
			provider: "test",
			reasoning: true,
		};

		let seenReasoning: ThinkingLevel | undefined;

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

		const response: AssistantMessage = {
			role: "assistant",
			content: [{ type: "text", text: "## Goal\nSummarized." }],
			api: "anthropic-messages",
			provider: "test",
			model: "m",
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

		let contextHandler: ExtensionHandler<ContextWithSystemEvent, ContextEventResult> | undefined;
		let requestHandler: ExtensionHandler<BeforeProviderRequestEvent, BeforeProviderRequestEventResult> | undefined;
		let compactHandler: ExtensionHandler<SessionBeforeCompactEvent, SessionBeforeCompactResult> | undefined;

		function testOn(event: "context_with_system", handler: ExtensionHandler<ContextWithSystemEvent, ContextEventResult>): () => void;
		function testOn(event: "before_provider_request", handler: ExtensionHandler<BeforeProviderRequestEvent, BeforeProviderRequestEventResult>): () => void;
		function testOn(event: "session_before_compact", handler: ExtensionHandler<SessionBeforeCompactEvent, SessionBeforeCompactResult>): () => void;
		function testOn(
			event: string,
			handler:
				| ExtensionHandler<ContextWithSystemEvent, ContextEventResult>
				| ExtensionHandler<BeforeProviderRequestEvent, BeforeProviderRequestEventResult>
				| ExtensionHandler<SessionBeforeCompactEvent, SessionBeforeCompactResult>,
		): () => void {
			if (event === "context_with_system") {
				contextHandler = handler as ExtensionHandler<ContextWithSystemEvent, ContextEventResult>;
			} else if (event === "before_provider_request") {
				requestHandler = handler as ExtensionHandler<BeforeProviderRequestEvent, BeforeProviderRequestEventResult>;
			} else if (event === "session_before_compact") {
				compactHandler = handler as ExtensionHandler<SessionBeforeCompactEvent, SessionBeforeCompactResult>;
			}

			return () => {};
		}

		const ctx = {
			cwd: dir,
			hasUI: false,
			model,
			sessionManager: {
				getBranch: (): Array<SessionEntry> => entries,
				getSessionId: (): string => "thinking-seam-session",
				getSessionFile: (): string | undefined => join(dir, "sessions", "thinking-seam.jsonl"),
			} as ExtensionContext["sessionManager"],
			modelRegistry: {
				find: (_provider: string, _modelId: string): Model<Api> | undefined => model,
				streamSimple: (streamModel: Model<Api>, _context: Context, options?: ModelsSimpleStreamOptions) => {
					seenReasoning = options?.reasoning;

					const params = encodeSummaryParams(options?.reasoning);
					void options?.onPayload?.(params, streamModel);

					return { result: () => Promise.resolve(response) };
				},
			} as ExtensionContext["modelRegistry"],
		} as ExtensionContext;

		const pi = {
			on: testOn,
			getThinkingLevel: (): ThinkingLevel => "off",
			registerEntryRenderer: <T>(_customType: string, _renderer: EntryRenderer<T>): void => {},
			registerCommand: (_name: string, _options: Omit<RegisteredCommand, "name" | "sourceInfo">): void => {},
			appendEntry: <T>(_customType: string, _data?: T): void => {},
		} as ExtensionAPI;

		cachedCompaction(pi);

		assert.ok(contextHandler);
		assert.ok(requestHandler);
		assert.ok(compactHandler);

		await contextHandler({ type: "context_with_system", messages: [userMessage] }, ctx);
		await requestHandler({ type: "before_provider_request", payload: capturedPayload }, ctx);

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

		assert.ok(compactResult !== undefined && "compaction" in compactResult, "the cached path compacts instead of falling back to Pi");
		assert.equal(seenReasoning, "high");

		// The trace path follows PI_CODING_AGENT_DIR at write time, so this run's record is the only line in
		// the temporary folder's trace file, whatever earlier runs wrote elsewhere.
		const records = readTraces("thinking-seam-session", 10);

		assert.equal(records.length, 1);
		const compact = records[0];

		assert.ok(compact && compact.event === "compact");
		assert.equal(compact.request?.thinking, "high");
	} finally {
		if (before === undefined) {delete process.env.PI_CODING_AGENT_DIR;}
		else {process.env.PI_CODING_AGENT_DIR = before;}
	}
});

// Under a Chain the session stays off while each routed request goes out at its Chain entry level.
// A claude-bridge request sends no payload for before_provider_request to read back, so the level the
// request went out at is read from the final assistant message at message_end: the partial message at
// message_start carries no thinkingLevel, and the agent loop stamps it on the final message.
test("a claude-bridge turn whose final message is at high while the session is off compacts at high through the bridge fork", async () => {
	const outcome = await compactAfterBridgeTurn(bridgeAssistantMessage("high"), "off");

	assert.ok(outcome.compacted, "the cached path compacts instead of falling back to Pi");
	assert.equal(outcome.reasoning, "high");
	assert.equal(outcome.traceThinking, "high");
	assert.equal(outcome.bridgeFork, true);
});

test("a claude-bridge turn whose final message carries no thinking level falls back to the session thinking level", async () => {
	const outcome = await compactAfterBridgeTurn(bridgeAssistantMessage(), "low");

	assert.ok(outcome.compacted, "the cached path compacts instead of falling back to Pi");
	assert.equal(outcome.reasoning, "low");
	assert.equal(outcome.traceThinking, "low");
});

// A claude-bridge assistant message. The two bridge tests build theirs here so they differ only in
// the level they pass, or pass none for the fallback case.
function bridgeAssistantMessage(thinkingLevel?: ThinkingLevel): AssistantMessage {
	const message: AssistantMessage = {
		role: "assistant",
		content: [{ type: "text", text: "done" }],
		timestamp: Date.now(),
		api: "claude-bridge",
		provider: "claude-bridge",
		model: "claude-haiku-5-5",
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

// Drives the real bridge event order: context_with_system, then message_start with a level-less
// partial assistant message, then message_end with the final assistant message, then
// session_before_compact, and reports what the summary request was asked for. The bridge path
// sends with the fork header and no payload prefix, so the fake summary provider needs no
// payload matching.
async function compactAfterBridgeTurn(
	finalMessage: AssistantMessage,
	sessionLevel: ThinkingLevel,
): Promise<{ compacted: boolean; reasoning: ThinkingLevel | undefined; traceThinking: string | undefined; bridgeFork: boolean | undefined }> {
	const dir = mkdtempSync(join(tmpdir(), "cached-compaction-bridge-thinking-"));
	const before = process.env.PI_CODING_AGENT_DIR;
	process.env.PI_CODING_AGENT_DIR = dir;

	try {
		const userMessage: AgentMessage = { role: "user", content: "fix the bug", timestamp: 1 };

		const entries = [
			{ type: "message", id: "u1", parentId: null, timestamp: "", message: userMessage },
			{ type: "message", id: "a1", parentId: "u1", timestamp: "", message: finalMessage },
		] as Array<SessionEntry>;

		const model: Model<Api> | undefined = {
			api: "claude-bridge",
			baseUrl: "https://test.example",
			contextWindow: 100_000,
			cost: { input: 1, output: 2, cacheRead: 3, cacheWrite: 4 },
			id: "claude-haiku-5-5",
			input: ["text"],
			maxTokens: 10_000,
			name: "Test Model",
			promptCache: { short: 300, long: 3600 },
			provider: "claude-bridge",
			reasoning: true,
		};

		const response: AssistantMessage = {
			role: "assistant",
			content: [{ type: "text", text: "## Goal\nSummarized." }],
			api: "claude-bridge",
			provider: "claude-bridge",
			model: "claude-haiku-5-5",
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

		// The handlers this helper drives, one per event in the bridge turn order.
		type BridgeTurnHandler =
			| ExtensionHandler<ContextWithSystemEvent, ContextEventResult>
			| ExtensionHandler<MessageStartEvent>
			| ExtensionHandler<MessageEndEvent, MessageEndEventResult>
			| ExtensionHandler<SessionBeforeCompactEvent, SessionBeforeCompactResult>;

		const handlers = new Map<string, BridgeTurnHandler>();

		const ctx = {
			cwd: dir,
			hasUI: false,
			model,
			sessionManager: {
				getBranch: (): Array<SessionEntry> => entries,
				getSessionId: (): string => "bridge-thinking-session",
				getSessionFile: (): string | undefined => join(dir, "sessions", "bridge-thinking.jsonl"),
			} as ExtensionContext["sessionManager"],
			modelRegistry: {
				find: (_provider: string, _modelId: string): Model<Api> | undefined => model,
				streamSimple: (_streamModel: Model<Api>, _context: Context, options?: ModelsSimpleStreamOptions) => {
					seenReasoning = options?.reasoning;

					return { result: () => Promise.resolve(response) };
				},
			} as ExtensionContext["modelRegistry"],
		} as ExtensionContext;

		const pi = {
			on: (event: string, handler: BridgeTurnHandler): (() => void) => {
				handlers.set(event, handler);

				return () => {};
			},
			getThinkingLevel: (): ThinkingLevel => sessionLevel,
			registerEntryRenderer: <T>(_customType: string, _renderer: EntryRenderer<T>): void => {},
			registerCommand: (_name: string, _options: Omit<RegisteredCommand, "name" | "sourceInfo">): void => {},
			appendEntry: <T>(_customType: string, _data?: T): void => {},
		} as ExtensionAPI;

		cachedCompaction(pi);

		const contextHandler = handlers.get("context_with_system") as ExtensionHandler<ContextWithSystemEvent, ContextEventResult> | undefined;
		const messageStartHandler = handlers.get("message_start") as ExtensionHandler<MessageStartEvent> | undefined;
		const messageEndHandler = handlers.get("message_end") as ExtensionHandler<MessageEndEvent, MessageEndEventResult> | undefined;
		const compactHandler = handlers.get("session_before_compact") as ExtensionHandler<SessionBeforeCompactEvent, SessionBeforeCompactResult> | undefined;

		assert.ok(contextHandler);
		assert.ok(messageStartHandler);
		assert.ok(messageEndHandler);
		assert.ok(compactHandler);

		await contextHandler({ type: "context_with_system", messages: [userMessage] }, ctx);
		await messageStartHandler({ type: "message_start", message: bridgeAssistantMessage() }, ctx);
		await messageEndHandler({ type: "message_end", message: finalMessage }, ctx);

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

		const records = readTraces("bridge-thinking-session", 10);
		const compact = records[0];
		const compactRequest = compact?.event === "compact" ? compact.request : undefined;

		return {
			compacted: compactResult !== undefined && "compaction" in compactResult,
			reasoning: seenReasoning,
			traceThinking: compactRequest?.thinking,
			bridgeFork: compactRequest?.bridgeFork,
		};
	} finally {
		if (before === undefined) {delete process.env.PI_CODING_AGENT_DIR;}
		else {process.env.PI_CODING_AGENT_DIR = before;}

		rmSync(dir, { recursive: true, force: true });
	}
}
