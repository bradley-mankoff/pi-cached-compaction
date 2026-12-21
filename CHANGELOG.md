# Changelog

## [Unreleased]

### Added
- **Countdown on the folder line** — The cache countdown now draws at the right end of the footer's first line, opposite the model name on the line below, instead of on a line of its own under the token stats. When Pi's automatic compaction is off, that slot reads `auto-compact off` in the warning colour instead of counting down to a compaction that will not run.
- **Elapsed countdown** — Set `countdown: "elapsed"` to show how long the session has been idle against the cache's lifetime, `⏱ 12m/29m`, in whole minutes, instead of the time left. The default stays `"remaining"`.

### Changed
- **Each session sets its own cache lifetime** — The extension no longer writes `PI_CACHE_RETENTION` for the whole process, so a headless session that starts after an interactive one keeps the 5-minute cache instead of inheriting the 1-hour one. Each session's own requests carry the lifetime it chose at its start, rewritten per request for every field Pi's long retention used to set: Anthropic-style `cache_control` ttl, Bedrock cache points, OpenAI Responses and Chat Completions `prompt_cache_retention`, Chat Completions `prompt_cache_key`, GPT-5.6+ explicit `prompt_cache_options`, and `pi-messages`' `options.cacheRetention`. OpenAI's own endpoint signed in with ChatGPT keeps Pi's request, since that API rejects the Responses cache fields and the shared prompt. The extension's own summary request gets the same rewrite. A `PI_CACHE_RETENTION` you set yourself still wins and is never changed.
- **No output cap on the summary request** — The summary request no longer caps its own output at a share of Pi's `reserveTokens` (13,107 tokens by default); it sets no limit of its own, so pi-ai applies the model's own `maxTokens`, fitted to the room left in the context window, as Pi's own compaction does. A model that thinks at length before writing, such as DeepSeek at high or max thinking, now finishes its summary instead of stopping on the output limit and cancelling or falling back from a compaction.

### Fixed
- **Reloading keeps the countdown and compaction working** — After `/reload` or a session replacement (a new session, a fork, or a resumed session), the countdown to cache expiry and automatic compaction before expiry keep working in the new session with no pi restart, instead of failing with `This extension ctx is stale after session replacement or reload` on every tick and every retry. The old session's timer and its captured compaction callbacks stop quietly without using the discarded context, and the new extension instance pi creates starts its own timer from its `session_start` event carrying the live context.
- **Azure, Codex and Mistral requests keep Pi's cache fields** — A payload's shape can belong to more than one API, and each API writes its own cache fields, so the lifetime rewrite now applies the rewrite of the candidate model's own API. Azure Responses, Codex Responses and Mistral Conversations models keep Pi's request, since they take none of OpenAI's Responses or Chat Completions cache fields. The whole shipped model catalog is a test case for this.
- **A Chain request keeps its own provider's cache fields** — Each request's lifetime rewrite and 12-hour shared prompt are still chosen from the request payload, not from the session's selected model or the previous reply, but only catalog entries whose API builds the payload's shape now count as candidates. Radius's `pi-messages` body cannot be an Anthropic request, so a Claude id it also serves keeps the 1-hour markers under a Chain, and an Anthropic body with no system prompt keeps Anthropic's markers instead of getting Chat Completions' `prompt_cache_retention` and `prompt_cache_key`. The rewrite still leaves Pi's payload exactly as built when no candidate is found, when candidates are on different APIs that build the same shape, or when they disagree on a cache fact it reads: an id both Anthropic Messages and Chat Completions serve (OpenRouter's DeepSeek, Gemini and GPT-OSS models, for example, which Vercel AI Gateway also serves as Anthropic Messages), an id Azure also serves, a Kimi K3 id under a Chain, or a provider that opts out of the longer cache. The catalog test now runs four passes (direct and Chain selection, each with and without a system prompt) and checks both directions: a long session carries every cache field Pi's long payload carries, and a short session carries exactly Pi's request. The short list those passes produce is pinned in `tests/cache-lifetime-catalog.short-list.json`, so any change to the rule or the table fails a test someone must accept.
- **The countdown follows the request's tier, not a catalog guess at its model** — The cache countdown uses the tier the last request actually carried, read from the payload it sent, while the lifetime comes from the resolved physical model, as before. Under a Chain, Muse Spark counts down its measured 28 minutes whichever catalog entry for it is listed first, instead of losing the countdown when an entry with no measured time comes first; Kimi K3 counts down its 5-minute default when the moonshot and opencode entries disagree and the request kept Pi's short payload, instead of counting down Moonshot's 1-hour option and compacting long after the cache went cold. An id whose entries disagree on the longer cache, such as `opencode-go/deepseek-v4.1-flash`, loses nothing measurable: its measured compaction time is 29 minutes on both tiers, so the countdown is the same either way.

## [0.2.0] - 2026-10-23

### Highlights
- Kimi K3 on Moonshot's API keeps its cache for an hour in interactive sessions, so a coffee break no longer means paying to write the whole session again.
- The footer counts down Kimi's cache, and the session compacts just before it expires.
- Compacting before expiry now waits until a session holds 140k tokens, so shorter sessions keep their full history through a break.

### Added
- **Kimi K3's 1-hour cache** — On Moonshot's API (`moonshotai` and `moonshotai-cn`), interactive sessions now ask Kimi K3 for its 1-hour cache instead of the 5-minute default, so ordinary breaks don't expire it. The footer counts down either lifetime, and the session compacts before it expires. Writing a 1-hour cache costs 2× the input price; set `cacheRetention: "short"` to keep 5 minutes. Thanks @fungilation for the request ([#1](https://github.com/nicobailon/pi-cached-compaction/issues/1)).

### Changed
- **Compacting before expiry waits for bigger sessions** — It now starts at 140k tokens of context instead of 50k, so shorter sessions keep their full history through a break. Set `minContextTokens` under `cachedCompaction` in `~/.pi/agent/settings.json` to change it.
- **`/cached-compaction` wording** — When the last request didn't use the cache, it now says so in the same words as the compaction card.

## [0.1.0] - 2026-10-22

First release. Needs Pi 0.87.0 or newer.

### Highlights
- Compaction reads the prompt cache your session already built. About 99% of the summary request comes from the cache instead of being billed at full price; on a 667k-token Opus session that was $0.19 instead of about $1.40.
- The summary is written from the full tool output, not the first 2,000 characters of each result.
- When you step away, it compacts just before the cache expires, so your next message doesn't pay to write the whole session again.
- Every compaction shows a card comparing its cost with what Pi's own compaction would have cost.

### Added
- **Cached compaction** — The summary request repeats your conversation as it is (the same system prompt, tools and messages) and asks for the summary as the next turn. The result has Pi's format: older messages summarized, recent ones kept word for word, and the read and modified file lists carried forward. If the request can't be shown to match your last one byte for byte, or the model tries to call a tool, Pi's own compaction runs.
- **Compaction card** — After each compaction, a card under the summary shows how much came from the cache, the cost and the time, next to Pi's estimated cost for the same messages. Expand it with ctrl+o to see what the decision rested on. Every decision is also logged to `~/.pi/agent/cached-compaction.jsonl`.
- **Cache countdown and compacting before expiry** — The footer counts down the cache's remaining life (`⏱ 59m … ⏱ 0:25`, then `cache cold`). When Pi is idle with at least 50k tokens of context, the extension compacts 20 seconds before the cache expires. Turn it off with `compactBeforeExpiry: false`, or raise `minContextTokens`, under `cachedCompaction` in `~/.pi/agent/settings.json`.
- **Longer cache in interactive sessions** — Asks for the 1-hour cache on Anthropic, and a 12-hour cache for the system prompt and tools on GPT-5.6 and later, so ordinary breaks don't expire it. Set `cacheRetention: "short"` to keep Pi's default.
- **`/cached-compaction`** — Shows the cache right now, whether the next compaction would read it, and this session's compactions. `/cached-compaction cache-flag` turns on OpenAI's cache options for GPT models on opencode-go, which Pi doesn't send by default.
- **Providers** — Works with Anthropic, Claude on opencode-go, Claude through pi-claude-bridge, GPT-5.6 and later on `openai` and opencode-go, other Responses and Chat Completions APIs, and `openai-codex`. Google and other providers keep Pi's own compaction.
