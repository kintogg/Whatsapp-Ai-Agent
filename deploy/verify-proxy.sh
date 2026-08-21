#!/usr/bin/env bash
set -euo pipefail
set -a
source /etc/wa-ai-bot/env
set +a
response=$(curl -fsS -H "Authorization: Bearer $PROXY_API_KEY" "$PROXY_URL/models")
printf 'MODEL_COUNT='
printf '%s' "$response" | jq '.data | length'
unset PROXY_API_KEY response
