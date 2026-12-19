#!/usr/bin/env bash
# The on-sale drill on real Cloudflare, start to finish (bench/onsale/README.md):
# makes a project for it, deploys it, gives it a claim secret the drill can
# use, and runs the drill. Run from the repo:
#
#   bash scripts/onsale-cloud.sh
#
# The project lives in $ONSALE_DIR (default ~/tapedb-onsale) and deploys as
# $ONSALE_NAME (default tapedb-onsale); running again reuses both. Its claim
# secret is kept in $ONSALE_DIR/.onsale-secret (mode 600): anyone with it can act
# as any member or owner of that deployment, so use the deployment for the
# drill only. Each run installs @tapedb/tapedb@latest (or ONSALE_VERSION) into it,
# or, with ONSALE_FROM_CHECKOUT=1, the code of this checkout, built and packed
# here: a change is tried on Cloudflare before anything is released.
# Drill size: ONSALE_ARGS (default: the full gate). Everything is
# logged to bench/results/onsale-cloud.log.
set -euo pipefail

REPO="$(cd "$(dirname "$0")/.." && pwd)"
# ONSALE_KEYED=1: the schema an app would write for an on-sale on many shards
# (bench/onsale/tapedb.keyed.schema.ts: orders partitioned by section, holds
# keyed by section), in a project and Worker of its own.
SCHEMA="tapedb.schema.ts"
if [ "${ONSALE_KEYED:-}" = "1" ]; then SCHEMA="tapedb.keyed.schema.ts"; fi
WORK="${ONSALE_DIR:-$HOME/tapedb-onsale${ONSALE_KEYED:+-keyed}}"
NAME="${ONSALE_NAME:-tapedb-onsale${ONSALE_KEYED:+-keyed}}"
ARGS="${ONSALE_ARGS:---sections 500 --seats 200 --buyers 250000 --minutes 10 --concurrency 2000 --presplit 8 --splits 6}"
# ONSALE_COLOCATE=1: each order on its section's shard, so no hold borrows seats (scripts/onsale.mjs --colocate).
if [ "${ONSALE_COLOCATE:-}" = "1" ]; then ARGS="$ARGS --colocate"; fi
if [ "${ONSALE_KEYED:-}" = "1" ]; then ARGS="$ARGS --keyed"; fi
# Refused here, before anything is made or deployed, unless TAPEDB_CLOUD_APPROVAL
# covers the run (bench/cloud-guard.mjs). The approval names the deployment's
# address, so it is checked again, against the real one, before the first buyer.
(cd "$REPO" && node scripts/cloud-approval.mjs onsale $ARGS)
# Signing in to Cloudflare needs the terminal, so it comes before the log.
if ! npx -y wrangler whoami 2>/dev/null | grep -q "associated with"; then npx -y wrangler login; fi

mkdir -p "$REPO/bench/results"
LOG="$REPO/bench/results/onsale-cloud.log"
exec > >(tee "$LOG") 2>&1

echo "== on-sale drill: project $WORK, worker $NAME, $(date -u +%Y-%m-%dT%H:%M:%SZ)"
node --version

if [ ! -f "$WORK/wrangler.jsonc" ]; then
  echo "== making the project"
  mkdir -p "$WORK"
  # The drill's schema first: init keeps it and makes the first migration from it.
  cp "$REPO/bench/onsale/$SCHEMA" "$WORK/tapedb.schema.ts"
  npx -y -p @tapedb/tapedb@latest tapedb init --dir "$WORK" --name "$NAME" --local --yes --no-start
fi
cd "$WORK"
# The version under test: the newest on npm unless ONSALE_VERSION says otherwise,
# asked of the registry rather than npm's cache (which lags a release by minutes),
# and installed exactly. A drill on another version than the one asked for stops here.
if [ "${ONSALE_FROM_CHECKOUT:-}" = "1" ]; then
  echo "== building this checkout ($(git -C "$REPO" rev-parse --short HEAD))"
  PACK="$(mktemp -d)"
  (cd "$REPO" && bun install --frozen-lockfile >/dev/null && bun run build >/dev/null && npm pack --silent --pack-destination "$PACK" >/dev/null)
  WANT="$(node -p "require('$REPO/package.json').version")"
  npm install --no-audit --no-fund "$PACK"/tapedb-tapedb-*.tgz >/dev/null
else
  WANT="${ONSALE_VERSION:-$(npm view @tapedb/tapedb version --prefer-online)}"
  npm install --no-audit --no-fund --prefer-online "@tapedb/tapedb@$WANT" >/dev/null
fi
GOT="$(node -p "require('./node_modules/@tapedb/tapedb/package.json').version" 2>/dev/null || echo '?')"
echo "== tapedb $GOT${ONSALE_FROM_CHECKOUT:+ from checkout $(git -C "$REPO" rev-parse --short HEAD)}"
if [ "$GOT" != "$WANT" ]; then echo "!! installed $GOT, not $WANT; stopping"; exit 1; fi

echo "== deploying"
DEPLOY_OUT="$(mktemp)"
# Cloudflare's API answers 503 now and then; a deploy is tried three times.
for attempt in 1 2 3; do
  if npx tapedb deploy --yes | tee "$DEPLOY_OUT"; then break; fi
  if [ "$attempt" = 3 ]; then echo "!! the deploy failed three times"; exit 1; fi
  echo "== the deploy failed; trying again in 20 s"; sleep 20
done
URL="$(grep -Eo 'https://[a-z0-9.-]+\.workers\.dev' "$DEPLOY_OUT" | head -1 || true)"
rm -f "$DEPLOY_OUT"
if [ -z "$URL" ]; then echo "!! no workers.dev address in the deploy output"; exit 1; fi
echo "== deployed at $URL"

SECRET_FILE="$WORK/.onsale-secret"
if [ ! -s "$SECRET_FILE" ]; then
  echo "== setting the claim secret"
  (umask 077; openssl rand -base64 32 | tr -d '\n' > "$SECRET_FILE")
  npx wrangler secret put TAPEDB_CLAIM_SECRET < "$SECRET_FILE"
  sleep 20
fi

echo "== waiting for $URL"
for _ in $(seq 1 30); do
  if curl -fsS "$URL/status" >/dev/null 2>&1; then break; fi
  sleep 2
done

echo "== running the drill: $ARGS"
cd "$REPO"
# shellcheck disable=SC2086
node scripts/onsale.mjs --url "$URL" --secret "$(cat "$SECRET_FILE")" $ARGS
echo "== done; results in bench/results/"
