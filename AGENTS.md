# pi-cached-compaction (fork)

The Boss's fork of `nicobailon/pi-cached-compaction`. Both Macs install it from this fork's `main` branch (`git:github.com/bradley-mankoff/pi-cached-compaction`) instead of the npm package, for the `countdown: "elapsed"` setting.

- Changes upstream could use go in their own commits on a branch cut from `upstream/main` (for example `countdown-elapsed`), without `.beads/`, this file or other fork-only files. `main` here carries those branches plus the fork-only files.
- The per-model cache lifetimes this extension counts down are set by `bradley-mankoff/pi-auto-compact` (`lifetimes.json`, `scripts/apply.py`), not here.
- Pi stays at 1.3 on both Macs because Archon depends on it; test against 1.3.
- Tests: `npm install --ignore-scripts`, then `npm test` and `npm run typecheck`.
- Lint: `npm run lint` runs Oxlint with Cloudflare's preset plus six anti-slop rules vendored in `tools/oxlint/anti-slop/` (fork-only).
- Commits use `52721920+bradley-mankoff@users.noreply.github.com`; the fork is public.
