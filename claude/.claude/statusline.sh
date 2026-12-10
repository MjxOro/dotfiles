#!/usr/bin/env bash
set -euo pipefail

LC_NUMERIC=C
input=$(cat || true)
model=Claude effort='' ctx='' cache='' cost=0 tier=zero

if [ -n "$input" ] && command -v jq >/dev/null 2>&1; then
  if parsed=$(printf '%s' "$input" | jq -r '
      def clean: tostring | gsub("[[:cntrl:]]"; " ");
      def pct: if type == "number" then (. + 0.5 | floor | tostring) else "" end;
      ((.cost.total_cost_usd? // 0) | if type == "number" then . else 0 end) as $c
      | [
          ((.model.display_name? // .model.id? // "Claude") | clean),
          ((.effort.level? // "") | clean),
          (.context_window.used_percentage? | pct),
          (if .prompt_cache.caching_observed? == true
            then (.prompt_cache.hit_ratio? | if type == "number" then . * 100 | pct else "" end)
            else "" end),
          ($c | tostring),
          (if $c <= 0 then "zero" elif $c < 0.01 then "tiny" else "normal" end)
        ]
      | join("\u001f")' 2>/dev/null); then
    IFS=$'\x1f' read -r model effort ctx cache cost tier <<<"$parsed" || true
  fi
fi

case $tier in
  tiny) cost=$(printf '%.4f' "$cost") ;;
  normal) cost=$(printf '%.2f' "$cost") ;;
  *) cost=0.00 ;;
esac

label=${model:-Claude}
if [ -n "$effort" ]; then
  label="$label ($effort)"
fi
ctx_seg=${ctx:+$ctx% ctx}
cache_seg=${cache:+$cache% cache}
cost_seg="\$$cost"
dim=$'\033[2m' reset=$'\033[0m'

line() {
  local seg
  plain=$label styled=$label
  for seg in "$@"; do
    if [ -n "$seg" ]; then
      plain="$plain │ $seg"
      styled="$styled $dim│$reset $seg"
    fi
  done
}

line "$ctx_seg" "$cache_seg" "$cost_seg"

case ${COLUMNS:-} in
  '' | *[!0-9]*) max=0 ;;
  *) max=$((COLUMNS - 4)) ;;
esac
if [ "$max" -gt 0 ]; then
  if [ "${#plain}" -gt "$max" ]; then
    line "$ctx_seg" "$cost_seg"
  fi
  if [ "${#plain}" -gt "$max" ]; then
    line "$cost_seg"
  fi
  if [ "${#plain}" -gt "$max" ]; then
    keep=$((max - ${#cost_seg} - 4))
    if [ "$keep" -gt 0 ]; then
      label="${label:0:$keep}…"
      line "$cost_seg"
    else
      styled=$cost_seg
    fi
  fi
fi

printf '%s\n' "$styled"
