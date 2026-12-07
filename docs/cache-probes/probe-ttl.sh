#!/bin/bash
# Maximally cheap cache-TTL probe.
# Hone on a model with known rules (Claude 5m), then replicate on Codex login.
# Cost: one ~1200-token write + a handful of 1-token probes. Idle time is free.
# Usage:
#   ./probe-ttl.sh --model claude-sonnet-5-5 --tier 5m   # Anthropic direct
#   ./probe-ttl.sh --model gpt-5.6 --tier 30m           # OpenAI direct
# Env: ANTHROPIC_API_KEY or OPENAI_API_KEY (never logged).
set -euo pipefail

PREFIX_FILE="${PREFIX_FILE:-./prefix-1200.txt}"
LOG="${LOG:-./ttl-probe.jsonl}"
MODEL=""; TIER=""

while [[ $# -gt 0 ]]; do
  case "$1" in
    --model) MODEL="$2"; shift 2 ;;
    --tier) TIER="$2"; shift 2 ;;
    *) echo "unknown arg $1" >&2; exit 1 ;;
  esac
done
[[ -n "$MODEL" && -n "$TIER" ]] || { echo "usage: $0 --model NAME --tier 5m|1h|30m" >&2; exit 1; }

# 1. Static prefix, generated once so bytes are identical every run (~1200 tokens).
if [[ ! -f "$PREFIX_FILE" ]]; then
  python3 -c "
import sys
line = 'The quick brown fox jumps over the lazy dog. Pack my box with five dozen liquor jugs. '
text = ('CACHE PREFIX v1. Do not edit. ' + line * 20 + '\n') * 12
sys.stdout.write(text)
" > "$PREFIX_FILE"
  echo "wrote $PREFIX_FILE ($(wc -c < "$PREFIX_FILE") bytes, stable)"
fi

probe_anthropic() { # $1 label $2 gap_slept
  local label="$1" gap="$2"
  local ttl="5m"; [[ "$TIER" == "1h" ]] && ttl="1h"
  local resp
  resp=$(curl -s https://api.anthropic.com/v1/messages \
    -H "x-api-key: $ANTHROPIC_API_KEY" -H "anthropic-version: 2023-06-01" \
    -H "content-type: application/json" -d "$(jq -n \
      --rawfile sys "$PREFIX_FILE" --arg msg "probe $label" --arg model "$MODEL" --arg ttl "$ttl" \
      '{model:$model, max_tokens:1, temperature:0,
        system:[{type:"text", text:$sys, cache_control:{type:"ephemeral", ttl:$ttl}}],
        messages:[{role:"user", content:$msg}]}')")
  echo "$resp" | jq -c --arg t "$(date -u +%FT%TZ)" --arg m "$label" --argjson g "$gap" \
    '{t:$t, model:"'"$MODEL"'", tier:"'"$TIER"'", probe:$m, gap_s:$g,
      input:.usage.input_tokens, cache_read:.usage.cache_read_input_tokens,
      cache_write:.usage.cache_creation_input_tokens,
      write_1h:.usage.cache_creation.ephemeral_1h_input_tokens,
      output:.usage.output_tokens,
      verdict:(if .usage.cache_read_input_tokens>1000 then "hit"
               elif .usage.cache_creation_input_tokens>1000 then "miss" else "below_minimum" end)}' \
    | tee -a "$LOG"
}

echo "== honing run: $MODEL tier $TIER =="
echo "-- expected: first probe miss (write), second probe hit, post-gap probe decides TTL --"
probe_anthropic "write" 0
sleep 60; probe_anthropic "t+1m" 60
echo "-- now leave ONE uninterrupted gap: 390s proves 5m dead, 2100s proves 30m dead --"
echo "   run: sleep 390; ./probe-ttl.sh --model $MODEL --tier $TIER (or wait for full gap first)"
