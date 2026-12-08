// Named owner contract for one row's built-in times, in seconds per tier.
interface BuiltinSeconds {
	short?: number;
	long?: number;
}

// Pi extension used only by `tools/check-lifetimes.mjs`. It prints every
// model's resolved promptCache lifetime beside this repo's built-in time for
// the same model and tier, as one JSON line on stdout, and exits at session
// start, before Pi sends any request. Reading the live registry is the point:
// it shows what Pi resolved after models.json overrides, so a stale override
// that disagrees with the built-in time is visible, which reading models.json
// by hand would not prove.
//
// Copied from the sister project pi-auto-compact's scripts/check-lifetimes.ts
// (that repo is left untouched) and adapted for this repo,
// pi-cached-compaction: the original printed only the resolved lifetimes for
// scripts/apply.py to compare against lifetimes.json, but apply.py must never
// run again and lifetimes.json is folded into cache-state.ts, so this prints
// the built-in time beside each resolved one and the driver compares those.
import { writeSync } from "node:fs";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { builtinLifetime } from "../cache-state.ts";

export default function checkLifetimes(pi: ExtensionAPI) {
	pi.on("session_start", (_event, ctx) => {
		const rows = ctx.modelRegistry.getAll().map((model) => {
			const builtin: BuiltinSeconds = {};

			for (const tier of ["short", "long"] as const) {
				const lifetime = builtinLifetime(model, tier);

				if (lifetime !== undefined) {builtin[tier] = lifetime.ms / 1000;}
			}

			return { model: `${model.provider}/${model.id}`, promptCache: model.promptCache, builtin };
		});

		// writeSync, not console.log: process.exit can drop buffered pipe output.
		writeSync(1, `PI_CACHED_COMPACTION_LIFETIMES ${JSON.stringify(rows)}\n`);

		process.exit(0);
	});
}
