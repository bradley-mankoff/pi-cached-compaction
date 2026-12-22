# pi-cached-compaction (fork)

A maintained fork of `nicobailon/pi-cached-compaction` that holds the per-model compaction times measured for this fork (`cache-state.ts`, evidence in `docs/measured-compaction-times.md` and `docs/cache-probes/`). Both Macs install it from this fork's `main` branch (`git:github.com/bradley-mankoff/pi-cached-compaction`) instead of the npm package.

- Changes the original author could use go in their own commits on a branch cut from `upstream/main` (for example `countdown-elapsed`), without `.beads/`, this file or other fork-only files. `main` here carries those branches plus the fork-only files. This Bead's built-in times are fork-only.
- Test against pi 1.11.0: checks follow the latest pi for new model access, and the committed `package-lock.json` holds each checkout on that one version until a deliberate update. Project Managers run pi 1.8 and Runs and Archon run pi 1.7; the version-tolerant loading in `index.ts` keeps the add-on loading there.
- A cache measurement is one fresh session: write, one uninterrupted sleep, one probe, with thinking off. Never poll, because every hit refreshes the cache. Runs in parallel on one model use separate prefix files (docs/cache-probes/prefix-1200-A.txt to -I.txt).
- Cache lifetimes vary with provider load (Codex Sol 6.1 was warm at 120 minutes one day and cold at 120 the next), so the built-in times are conservative floors. Muse Spark's time is 28 minutes because it was cold at 30.1 minutes.
- Ask the Boss before probing Codex Sol again.
- Pi's cache warmer stays off on both Macs (cacheWarming: "off"); compaction before expiry is the mechanism.
- Tests: `npm install --ignore-scripts` installs pi 1.11.0 from the committed `package-lock.json`, then `npm test` and `npm run typecheck`.
- Lint: `npm run lint` runs Oxlint with Cloudflare's preset plus six anti-slop rules vendored in `tools/oxlint/anti-slop/` (fork-only).
- Commits use `52721920+bradley-mankoff@users.noreply.github.com`; the fork is public.
