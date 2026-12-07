#!/bin/bash
# pi-based cache-TTL probe. Resumes one saved session so the provider sees a
# stable prefix across requests (gateway affinity holds inside a session).
# Logging: one JSON line per probe to ttl-probe-pi.jsonl.
#
# Usage:
#   ./probe-pi.sh --model opencode-go/deepseek-v4.1-flash --session hone1 --label write
#   sleep 90; ./probe-pi.sh --model opencode-go/deepseek-v4.1-flash --session hone1 --label t+90s
# Reading the log: cacheRead > 0 means the prefix was reused (hit);
# cacheWrite > 0 with cacheRead == 0 means it was rewritten (miss, cache went cold).
set -euo pipefail
cd "$(dirname "$0")"

PREFIX_FILE="${PREFIX_FILE:-./prefix-1200.txt}"
SESSION_DIR="${SESSION_DIR:-./.probe-sessions}"
LOG="${LOG:-./ttl-probe-pi.jsonl}"
MODEL=""; SESSION=""; LABEL=""

while [[ $# -gt 0 ]]; do
  case "$1" in
    --model) MODEL="$2"; shift 2 ;;
    --session) SESSION="$2"; shift 2 ;;
    --label) LABEL="$2"; shift 2 ;;
    *) echo "unknown arg $1" >&2; exit 1 ;;
  esac
done
[[ -n "$MODEL" && -n "$SESSION" && -n "$LABEL" ]] || {
  echo "usage: $0 --model PROVIDER/MODEL --session NAME --label LABEL" >&2; exit 1; }

# Static prefix, generated once so bytes are identical every run (~1200 tokens,
# above the 1024 minimum where providers start caching).
if [[ ! -f "$PREFIX_FILE" ]]; then
  python3 -c "
line = 'The quick brown fox jumps over the lazy dog. Pack my box with five dozen liquor jugs. '
text = ('CACHE PREFIX v1. Do not edit. ' + line * 20 + '\n') * 12
open('$PREFIX_FILE', 'w').write(text)
"
  echo "wrote $PREFIX_FILE ($(wc -c < "$PREFIX_FILE") bytes, stable)" >&2
fi

START_TS=$(date -u +%FT%TZ)
START_EPOCH=$(date +%s)
OUT=$(pi -p --model "$MODEL" --thinking off --no-tools -nc --no-skills --no-mcp \
  --session-dir "$SESSION_DIR" --session-id "$SESSION" \
  --system-prompt "$(cat "$PREFIX_FILE")" \
  --mode json "TTL probe $LABEL: reply with exactly $LABEL" 2>/dev/null)
END_EPOCH=$(date +%s)

echo "$OUT" | jq -c \
  --arg t "$START_TS" --arg model "$MODEL" --arg sess "$SESSION" --arg label "$LABEL" \
  --argjson dur "$((END_EPOCH - START_EPOCH))" \
  'select(.type == "message_end" and .message.role == "assistant") |
   {t: $t, model: $model, session: $sess, probe: $label, duration_s: $dur,
    api: .message.api, input: .message.usage.input, output: .message.usage.output,
    cacheRead: (.message.usage.cacheRead // 0), cacheWrite: (.message.usage.cacheWrite // 0),
    stop: .message.stopReason, err: (.message.errorMessage // null),
    verdict: (if (.message.stopReason == "error") then "error"
              elif (.message.usage.cacheRead // 0) > 1000 then "hit"
              elif (.message.usage.cacheWrite // 0) > 1000 then "miss"
              else "uncached" end)}' | tee -a "$LOG"
