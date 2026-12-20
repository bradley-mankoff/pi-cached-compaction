# Measured compaction times

This fork holds the per-model compaction times itself, in `cache-state.ts`, so Pi needs no entry in `models.json`. The times were folded in from the sister project pi-auto-compact on 2026-12-07 (the Human's decision to maintain this fork rather than mirror the original author, relayed by pm-factory). That repo's `scripts/apply.py` used to write the same times into `~/.pi/agent/models.json` as `modelOverrides.*.promptCache`; the built-in values give the same result, and a lifetime a model declares still wins, so a person's own `models.json` override keeps working.

## Rules

| Provider and models | Compacts after | Evidence (idle gap after a fresh cache write, measured from log timestamps) |
|---|---|---|
| `opencode-go/deepseek-v4.1-flash` | 29 min | Warm at 3, 6, 7, 8, 10, 12, 15, 20, 25 and 30 min; cold at 35 and 40 min (2026-12-01). One earlier probe was cold at 7.7 min (session `hone1`), which later probes did not repeat. |
| `opencode-go/gpt-6-luna`, `opencode-go/gpt-5.6-luna` | 29 min | `gpt-6-luna`: warm at 30.0 min; cold at 31.1, 32.0, 33.0 and 35.0 min. `gpt-5.6-luna` is not measured and follows the Codex family rule. |
| `opencode-go/muse-spark-1.3-contributor` | 28 min | Warm at 20, 25, 28 and 29.1 min; cold at 30.1 min. |
| `openai-codex/*`, `codex-arivan/*`, `codex-bradley/*` | 29 min | All Codex models share one timer, by decision. `gpt-6.1-sol`: warm at 30, 45, 60, 90 and 120 min, then cold at 120 and 180 min a day later. `gpt-6.1-terra`: warm at 45 and 90 min, then cold at 90, 105 and 120 min. Cache life on the seats varies from day to day, and 29 min sits under every warm result. |
| `claude-bridge/*` | 58 min (1-hour cache) | `claude-haiku-5-5`: warm at 60.1 min in two sessions (`bridge3`, `bridge4`), cold at 79.4 min (`bridge2`). Opus 5.5 follows Anthropic's documented 1-hour tier and is not measured. Only the long tier is built in, so a 5-minute cache that Claude Code reports keeps its 5 minutes. |

Two limits apply to every row. Each edge rests on one or two samples, so a provider under load can evict sooner. And `gpt-6.2-sol` shows no cache reuse at all on Pi 1.3, because Pi sends the system prompt as the Responses `instructions` field, which that model leaves out of its cache. That model gets no countdown until a reply reads from cache.

## How a rule becomes a lifetime

Each rule names the idle minutes after which compaction starts. The add-on compacts 20 seconds before a lifetime ends (`EXPIRY_LEAD_MS` in `index.ts`), so each built-in lifetime is the rule's minutes times 60, plus 20 seconds. A 29 minute rule is stored as 1760 seconds, and compaction starts at 29:00 of idle time. The clock starts from the last reply that read or wrote cache. opencode-go DeepSeek, opencode-go Spark and the Codex seats never report cache writes, so on those models the countdown appears from the second reply on.

The built-in source shows in the trace and in `/cached-compaction` status as `measured for this fork`. The tier in `cacheState` is the provider's reported tier first, then the tier the last request actually carried (read back from the payload it sent), then the session's own choice. The model whose lifetime is looked up is the resolved physical model (`resolveEffectiveModel` in `cache-state.ts`) under a Chain, because a virtual selection declares no cache lifetime; the request contributes only its tier, never its model, because the first catalog entry that agrees on the facts need not be the one that answered. The lifetime itself is: a declared `model.promptCache` first, then the built-in time for that model and tier, then the provider's reported tier, then OpenAI's minimum and Kimi's defaults. The footer keeps the time-left countdown (`countdown: "remaining"`) as the default.

Compaction before expiry still needs all of these: Pi is idle with nothing queued, Pi's automatic compaction is on, the context holds at least 140,000 tokens (`minContextTokens`), and the cached path is available. Below 140,000 tokens the cache is left to go cold, because rewriting a small context costs less than writing a summary.

## How it was measured

Each measurement is one fresh session: one write, one uninterrupted sleep, one probe. Polling would refresh the cache and spoil the result. The probe sends a fixed prefix of about 5,700 tokens (`prefix-1200.txt` in `docs/cache-probes/`) with a one-token answer, thinking off and no tools, skills or context files. A reply that reads more than 1,000 tokens from cache is warm; a reply that reads none is cold. Runs on the same model in parallel use a different prefix file each (`PREFIX_FILE=...`, made by changing the first line of `prefix-1200.txt`), so they cannot share a cache. `probe-ttl.sh` does the same against provider APIs directly.

Every probe is a line in `docs/cache-probes/ttl-probe-pi.jsonl` (this Mac) or `docs/cache-probes/ttl-probe-work.jsonl` (the work Mac). The `probe` label is the planned gap; the real gap is the difference between the two `t` timestamps, and the table above uses the real one.

`models.json` is never committed: it holds API keys. Nothing from it was copied here.
