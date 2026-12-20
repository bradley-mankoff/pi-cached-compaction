# Changelog

## [Unreleased]

### Added
- **Countdown on the folder line** — The cache countdown now draws at the right end of the footer's first line, opposite the model name on the line below, instead of on a line of its own under the token stats. When Pi's automatic compaction is off, that slot reads `auto-compact off` in the warning colour instead of counting down to a compaction that will not run.
- **Elapsed countdown** — Set `countdown: "elapsed"` to show how long the session has been idle against the cache's lifetime, `⏱ 12m/29m`, in whole minutes, instead of the time left. The default stays `"remaining"`.

### Changed
- **Each session sets its own cache lifetime** — The extension no longer writes `PI_CACHE_RETENTION` for the whole process, so a headless session that starts after an interactive one keeps the 5-minute cache instead of inheriting the 1-hour one. Each session's own requests carry the lifetime it chose at its start, rewritten per request for every field Pi's long retention used to set: Anthropic-style `cache_control` ttl, Bedrock cache points, OpenAI Responses and Chat Completions `prompt_cache_retention`, Chat Completions `prompt_cache_key`, GPT-5.6+ explicit `prompt_cache_options`, and `pi-messages`' `options.cacheRetention`. OpenAI's own endpoint signed in with ChatGPT keeps Pi's request, since that API rejects the Responses cache fields and the shared prompt. The extension's own summary request gets the same rewrite. A `PI_CACHE_RETENTION` you set yourself still wins and is never changed.
- **No output cap on the summary request** — The summary request no longer caps its own output at a share of Pi's `reserveTokens` (13,107 tokens by default); it sets no limit of its own, so pi-ai applies the model's own `maxTokens`, fitted to the room left in the context window, as Pi's own compaction does. A model that thinks at length before writing, such as DeepSeek at high or max thinking, now finishes its summary instead of stopping on the output limit and cancelling or falling back from a compaction.

### Fixed
- **Azure, Codex and Mistral requests keep Pi's cache fields** — A payload's shape can belong to more than one API, so the lifetime rewrite no longer picks a model by shape alone. It changes a request only when the API the payload's shape names is the API the model is built for — the session's own model, or under a Chain every catalog entry with that id — and those entries agree on every cache fact it reads; otherwise it leaves Pi's request exactly as built. Azure Responses models no longer get OpenAI's `prompt_cache_retention`, `prompt_cache_options` or the 12-hour shared-prompt breakpoint, and Mistral models no longer get Chat Completions' `prompt_cache_retention` or `prompt_cache_key`. The whole shipped model catalog is now a test case for this.
- **A Chain request keeps its own provider's cache fields** — Each request's lifetime rewrite and 12-hour shared prompt are now chosen from the request payload's API and from the model the payload names, not from the session's selected model or the previous reply. A Chain that routes one conversation across Anthropic Messages, OpenAI Responses and Chat Completions no longer puts `prompt_cache_retention`, `prompt_cache_key` or the shared-prompt breakpoint on a body whose provider rejects them. The first request of a session gets the long lifetime its payload's API and model support, with no earlier reply to borrow a model from. A payload's shape is not unique to one API (Azure Responses, Codex and OpenAI Responses all build an input array; Anthropic Messages with no system prompt, Mistral Conversations and Chat Completions all build a messages array), so a request is tied to a model only when the API its shape names is the API that model is built for: the session's own model must be built for it, and under a Chain every catalog entry with that model id must be too, and those entries must agree on every cache fact it reads. Otherwise the request keeps Pi's payload: an entry on any other API, entries that disagree, and an unknown model all send exactly what Pi built. That includes an Anthropic Messages request with no system prompt, which is no longer sent Chat Completions' `prompt_cache_retention` or `prompt_cache_key`.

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
