import assert from "node:assert/strict";
import test from "node:test";
import { stripTerminalSequences, truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import { AUTO_COMPACT_OFF_TEXT, countdownStatus, installFooterCountdown } from "../footer-countdown.ts";

const FOLDER = "~/Developer/projects/pi-cached-compaction (main)";
const STATS = "↑1k ↓2k 12.0%/200k (auto)   some-model";
const COUNTDOWN = "⏱ 56m";
const WARNING_COUNTDOWN = "\u001b[33m⏱ 0:25\u001b[39m";
const DIM_ELLIPSIS = "\u001b[2m...\u001b[22m";

// A stand-in for Pi's FooterComponent and its data provider: the folder line first, the token
// stats second, and every extension status the provider hands over, sorted by key, on a third
// line, each part cut to the terminal width. The wrapped render hides its own status by handing
// the original a provider without it, exactly as it does with Pi's real provider.
// Each call builds a fresh pair of classes, so installing the countdown wrapper on one
// test's footer cannot leak into the next test through a shared prototype; the reload
// test installs twice on its own class, as Pi's reload does on the real one.
function makeFooter() {
	class FakeFooterData {
		statuses = new Map<string, string>();

		getExtensionStatuses(): ReadonlyMap<string, string> {
			return this.statuses;
		}
	}

	class FakeFooter {
		footerData = new FakeFooterData();

		setStatus(key: string, text: string): void {
			this.footerData.statuses.set(key, text);
		}

		render(width: number): Array<string> {
			const lines = [truncateToWidth(`\u001b[2m${FOLDER}\u001b[22m`, width, DIM_ELLIPSIS), STATS];
			const statuses = this.footerData.getExtensionStatuses();

			if (statuses.size > 0) {
				const sorted = [...statuses.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([, text]) => text.replaceAll(/[\r\n\t]/g, " ").replaceAll(/ +/g, " ").trim());
				lines.push(truncateToWidth(sorted.join(" "), width, DIM_ELLIPSIS));
			}

			return lines;
		}
	}

	return { FakeFooter, footer: new FakeFooter() };
}

const plain = (line: string) => stripTerminalSequences(line);

test("the countdown draws at the right end of the folder line and the footer loses its third line when it was the only status", () => {
	const { FakeFooter, footer } = makeFooter();
	footer.setStatus("cached-compaction", WARNING_COUNTDOWN);
	installFooterCountdown(FakeFooter, () => WARNING_COUNTDOWN);

	const lines = footer.render(80);

	assert.equal(lines.length, 2, "no empty third line remains");
	assert.equal(visibleWidth(lines[0]), 80);
	assert.equal(plain(lines[0]).startsWith(FOLDER), true);
	assert.equal(plain(lines[0]).endsWith("⏱ 0:25"), true);
	assert.ok(lines[0].includes("\u001b[33m"), "the warning colour survives the move");
	assert.equal(lines[1], STATS, "the stats line does not move");
});

test("other extensions' statuses stay on the third line when the countdown leaves it", () => {
	const { FakeFooter, footer } = makeFooter();
	footer.setStatus("aaa-first", "first status");
	footer.setStatus("cached-compaction", COUNTDOWN);
	footer.setStatus("zzz-last", "last status");
	installFooterCountdown(FakeFooter, () => COUNTDOWN);

	const lines = footer.render(80);

	assert.equal(lines.length, 3);
	assert.equal(plain(lines[0]).trimEnd().endsWith(COUNTDOWN), true);
	assert.equal(plain(lines[2]), "first status last status");
	assert.equal(lines[1], STATS);
});

test("at a narrow width the folder is truncated first and the countdown stays whole at the right edge", () => {
	const { FakeFooter, footer } = makeFooter();
	footer.setStatus("cached-compaction", COUNTDOWN);
	installFooterCountdown(FakeFooter, () => COUNTDOWN);

	const lines = footer.render(30);
	const first = plain(lines[0]);

	assert.equal(visibleWidth(lines[0]), 30);
	assert.equal(first.endsWith(COUNTDOWN), true);
	assert.equal(first.startsWith("~/Developer/projects/"), true);
	assert.ok(first.includes("... "), "the folder gives up its room before the countdown does");
	assert.ok(lines[0].includes(DIM_ELLIPSIS), "the folder's truncation uses the dim ellipsis, as Pi's own does");
});

test("a status that sorts before the countdown and overflows the status line does not push the countdown off the folder line", () => {
	const { FakeFooter, footer } = makeFooter();
	footer.setStatus("aaa-first", "first status");
	footer.setStatus("cached-compaction", COUNTDOWN);
	installFooterCountdown(FakeFooter, () => COUNTDOWN);

	const lines = footer.render(17);

	assert.equal(lines.length, 3);
	assert.equal(visibleWidth(lines[0]), 17);
	assert.equal(plain(lines[0]).endsWith(COUNTDOWN), true, "the countdown is whole at the right edge, not cut off the status line");
	assert.equal(plain(lines[2]), "first status", "the other status keeps the room the countdown would have taken");
});

test("a long status that sorts after the countdown stays whole when it fits without the countdown", () => {
	const { FakeFooter, footer } = makeFooter();
	// 76 characters: whole on an 80-wide status line alone, truncated once the countdown joins it.
	const lateStatus = "z".repeat(76);
	footer.setStatus("cached-compaction", COUNTDOWN);
	footer.setStatus("zzz-last", lateStatus);
	installFooterCountdown(FakeFooter, () => COUNTDOWN);

	const lines = footer.render(80);

	assert.equal(lines.length, 3);
	assert.equal(plain(lines[0]).trimEnd().endsWith(COUNTDOWN), true);
	assert.equal(plain(lines[2]), lateStatus);
});

test("when there is no room for one folder character plus the ellipsis, the folder is dropped entirely", () => {
	const { FakeFooter, footer } = makeFooter();
	const off = "\u001b[33mauto-compact off\u001b[39m";
	footer.setStatus("cached-compaction", off);
	installFooterCountdown(FakeFooter, () => off);

	const lines = footer.render(18);

	assert.equal(plain(lines[0]), "  auto-compact off", "no lone folder character is left before the status");
	assert.equal(visibleWidth(lines[0]), 18);
});

test("when the add-on has no status the footer is left untouched", () => {
	const { FakeFooter, footer } = makeFooter();
	footer.setStatus("aaa-first", "first status");
	installFooterCountdown(FakeFooter, () => undefined);

	assert.deepEqual(footer.render(80), [`\u001b[2m${FOLDER}\u001b[22m`, STATS, "first status"]);
});

test("installing again, as a reload does, does not wrap twice and follows the new status", () => {
	const { FakeFooter, footer } = makeFooter();
	footer.setStatus("cached-compaction", COUNTDOWN);
	installFooterCountdown(FakeFooter, () => COUNTDOWN);
	footer.setStatus("cached-compaction", "⏱ 55m");
	installFooterCountdown(FakeFooter, () => "⏱ 55m");

	const lines = footer.render(80);

	assert.equal(lines.length, 2);
	assert.equal(visibleWidth(lines[0]), 80);
	assert.equal(plain(lines[0]).startsWith(FOLDER), true);
	assert.equal(plain(lines[0]).endsWith("⏱ 55m"), true);
	assert.deepEqual(footer.render(80), lines, "rendering again changes nothing");
	assert.equal(footer.footerData.getExtensionStatuses().get("cached-compaction"), "⏱ 55m", "the provider Pi reads is restored after each render");
});

test("a missing FooterComponent, as on Pi 1.7, installs nothing and does not throw", () => {
	assert.doesNotThrow(() => installFooterCountdown(undefined, () => COUNTDOWN));
});

test("the slot shows 'auto-compact off' in the warning colour when Pi's automatic compaction is off, whatever the countdown mode", () => {
	assert.equal(AUTO_COMPACT_OFF_TEXT, "auto-compact off");
	assert.deepEqual(countdownStatus(false, 56 * 60_000, 1_760_000, "remaining"), { text: "auto-compact off", tone: "warning" });
	assert.deepEqual(countdownStatus(false, 56 * 60_000, 1_760_000, "elapsed"), { text: "auto-compact off", tone: "warning" });
	assert.deepEqual(countdownStatus(false, 0, 1_760_000, "remaining"), { text: "auto-compact off", tone: "warning" }, "the warning stays after the cache would have gone cold");
});

test("'auto-compact off' occupies the same right-hand slot as a countdown", () => {
	const { FakeFooter, footer } = makeFooter();
	const off = "\u001b[33mauto-compact off\u001b[39m";
	footer.setStatus("cached-compaction", off);
	installFooterCountdown(FakeFooter, () => off);

	const lines = footer.render(80);

	assert.equal(lines.length, 2);
	assert.equal(visibleWidth(lines[0]), 80);
	assert.equal(plain(lines[0]).startsWith(FOLDER), true);
	assert.equal(plain(lines[0]).endsWith("auto-compact off"), true);
});

test("with automatic compaction on and more than 30 seconds left the countdown is plain", () => {
	assert.deepEqual(countdownStatus(true, 56 * 60_000, 3_600_000, "remaining"), { text: "⏱ 56m", tone: "plain" });
});

test("with automatic compaction on and 25 seconds left the countdown is warning", () => {
	assert.deepEqual(countdownStatus(true, 25_000, 3_600_000, "remaining"), { text: "⏱ 0:25", tone: "warning" });
});

test("with automatic compaction on and no time left the countdown is dim 'cache cold'", () => {
	assert.deepEqual(countdownStatus(true, 0, 3_600_000, "remaining"), { text: "cache cold", tone: "dim" });
});

test("in elapsed mode with automatic compaction on the countdown counts up plain", () => {
	assert.deepEqual(countdownStatus(true, 17 * 60_000, 1_760_000, "elapsed"), { text: "⏱ 12m/29m", tone: "plain" });
});
