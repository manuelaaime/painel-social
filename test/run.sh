#!/bin/bash
# Local end-to-end test: fake Instagram + wrangler dev + e2e.mjs
cd "$(dirname "$0")"
S=${SCRATCH:-/tmp}
pkill -f "wrangler dev" ; pkill -f mock-ig.mjs ; sleep 1
rm -rf .wrangler
[ -n "$MIGRATE" ] && npx wrangler d1 migrations apply painel-social --local -c ${CONF:-wrangler.test.jsonc} >/dev/null 2>&1
node mock-ig.mjs > $S/mock.log 2>&1 &
NO_PROXY=localhost,127.0.0.1 npx wrangler dev -c ${CONF:-wrangler.test.jsonc} --env-file ../.dev.vars --port 8787 --test-scheduled \
  --var GRAPH_BASE:http://localhost:8788 --var IG_API_BASE:http://localhost:8788 > $S/dev.log 2>&1 &
for i in $(seq 1 60); do curl -s -o /dev/null localhost:8787/privacidade && break; sleep 1; done
NO_PROXY=localhost node e2e.mjs; code=$?
pkill -f "wrangler dev" ; pkill -f mock-ig.mjs
exit $code
