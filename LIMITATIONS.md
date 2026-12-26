# Design and release gates

## Design

- **Cloudflare only.** TapeDB is a library for Workers, Durable Objects and R2.
  It has no hosted control plane; you deploy and operate it in your own account.
- **One writer per shard.** A workspace starts as one Durable Object and splits
  into shards when it needs more; each shard is the only writer of its rows,
  so transactions are serializable without locks, and a transaction across
  shards commits on all of them or none. A split under load holds writes to
  that shard for seconds, not milliseconds. A transaction or join stays in one
  workspace, and there is no active-active setup. Reads span workspaces with
  `db.$across`.
- **Identity is yours.** TapeDB verifies short-lived claims and works with the
  auth you already have, as an ORM does; it does not manage users, sessions,
  passwords or memberships.
- **Personal fields use erasable keys.** Deleting a subject key makes its
  ciphertext unreadable in SQL, logs, snapshots and recovery copies. Ordinary
  plaintext and copies from before encryption follow the history retention
  and Cloudflare's 30-day recovery window.
- **Saved reads are per device and need one shard.** `savedReads` keeps the
  latest results of live queries over the models you list. A workspace with
  several shards saves nothing. Devices do not see each other's offline writes,
  and saved rows cannot be searched beyond the queries that were saved. They
  are plain text in the browser's or app's own storage.
- **SQL is the developer's, never the request's.** Raw SQL runs only as a
  named query declared in the schema, read-only, over models the caller may
  read in full (or a query that filters per-row rules itself). It is a one-off
  read of one workspace, outside live updates, and cannot read personal fields.
- **Migrations are files you review.** Destructive changes need
  `--accept-data-loss`; renames need an explicit rename; new required fields
  need a default or must be optional. `migrate rollback` writes the migration
  back to an earlier schema; a drop cannot be undone, because its values are
  gone. Review generated SQL before deploying.

- **Metrics are per object, bounded, and partly estimated.** `GET /metrics`
  counts and times what a workspace does in the Durable Object's memory:
  nothing is persisted, so an eviction resets every counter, and the answer
  says so (`restartsCounters`, `since`, `uptimeMs`). Latency is kept as fixed
  buckets, so `p50`/`p95`/`p99` are bucket bounds rather than samples while
  `sumMs`, `maxMs` and `meanMs` are exact; `measurement` labels each field. The
  gauges — connections, live queries, storage size, log rows, durability state
  — are read from SQLite and the socket list at request time, so those are
  exact and survive a restart. There is no aggregation across workspaces and no
  retention: a dashboard that wants history or totals polls and keeps its own.
- **Webhook delivery is at-least-once, and a retry cannot change that.** A
  delivery that timed out may have arrived; retrying it may deliver it twice.
  Consumers key on `X-Tapedb-Event-Id`, which a retry preserves. Reviving a
  dead event restores it as its endpoint's head, so that endpoint's newer
  events wait behind it until it lands or dies again. The outbox is local
  Durable Object state: it survives eviction, but a workspace whose storage is
  destroyed loses deliveries that had not gone out, and `GET /webhooks` reports
  only what the outbox still holds.

## Release gates

Every release passes the gates in [RELEASING.md](RELEASING.md): CI on every
change, a clean secret and history scan, a security review of the claim,
workspace, file and erase paths, a packed artifact exercised from a clean
project, an independent source review, and deployed-runtime durability,
recovery, migration, erasure and offline persistence checks.

Socket JSON messages are bounded to 4 MiB, with at most 1,024 parts. Pending
assemblies allow eight IDs and 8 MiB per socket, and 32 MiB per workspace. Topic
replay is additionally bounded to 8 MiB across the workspace.
