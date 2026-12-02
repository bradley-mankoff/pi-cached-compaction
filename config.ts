import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { CONFIG_DIR_NAME, getAgentDir } from "@earendil-works/pi-coding-agent";
import { isPlainObject } from "./cached-request.ts";

export interface CachedCompactionConfig {
	cacheRetention: "short" | "long";
	compactBeforeExpiry: boolean;
	minContextTokens: number;
	countdown: "remaining" | "elapsed";
}

const DEFAULTS: CachedCompactionConfig = { cacheRetention: "long", compactBeforeExpiry: true, minContextTokens: 140_000, countdown: "remaining" };

const settingsPath = () => join(getAgentDir(), "settings.json");

interface SettingsFile {
	cachedCompaction?: unknown;
	compaction?: unknown;
}

interface CompactionSetting {
	enabled?: unknown;
}

function isSettingsFile(value: unknown): value is SettingsFile {
	return isPlainObject(value);
}

function isCompactionSetting(value: unknown): value is CompactionSetting {
	return isPlainObject(value);
}

function isBoolean(value: unknown): value is boolean {
	return typeof value === "boolean";
}

function isNumber(value: unknown): value is number {
	return typeof value === "number";
}

function readSettings(path: string): SettingsFile {
	if (!existsSync(path)) {return {};}

	const text = readFileSync(path, "utf8");
	const parsed: unknown = JSON.parse(text.charCodeAt(0) === 0xfe_ff ? text.slice(1) : text);

	if (!isSettingsFile(parsed)) {return {};}

	return parsed;
}

function compactionSetting(path: string): CompactionSetting | undefined {
	const setting = readSettings(path).compaction;

	if (!isCompactionSetting(setting)) {return undefined;}

	return setting;
}

export function loadConfig(): CachedCompactionConfig {
	const path = settingsPath();
	const raw: unknown = readSettings(path).cachedCompaction;

	if (raw === undefined) {return DEFAULTS;}

	if (!isPlainObject(raw)) {throw new Error(`cachedCompaction in ${path} must be an object`);}

	const unknownKeys = Object.keys(raw).filter((key) => !(key in DEFAULTS));

	if (unknownKeys.length > 0) {throw new Error(`cachedCompaction in ${path} has unknown keys: ${unknownKeys.join(", ")}`);}

	const { cacheRetention = DEFAULTS.cacheRetention, compactBeforeExpiry = DEFAULTS.compactBeforeExpiry, minContextTokens = DEFAULTS.minContextTokens, countdown = DEFAULTS.countdown } = raw;

	if (cacheRetention !== "short" && cacheRetention !== "long") {throw new Error(`cachedCompaction.cacheRetention in ${path} must be "short" or "long"`);}

	if (!isBoolean(compactBeforeExpiry)) {throw new Error(`cachedCompaction.compactBeforeExpiry in ${path} must be true or false`);}

	if (!isNumber(minContextTokens) || !Number.isInteger(minContextTokens) || minContextTokens < 0) {
		throw new Error(`cachedCompaction.minContextTokens in ${path} must be a whole number of tokens`);
	}

	if (countdown !== "remaining" && countdown !== "elapsed") {throw new Error(`cachedCompaction.countdown in ${path} must be "remaining" or "elapsed"`);}

	return { cacheRetention, compactBeforeExpiry, minContextTokens, countdown };
}

export function autoCompactionEnabled(trustedProjectDir: string | undefined): boolean {
	const project = trustedProjectDir === undefined ? undefined : compactionSetting(join(trustedProjectDir, CONFIG_DIR_NAME, "settings.json"))?.enabled;

	return (project ?? compactionSetting(settingsPath())?.enabled) !== false;
}
