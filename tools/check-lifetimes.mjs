#!/usr/bin/env node
// Check that Pi's resolved promptCache lifetimes agree with this repo's
// built-in times, on the Mac it runs on.
//
// Copied from the sister project pi-auto-compact's scripts/apply.py --check
// plus scripts/check-lifetimes.ts (that repo is left untouched) and adapted
// for this repo, pi-cached-compaction: apply.py wrote lifetimes.json into
// models.json and compared, but it must never run again and the rules live in
// cache-state.ts now, so this loads tools/check-lifetimes.ts into a Pi run
// that exits at session start and compares each model's resolved promptCache
// against the built-in time beside it.
//
// A BAD line means a models.json override disagrees with the built-in time
// for its tier: a stale apply.py-era override that must go. A REVIEW line is
// advisory: an override on a tier the table does not cover (fine when the
// person means it), or a model on a covered provider with no built-in time
// (a new model to measure, per AGENTS.md, or leave alone). Models on
// providers the table never covers are out of the fork's scope and skipped.
//
// Usage: node tools/check-lifetimes.mjs [--model <provider/id>]
//   node tools/check-lifetimes.mjs --help   # print usage and exit 0
//
// It sends no request and costs nothing, but it reads the live registry of
// the Mac it runs on, so the Project Manager runs it by hand on each Mac
// when its models change; it is never part of the automated checks.
import { spawnSync } from "node:child_process";
import { closeSync, openSync, readFileSync, unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const repoRoot = join(import.meta.dirname, "..");
const extensionPath = join(repoRoot, "tools", "check-lifetimes.ts");

const usage = `Check that Pi's resolved promptCache lifetimes agree with this repo's built-in times.

Usage: node tools/check-lifetimes.mjs [options]

Options:
  --model <provider/id>      Model Pi starts with; it exits before any request,
                             so this only needs to resolve (default:
                             opencode-go/deepseek-v4.1-flash)
  --help, -h                 Print this usage and exit 0

Exit 0 when no models.json override disagrees with the built-in time, 1 when
one does (BAD) or Pi prints no lifetimes. REVIEW lines are advisory and never
fail the run. Reads the live registry of the Mac it runs on; run it by hand
per Mac, never in a Factory Run.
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

const model = args.model ?? "opencode-go/deepseek-v4.1-flash";

// The marker line carries the whole model registry. Pi's print run relays
// piped stdout only up to 64 KiB, which truncates the JSON on a registry
// this size, so Pi's stdout goes to a scratch file, which carries it whole.
const outPath = join(tmpdir(), `pi-check-lifetimes-${process.pid}.jsonl`);

const outFd = openSync(outPath, "w");

const pi = spawnSync("pi", ["-p", "--no-session", "-nc", "--no-skills", "--no-tools", "-e", extensionPath, "--model", model, "x"], {
	encoding: "utf8",
	stdio: ["ignore", outFd, "pipe"],
});

closeSync(outFd);

if (pi.error !== undefined) {
	unlinkSync(outPath);
	process.stderr.write(`check-lifetimes: could not start Pi: ${pi.error.message}\n`);
	process.exit(1);
}

let output;

try {
	output = readFileSync(outPath, "utf8");
} finally {
	unlinkSync(outPath);
}

const line = output.split("\n").find((candidate) => candidate.startsWith("PI_CACHED_COMPACTION_LIFETIMES "));

if (line === undefined) {
	process.stderr.write(`check-lifetimes: Pi printed no lifetimes; output was:\n${output}${pi.stderr}\n`);
	process.exit(1);
}

const rows = JSON.parse(line.slice("PI_CACHED_COMPACTION_LIFETIMES ".length));
const coveredProviders = new Set(rows.filter((row) => row.builtin?.short !== undefined || row.builtin?.long !== undefined).map((row) => String(row.model).split("/")[0]));
let bad = 0;
let review = 0;

for (const row of [...rows].sort((a, b) => (a.model < b.model ? -1 : a.model > b.model ? 1 : 0))) {
	const provider = String(row.model).split("/")[0];
	const declared = row.promptCache ?? {};
	const builtin = row.builtin ?? {};
	const stated = ["short", "long"].filter((tier) => declared[tier] !== undefined);

	for (const tier of stated) {
		if (builtin[tier] === undefined) {
			if (coveredProviders.has(provider)) {
				review += 1;
				process.stdout.write(`  REVIEW ${row.model}: override declares ${tier}=${declared[tier]}s with no built-in time\n`);
			}
		} else if (declared[tier] !== builtin[tier]) {
			bad += 1;
			process.stdout.write(`  BAD ${row.model}: ${tier} override is ${declared[tier]}s but the built-in time is ${builtin[tier]}s\n`);
		} else {
			process.stdout.write(`  ok ${row.model}: ${tier} override matches the built-in ${builtin[tier]}s (redundant; the override can go)\n`);
		}
	}

	if (stated.length === 0) {
		if (builtin.short !== undefined || builtin.long !== undefined) {
			process.stdout.write(`  ok ${row.model}: no override, built-in governs\n`);
		} else if (coveredProviders.has(provider)) {
			review += 1;
			process.stdout.write(`  REVIEW ${row.model}: no override and no built-in time\n`);
		}
	}
}

process.stdout.write(`check-lifetimes: ${bad === 0 ? "no stale overrides" : `${bad} stale override(s)`}${review === 0 ? "" : `, ${review} to review`} (${rows.length} models)\n`);

process.exit(bad === 0 ? 0 : 1);
