# The on-sale drill

ADR 0002's gate for large production: 100,000 seats in 500 sections, 250,000
simulated buyers over ten minutes, on real Cloudflare. It passes when no seat
sells twice, every expired hold is released, splits happen under load, and
the p99 hold latency is published in `BENCHMARKS.md`.

What a buyer does (`scripts/onsale.mjs`):

1. Picks a section (popular sections are picked more) and 1 to 4 seats.
2. In one transaction, creates its order and holds the seats under the
   order's id (`seats: { decrement: n, hold: { id: orderId, for: "60s" } }`),
   so both land on the order's shard. A sold-out section sends it to another,
   up to three.
3. Thinks, then pays (confirms the hold with the order) or walks away, and the
   hold expires on its own.

While buyers arrive the drill splits the busiest shards. At the end it waits
for the holds to end and checks, from the workspace's own export and stock
reads, that in every section the seats sold plus the seats left are the
capacity, that nothing is still held, and that every order the drill saw paid
is paid and no other is.

## What a run costs, and who says yes

A full run on Cloudflare wrote 9 to 20 million rows ($1 per million) and, with
logs and traces on, some 24 to 30 GB of them ($0.25 per GB): about $15 to $30.
Thirty of them between 2026-11-30 and 12-03 made a bill of hundreds of dollars,
and the workspaces they left behind went on writing from their own alarms.

So nothing here reaches an account by default. `scripts/onsale.mjs`,
`scripts/onsale-cloud.sh`, `scripts/e2e.mjs --deploy` and `--url`,
`scripts/bench-vector.mjs` and the load generator refuse any target but this
machine unless `TAPEDB_CLOUD_APPROVAL` holds an approval that covers the run:

```json
{ "run": "onsale", "target": "https://tapedb-onsale.<you>.workers.dev", "maxDollars": 30, "expires": "<within 7 days>", "approvedBy": "<who pays>" }
```

`node scripts/cloud-approval.mjs onsale --buyers 250000 --minutes 10 --concurrency 2000`
prints the worst case and the approval it needs. The worst case comes from
operations, concurrency, time, retries, payload and log bytes
(`bench/cloud-guard.mjs`); its ceilings hold whatever an approval says. A run
erases its workspace when it ends, fails or is interrupted.

Locally there is nothing to approve, and `bun scripts/cost.ts` counts the rows,
R2 operations and alarms of the engine's work in workerd.

## Run it on Cloudflare

All of it, in one command from the repo (it signs in to Cloudflare if needed,
makes `~/tapedb-onsale`, deploys it as `tapedb-onsale`, gives it a claim
secret and runs the full drill, logging to `bench/results/onsale-cloud.log`):

```sh
bash scripts/onsale-cloud.sh
```

By hand:

On your machine, in a new project:

```sh
npx @tapedb/tapedb init --dir onsale --no-start
cp bench/onsale/tapedb.schema.ts onsale/tapedb.schema.ts
cd onsale && npx tapedb migrate dev --name onsale
# The drill mints member and owner claims, so it needs the claim secret.
# `tapedb deploy` makes a random one you never see, unless one is set:
export TAPEDB_CLAIM_SECRET=$(openssl rand -base64 32)
echo "$TAPEDB_CLAIM_SECRET" | npx wrangler secret put TAPEDB_CLAIM_SECRET
npx tapedb deploy
```

Use a deployment made for the drill: anyone with that secret can act as any
member or owner of it. Then, with its URL:

```sh
node scripts/onsale.mjs --url https://onsale.<you>.workers.dev --secret "$TAPEDB_CLAIM_SECRET" \
  --sections 500 --seats 200 --buyers 250000 --minutes 10 --concurrency 2000 --splits 6
```

It writes `bench/results/onsale-<time>.json` and prints the lines for
`BENCHMARKS.md`. Run against `tapedb dev` with `--url http://127.0.0.1:8787`
and no secret to try it locally at a smaller size.
