import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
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

		const records = readTraces("thinking-seam-session", 10);

		// The trace file is shared across runs: its path binds at import time, before this test redirects
		// PI_CODING_AGENT_DIR, so stale records for this session survive. Pick this run's record by its temp dir.
		const compact = records.findLast((record) => record.event === "compact" && record.cwd === dir);
		assert.ok(compact && compact.event === "compact");
		assert.equal(compact.request?.thinking, "high");
	} finally {
		if (before === undefined) {delete process.env.PI_CODING_AGENT_DIR;}
		else {process.env.PI_CODING_AGENT_DIR = before;}
	}
});
