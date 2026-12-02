import assert from "node:assert/strict";
import test from "node:test";
import { comparison } from "../trace.ts";
import type { CompactTrace, TraceUsage } from "../trace.ts";

const cached = (usage: Partial<TraceUsage>, piEstimate: CompactTrace["piEstimate"]): CompactTrace => ({
	event: "compact",
	trigger: "manual",
	model: "m",
	outcome: "cached",
	tokensBefore: 0,
	cwd: "/",
	response: { stopReason: "stop", seconds: 1, summaryChars: 1, usage: { input: 0, cacheRead: 0, cacheWrite: 0, output: 0, cost: 0, ...usage } },
	piEstimate,
});

test("the card compares a cached compaction with Pi's: by cost when the model has prices, else by tokens not read from the cache", () => {
	assert.equal(
		comparison(cached({ cost: 0.061 }, { input: 186_000, cost: 0.47 }))?.text,
		"vs Pi's compaction: 87% less, $0.061 instead of ~$0.47 (it sends ~186k tokens, none from cache)",
	);
	assert.equal(
		comparison(cached({ input: 2, cacheRead: 39_559, cacheWrite: 457_879 }, { input: 186_000, cost: 0 }))?.text,
		"vs Pi's compaction: 2.5× as much, 458k tokens not from cache instead of ~186k",
	);
});

test("formatElapsed shows idle time over the cache lifetime, then cache cold", async () => {
	const { formatElapsed } = await import("../trace.ts");
	const lifetime = 1_760_000; // 29 min plus the 20-second lead
	assert.equal(formatElapsed(0, lifetime), "⏱ 0m/29m");
	assert.equal(formatElapsed(59_999, lifetime), "⏱ 0m/29m");
	assert.equal(formatElapsed(60_000, lifetime), "⏱ 1m/29m");
	assert.equal(formatElapsed(12 * 60_000 + 30_000, lifetime), "⏱ 12m/29m");
	assert.equal(formatElapsed(29 * 60_000, lifetime), "⏱ 29m/29m");
	assert.equal(formatElapsed(lifetime, lifetime), "cache cold");
	assert.equal(formatElapsed(3_600_000, 3_600_000), "cache cold");
	assert.equal(formatElapsed(58 * 60_000, 3_500_000), "⏱ 58m/58m");
	assert.equal(formatElapsed(-500, 300_000), "⏱ 0m/5m");
});
