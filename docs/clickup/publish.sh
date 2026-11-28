#!/usr/bin/env bash
# Publish docs/clickup/*.md as one ClickUp Doc ("מסמכי המיצב") in the Burnerot 2026 Space.
# First run creates the Doc and its pages; later runs update the same pages.
set -euo pipefail
WS=9014669855 SPACE=90149988979
DIR=$(cd "$(dirname "$0")" && pwd)
STATE=${XDG_STATE_HOME:-$HOME/.local/state}/shadow-warrior/clickup-docs.json
TOKEN=$(cat "${CLICKUP_TOKEN_FILE:-$HOME/.config/shadow-warrior/clickup-token}")
API=https://api.clickup.com/api/v3/workspaces/$WS
mkdir -p "$(dirname "$STATE")"; [ -s "$STATE" ] || echo '{"pages":{}}' > "$STATE"
call() { curl -sS --fail-with-body -X "$1" "$API$2" -H "Authorization: $TOKEN" -H 'Content-Type: application/json' --data-binary @-; }
save() { local t; t=$(mktemp); jq "$@" "$STATE" > "$t" && mv "$t" "$STATE"; }

doc=$(jq -r '.doc // empty' "$STATE")
if [ -z "$doc" ]; then
  doc=$(jq -n --arg s "$SPACE" '{name:"מסמכי המיצב", parent:{id:$s,type:4}, visibility:"PUBLIC", create_page:false}' | call POST /docs | jq -r .id)
  save --arg d "$doc" '.doc=$d'
fi
declare -A NAME=([1-map]="מפת המיצב" [2-power]="מפת חשמל" [3-network]="רשת ובקרים" [4-setup-day]="יום ההקמה")
for key in 1-map 2-power 3-network 4-setup-day; do
  body=$(jq -n --arg n "${NAME[$key]}" --rawfile c "$DIR/$key.md" '{name:$n, content:$c, content_format:"text/md"}')
  page=$(jq -r --arg k "$key" '.pages[$k] // empty' "$STATE")
  if [ -z "$page" ]; then
    page=$(printf %s "$body" | call POST "/docs/$doc/pages" | jq -r .id)
    save --arg k "$key" --arg p "$page" '.pages[$k]=$p'
    echo "created ${NAME[$key]}"
  else
    printf %s "$body" | jq '. + {content_edit_mode:"replace"}' | call PUT "/docs/$doc/pages/$page" >/dev/null
    echo "updated ${NAME[$key]}"
  fi
done
echo "doc: https://app.clickup.com/$WS/v/dc/$doc"
