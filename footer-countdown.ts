import { truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import { isPlainObject } from "./cached-request.ts";
import { formatElapsed, formatRemaining } from "./trace.ts";

export const AUTO_COMPACT_OFF_TEXT = "auto-compact off";

// The key this add-on's status is stored under in Pi's footer data, handed there by ctx.ui.setStatus.
export const COUNTDOWN_STATUS_KEY = "cached-compaction";

export type CountdownTone = "dim" | "plain" | "warning";

export interface CountdownStatus {
	text: string;
	tone: CountdownTone;
}

interface FooterPrototype {
	render(width: number): Array<string>;
}

export interface FooterComponentClass {
	prototype: FooterPrototype;
}

// Pi's footer data provider: the render reads extension statuses only through this method, so
// hiding one status here, for the length of one render, keeps Pi's own joining and truncation.
interface FooterDataProviderLike {
	getExtensionStatuses(): ReadonlyMap<string, string>;
}

interface FooterInstanceLike {
	footerData?: FooterDataProviderLike;
}

function hasExtensionStatuses(data: FooterDataProviderLike | undefined): data is FooterDataProviderLike {
	return data !== undefined && typeof data.getExtensionStatuses === "function";
}

function hasFooterData(value: unknown): value is FooterInstanceLike {
	return typeof value === "object" && value !== null && "footerData" in value;
}

const WARNING_MS = 30_000;
const DIM_ELLIPSIS = "\u001b[2m...\u001b[22m";
const FOOTER_PATCH = Symbol.for("pi-cached-compaction.footer-countdown");

interface FooterPatch {
	shownStatus: () => string | undefined;
}

interface PatchedPrototype extends FooterPrototype {
	[FOOTER_PATCH]?: FooterPatch;
}

// What the countdown slot shows. Pi's automatic compaction switches the before-expiry compaction
// off, so while it is off the slot warns instead of counting down to a compaction that will not run.
export function countdownStatus(autoCompactionOn: boolean, remainingMs: number, lifetimeMs: number, mode: "elapsed" | "remaining"): CountdownStatus {
	if (!autoCompactionOn) {return { text: AUTO_COMPACT_OFF_TEXT, tone: "warning" };}

	const text = mode === "elapsed" ? formatElapsed(lifetimeMs - remainingMs, lifetimeMs) : formatRemaining(remainingMs);

	if (remainingMs > WARNING_MS) {return { text, tone: "plain" };}

	return { text, tone: remainingMs > 0 ? "warning" : "dim" };
}

function isFooterComponentClass(value: FooterComponentClass | undefined): value is FooterComponentClass {
	return value !== undefined && isPlainObject(value.prototype) && typeof value.prototype.render === "function";
}

// The same cleanup Pi's footer applies to an extension status before it joins the status line.
function sanitizeStatus(status: string): string {
	return status.replaceAll(/[\r\n\t]/g, " ").replaceAll(/ +/g, " ").trim();
}

function folderLineWithCountdown(folderLine: string, placed: string, width: number): string {
	const statusWidth = visibleWidth(placed);

	if (statusWidth > width) {return truncateToWidth(placed, width, DIM_ELLIPSIS);}

	const roomForFolder = width - statusWidth - 1;
	const folderWidth = visibleWidth(folderLine);

	if (folderWidth <= roomForFolder) {
		return `${folderLine}${" ".repeat(width - folderWidth - statusWidth)}${placed}`;
	}

	// One folder character plus the dim ellipsis is the least folder worth drawing; below that
	// the folder goes entirely and the status keeps the right edge on its own.
	if (roomForFolder <= visibleWidth(DIM_ELLIPSIS)) {return `${" ".repeat(width - statusWidth)}${placed}`;}

	const folder = truncateToWidth(folderLine, roomForFolder, DIM_ELLIPSIS);
	const gap = " ".repeat(Math.max(1, width - visibleWidth(folder) - statusWidth));

	return `${folder}${gap}${placed}`;
}

function withCountdownOnFolderLine(lines: Array<string>, placed: string, width: number): Array<string> {
	if (lines.length === 0) {return lines;}

	const moved = [...lines];
	moved[0] = folderLineWithCountdown(lines[0], placed, width);

	return moved;
}

// Pi has no way to draw on the right of the footer's first line, so the countdown is moved there by
// wrapping FooterComponent's render. The add-on's status is hidden from Pi's footer data for the
// length of the original render, so Pi joins and truncates the remaining statuses without it —
// taking it out afterwards would leave them cut to a width sized for the countdown too, or lose
// the countdown itself when earlier statuses pushed it past the edge. The hidden status is then
// right-aligned opposite the folder. Installing twice, as a reload does, only swaps the status
// source; the wrap itself happens once. A missing component, as on Pi 1.7, installs nothing, and
// a footer whose data cannot be hidden is left untouched rather than drawn twice.
export function installFooterCountdown(componentClass: FooterComponentClass | undefined, shownStatus: () => string | undefined): void {
	if (!isFooterComponentClass(componentClass)) {return;}

	// SAFETY: the guard above has checked that the prototype carries a render method, which is all the patch touches.
	const prototype = componentClass.prototype as PatchedPrototype;
	const existing = prototype[FOOTER_PATCH];

	if (existing) {
		existing.shownStatus = shownStatus;

		return;
	}

	// oxlint-disable-next-line typescript/unbound-method -- the detached render is only ever called with the footer as `this`.
	const original = prototype.render;
	const patch: FooterPatch = { shownStatus };
	prototype[FOOTER_PATCH] = patch;
	prototype.render = function render(width: number): Array<string> {
		const status = patch.shownStatus();
		const placed = status === undefined ? "" : sanitizeStatus(status);

		if (placed === "") {return original.call(this, width);}

		// `this` is the footer instance Pi called render on, which carries its footer data provider.
		const footerData = hasFooterData(this) ? this.footerData : undefined;

		if (!hasExtensionStatuses(footerData)) {return original.call(this, width);}

		// oxlint-disable-next-line typescript/unbound-method -- the detached method is only ever called with the provider as `this`.
		const originalStatuses = footerData.getExtensionStatuses;
		const withoutCountdown = () => new Map([...originalStatuses.call(footerData)].filter(([key]) => key !== COUNTDOWN_STATUS_KEY));
		const hadOwnStatuses = Object.hasOwn(footerData, "getExtensionStatuses");

		try {
			footerData.getExtensionStatuses = withoutCountdown;
		} catch {
			return original.call(this, width);
		}

		try {
			return withCountdownOnFolderLine(original.call(this, width), placed, width);
		} finally {
			if (hadOwnStatuses) {footerData.getExtensionStatuses = originalStatuses;}
			else {Reflect.deleteProperty(footerData, "getExtensionStatuses");}
		}
	};
}
