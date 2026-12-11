import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { ThinkingLevel } from "@earendil-works/pi-agent-core";
import type { AssistantMessage, Model } from "@earendil-works/pi-ai";
import type {
	EntryRenderer,
	ExtensionAPI,
	ExtensionContext,
	ExtensionHandler,
	RegisteredCommand,
	SessionEntry,
	SessionShutdownEvent,
	SessionStartEvent,
} from "@earendil-works/pi-coding-agent";
import cachedCompaction from "../index.ts";

// The Spec's seam for the off warning: settings.json turns Pi's automatic compaction off and the
// extension's tick, not just the pure countdownStatus decision, puts 'auto-compact off' in the
// status Pi's footer draws.
test("with compaction.enabled false in settings.json the tick shows 'auto-compact off'", async () => {
	const dir = mkdtempSync(join(tmpdir(), "pcc-auto-compact-off-"));
	const beforeAgentDir = process.env.PI_CODING_AGENT_DIR;
	process.env.PI_CODING_AGENT_DIR = dir;
	writeFileSync(join(dir, "settings.json"), JSON.stringify({ compaction: { enabled: false } }));

	try {
		const model: Model<"anthropic-messages"> = {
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

		const assistantMessage: AssistantMessage = {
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

		const entries = [{ type: "message", id: "a1", parentId: null, timestamp: "", message: assistantMessage }] as Array<SessionEntry>;
		const statuses = new Map<string, string | undefined>();

		const handlers = new Map<string, ExtensionHandler<SessionStartEvent> | ExtensionHandler<SessionShutdownEvent>>();

		const ctx = {
			cwd: dir,
			hasUI: true,
			isProjectTrusted: (): boolean => false,
			model,
			sessionManager: {
				getBranch: (): Array<SessionEntry> => entries,
				getSessionId: (): string => "auto-compact-off-session",
				getSessionFile: (): string | undefined => join(dir, "sessions", "auto-compact-off.jsonl"),
			} as ExtensionContext["sessionManager"],
			modelRegistry: {
				find: (_provider: string, _modelId: string): Model<"anthropic-messages"> => model,
			} as ExtensionContext["modelRegistry"],
		} as ExtensionContext;

		// Only the UI the tick touches: recording the status it sets and colouring the warning.
		Object.defineProperty(ctx, "ui", {
			value: {
				setStatus: (key: string, text: string | undefined): void => {
					statuses.set(key, text);
				},
				notify: (): void => {},
				theme: {
					fg: (tone: string, text: string): string => (tone === "warning" ? `\u001b[33m${text}\u001b[39m` : text),
				},
			},
		});

		const pi = {
			on: (event: string, handler: ExtensionHandler<SessionStartEvent> | ExtensionHandler<SessionShutdownEvent>): (() => void) => {
				handlers.set(event, handler);

				return () => {};
			},
			getThinkingLevel: (): ThinkingLevel => "off",
			registerEntryRenderer: <T>(_customType: string, _renderer: EntryRenderer<T>): void => {},
			registerCommand: (_name: string, _options: Omit<RegisteredCommand, "name" | "sourceInfo">): void => {},
			appendEntry: <T>(_customType: string, _data?: T): void => {},
		} as ExtensionAPI;

		cachedCompaction(pi);

		const sessionStartHandler = handlers.get("session_start") as ExtensionHandler<SessionStartEvent> | undefined;
		assert.ok(sessionStartHandler, "the extension registers a session_start handler");
		await sessionStartHandler({ type: "session_start", reason: "startup" }, ctx);

		const shown = statuses.get("cached-compaction");
		assert.ok(shown?.includes("auto-compact off"), `the tick's status is the off warning, got ${shown}`);

		const sessionShutdownHandler = handlers.get("session_shutdown") as ExtensionHandler<SessionShutdownEvent> | undefined;
		assert.ok(sessionShutdownHandler, "the extension registers a session_shutdown handler");
		await sessionShutdownHandler({ type: "session_shutdown", reason: "quit" }, ctx);
	} finally {
		if (beforeAgentDir === undefined) {delete process.env.PI_CODING_AGENT_DIR;}
		else {process.env.PI_CODING_AGENT_DIR = beforeAgentDir;}

		rmSync(dir, { recursive: true });
	}
});
