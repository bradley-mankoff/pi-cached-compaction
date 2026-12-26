import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { Api, AssistantMessage, Message, Model, SimpleStreamOptions, TranscriptContext } from "@earendil-works/pi-ai";
import { createAssistantMessageEventStream } from "@earendil-works/pi-ai";
import type { AgentSession, ExtensionAPI, ExtensionContext, SessionEntry } from "@earendil-works/pi-coding-agent";
import { createAgentSession, DefaultResourceLoader, ModelRuntime, SessionManager } from "@earendil-works/pi-coding-agent";
import cachedCompaction from "../index.ts";
import { readTraces } from "../trace.ts";
import type { TraceRecord } from "../trace.ts";

// The seam for this behavior is a real pi session with this add-on loaded, a small sender add-on
// made for the test, and a stand-in provider that reports a chosen token count for the turn it
// answers. The sender emits cached-compaction:before-model-change on pi's event bus when the
// session settles, records whether waitFor was called and what the promise resolved with, and
// snapshots whether a compaction entry was already in the session at that moment.

const CHANNEL = "cached-compaction:before-model-change";

const fakeModel: Model<"anthropic-messages"> = {
	api: "anthropic-messages",
	baseUrl: "https://test.example",
	contextWindow: 1_000_000,
	cost: { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 },
	id: "fake-model",
	input: ["text"],
	maxTokens: 8192,
	name: "Fake Model",
	promptCache: { short: 300, long: 3600 },
	provider: "test",
	reasoning: false,
};

const nextModelRef = { provider: "test", id: "next-model" };

interface ModelRef {
	provider: string;
	id: string;
}

interface BeforeModelChangeResult {
	compacted: boolean;
	reason?: string;
}

type SummaryMode = "ok" | "fail" | "hang";

interface FakeProviderOptions {
	tokens: number;
	cached: boolean;
	summary: SummaryMode;
}

function messageText(message: Message): string {
	if (message.role === "system") {
		const content = Array.isArray(message.content) ? message.content.map((block) => block.text).join("") : message.content;

		return [content, ...Object.values(message.sections ?? {}).filter((section): section is string => Boolean(section))].filter(Boolean).join("\n");
	}

	if (!Array.isArray(message.content)) {return message.content;}

	return message.content
		.map((block) => {
			if (block.type === "text") {return block.text;}

			if (block.type === "thinking") {return block.thinking;}

			if (block.type === "toolCall") {return `[tool call: ${block.name} ${JSON.stringify(block.arguments)}]`;}

			if (block.type === "image") {return "[image]";}

			return "";
		})
		.join("\n");
}

function zeroUsage() {
	return { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cacheWrite1h: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };
}

function normalUsage(options: FakeProviderOptions) {
	const output = 5;
	const cacheWrite = options.cached ? 100 : 0;
	const cacheRead = options.cached ? options.tokens - 100 - output : 0;

	return {
		input: options.tokens - output - cacheRead - cacheWrite,
		output,
		cacheRead,
		cacheWrite,
		cacheWrite1h: 0,
		totalTokens: options.tokens,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
	};
}

// The stand-in provider. It builds every request's payload from the request's own messages in
// one fixed way, so a summary request repeats the captured request's prefix the way a real
// provider's payload does, and it calls onPayload like a real provider must. A request is a
// summary when it carries this add-on's kept-start instruction or Pi's summarization system
// prompt; every other request is the session's own turn and reports the chosen token count.
function fakeProviderExtension(options: FakeProviderOptions) {
	const streamSimple = (model: Model<Api>, context: TranscriptContext, streamOptions?: SimpleStreamOptions) => {
		const stream = createAssistantMessageEventStream();
		const texts = context.messages.map(messageText);
		const allText = texts.join("\n");
		const isSummary = allText.includes("<kept-start>") || (texts[0]?.startsWith("You are a context summarization assistant") ?? false);

		const message: AssistantMessage = {
			role: "assistant",
			content: [],
			api: model.api,
			provider: model.provider,
			model: model.id,
			usage: isSummary ? { ...zeroUsage(), input: 100, output: 10, totalTokens: 110 } : normalUsage(options),
			stopReason: "stop",
			timestamp: Date.now(),
		};

		void (async () => {
			try {
				if (streamOptions?.onPayload) {
					await streamOptions.onPayload({ model: model.id, messages: context.messages.map((entry) => ({ role: entry.role, content: messageText(entry) })) }, model);
				}
			} catch (error) {
				message.stopReason = "error";
				message.errorMessage = error instanceof Error ? error.message : String(error);
				stream.push({ type: "error", reason: "error", error: message });
				stream.end();

				return;
			}

			stream.push({ type: "start", partial: message });

			if (isSummary && options.summary === "hang") {
				const signal = streamOptions?.signal;

				await new Promise<void>((resolve) => {
					if (signal?.aborted) {resolve();}
					else {signal?.addEventListener("abort", () => resolve(), { once: true });}
				});
				message.stopReason = "aborted";
				message.errorMessage = "Request aborted";
				stream.push({ type: "error", reason: "aborted", error: message });
				stream.end();

				return;
			}

			if (isSummary && options.summary === "fail") {
				message.stopReason = "error";
				message.errorMessage = "fake summary failed";
				stream.push({ type: "error", reason: "error", error: message });
				stream.end();

				return;
			}

			const text = isSummary ? "## Goal\nSummarized earlier work." : "done";
			const block = { type: "text" as const, text: "" };

			message.content = [block];
			stream.push({ type: "text_start", contentIndex: 0, partial: message });
			block.text = text;
			stream.push({ type: "text_delta", contentIndex: 0, delta: text, partial: message });
			stream.push({ type: "text_end", contentIndex: 0, content: text, partial: message });
			stream.push({ type: "done", reason: "stop", message });
			stream.end();
		})();

		return stream;
	};

	return (pi: ExtensionAPI) => {
		pi.registerProvider("test", {
			name: "Test",
			baseUrl: "https://test.example",
			apiKey: "test-key",
			api: "anthropic-messages",
			models: [
				{ id: fakeModel.id, name: fakeModel.name, reasoning: false, input: ["text"], cost: fakeModel.cost, contextWindow: fakeModel.contextWindow, maxTokens: fakeModel.maxTokens },
				{ id: nextModelRef.id, name: "Next Model", reasoning: false, input: ["text"], cost: fakeModel.cost, contextWindow: fakeModel.contextWindow, maxTokens: fakeModel.maxTokens },
			],
			streamSimple,
		});
	};
}

interface SenderRecord {
	armed: boolean;
	started: boolean;
	waitForCalls: number;
	timedOut: boolean;
	moved: boolean;
	result: BeforeModelChangeResult | undefined;
	compactionPresentAtResolution: boolean | undefined;
	outcomeKnown: Promise<void>;
	resolveOutcome: () => void;
}

function noop(): void {}

function senderRecord(): SenderRecord {
	let resolveOutcome: () => void = noop;

	const outcomeKnown = new Promise<void>((resolve) => {
		resolveOutcome = resolve;
	});

	return {
		armed: false,
		started: false,
		waitForCalls: 0,
		timedOut: false,
		moved: false,
		result: undefined,
		compactionPresentAtResolution: undefined,
		outcomeKnown,
		resolveOutcome,
	};
}

interface SenderEvent {
	sessionId: string;
	from: ModelRef;
	to?: ModelRef;
	waitFor: (promise: Promise<BeforeModelChangeResult>) => void;
}

interface SenderOptions {
	to: ModelRef;
	timeoutMs?: number;
	sessionId?: (ctx: ExtensionContext) => string;
	omitTo?: boolean;
}

// The sender add-on made for the test. It follows the README's example sender: emit the event
// with a waitFor that captures the promise, move at once when waitFor was never called, and
// otherwise race the promise against its own time limit, calling ctx.abort() when the limit
// runs out. Around that it only records what happened, for the test to judge.
function senderExtension(record: SenderRecord, options: SenderOptions) {
	return (pi: ExtensionAPI) => {
		pi.on("agent_settled", (_event, ctx) => {
			if (!record.armed || record.started) {return;}

			record.started = true;
			void (async () => {
				if (!ctx.model) {return;}

				let waiting: Promise<BeforeModelChangeResult> | undefined;

				const event: SenderEvent = {
					sessionId: options.sessionId?.(ctx) ?? ctx.sessionManager.getSessionId(),
					from: { provider: ctx.model.provider, id: ctx.model.id },
					waitFor: (promise) => {
						record.waitForCalls++;
						waiting = promise;
						void promise.then((result) => {
							record.result = result;
							record.compactionPresentAtResolution = ctx.sessionManager.getBranch().some((entry) => entry.type === "compaction");
							record.resolveOutcome();
						});
					},
				};

				if (!options.omitTo) {event.to = options.to;}

				pi.events.emit(CHANNEL, event);

				if (!waiting) {
					record.moved = true;
					record.resolveOutcome();

					return;
				}

				let timer: ReturnType<typeof setTimeout> | undefined;

				const timedOut = new Promise<undefined>((resolve) => {
					timer = setTimeout(() => {
						record.timedOut = true;
						ctx.abort();
						resolve(undefined);
					}, options.timeoutMs ?? 5 * 60 * 1000);
				});

				try {
					await Promise.race([waiting, timedOut]);
				} finally {
					clearTimeout(timer);
				}

				record.moved = true;
			})();
		});
	};
}

interface HarnessOptions {
	tokens: number;
	cached: boolean;
	keepRecentTokens?: number;
	summary?: SummaryMode;
	autoCompaction?: boolean;
	loadExtension?: boolean;
	sender?: SenderOptions;
}

interface Harness {
	session: AgentSession;
	record: SenderRecord;
	compactionEntries: () => Array<SessionEntry>;
	traces: () => Array<TraceRecord>;
}

function seedText(label: string): string {
	return `${label}. `.repeat(400);
}

async function withSession(options: HarnessOptions, run: (harness: Harness) => Promise<void>): Promise<void> {
	const dir = mkdtempSync(join(tmpdir(), "pcc-before-model-change-"));
	const agentDir = join(dir, "agent");
	const cwd = join(dir, "project");

	mkdirSync(agentDir, { recursive: true });
	mkdirSync(cwd, { recursive: true });

	const beforeAgentDir = process.env.PI_CODING_AGENT_DIR;

	process.env.PI_CODING_AGENT_DIR = agentDir;
	writeFileSync(
		join(agentDir, "settings.json"),
		JSON.stringify({
			cacheWarming: "off",
			compaction: { enabled: options.autoCompaction ?? true, keepRecentTokens: options.keepRecentTokens ?? 1000, reserveTokens: 16_384 },
			cachedCompaction: { cacheRetention: "short", compactBeforeExpiry: true, minContextTokens: 140_000, countdown: "remaining" },
			retry: { enabled: false },
		}),
	);

	const sessionManager = SessionManager.inMemory(cwd);
	const seededAt = Date.now() - 60_000;

	for (const [index, label] of ["seeded question one", "seeded question two"].entries()) {
		const userAt = seededAt + index * 20_000;

		sessionManager.appendMessage({ role: "user", content: seedText(label), timestamp: userAt });
		sessionManager.appendMessage({
			role: "assistant",
			content: [{ type: "text", text: seedText(`seeded answer ${index + 1}`) }],
			api: fakeModel.api,
			provider: fakeModel.provider,
			model: fakeModel.id,
			usage: { input: 5000, output: 100, cacheRead: 0, cacheWrite: 0, cacheWrite1h: 0, totalTokens: 5100, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
			stopReason: "stop",
			timestamp: userAt + 1000,
		});
	}

	const record = senderRecord();
	const modelRuntime = await ModelRuntime.create({ authPath: join(agentDir, "auth.json"), modelsPath: join(agentDir, "models.json") });

	const resourceLoader = new DefaultResourceLoader({
		cwd,
		agentDir,
		extensionFactories: [
			fakeProviderExtension({ tokens: options.tokens, cached: options.cached, summary: options.summary ?? "ok" }),
			...(options.loadExtension === false ? [] : [cachedCompaction]),
			senderExtension(record, options.sender ?? { to: nextModelRef }),
		],
	});

	await resourceLoader.reload();

	const { session } = await createAgentSession({
		cwd,
		agentDir,
		model: fakeModel,
		modelRuntime,
		resourceLoader,
		sessionManager,
		thinkingLevel: "off",
		noTools: "all",
	});

	const harness: Harness = {
		session,
		record,
		compactionEntries: () => sessionManager.getBranch().filter((entry) => entry.type === "compaction"),
		traces: () => readTraces(sessionManager.getSessionId(), 20),
	};

	try {
		await run(harness);
	} finally {
		session.dispose();
		await modelRuntime.dispose();

		if (beforeAgentDir === undefined) {delete process.env.PI_CODING_AGENT_DIR;}
		else {process.env.PI_CODING_AGENT_DIR = beforeAgentDir;}

		rmSync(dir, { recursive: true, force: true });
	}
}

async function awaitOutcome(record: SenderRecord): Promise<void> {
	let timer: ReturnType<typeof setTimeout> | undefined;

	const timedOut = new Promise<never>((_resolve, reject) => {
		timer = setTimeout(() => reject(new Error("the sender's promise never resolved")), 15_000);
		timer.unref();
	});

	try {
		await Promise.race([record.outcomeKnown, timedOut]);
	} finally {
		clearTimeout(timer);
	}
}

test("at 150,000 tokens the event leads to one cached compaction, resolved only after its entry is in the session", async () => {
	await withSession({ tokens: 150_000, cached: true }, async (harness) => {
		harness.record.armed = true;
		await harness.session.prompt("next step");
		await awaitOutcome(harness.record);

		assert.equal(harness.record.waitForCalls, 1, "this add-on called waitFor once");
		assert.equal(harness.record.result?.compacted, true, `the promise resolved compacted, got ${JSON.stringify(harness.record.result)}`);
		assert.equal(harness.record.compactionPresentAtResolution, true, "a compaction entry was in the session when the promise resolved");
		assert.equal(harness.compactionEntries().length, 1, "the session holds exactly one compaction entry");

		const compact = harness.traces().find((entry) => entry.event === "compact");

		assert.ok(compact?.event === "compact");
		assert.equal(compact.trigger, "before-model-change", "the log names the move as the trigger");
		assert.equal(compact.outcome, "cached", "the compaction took the cached path");
	});
});

test("at 20,000 tokens the promise resolves not compacted with a reason and no compaction entry", async () => {
	await withSession({ tokens: 20_000, cached: true }, async (harness) => {
		harness.record.armed = true;
		await harness.session.prompt("next step");
		await awaitOutcome(harness.record);

		assert.equal(harness.record.waitForCalls, 1, "this add-on answered the event");
		assert.equal(harness.record.result?.compacted, false, `the promise resolved not compacted, got ${JSON.stringify(harness.record.result)}`);
		assert.match(harness.record.result?.reason ?? "", /under minContextTokens/, "the reason names the size rule");
		assert.equal(harness.compactionEntries().length, 0, "the session holds no compaction entry");
	});
});

test("at 150,000 tokens with Pi's Auto-compact off the promise resolves not compacted with a reason and no compaction entry", async () => {
	await withSession({ tokens: 150_000, cached: true, autoCompaction: false }, async (harness) => {
		harness.record.armed = true;
		await harness.session.prompt("next step");
		await awaitOutcome(harness.record);

		assert.equal(harness.record.result?.compacted, false, `the promise resolved not compacted, got ${JSON.stringify(harness.record.result)}`);
		assert.match(harness.record.result?.reason ?? "", /automatic compaction is off/, "the reason names the Auto-compact setting");
		assert.equal(harness.compactionEntries().length, 0, "the session holds no compaction entry");
	});
});

test("with this add-on not loaded a sender written like the README's example finds waitFor never called and goes on at once", async () => {
	await withSession({ tokens: 150_000, cached: true, loadExtension: false }, async (harness) => {
		harness.record.armed = true;
		await harness.session.prompt("next step");
		await awaitOutcome(harness.record);

		assert.equal(harness.record.waitForCalls, 0, "waitFor was never called");
		assert.equal(harness.record.moved, true, "the sender went on without waiting");
		assert.equal(harness.record.result, undefined, "no promise ever resolved");
		assert.equal(harness.compactionEntries().length, 0, "the session holds no compaction entry");
	});
});

test("at 150,000 tokens with no usable prompt cache Pi's own compaction runs and the promise resolves compacted", async () => {
	await withSession({ tokens: 150_000, cached: false }, async (harness) => {
		harness.record.armed = true;
		await harness.session.prompt("next step");
		await awaitOutcome(harness.record);

		assert.equal(harness.record.result?.compacted, true, `the promise resolved compacted, got ${JSON.stringify(harness.record.result)}`);
		assert.equal(harness.record.compactionPresentAtResolution, true, "a compaction entry was in the session when the promise resolved");
		assert.equal(harness.compactionEntries().length, 1, "the session holds exactly one compaction entry");

		const compact = harness.traces().find((entry) => entry.event === "compact");

		assert.ok(compact?.event === "compact");
		assert.equal(compact.trigger, "before-model-change", "the log names the move as the trigger");
		assert.equal(compact.outcome, "fallback", "the cached path fell back to Pi's compaction");
		assert.match(compact.reason ?? "", /did not use the prompt cache/, "the log records why the cached path was not used");
	});
});

test("when the compaction fails the promise resolves not compacted with a reason and no compaction entry", async () => {
	await withSession({ tokens: 150_000, cached: true, summary: "fail" }, async (harness) => {
		harness.record.armed = true;
		await harness.session.prompt("next step");
		await awaitOutcome(harness.record);

		assert.equal(harness.record.result?.compacted, false, `the promise resolved not compacted, got ${JSON.stringify(harness.record.result)}`);
		assert.match(harness.record.result?.reason ?? "", /fail/i, "the reason says the compaction failed");
		assert.equal(harness.compactionEntries().length, 0, "the session holds no compaction entry");
	});
});

test("when the sender cancels the compaction with ctx.abort() at its time limit the promise resolves not compacted with a reason and no compaction entry", async () => {
	await withSession({ tokens: 150_000, cached: true, summary: "hang", sender: { to: nextModelRef, timeoutMs: 100 } }, async (harness) => {
		harness.record.armed = true;
		await harness.session.prompt("next step");
		await awaitOutcome(harness.record);

		assert.equal(harness.record.timedOut, true, "the sender reached its own time limit");
		assert.equal(harness.record.moved, true, "the sender went on at its time limit");
		assert.equal(harness.record.result?.compacted, false, `the promise resolved not compacted, got ${JSON.stringify(harness.record.result)}`);
		assert.match(harness.record.result?.reason ?? "", /cancelled/, "the reason says the compaction was cancelled");
		assert.equal(harness.compactionEntries().length, 0, "the session holds no compaction entry");
	});
});

test("when from and to are the same model the promise resolves not compacted with a reason and no compaction entry", async () => {
	await withSession({ tokens: 150_000, cached: true, sender: { to: { provider: "test", id: "fake-model" } } }, async (harness) => {
		harness.record.armed = true;
		await harness.session.prompt("next step");
		await awaitOutcome(harness.record);

		assert.equal(harness.record.result?.compacted, false, `the promise resolved not compacted, got ${JSON.stringify(harness.record.result)}`);
		assert.match(harness.record.result?.reason ?? "", /not changing/, "the reason says the model is not changing");
		assert.equal(harness.compactionEntries().length, 0, "the session holds no compaction entry");
	});
});

test("an event for another session is ignored and the sender goes on at once", async () => {
	await withSession({ tokens: 150_000, cached: true, sender: { to: nextModelRef, sessionId: () => "another-session" } }, async (harness) => {
		harness.record.armed = true;
		await harness.session.prompt("next step");
		await awaitOutcome(harness.record);

		assert.equal(harness.record.waitForCalls, 0, "waitFor was never called");
		assert.equal(harness.record.moved, true, "the sender went on without waiting");
		assert.equal(harness.compactionEntries().length, 0, "the session holds no compaction entry");
	});
});

test("an event lacking the to model is ignored and the sender goes on at once", async () => {
	await withSession({ tokens: 150_000, cached: true, sender: { to: nextModelRef, omitTo: true } }, async (harness) => {
		harness.record.armed = true;
		await harness.session.prompt("next step");
		await awaitOutcome(harness.record);

		assert.equal(harness.record.waitForCalls, 0, "waitFor was never called");
		assert.equal(harness.record.moved, true, "the sender went on without waiting");
		assert.equal(harness.compactionEntries().length, 0, "the session holds no compaction entry");
	});
});

// The provider reports 150,000 tokens, so this add-on's rule says compact. But Pi keeps the
// last 20,000 tokens and the seeded conversation's actual messages fit inside that, so Pi
// refuses before session_before_compact ever runs: there is nothing outside the kept part
// to summarize. The failed log record must still name the move as its trigger, not /compact.
test("when Pi refuses a move's compaction before it starts, the failed log record names the move as its trigger", async () => {
	await withSession({ tokens: 150_000, cached: true, keepRecentTokens: 20_000 }, async (harness) => {
		harness.record.armed = true;
		await harness.session.prompt("next step");
		await awaitOutcome(harness.record);

		assert.equal(harness.record.result?.compacted, false, `the promise resolved not compacted, got ${JSON.stringify(harness.record.result)}`);
		assert.match(harness.record.result?.reason ?? "", /Nothing to compact/, "the reason says Pi had nothing to compact");
		assert.equal(harness.compactionEntries().length, 0, "the session holds no compaction entry");

		const failed = harness.traces().find((entry) => entry.event === "failed");

		assert.ok(failed?.event === "failed");
		assert.equal(failed.trigger, "before-model-change", "the log names the move as the trigger, not /compact");
		assert.match(failed.error ?? "", /Nothing to compact/, "the failed record carries Pi's refusal");
	});
});

test("after a reload only the new session's instance answers the event", async () => {
	await withSession({ tokens: 150_000, cached: true }, async (harness) => {
		await harness.session.prompt("first step");
		await harness.session.reload();
		harness.record.armed = true;
		await harness.session.prompt("second step");
		await awaitOutcome(harness.record);

		assert.equal(harness.record.waitForCalls, 1, "exactly one instance called waitFor");
		assert.equal(harness.record.result?.compacted, true, `the promise resolved compacted, got ${JSON.stringify(harness.record.result)}`);
		assert.equal(harness.compactionEntries().length, 1, "the session holds exactly one compaction entry");
	});
});
