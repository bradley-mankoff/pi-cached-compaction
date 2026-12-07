# pi-cached-compaction (fork)

A maintained fork of `nicobailon/pi-cached-compaction` that holds the per-model compaction times measured for this fork (`cache-state.ts`, evidence in `docs/measured-compaction-times.md` and `docs/cache-probes/`). Both Macs install it from this fork's `main` branch (`git:github.com/bradley-mankoff/pi-cached-compaction`) instead of the npm package.

- Changes the original author could use go in their own commits on a branch cut from `upstream/main` (for example `countdown-elapsed`), without `.beads/`, this file or other fork-only files. `main` here carries those branches plus the fork-only files. This Bead's built-in times are fork-only.
- Project Managers run pi 1.8; Runs and Archon run pi 1.7. Test against 1.7.
- Tests: `npm install --ignore-scripts`, then `npm test` and `npm run typecheck`.
- Lint: `npm run lint` runs Oxlint with Cloudflare's preset plus six anti-slop rules vendored in `tools/oxlint/anti-slop/` (fork-only).
- Commits use `52721920+bradley-mankoff@users.noreply.github.com`; the fork is public.
