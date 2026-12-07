#!/usr/bin/env node
// End-to-end check that a model compacts on its own at its built-in minute.
//
// Copied from the sister project pi-auto-compact's scripts/e2e-expiry.mjs
// (that repo is left untouched) and adapted for this repo,
// pi-cached-compaction: it loads this repo's index.ts as the compaction
// extension (--no-extensions -e <repo>/index.ts, so whatever package the
// agent folder installs is not loaded twice), and it runs Pi under a scratch
// agent folder that carries no models.json promptCache override for the
// model, so the built-in lifetime in this repo's cache-state.ts is what the
// run proves.
//
// It drives a real Pi session over RPC: several turns of filler text until the
// context passes pi-cached-compaction's 140k-token floor (minContextTokens),
// then it sends nothing and waits. The test passes when Pi compacts on its own,
// within 15 seconds of the expected minute measured from the last
// cache-refreshing reply, and the compaction succeeds. Expected minute =
// built-in lifetime from cache-state.ts minus pi-cached-compaction's 20-second
// lead (29:00 of idle time for opencode-go/deepseek-v4.1-flash).
//
// Two turns at least are needed before the countdown can start: providers that
// never report cache writes (opencode-go DeepSeek, the Codex seats) show cache
// use only from the second request on, and pi-cached-compaction starts its
// clock from the last reply that read or wrote cache.
//
// Usage:
//   node tools/e2e-expiry.mjs --model opencode-go/deepseek-v4.1-flash --expect-minutes 29
//   node tools/e2e-expiry.mjs --help        # print usage and exit 0
//   node tools/e2e-expiry.mjs --dry-run     # print the resolved run config and exit 0
//
// The live run idles about 30 minutes and spends OpenCode Go usage, so it is
// never run in a Factory Run: the Project Manager runs it after landing.
import { spawn } from "node:child_process";
import { appendFileSync, existsSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";

const repoRoot = join(import.meta.dirname, "..");

const extensionPath = join(repoRoot, "index.ts");

const usage = `End-to-end check that a model compacts on its own at its built-in minute.

Usage: node tools/e2e-expiry.mjs [options]

Options:
  --model <provider/id>      Model to drive (default: opencode-go/deepseek-v4.1-flash)
  --expect-minutes <n>       Idle minutes after the last cache refresh at which
                             compaction should start (default: 29)
  --target-tokens <n>        Context tokens to reach before going idle (default: 150000)
  --turns <n>                Filler turns used to reach the target (default: 8)
  --tolerance-seconds <n>    Pass window around the expected minute (default: 15)
  --log <path>               JSON-lines log (default: ./e2e-expiry.jsonl)
  --dry-run                  Print the resolved run config and exit 0
  --help, -h                 Print this usage and exit 0

The run loads this repo's index.ts with --no-extensions, under a scratch agent
folder with no models.json promptCache override, so the built-in lifetime in
cache-state.ts is what it proves. It idles about <expect-minutes> minutes and
spends provider usage; never run it in a Factory Run.
`;

const rawArgs = process.argv.slice(2);

if (rawArgs.includes("--help") || rawArgs.includes("-h")) {
  process.stdout.write(usage);

  process.exit(0);
}

const args = {};

for (let index = 0; index < rawArgs.length; index++) {
  const value = rawArgs[index];

  if (!value.startsWith("--")) {
    continue;
  }

  const equals = value.indexOf("=");

  if (equals !== -1) {
    args[value.slice(2, equals)] = value.slice(equals + 1);
  } else if (index + 1 < rawArgs.length && !rawArgs[index + 1].startsWith("--")) {
    args[value.slice(2)] = rawArgs[index + 1];
    index += 1;
  } else {
    args[value.slice(2)] = true;
  }
}

const numberArg = (name, fallback) => {
  const raw = args[name] ?? fallback;

  const parsed = Number(raw);

  if (!Number.isFinite(parsed) || parsed <= 0) {
    process.stderr.write(`Unknown or invalid --${name}: ${raw}\n`);

    process.exit(2);
  }

  return parsed;
};

const model = args.model ?? "opencode-go/deepseek-v4.1-flash";

const expectMinutes = numberArg("expect-minutes", 29);

const targetTokens = numberArg("target-tokens", 150_000);

const turns = numberArg("turns", 8);

const toleranceSeconds = numberArg("tolerance-seconds", 15);

const log = args.log ?? join(process.cwd(), "e2e-expiry.jsonl");

// A scratch agent folder with no models.json, so no promptCache override can
// stand in for the built-in lifetime. Auth is symlinked in from the real agent
// folder so the provider login still works; nothing else is carried over.
const realAgentDir = process.env.PI_CODING_AGENT_DIR ?? join(homedir(), ".pi", "agent");

const describeRun = (agentDir, sessionDir) => ({ model, expectMinutes, toleranceSeconds, targetTokens, turns, log, extensionPath, agentDir, sessionDir });

if (rawArgs.includes("--dry-run")) {
  process.stdout.write(`${JSON.stringify({ ...describeRun("<scratch-agent-dir>", "<scratch-session-dir>"), note: "dry run: no model request started" }, null, 2)}\n`);

  process.exit(0);
}

const agentDir = mkdtempSync(join(tmpdir(), "pi-e2e-expiry-agent-"));

const realAuth = join(realAgentDir, "auth.json");

if (existsSync(realAuth)) {
  try {
    symlinkSync(realAuth, join(agentDir, "auth.json"));
  } catch {
    // A previous partial setup left the link behind; the existing one points at the same file.
  }
}

writeFileSync(join(agentDir, "settings.json"), "{}\n");

const note = (event, data = {}) => {
  const line = { at: new Date().toISOString(), model, event, ...data };

  appendFileSync(log, `${JSON.stringify(line)}\n`);

  process.stdout.write(`${JSON.stringify(line)}\n`);
};

// Deterministic filler from the system word list, so a rerun sends the same bytes.
const words = readFileSync("/usr/share/dict/words", "utf8").split("\n").filter(Boolean);

let seed = 12_345;

const nextWord = () => {
  seed = (seed * 1_103_515_245 + 12_345) % 2 ** 31;

  return words[seed % words.length];
};

const filler = (chars) => {
  const parts = [];

  let length = 0;

  while (length < chars) {
    const word = nextWord();

    parts.push(word);

    length += word.length + 1;
  }

  return parts.join(" ");
};

const sessionDir = mkdtempSync(join(tmpdir(), "pi-e2e-expiry-"));

note("run", describeRun(agentDir, sessionDir));

const pi = spawn(
  "pi",
  ["--mode", "rpc", "--model", model, "--thinking", "off", "-nc", "--no-skills", "--no-tools", "--no-extensions", "-e", extensionPath, "--agent-dir", agentDir, "--session-dir", sessionDir],
  { stdio: ["pipe", "pipe", "inherit"] },
);

const send = (command) => pi.stdin.write(`${JSON.stringify(command)}\n`);

let turn = 0;

let charsPerToken = 3; // first guess, corrected after the first reply

let firstTurnChars = 0;

let lastRefreshAt; // timestamp of the last reply that read or wrote cache

let contextTokens = 0;

let compactionStartAt;

let finished = false;

const finish = (pass, reason) => {
  if (finished) {
    return;
  }

  finished = true;

  note("result", { pass, reason, sessionDir });

  pi.kill();

  process.exit(pass ? 0 : 1);
};

const nextTurn = () => {
  turn += 1;

  const remaining = Math.max(0, targetTokens - contextTokens);

  const turnsLeft = Math.max(1, turns - turn + 1);

  const chars = Math.max(2000, Math.round((remaining / turnsLeft) * charsPerToken));

  if (turn === 1) {
    firstTurnChars = chars;
  }

  note("prompt", { turn, chars });

  send({ id: `turn-${turn}`, type: "prompt", message: `Filler text for a cache test. Reply with the single word ok.\n\n${filler(chars)}` });
};

const rl = createInterface({ input: pi.stdout });

rl.on("line", (line) => {
  let event;

  try {
    event = JSON.parse(line);
  } catch {
    return;
  }

  if (event.type === "response" && event.success === false) {
    finish(false, `command ${event.command} failed: ${event.error}`);

    return;
  }

  if (event.type === "message_end" && event.message?.role === "assistant") {
    const messageUsage = event.message.usage ?? {};

    const prompt = (messageUsage.input ?? 0) + (messageUsage.cacheRead ?? 0) + (messageUsage.cacheWrite ?? 0);

    if (event.message.stopReason === "error") {
      return finish(false, `provider error: ${event.message.errorMessage}`);
    }

    if (turn === 1 && prompt > 0) {
      charsPerToken = Math.max(1, firstTurnChars / prompt);
    }

    contextTokens = prompt;

    if ((messageUsage.cacheRead ?? 0) + (messageUsage.cacheWrite ?? 0) > 0) {
      lastRefreshAt = event.message.timestamp;
    }

    note("reply", { turn, input: messageUsage.input, cacheRead: messageUsage.cacheRead, cacheWrite: messageUsage.cacheWrite, contextTokens, refreshAt: lastRefreshAt && new Date(lastRefreshAt).toISOString() });
  }

  if (event.type === "agent_settled" && compactionStartAt === undefined) {
    if (turn < turns || contextTokens < targetTokens * 0.95 || lastRefreshAt === undefined) {
      if (turn >= turns + 4) {
        return finish(false, `context reached only ${contextTokens} tokens after ${turn} turns`);
      }

      return nextTurn();
    }

    const due = lastRefreshAt + expectMinutes * 60_000;

    note("idle", { contextTokens, compactionDueAt: new Date(due).toISOString() });

    setTimeout(() => finish(false, "no compaction within 5 minutes after the due time"), due - Date.now() + 5 * 60_000);
  }

  if (event.type === "compaction_start") {
    compactionStartAt = Date.now();

    const idleSeconds = lastRefreshAt === undefined ? undefined : (compactionStartAt - lastRefreshAt) / 1000;

    note("compaction_start", { reason: event.reason, idleSeconds, expectedSeconds: expectMinutes * 60 });
  }

  if (event.type === "compaction_end") {
    const idleSeconds = (compactionStartAt - lastRefreshAt) / 1000;

    const onTime = Math.abs(idleSeconds - expectMinutes * 60) <= toleranceSeconds;

    const ok = event.result !== undefined && !event.aborted;

    const summaryUsage = event.result?.usage ?? {};

    note("compaction_end", { ok, aborted: event.aborted, errorMessage: event.errorMessage, tokensBefore: event.result?.tokensBefore, summaryInput: summaryUsage.input, summaryCacheRead: summaryUsage.cacheRead });

    finish(onTime && ok, `compaction started ${idleSeconds.toFixed(1)} s after the last cache refresh (expected ${expectMinutes * 60} s, tolerance ${toleranceSeconds} s); compaction ${ok ? "succeeded" : "failed"}`);
  }
});

pi.stdin.on("error", () => {});

pi.on("exit", (code) => finish(false, `pi exited with code ${code}`));

nextTurn();
