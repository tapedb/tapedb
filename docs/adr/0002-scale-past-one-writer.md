# ADR 0002: TapeDB scales past one writer

Status: proposed (2026-11-29).

## Decision

TapeDB stops promising "one writer per workspace" and starts promising
**serializable transactions over any rows in a database, at any size**. The
single writer becomes an internal detail: the engine's fast path for a
transaction that touches one shard.

- A **workspace** stays the boundary for tenancy, access rules, erasure keys
  and data residency. It stops being the unit of throughput and storage.
- A **shard** becomes the internal unit: one Durable Object, one SQLite
  database, one transaction log. A workspace starts as one shard, which is
  exactly today's engine, and TapeDB splits it as load or size grows.
- Rows are placed by a **partition key**. Without a declaration the key is the
  row id, so every model can be split with no work from the app; declaring
  one (`partitionBy`) keeps related rows together so most transactions stay on
  one shard.
- Transactions that touch several shards commit with two-phase commit under
  strict two-phase locking, coordinated per transaction, with no global
  coordinator or clock.

## Context

The current design rests on one Durable Object per workspace. Cloudflare's
numbers set the ceiling: a single object handles roughly 500 to 1,000 simple
requests a second, stores up to 10 GB, runs in one location, and is
single-threaded. ADR 0001 measured the other side: spreading data over many
workspaces by hand, and reading across them with `db.$across`, costs more
than linearly and pushes the fan-out into the client.

The test case is a ticket on-sale: 100,000 seats, hundreds of thousands of
buyers in ten minutes, no seat sold twice, holds that expire. Under the
current design an app has to invent its own sharding scheme, route every
read and write itself, and hand-write hold, pay, confirm across workspaces.
The database's central guarantee turns into the app's central problem.

Calling the single writer both a feature and a limitation was a way of not
deciding. The decision is that the guarantee is serializability, and the
single writer is how it is delivered cheaply when it can be.

## Design

### Placement

```ts
section: model({ event: t.belongsTo("event"), name: t.string(), seats: t.hasMany("seat") }),
seat: model({
  section: t.belongsTo("section"),
  row: t.string(),
  number: t.number(),
  heldBy: t.string().optional(),
}).partitionBy("section"),
```

- Rows with the same partition key are always on the same shard. A model
  partitioned by a relation is placed by the foreign key's value, which is
  the parent's id, so it lands with the parent when the parent is placed by
  its id: a section and its seats share a shard, and a hold on several seats
  in one section is a single-shard transaction. The sections of one event
  spread over many shards, which is what an on-sale needs.
- A child cannot follow a parent that is placed by something other than its
  id (the schema refuses it), because the two would hash different values.
- The partition key cannot change after a row is created.
- Keys map to shards by ranges over a hash of the key, so sequential keys do
  not pile onto one shard. `partitionBy(key, { order: "range" })` keeps key
  order instead, for range scans over time or alphabet.
- A model without `partitionBy` is partitioned by its id.
- `model(...).reference()` marks small, rarely written tables (venues, price
  tiers, roles) that are copied to every shard: joins and rules read them
  locally, and a write to them is a multi-shard transaction.

### The directory

Each workspace has a directory object that maps hash ranges to shards, with an
epoch that increases on every change. The directory is not on the request
path: the Worker caches it per isolate, clients cache it, and a shard that is
asked about a range it no longer owns answers `moved` with the current epoch.
The caller refreshes and retries. A directory holds about 100,000 ranges in a
few megabytes; past that it becomes two-level, as Bigtable's root and
metadata tablets are.

### Transactions

**One shard.** Unchanged. The shard runs the transaction alone, as every
workspace does today. Placement exists to make this the common case.

**Several shards.** Two-phase commit with strict two-phase locking:

1. The Worker derives a coordinator id from the transaction's `clientTxId`
   and opens a coordinator object for it. There is one coordinator per
   transaction, not one for the system.
2. Each participant shard runs its part (rules, validation, the writes),
   takes write locks on the rows it writes and read locks on the rows the
   transaction read, appends a `prepare` record to its log, and votes.
3. The coordinator records the decision durably, then tells the
   participants. Each applies or discards its part, releases its locks and
   emits its row diffs, tagged with the transaction id and the participant
   count.
4. Deadlocks are broken by wait-die on (start time, transaction id), backed by
   lock timeouts.
5. A participant holding a prepared transaction past a timeout asks the
   coordinator for the decision. A shard that recovers from R2 finds its
   unresolved `prepare` records in the log and resolves them the same way.
6. A retried transaction derives the same coordinator id and finds the same
   record, so the outbox's "never applied twice" holds across shards.

**What is serializable.** `$transaction` is serializable across shards: its
reads take locks. A plain read outside a transaction is consistent within
each shard, and read-committed across shards: it is not one snapshot of the
whole database. Live queries apply a multi-shard transaction's diffs
together, by waiting for all its participants' tagged diffs, so a client
never shows half of a committed transaction.

**What it costs.** A multi-shard commit adds about two round trips between
Durable Objects and holds its locks across them. Under heavy contention on
the same rows it aborts and retries more than a single-shard transaction
would. That is the price of the guarantee, and placement is how an app
avoids paying it on its hot path.

### Splits

A shard splits when it stays above a load threshold (CPU time per second,
requests per second, open connections) or passes 4 GB of its 10 GB, and on
demand with `tapedb shards split`. The split runs online and is built on the
tape, which can already rebuild a shard from nothing:

1. The shard picks a split point, weighted by a histogram of recent key
   access, so a hot half moves away from a cold half.
2. A child shard loads the parent's latest snapshot filtered to its range and
   replays the log segments after it, filtered the same way. This is the
   existing recovery path with a range filter.
3. The parent streams new log entries for the range to the child until the
   child is within a few entries.
4. The parent fences the range: requests for it wait, in-flight
   single-shard transactions finish, and prepared multi-shard transactions
   move to the child with their locks. The last entries go across, the
   directory's epoch moves the range to the child, and the parent answers
   `moved` for it. The fence is meant to stay under 100 ms.
5. Clients refresh the directory and resubscribe. Writes waiting in an outbox
   retry with their `clientTxId`; the receipts for the range went to the
   child in steps 2 and 3, so a write that already landed is recognised.
6. The parent drops the moved rows in the background. History for the range
   reads the parent's log up to the split and the child's after it; the
   directory keeps the split points.

Merging is not planned: an idle Durable Object costs nothing.

### Hot keys

A split cannot help a single key: one key is one shard, so it has that
shard's rate. Three tools cover the cases that matter:

- **Escrow quantities.** `t.stock()` is a count split into pools across
  shards. A decrement takes from a local pool and pools rebalance in the
  background, and the sum can never go below zero. This is general-admission
  tickets, inventory and rate budgets.

  Measured on Cloudflare (2026-12-01, BENCHMARKS.md): pools serve one busy
  quantity well, but many quantities each sold from every shard do not. In
  the on-sale drill, 500 sections and orders on random shards, about 14 of
  15 holds borrowed seats from another shard; late in the sale a slow hold
  was a chain of 14 to 50 such calls, each queued behind buyers on the shard
  it asked, and hold p99 reached 11 to 12 s. With each order and its hold
  kept on the section's shard (`partitionBy("section")` and `hold.key`,
  0.6.8), no hold borrows: p99 782 ms, 1.9 to 2.4 s late in the sale. So
  many quantities go with their rows; pools are for one quantity too busy
  for a shard.
- **Bucketed keys.** `partitionBy("roomId", { buckets: 16 })` spreads one
  key's rows over sixteen shards. Writes go to one bucket each; reads merge
  the buckets in order. This is a busy chat room or an activity feed.
- **Admission.** Letting buyers in at the rate the shards can take is the
  job of a waiting room at the edge, such as Cloudflare Waiting Room. TapeDB
  documents the pattern and does not reimplement it.

### Reads at crowd scale

- **Relays.** When a shard has more than a set number of subscribers, its
  subscriptions move behind relay objects: the shard sends each diff once
  per relay and the relays push to their sockets. Two levels reach millions
  of viewers.
- **Published views.** `.published({ every: "1s" })` on a query writes its
  result to the edge cache on that interval. Anonymous viewers, such as
  everyone looking at a seat map, read or stream it without a claim and
  without touching the shard.
- **Queries across shards.** The Worker fans out to the shards the
  partition key cannot rule out, not the client as `$across` does today
  (ADR 0001). Ordered and limited queries merge each shard's top results;
  aggregates merge partial aggregates; a live query keeps one upstream
  subscription per shard. Worker subrequest limits bound one query's fan-out,
  which is one more reason to filter on the partition key.

### Indexes and uniqueness across shards

Indexes stay local to each shard. A `unique` field that is not the partition
key, and an index declared `index({ global: true })`, become index shards
partitioned by the indexed value. A unique index is kept in the same
transaction as the row (a multi-shard transaction). A global secondary index
can instead follow the log with `index({ global: "async" })`: cheaper, with a
short lag.

### What does not change

The schema, the client API, live queries, the outbox, access rules and the
claim route stay as they are. Migrations still run per Durable Object on wake,
now per shard, so a rolling migration must stay compatible with the previous
schema for its window. Erasure keys live in the workspace's control shard. A
shard is created in its workspace's jurisdiction.

### What stays a limit

Stated plainly, so the docs never have to hedge:

- One key's write rate is one shard's rate, about 500 to 1,000 simple writes
  a second, unless the key uses escrow or buckets.
- A multi-shard transaction is slower than a single-shard one, and aborts
  more under contention.
- A read outside `$transaction` is not one snapshot across shards.
- A shard holds at most 10 GB; TapeDB splits it well before that.

These are limits on a key, not on an app.

## Alternatives rejected

- **A global sequencer (Calvin).** One sequencer is one Durable Object, which
  is the ceiling this ADR removes. Batching hides it only until the next
  order of magnitude.
- **A timestamp oracle with snapshot isolation (Percolator).** The oracle is
  a central object on every transaction, adds a round trip, and snapshot
  isolation allows write skew, which breaks rules such as "a seat has one
  holder". It may come back later for global snapshot reads.
- **Manual sharding by the app.** The status quo. Every app reinvents it, and
  none can react to load.
- **D1, or an outside database, for the big tables.** Each D1 database is
  itself one Durable Object with the same ceiling, and an outside database
  breaks the "your Cloudflare account, nothing else" premise.

## Plan

Each phase ships on its own and has its own check.

| Phase | What | Check |
| --- | --- | --- |
| 0 | The shard seam: workspace → directory → one shard, the `moved` protocol, client and Worker routing. No change in behaviour. | The full suite and `test:e2e` unchanged; an injected `moved` is retried. |
| 1 | `partitionBy`, manual splits (`tapedb shards split`), fan-out and live merge in the Worker. | e2e on 16 shards; ADR 0001's benchmark at 1,000 partitions. |
| 2 | Multi-shard transactions. | A randomized history checker under faults (coordinator and participant crashes, delays): bank transfers keep their total, no seat sells twice, no anomaly in the recorded histories. |
| 3 | Online splits by load and size. | Splits under write load with no lost or doubled write; fence time p99. |
| 4 | Escrow, buckets, relays, published views. | The on-sale drill below. |
| 5 | Global unique and secondary indexes. | Uniqueness held under concurrent inserts across shards. |

The gate for calling TapeDB ready for large production is the on-sale drill
on real Cloudflare: 100,000 seats in 500 sections, 250,000 simulated buyers
over ten minutes. It passes when no seat sells twice, every expired hold is
released, splits happen under load, and the p99 hold latency is published in
`BENCHMARKS.md`.

The "One writer per workspace" entry in `LIMITATIONS.md` and the website's
Design & limits page change when phase 3 ships, not before: until then it is
still true.

## Progress

**Phase 0, the shard seam (2026-11-29).** `src/shards/` holds the directory
(hash ranges to shards, with an epoch), the router (directories cached per
isolate, refreshed on `moved`) and the `moved` answer (HTTP 421, socket close
4421). The Worker sends workspace traffic through the router, and follows one
`moved` for a request without a body; a streamed body is not sent twice, so
its `moved` goes back to the client, which retries it like any retryable
answer. A socket closed as moved reconnects without backing off. Every
workspace still has one shard named after itself, so each request reaches the
object it reached before. `test/shards.test.ts` and
`test/shards-worker.test.ts` cover it; the suite and `test:e2e` are unchanged.

Still addressed straight to the workspace's object, which is right while it
has one shard and must go through the router before any workspace gets a
second: subject erasure (`src/auth/erasure.ts`), the auth server's workspace
calls (`src/auth/server.ts`), and the room calling itself during a move
(`src/engine/workspace-room.ts`). Erasure must then reach every shard.

**Phase 1, step 1: `partitionBy` (2026-11-29).** Models declare their
placement and the schema records each model's partition column
(`graph[model].partitionColumn`), refusing a key that is optional, personal,
not a string or number, or a relation to a parent not placed by its id.
Nothing routes by it yet. The example above was corrected: the first draft
partitioned sections by event and seats by section, which would have put
seats on different shards from their sections.

**Phase 1, step 2: writes carry their key (2026-11-29).** Single-row writes to
a partitioned model name the key in `where` (create takes it from `data`), the
client puts it on the op as `key`, and the client and the Worker refuse a
write that would change it. The Worker routes `/transact` by the ops' keys
once a workspace has more than one shard, reading the body only then; with
one shard the request is forwarded unread, as before. A transaction whose
rows land on two shards is refused with `cross_shard_transaction` until
phase 2. Step 1 left `Placement` out of `@tapedb/tapedb/schema`, which broke
declaration output for a consumer's schema file; step 2 exports it and
`RowAddress`, and runs `verify` (with its package smoke test) before merging.

**Phase 1, step 3a: one-off reads across shards (2026-11-29).** `/query`
goes to every shard a query may touch, or only to the key's shard when its
`where` pins the partition key, and the Worker merges the answers: rows
merge-sorted by the query's order and cut to its limit once, counts added,
aggregate groups combined (an average from each shard's sum and non-null
count, which the Worker asks for; a group limit after combining). With one
shard the request is forwarded unread. Refused with codes until later steps:
paging with `after` (`paging_across_shards`), an include between models not
placed together (`include_across_shards`), named SQL (`sql_across_shards`).
`test/partition-reads.test.ts` checks the merged top N and aggregates against
one shard holding every row, over randomized data. Live queries across
shards are step 3b.

**Phase 1, step 3b-1: the directory, for clients (2026-11-29).** `GET
/engine/workspaces/<id>/shards` answers the directory to a signed-in client.
`?shard=<name>` on any workspace request reaches that shard only, checked
against the directory (`unknown_shard` otherwise). The Worker sets
`x-tapedb-shards: <count>:<epoch>` on everything it forwards, replacing any
copy from the client, and the room echoes it in `session:ready` as `shards`,
so a client knows to read the directory only when there is more than one
shard. Found for step 4: the room takes its workspace id from its Durable
Object's name, so a second shard's name must still lead back to the
workspace.

**Phase 1, step 3b-2: live queries across shards (2026-11-29).** The client
merges, because a Worker cannot hold a subscription open. On `session:ready`
with more than one shard the model client reads `/shards`, and a live query
that may touch several shards subscribes on a read-only client per shard
(`src/model/sharded-reads.ts`): its socket carries `?shard=`, it shares the
parent's token cache (one claim serves every shard), and its outbox is in
memory so it cannot flush the parent's queued writes. Answers merge with the
Worker's `mergeAnswers`; the merged state is cached per query key so a
component's snapshot stays the same object while no shard changed. A query
pinned to one key reads that shard alone; a refused read shows as the
query's `error`; the query re-attaches when the directory changes. Not yet:
`loadMore` across shards, and optimistic writes in a live query read through
shard sockets (the write shows when its shard pushes it).

**Phase 1, step 4a-1: shards are real rooms (2026-11-29).** A workspace's
shard *n* is the Durable Object named `<workspace id>.s<n>`; shard 0 keeps the
bare workspace id, so every existing workspace is already its own control
shard and nothing is renamed. A shard room answers as its workspace (claims,
moves and erasure checks use the workspace id) but keeps its log and
snapshots under `ws/<id>/s/<n>/`, which the control shard's `log/` and
`snapshots/` listings never reach. A test runs four real rooms behind the
real Worker: writes land on the shard that owns their key, merged reads see
all of them in order, and each shard ships its log to its own folder. That
test showed plain FNV-1a placed short keys that differ in their last
character ("r0" to "r9") in the same quarter of the hash space, because
ranges split on the high bits; the hash now ends with Murmur3's 32-bit
finaliser. No release carried the old hash and no directory had more than
one shard, so no row moves. Next, 4a-2: the directory is stored in the
control shard with its epoch, and shards fence requests that carry an older
epoch.

**Phase 1, step 4a-2: the stored directory and the fence (2026-11-29).** A
split workspace's directory is stored at `ws/<id>/shards.json`
(`src/shards/stored.ts`). Each write needs a higher epoch than the copy it
replaces and lands only if that copy is still the stored one (R2's `onlyIf`
on its etag), and a directory must list only shards of its own workspace
and give the control shard a range. A workspace never split stores nothing.

The Worker assumes one shard per workspace and reads nothing to route. That
is safe because every shard fences: it reads the stored directory when it
boots, in parallel with the move marker it already read, and answers `moved`
with its epoch to a request stamped (`x-tapedb-shards`) with an older one. So
the first request a Worker isolate sends to a split workspace is refused by
the control shard, and the Worker reads the stored directory and routes
again. A shard the directory does not list answers `moved` to everything,
so a stale route can never create an empty shard and write to it. A request
stamped with a newer epoch than the shard's makes it read the directory
before answering. Unstamped requests, which only a room sends to itself,
pass. `/transact` and `/query` now read their body before routing, so after
a `moved` they are routed again in the Worker instead of going back to the
client; a transaction sent twice is applied once, by its `txId`. `/shards`
reads the source each time, since a client routes live queries by it alone.

A shard already running when a split stores a new directory keeps its old
one until a newer stamp reaches it, and until then a Worker that still
assumes one shard is served by it. So the split (4b) must call
`reloadShardDirectory()` on every shard, and close their sockets with 4421,
after it stores the directory and before it unfreezes writes.

**Phase 1, step 4b: splitting a shard (2026-11-29).** `POST
/engine/workspaces/<id>/shards/split` (owner) with `{ shard?, at? }` splits a
shard's range at `at`, the middle by default, and gives the upper part to
`<id>.s<n>`, the next unused shard number (`src/shards/split.ts`). The source
shard runs the split and records its state in `_tapedb_split`, so a split
that stopped part-way resumes when asked again:

- **Copying.** Writes answer 503 `shard_splitting`, which clients retry; reads
  go on. Rows whose partition key hashes into the moving range are copied,
  parents first, in batches of 500, and so is every write receipt. The new
  shard stores each batch as one logged transaction of raw stored rows
  (`state:row`), with its own sequence. So its recovery from R2 rebuilds them,
  and a write retried after the split is answered `deduped` there. Until the
  directory names it, the new shard answers `moved` to every request.
- **Published.** The directory is stored with the next epoch (failing if it
  changed meanwhile). Every shard reads it, and the source closes its
  sockets with 4421. Until the moved rows are deleted from the source, it
  answers everything 503, so no read sees a row on two shards.
- **Done.** The deletes are one logged transaction of `state:delete` ops.

The Worker refuses the split with `split_unsupported` when a relation joins
models not placed together, because a foreign key cannot cross shards. The
shard refuses it when the workspace uses anything else a split cannot carry:
personal fields, files, vector search, webhooks or extensions, the audit log,
or auth profiles. Those are 4c. A test splits real rooms three times and
checks that every row is on the shard owning its key. It also checks that
merged reads count every row, that a retried write dedupes on the new
shard, and that a split interrupted mid-copy publishes nothing and resumes.
Finally, it wipes the new shard's storage and rebuilds it from its own log.

This step also found that 4a-1's shard manifests could not be read back:
the manifest check wanted a workspace id, not a shard name. Recovery of a
shard other than the control shard would have failed. The check now takes
any shard name.

Not yet: the copy is proportional to the shard's rows and holds writes for
its length. A split taken from the tape instead, with writes held only for
the tail, is the online split of phase 3.

**Phase 1, step 4c-1: personal fields, erasure and auth profiles across
shards (2026-11-29).** Most apps have auth, and `$users` has personal
fields, so these two decide whether a real app can split at all.

- **Personal fields** move as the ciphertext they are stored as. A subject's
  key is the workspace's (`keys/<workspace>/…` in R2, sealed with the
  workspace id in the AAD), so the new shard opens it. The split clears its
  own rows from `_personal_changes`, since they are already logged as stored.
- **Erasure** deletes the subject's key once, which makes the ciphertext on
  every shard unreadable. But each shard also holds keys and plaintext in
  memory. So `DELETE /subjects/:id` and `eraseAuthSubject` erase on the
  control shard and then call `eraseSubjectOnShard` on every shard in the
  directory, read from R2 at that moment. If any shard fails, the whole
  erasure fails, so its caller (the auth server's durable erasure job, or
  the owner) asks again. A test that leaves out the fan-out fails: the new
  shard still shows the erased name from memory.
- **Auth profiles** are the first replicated model (`REPLICATED_MODELS`).
  Every shard keeps all of them:
  - A split copies the table whole and the source keeps its own.
  - `syncAuthUsers` on the control shard writes to every shard.
  - A relation to `$users` counts as placed together, so a post on any shard
    includes its author from its own copy.
  - A read of `$users` goes to the control shard alone.
  - A query that reads `$users` beside another model at the top level is
    refused (`replicated_across_shards`), since a merge would count every
    profile once per shard.
- **Files** stay on the control shard with their index, which every file
  route reaches, so a split no longer refuses a workspace for having files.
  It still refuses files whose rules attach them to rows, because those
  rules read the row on the control shard.

Still refused, for 4c-2: vector search, webhooks and extensions, the audit
log, and relations between models that are not placed together.

**Phase 1, step 4c-2: a moved row is not a change (2026-11-29).** The audit
log, webhooks and extensions no longer refuse a split.

- **Sequence floor.** The new shard starts its sequence above the source's
  high-water mark, as an import does. A moved row's `updatedSeq` therefore
  only goes up, and audit entries, which keep the sequence they were written
  at, cannot collide with a later write on the new shard.
- **Audit.** The split's own writes fire the audit triggers, so each batch
  removes the entries at its own sequence, and logs `state:audit-clear` so
  recovery, which replays with capture on, does the same. A moved row's
  history is copied as logged `state:audit` ops and deleted from the source
  with the row (`state:delete` with `moved`). `/history` asks every shard.
- **Webhooks and extensions.** Captured changes at the split's sequence are
  dropped before they become outbox events. Events already in the source's
  outbox are delivered from there, so around a split the events for one row
  can arrive from two shards, in no promised order between them.
- **The log.** Split ops carry `moved`, and `/log` skips them.
- **Per-shard routes.** `/export`, `/import`, `/log`, `/metrics`, `/search`
  and the `/webhooks` routes answer for the shard they reach. Since 4b they
  silently answered for the control shard of a split workspace, so a backup
  would have missed every moved row. They now need `?shard=`
  (`shard_required`). `/move` is refused with several shards
  (`move_across_shards`). Both wait for step 5.
- **Stale isolates.** The Worker now decides the route again after a shard
  answers `moved`, instead of only resending to the control shard, so these
  refusals hold in an isolate that had not heard of the split. `?shard=`
  reads the stored directory before answering `unknown_shard`; before, a
  client's shard socket could be refused by such an isolate.

Still refused: vector search (4c-3), files whose rules attach them to rows,
and relations between models not placed together. Still open for step 5:
erasing a whole workspace reaches only the control shard's SQLite, though it
deletes every shard's objects in R2.

**Phase 1, step 5a: erasing a workspace reaches every shard (2026-11-29).**
`DELETE /engine/workspaces/<id>` reaches the control shard, which now asks
every other shard in the stored directory to erase itself (`eraseShard`)
before it deletes anything of its own. A shard wipes its SQLite to a
tombstone and deletes its own log and snapshots under `ws/<id>/s/<n>/`. The
control shard then deletes the rest: its log, the directory, personal keys,
files and the vector index. The order matters: the directory names the
shards, so it goes last, and a shard that fails stops the erase before the
control shard has deleted anything. The intent is durable on each shard, so
asking again, or the alarm, finishes it. Before this, the other shards kept
their rows in SQLite and would have shipped new log segments after the
erase. Left for step 5: moving a workspace with several shards, and one
call for `/export` across shards.

**Phase 1, step 4c-3: vector search across shards (2026-11-29).** Vector
search no longer refuses a split.

- **The index is the workspace's.** A vector's id is derived from the
  workspace, model, field and row id, not from a shard, so a moved row's
  vector is already where it should be. The split copies each moved row's
  `_vector_state` (the digest the provider accepted) to the new shard, which
  can then match the index's candidates to its rows at once, and whose
  materialise step drops the upsert its capture trigger queued, because the
  digest is unchanged. A change still waiting in the source's queue is sent
  by the new shard instead, since its digest differs.
- **The source must not delete.** Deleting the moved rows fires the capture
  trigger, which queues a delete of each vector. The split removes those
  queue rows, and the rows' state, in the same transaction. A test with that
  step taken out loses 9 of 16 vectors.
- **Search.** The Worker reads the `/search` body and sends it to every
  shard. Each asks the index the same question and answers with the
  candidates whose rows it holds; a row is on one shard, so the union is
  the single-shard answer, ordered by score and cut to the limit once.
  Costs: one embedding call and one index query per shard, where a split
  workspace should pay one. And with keyword recall but no reranker, the
  score is a rank fused inside each shard, so the merged order is
  approximate. Both are for the relay/global-index work to fix, by ranking
  in one place.
- **Erasure.** The purge's inventory is read from SQLite, so the control
  shard now asks every shard for its vector ids (`vectorInventory`), each
  answering inside its own serialised vector step after the fence stands.
  A shard that finds the fence at boot waits for that before wiping itself.
  A test with the fan-out taken out leaves 8 vectors in the index.
- The `/vector` operator routes stay per shard (`shard_required`).

With this, a split refuses only files whose rules attach them to rows and
relations between models that are not placed together.

**Phase 1, step 5b: one export, and the split command (2026-11-29).**
`/export` of a split workspace is joined in the Worker
(`src/shards/export-merge.ts`) into the format a single shard streams: the
control shard's header with the highest sequence of any shard, every row
once (a replicated model from the control shard only), the files, and one
end line whose `consistent` is true only when every shard's was. So export,
backup, restore and import need no change, and a backup of a split
workspace restores into an unsplit one. Shards are not read at one instant;
until transactions span shards (phase 2), no write does either, so there is
no state between two shards to tear. Phase 2 has to give the export a
common cut. `tapedb shards` shows the directory and `tapedb shards split`
runs a split, asking again while the shard answers 503.

Left in phase 1: moving a split workspace between jurisdictions, `loadMore`
and optimistic writes for live queries across shards, and the two things a
split still refuses (files attached to rows, relations between models not
placed together).

**Phase 2, step 1: transactions across shards (2026-11-29).** A transaction
whose ops land on several shards now commits on all of them or none
(`src/shards/two-phase.ts`, and the `tx*` methods of the room). The Worker
splits the ops by shard and drives the commit; it keeps no state.

1. **Prepare**, one shard after another in name order, every participant
   but the last. A shard runs its part in a SQLite transaction and rolls it
   back, which checks every rule and constraint it will meet; stores the
   part; and holds its other writes.
2. **Decide**, on the last participant: it applies its part and records
   `committed` in the same SQLite transaction. That commit is the decision.
3. **Commit** on the prepared shards: each applies the part it stored.

This differs from the design above in three ways, each chosen because it is
simpler to get right, and each can be tightened later without changing what
a client sees:

- **No coordinator object.** The last participant's own commit is the
  decision, so there is no moment when the outcome is known but not stored,
  and one fewer object and round trip. A prepared shard that hears nothing
  for 3 s asks that shard. If it has no outcome for the attempt, it records
  the attempt as aborted before answering, so a decision arriving late is
  refused. A retry is a new attempt and can still commit.
- **A shard holds all its writes while prepared, not rows.** Row locks do
  not cover what a part depends on outside its own rows: a unique value,
  a parent row, a rule that reads another row. Holding the shard's writes
  means the part applies exactly as it was checked. The hold lasts two
  calls between objects. Writes that arrive meanwhile wait (up to 8 s, then
  503), they are not refused. Shards are taken in one order by every
  transaction, so two transactions cannot wait on each other; a test runs
  24 transactions over overlapping shards with single-shard writes between
  them, and all commit.
- **Reads take no locks.** Transactions here are lists of writes; there is
  no read inside one to lock. A query across shards can see one shard's
  part a few milliseconds before another's.

Two bugs the concurrency test found before this merged: two transactions
woken together could both take a shard, and the second overwrote the
first's stored part, which then never applied (rows missing on one shard
with a 200 answer); and an ordinary write could slip between a part's check
and its storing. Taking the shard is now one step with the check that it
is free, and ordinary writes are counted while they run.

Verified on workerd, not only on fakes: `scripts/e2e.mjs` has a shards
drill that starts a second project, splits a workspace twice with
`tapedb shards split`, reads across three shards, commits a transaction
across them, has one refused, and exports the workspace. It is the first
time calls between shard objects, R2's conditional writes and nested SQLite
transactions ran on the real runtime, and they passed.

Not yet:
- The prepared part and the outcomes are in the shard's SQLite, not in its
  log. A shard that loses its storage between prepare and commit and
  recovers from R2 does not know it was prepared. The other shards' parts
  stand, and that shard's part is lost: the same window a single-shard
  write has before its log reaches R2, but here it tears a transaction.
  Step 2 puts `prepare` on the tape.
- Live queries do not apply a transaction's diffs from several shards
  together.
- A retry that is routed by a different directory than the first attempt
  (a split in between) sends different parts under the same `clientTxId`,
  and a shard that already holds a receipt for it answers `conflict`.
- `commit_failed`: a prepared part that cannot be applied after the
  decision. Nothing known causes it; the shard logs it and unlocks rather
  than stay held.

**Phase 2, step 2: the transaction's steps on the tape (2026-11-29).** A
prepared part, an abort of it, and an attempt a deciding shard declared
aborted are now log entries (`state:tx-prepare`, `state:tx-abort`,
`state:tx-aborted`), written in the same SQLite transaction as the state
they record, and shipped to R2 with the rest of the log. "Committed" needs
no entry of its own: every part carries the transaction's id as its
`clientTxId`, so a shard's receipt for that id is its record that the
transaction committed, and the deciding shard answers from receipts as well
as from its outcomes table. Recovery replays the steps, including from
entries a snapshot already covers, because these tables are not in
snapshots; an entry that commits a held part clears it. Two tests wipe a
shard and rebuild it from R2: a prepared shard holds its part again, asks
the deciding shard and commits; a deciding shard still answers `committed`
for what it committed and still refuses a late decision for an attempt it
declared aborted.

What remains of the window: an entry reaches R2 when the shard's log is next
flushed, seconds after it is written, exactly as for every other write. A
shard that loses its storage inside that window loses its last entries, a
prepared part among them. Closing it means flushing before voting, which
costs every such transaction an R2 write; not done.

Not on the tape: workspaces with personal fields. The held part is the
client's ops, which carry personal values in the clear, and the tape never
holds those. Their steps stay in the shard's SQLite, which is durable short
of losing the object's storage.

**Phase 3, step 1: a split that does not hold writes while it copies
(2026-11-29).** Until now a split answered every write to the shard 503 for
as long as the copy took. Now:

1. **Copying.** The shard serves reads and writes. Starting the split
   installs triggers on every model's table, in the same SQLite transaction
   as the split's record, which note each row inserted, updated or deleted
   (`_tapedb_split_dirty`: table, id, partition key, deleted). The key is
   stored because a deleted row no longer has one to read. The whole moving
   range is copied, then the noted rows are sent again as they are now
   (and deletes as deletes) until at most 200 notes remain.
2. **Fencing.** New writes are refused with 503, writes in progress and
   a prepared transaction across shards are waited for (5 s, else the split
   steps back to copying and is asked again), the last notes go across with
   the receipts written since the split began, and the directory is stored.
3. **Published**, as before: every shard reloads the directory, sockets
   close as moved, the moved rows are deleted, the triggers are dropped.

Notes are taken and removed in one step, so a row written again afterwards
is noted again. If the send that follows fails, those notes are gone, so the
record carries `passed`: false from the moment notes are taken until they
arrive, and a split resumed with it false copies the whole range again.

A split now resumes by itself: the record keeps the placements, and the
shard's alarm goes on with a split it finds unfinished, at boot too. Before,
a split cut off after it began holding writes held them until someone asked
again.

This is not the design above (a child that loads the parent's snapshot and
replays its log, filtered by range). Copying rows and re-sending the noted
ones reaches the same end, writes held only for the tail, with the copy
machinery that already carried audit history, vector state, receipts and
personal fields. What it does not give is a child built without loading the
parent: the copy reads every row of the parent's tables.

The time writes are held is not yet bounded by 100 ms. It covers the last
notes (at most 200 rows plus what lands while writes in progress finish),
one R2 write, one call to every shard, and deleting the moved rows, which
grows with the rows moved and during which reads wait too. On workerd, the
e2e drill's second split, of about 150 rows under a stream of writes, held
them for 15 ms. A large shard will hold longer for the delete; taking that
out of the fence means the source must hide moved rows from reads before
they are gone, which is the next step.

Tests: rows inserted, updated and deleted in both halves during the copy
end up as they should, with their receipts; a stream of inserts, updates
and deletes runs through two splits and the shards together hold exactly
the expected rows, each once; both fail with the re-send taken out. The
workerd drill does the same against real objects.

**Phase 3, step 2: shards split by themselves (2026-11-29).**
`defineTapeDB({ shards: { auto: true } })`. After each alarm, which every
write schedules, a shard checks its SQLite size and its committed writes a
second over the last half minute; past either threshold (4 GB, 400 a
second; both configurable, as is the cap of 64 shards) it splits itself at
the median hash of a sample of its rows' partition keys, so each side gets
about half the rows and a key with many rows pulls the point towards
itself. A shard whose rows share one key is left alone, and says so in the
log: more shards would not spread one key. A shard that considered a split
waits 30 s before considering another. The deployment's config now carries
each model's placement and why the schema could not be split, so a shard
needs nothing from the Worker to start or resume a split.

It is opt-in, which is less than "dynamic by default", for one reason:
named SQL and cursor paging are refused across shards, so a split nobody
asked for could break a working app. `defineTapeDB` refuses `auto` with
named SQL queries or with relations between models not placed together.
Making it the default needs paging and SQL across shards first.

The write rate is measured in the object's memory, so it starts again from
zero when the object is evicted; a shard under sustained load is not
evicted. The CPU-time and open-connection thresholds of the design above
are not measured.

Tests: a workspace that grows past a small size threshold becomes four
shards with no one asking, each holding a fair share, every row where the
directory says, and stops at the cap; a write-rate threshold splits a busy
shard with many keys and leaves one with a single key alone.

**Reads that were refused across shards (2026-11-29).**

- **Paging.** A cursor is not a position in one shard's order: it is the
  values the last row was ordered by (a keyset cursor), and "rows after
  these values" means the same on every shard. So the Worker sends `after`
  to every shard unchanged, merges their pages, and answers with the cursor
  of the last row it kept. To have that cursor, and to merge without
  depending on which fields a `select` returned, it asks each shard for
  every row's own cursor (`$.rowCursors`, an option of the query engine) and
  orders by the values inside them. `loadMore()` on a live query asks every
  shard client for its next page and shows the first `pages × limit` rows of
  what they hold together; a live merge orders by the rows' fields, because
  the client changes its cached rows as diffs arrive and their cursors
  would go stale. As on one shard, an order with ties needs `id` in it for
  a page boundary to be exact.
- **Named SQL.** Arbitrary SQL cannot be merged by reading it, so the schema
  says how each query runs: `shards: { key }` on the shard owning a
  parameter's value, or `shards: { merge: { orderBy, limit } }` on every
  shard with the rows put together. Neither means refused, as before. A
  whole-workspace aggregate in SQL is the case this does not cover; model
  aggregates do, since the Worker combines those.

`shards.auto` stays opt-in. What an app can still meet after a split it did
not ask for: a top-level query of `$users` beside another model, the
operator routes that need `?shard=`, and optimistic writes not showing in
live queries that read other shards.

**Phase 3, step 3: the delete is out of the fence (2026-11-29).** The last
step of a split used to delete the moved rows while the shard answered
everything 503, which grew with the rows moved. Now:

- While it copies, the split keeps the ids of the rows it sent
  (`_tapedb_split_moving`), kept exact by the same notes that re-send
  changed rows.
- Storing the directory and recording the split as published is one SQLite
  transaction that also renames that table to `_tapedb_split_hidden`. Every
  top-level read compiles with `id NOT IN (hidden ids of this table)`, so
  from that commit the old shard's reads, counts, aggregates, bulk writes,
  exports, subscriptions and search hydration leave the moved rows out. A
  rename costs the same for ten rows or ten million.
- The shard tells the others, closes its sockets, and serves again
  (`dropping`). It deletes hidden rows 500 at a time, children's tables
  first, each batch entering as a write and yielding to requests after.

The hidden table is an engine table (migration `tapedb_0011`), empty except
during that deletion, and the condition is on every top-level read of every
workspace. That was chosen over a flag the room would have to thread to
each of the seven places a query is compiled: a missed place would show a
row twice. Rows reached through a relation are not filtered again; they
share their parent's partition key and so its side of the split.

Considered and not done: a stored, indexed hash of each row's partition key
on every model table, which would also let the copy read only its range
instead of every row. It needs a column on user tables, a migration and a
backfill for every deployed schema.

What the fence now holds writes for: writes in progress finishing, at most
200 noted rows and the receipts noted since the last drain, one R2 write.
Receipts written during the copy are noted by a trigger on `_tx_receipts`;
searching for them by sequence at the fence would have read every receipt,
as that table has no index on it.

Known gaps while a shard is dropping:
- Named SQL reads the tables as they are, so `/sql` on that shard answers
  503 until the deletion is done.
- A unique value held by a hidden row still refuses a new row with the same
  value on that shard until the hidden row is deleted.
- `/history` shows a moved row's entries from both shards until then.
- A shard that loses its storage while dropping and recovers from R2 comes
  back with the rows not yet deleted and without the split's record or the
  hidden list, which are not on the tape. It then holds rows it does not
  own. Nothing detects that yet.

Test: 2,400 rows, half moved; while the split runs, a reader checks on every
answer that the workspace's count and its distinct ids are exact, and
writes a row whenever it sees the shard dropping. With the condition taken
out of the compiler, the same test counts 3,132.

**Phase 3, step 4: a split and a shard that loses its storage (2026-11-29).**
The split's record, its triggers and the hidden list are in the shard's
SQLite and not on the tape. Rather than put them there, each loss is made
safe by something that needs no record:

- **The old shard, restored to before it finished deleting.** Any shard
  restored from R2 in a workspace with several shards now scans its model
  tables for rows whose partition key the stored directory gives to another
  shard, lists them as hidden, and deletes them (`scrubbing`, then
  `dropping`). It answers 503 until the scan is done. This does not depend
  on which split left the rows, or on there having been one.
- **The new shard, after it was published.** Its copy of the moved rows
  must be in R2 before the old shard gives them up, or losing the new
  object would lose them. The old shard asks the new one to ship its log
  (`flushShardLog`) once before it holds writes, for the bulk, and once
  inside the fence, for the tail; if the second fails, nothing is published.
  This puts one R2 write of the new shard inside the fence.
- **The new shard, lost during the copy.** Each full copy has a session id,
  kept in the new shard's SQLite and not in its log, and sent with every
  batch. A new shard restored from R2 has no session, refuses the batch,
  and the copy starts again.
- **Rows left in a new shard by a copy that was abandoned.** A full copy's
  first batch empties the new shard's model tables (`state:truncate` in its
  log), and its vector queue and state, so a row deleted on the old shard
  since cannot come back, and no queued delete for those rows reaches the
  index.

Not covered: writes the old shard took after its log last reached R2 are
lost with its storage, as for any shard; and for moved rows the new shard
then has a newer copy than the restored old shard ever shipped, which is
correct, while for rows that stayed the loss is the ordinary one.

Tests wipe each shard at the bad moment: the old shard comes back with all
60 rows, answers 503, and after its alarm holds only its own; a new shard
lost after two batches is filled again with exactly its rows; a row
deleted after an abandoned copy does not reappear.

**Phase 4, step 0: counting in the transaction (2026-11-29).** Escrow
quantities need something the engine did not have at all: a decrement that
is decided by the value in the row when the transaction runs. Every write
so far set a value the client had computed, so two buyers who read "1 left"
could both write "0". The new op `adjust` (`update({ data: { left: {
decrement: 1, min: 0 } } })`) adds to a number field inside the transaction
and refuses the transaction with `bound_exceeded` when the result would
pass `min` or `max`. It is applied as a patch of the value it comes to, so
row rules, the log, replay, webhooks, audit and live queries treat it as
the update it is; the log keeps the `adjust` itself, and a replay computes
from the same state. Across shards it is one more op of a transaction: on
the row's shard, and all-or-nothing with the other shards' parts.

Tests: 20 seats and 50 concurrent buyers give exactly 20 sales and 30
refusals; a refused transaction leaves its other ops unapplied; a retry
counts once; a rule sees the new value; the count survives a rebuild from
R2; a bundle across two shards is not charged when one of them is sold out.
The workerd drill sells 30 of 30 to 80 concurrent buyers through the client.

This is one row on one shard, so it has one shard's write rate. `t.stock()`,
which spreads one quantity over pools on several shards so that a decrement
needs only the local pool, is built on this op and is the next step.

**Phase 4, step 1: `t.stock()`, a quantity kept as pools (2026-11-29).** A
stock field is a whole number that stops at zero and changes only by
`adjust`. On one shard it is the row's column. On several, each shard holds
a part: the row's column on the shard that has the row, and a row of the
engine's own model `$stock` (id `<model>:<row>:<field>`) on the others. The
Worker does not send a stock change to the row's shard: it sends it with
the rest of the transaction, or to the shard the `clientTxId` hashes to
when it is alone, so a purchase is one write on one shard.

A shard with too little throws inside the transaction, which rolls back;
the room then asks the other shards, outside the write, and runs the
transaction again (at most three rounds). A giver takes
`min(held, max(asked, held / 2))` out of its part and records it as a row
in flight in the same transaction. The asking shard adds it to its pool
under a receipt named for the transfer, so a second delivery adds nothing,
and tells the giver, which deletes the row in flight. If that message never
arrives the giver's alarm delivers the transfer itself. An amount is
therefore always in exactly one place: a pool, a column, or a row in
flight. One sweep runs per quantity per shard; writes that arrive meanwhile
wait for it. A sweep that got nothing is remembered for 500 ms, so a
sold-out quantity is not asked for on every shard by every late buyer; an
increment on a shard that held none tells the others to forget it. In a
transaction across shards the shard that is short borrows before it votes.

`$stock` is a local model: a split neither copies nor deletes its rows, and
the check after a rebuild from R2 leaves them alone. A row a split has
handed over is no longer this shard's part, so the column moves with the
row and the old shard goes on with its pool. The log keeps the `adjust`,
and a replay lands it on the row or the pool as the first run did; either
one already holding the line's sequence means it is applied.

`POST /stock` adds up every shard's part, and answers only when the shard
that holds the row says the caller may read it.

Tests, on real rooms behind the Worker: 100 seats and 300 concurrent buyers
on four shards give no more than 100 orders, every seat is either sold or
still held, and the rest sell afterwards to exactly 100; a shard with none
borrows half and sells the next one alone; an increment opens a pool only
when the row exists somewhere; a transfer the asking shard never took is
delivered once by the giver's alarm; shards rebuilt from a snapshot and a
replayed log hold what they held; a two-shard transaction borrows before
voting and a refused one leaves everything in place. The workerd drill
sells 200 of 200 seats to 500 concurrent buyers on three shards through the
client.

Exports (2026-11-29, later). The Worker reads every shard's pools and
transfers in flight before the rows, counts a transfer where it is (on the
giver until the receiver's receipt for it exists), and adds the sum to the
row as the merged export passes it; `$stock` rows and the model are left
out of the export. An import therefore needs nothing new: the quantity is
in the row. Deleting a row with a stock field (the `delete` op) removes its
pools on every shard. Tests: an export of four shards with pools and an
amount in flight carries 36 and 7, imports into one shard as 36 and 7; a
deleted row's pools are gone and the same id starts over from its create.

Not done: pools of rows removed by `deleteMany` or a cascade; an export
exact while sales run (it reads pools, then rows); the read of a quantity
as a live query; a workspace with personal fields is covered by the same code path
but has no test of its own. The on-sale drill of phase 5 (100,000 seats,
250,000 buyers) is what will measure the rate this gives.

**Phase 4, step 2: bucketed keys (2026-11-30).** `partitionBy(field, {
buckets: n })` places a row by `<key>\u001f<hash(id) mod n>` instead of the
key, so one key's rows sit on as many shards as it has buckets and the
directory has. The client is unchanged: it still sends the key, and the
Worker adds the bucket from the row's id (`routingKey`), so an update or a
delete finds the row the insert placed. A read that pins the key asks the
shards of all n bucket keys (`bucketKeys`) and merges them like any read
across shards; a bulk write pinned to the key reaches the same shards as one
transaction across them. Splits hash rows the same way (`rowHash`), so the
copy, the dirty capture, the scrub after recovery and the balanced split
point all see one hot key as n keys, and a split can divide it. A split
record keeps `{ column, buckets }` for a bucketed model; records from before
keep plain columns.

Buckets need a plain field: a `belongsTo` key exists so the row sits with
its parent, which buckets would undo. Tests: 120 messages in one room land
on all four shards and read back as the newest 25 in order and a count of
120; an update, a delete and a bulk write find their rows; a split of one
shard divides one bucketed room between two shards with every row read back
in order. The workerd drill writes 90 posts to one feed with 8 buckets on
three shards and reads the newest ten back both once and live.

Building the live check found a client bug: Node keeps a WebSocket in
CLOSING for about ten seconds after the server's close frame (a split's
4421) and silently drops frames sent into it, so a client whose socket a
split closed sent its subscriptions nowhere until the close event arrived.
The client now treats a closing socket as gone when it next sends, and
opens a new one, which resubscribes.

**Phase 4, step 3: relays (2026-11-30).** A shard that holds
`live.relayAt` sockets (default 2,000) answers a new socket's upgrade with
307 and `x-tapedb-relay-to: <shard>#relay<n>`, n random below
`live.relays` (default 16); the Worker sends the upgrade there, which it can
because an upgrade has no body. A relay is a `WorkspaceRoom` under that
name, which boots as a relay (like the claim limiter) and keeps no storage.
It accepts viewers for hibernation, with their claim and subscriptions in
the attachment, and opens one socket to the shard per role (and per subject
when a queried model's read rule depends on it, the shard's own grouping),
with `x-tapedb-relay` so the shard never relays it again. On that socket it
holds one subscription per distinct query, keeps the current answer
(applying diffs as the client does), and sends each frame on to every
viewer of the query with the viewer's own id and sequence. A late viewer
gets the kept answer at once. A viewer's other messages (presence, topics,
parts) go over a socket of its own to the shard, opened on first use, with
its claim and `x-tapedb-relay-client` so the shard gives it the client id
the relay gave the viewer.

When the shard closes the relay's socket the relay closes every viewer on
it with the same code (4421 after a split), so clients reconnect through
the Worker and are routed again. A relay woken from hibernation joins its
viewers' subscriptions again on the first message.

Tests, on a real shard and real relays: 32 viewers on two relays mean two
subscriptions at the shard, every viewer gets the first answer, the same
diff with its own id and sequence, and a late viewer the current answer;
the last viewer leaving removes the shard's subscription; viewers whose
rule depends on who they are get their own answers; topics go over the
viewer's own socket under its client id; an expired claim is closed by the
relay; a split's 4421 reaches every viewer; a relay woken from hibernation
resubscribes. The workerd drill runs 12 clients on one workspace with
`relayAt: 3`: 10 sockets go to relays over real Durable Object sockets, and
every client sees every write.

**Phase 5: unique values across shards (2026-11-30).** The design above
says index shards partitioned by the value; what was built is an index
table, `_tapedb_unique` (engine migration `tapedb_0012_unique_index`), whose
rows are placed by their id like any row, the id being a 128-bit hash of
model, field and value. It needs no schema model, so an app with unique
fields needs no new migration, and the split code moves it with the rest
(it is last in the table order, captured while a split copies, and on the
tape as state rows).

Triggers on each unique column, not the partition column, note every value
a row takes or lets go of in `_tapedb_unique_pending` during the write's own
SQLite transaction, which covers bulk writes and cascades. After each step
of the write the shard settles the notes: values whose index row it owns it
claims (refusing one another row holds with `unique_violation`) or frees in
the same transaction; values another shard owns it collects. At the end the
collected list must equal what the envelope's `index` says other shards
handle for this shard; otherwise the write is refused with
`index_elsewhere` and the list. The Worker then runs it as a transaction
across shards: the original ops, plus a `unique` op (claim or free) for each
listed value, routed to the shard that owns the value, and the list as
`index`. Each shard checks again during prepare, so a row that changed in
between asks for a new list, and the Worker tries up to five rounds before
answering `conflict`. `unique` ops and `index` are refused from clients, at
the Worker and at the room's HTTP route; they arrive only by RPC as parts
of a transaction the Worker built.

A shard has to know its directory to know which values it owns, so a shard
of a workspace with several now records the directory's epoch and reads the
directory when it wakes, before it serves a write. The index is filled from
existing rows on first boot (per field, flagged in `_engine_meta`), after an
import, and after a restore from R2 (a snapshot from before the index lacks
it; what another shard owns, the scrub hides).

Tests: on one shard every insert, change and delete keeps the index; rows
from before the index are added on wake; across four shards a value is
taken once whatever the shards of the rows, freed by a change or a delete;
forty writers of five values on four shards leave five rows; a cascade frees
its rows' values on other shards; a client's `unique` op or `index` is
refused; a split moves index rows and every value is still taken after it.
With every shard made to think it owns every value, four of those fail.
The workerd drill has forty sign-ups with five emails across three shards
keep five.

Global secondary indexes followed the same day: see below.

**Phase 5: global secondary indexes (2026-11-30).** `index({ global: true })`
reuses the unique machinery. Entries live in `_tapedb_gindex` (engine
migration `tapedb_0013_global_index`, which also gives
`_tapedb_unique_pending` a `kind` and a `row_key`), one per row, with the
row's id and partition key. An entry's id hashes model, field, value and row,
but it is placed by `vkey`, a hash of model, field and value only, so every
entry for one value is on one shard; the split code moves the table by
`vkey`. The same triggers note changes (`kind = 'index'`), the same settle
step writes entries it owns and collects the rest, and the Worker turns a
write that touches another shard's entries into a transaction across shards
with `unique` ops of kind `index` in the `$gindex` namespace. Nothing is
refused for a value two rows share.

A read across several shards whose `where` pins a global field to one
string or number first asks the value's shard (`globalIndexRows`, by RPC,
with the directory epoch) for the rows' keys, routes each key as a write
would, and asks only those shards. The owner answers nothing (and the read
asks every shard) when its epoch differs, when a split other than the drop
is running, or when more than 512 rows hold the value; hidden rows are left
out. No rows means the control shard alone answers, with an empty list.

Tests: on four shards a read of one value asks only the two shards holding
it, a value no row holds asks one, a read that pins nothing asks four;
changing a row's value moves its entry and deleting it removes it; forty
rows on one shard split and every value reads back whole. With narrowing
turned off two of those fail. The workerd drill reads sixty rows through a
global index across three shards, before and after a change.

**The on-sale drill, and holds (2026-11-30).** The drill needs holds that
expire, which a stock field did not have. A hold is an `adjust` of a stock
field with `hold: { id, seconds }`: the units leave the shard's part as any
decrement does and wait in a `$stock` row of their own (`hold`, `until`).
`hold: { id, action: "confirm" | "release" }` with `by: 0` deletes that row,
and a release puts its units back in the shard's part. The room's alarm
releases holds whose `until` has passed, as the engine's own writes, and
sets itself for the next one. `until` is stamped into the envelope from
`seconds` before the write runs and is logged with it, so a replay ends a
hold when the first run did; the ops hash leaves it out, so a retry under
the same `clientTxId` is the same write.

A hold must be found where it was taken, so the Worker sends a change with
a hold to the shard of the hold's id, not with the rest of its transaction,
and `$stock` is placed by its `hold` column for splits: a hold moves with
its id, and pools, whose `hold` is null, stay where they are. (That also
mends the scrub after a rebuild from R2, which had hashed pool rows by their
id and could hide them.) A shard that decides a transaction across shards,
or prepares one, borrows when short as a single-shard write does; a shard
prepared for another transaction answers a borrow at once with nothing
rather than wait.

`scripts/onsale.mjs` is the drill; `bench/onsale/` has its schema and how to
run it on Cloudflare. On workerd on one machine it passed with 2,000 seats
and 3,000 buyers (hold p99 233 ms) and with 10,000 seats and 25,000 buyers
(every seat sold, none twice, p99 3 s on one process), with two splits under
load each time; `test:e2e` runs the smaller one. The full-size run on
Cloudflare, which is the gate, has not been done.

**Phase 4, step 4: published views (2026-11-30).** The ADR's
`.published({ every })` is an option of a named SQL query:
`sqlQuery({ role: "guest", published: { every: "1s" } })`. A named query
already has typed parameters, a role, and a way to run across shards, which
is what a view needs. `GET /views/<name>?<params>` is the one engine route
without a claim. The Worker keys the edge cache on host, workspace, view and
sorted parameters; on a miss it runs the query through the same path as
`POST /sql` with a guest claim it mints itself, caches the answer for
`every` (a refusal for at most 5 seconds, a failure not at all), and shares
one run among the misses in the isolate. The ETag hashes the rows alone, so
a run that finds the same rows answers 304. Because the route has no claim,
it first checks that the workspace's manifest is in R2, so it can never
create a Durable Object.

Tests: 200 concurrent viewers cost one run; a change is seen after the
interval from one more run; another parameter set is another run; a 304
holds across a run with the same rows; no workspace is created for an
unknown id; a view over a member-only model refuses and leaks nothing; a
view on two shards merges as its query says. The workerd drill reads a
published view without a claim, sends 50 viewers with `If-None-Match`, and
sees at least 40 answered from the Cache API.

Not done: a streaming view (server-sent events); a view of a live query
document rather than SQL; purging the cache on write instead of waiting out
the interval.

Not done: relays of relays (one level reaches relays × the sockets a relay
can hold); moving viewers onto relays when a shard is already past the
mark (only new sockets go); a relay per region near the viewers.

Not done: changing `buckets` on a model with rows (the rows would
be found under the old placement only); a named SQL query routed by key does
not know about buckets.

**Phase 2's check: a randomized history checker (2026-11-30).**
`test/shards-history.test.ts` runs concurrent transfers (two balance
adjustments with a floor, and a record of the transfer, in one transaction)
and seat sales (tickets and a `t.stock()` decrement) over four shards. Every
call between objects (prepare, decide, commit, abort, outcome, and the stock
give, accept and settle) may be delayed, cut off before it runs, or have its
answer lost after it ran; clients retry with the same id; between rounds a
shard ships its log, loses its storage and is rebuilt from R2. With the
faults gone and every shard settled, it checks that the money is all there,
no balance is below zero and each one is what the recorded transfers make
it; that tickets sold plus seats left is the capacity in every section and
no sale applied in part; that every transaction answered 200 is recorded
and none refused for good is; and that no prepared part or stock transfer is
left. Seeds are reproducible in their choices (`HISTORY_SEED`,
`HISTORY_SEEDS`, `HISTORY_FROM`, `HISTORY_FAULT_RATE`); the order calls land
in is the runtime's.

It found one bug in its first sixty seeds: a deciding shard that returned
without deciding (its wait for a turn ran out, the attempt was already
aborted, or borrowing stock threw) stayed in its in-memory `deciding` set,
so a prepared shard asking for the outcome heard "pending" for good and the
shard it held refused every write. Every way out of a decision now ends it,
counted per attempt. Breaking the outcome a decider reports, or making a
stock transfer accept twice, fails the checker within six seeds. After the
fix: 350 seeds, 150 of them at 2.5 times the fault rate, pass. One early run
showed a sum 44 above the total once, before the fix; it has not come back
and its cause was not found, which the checker stays in the suite to catch.

**The on-sale drill on real Cloudflare, first run (2026-11-30): failed.**
250,000 buyers over ten minutes against one new workspace: 143,982 buyers
got a 500 (`Durable Object is overloaded. Requests queued for too long.`:
2,000 buyers at once on the one shard a workspace starts as), the first
split took five minutes under that load and held writes 2.9 s, hold p99 was
11.8 s, and sections sold up to 228 of 200 seats. The checker had not split
shards while holds were open, and the drill was the first test that did.
Three bugs, each with a test that fails without its fix:

- Hidden copies of moved holds were released by the old shard's alarm, so
  seats came back twice (`stock.test.ts`).
- A write that reached a row a split had handed away changed the hidden
  copy, which was then deleted; a write or prepare that waited through a
  split ran against the old directory (`shards-history.test.ts`).
- A retried transaction whose rows a split had divided differently met a
  receipt hashed over another set of ops and was refused with `conflict`
  (`shards-history.test.ts`).

With splits and rebuilds in every seed, 200 + 122 + 200 seeds pass. A
Durable Object's overload now answers 503 with Retry-After, and the drill
can split before the doors open (`--presplit`). The gate is run again on
0.6.3.

**The gate on real Cloudflare, second run (2026-11-30, 0.6.3): passed.**
100,000 seats in 500 sections, 250,000 buyers over ten minutes, 2,000 at
once, the workspace split 8 times before the first buyer and 6 times under
load (15 shards). No seat sold twice (99,975 sold), every expired hold was
released, every paid order is paid, no buyer failed. Hold p99 4,699 ms
(p50 165 ms), published in `BENCHMARKS.md`. By the gate's terms TapeDB is
ready for large production.

Not met, and next: a split under load held writes 1.5 to 5 s, not the
100 ms this ADR aims for; hold latency rose from under 1 s to 12 s p99 in
the second half, as sections sold out and buyers retried across them. Also
still open: the 16-shard end-to-end run, a prepared part reaching R2 only
at the next flush, merging SQL aggregate totals across shards, and 2PC
steps on the tape for workspaces with personal fields.

**Holds with their rows (2026-12-02, 0.6.8).** A hold takes a key
(`hold: { id, for, key }`) and lives on that key's shard instead of the one
its id hashes to; a split moves it by the key, which its `hold` column
records. With orders partitioned by section and holds keyed by it, a hold
takes its section's seats on one shard. The on-sale drill with that schema
(`--keyed`) passed on Cloudflare with hold p50 58 ms and p99 782 ms, against
4.7 s for 0.6.3 with holds placed by their ids. Shards short of a quantity
ask the others one at a time again (0.6.4 asked all at once, which made late
sales slower on every version that did).

**A shorter fence (2026-12-02, 0.6.9).** The directory is stored before
writes are held; the new shard answers everything "retry shortly" until the
old shard releases it, after the last rows went across. The new shard's log
reaches R2 after writes resume, before the old shard deletes its copy. On
Cloudflare a split held writes for 65 to 244 ms (0.6.8: 0.6 to 1.3 s): the
last drain and the release call. The aim of 100 ms was met by two of six
splits; the rest is the drain, which shrinks with fewer writes noted
between the last catch-up and the fence.

**Met: under 100 ms (2026-12-02, 0.6.11).** The old shard catches up once
more right before the fence, down to 20 noted rows for at most 2 s, since
shipping the new shard's log and storing the directory take moments while
writes go on; and the batch carrying the last rows releases the new shard,
so the fence is one call. On Cloudflare every split held writes for 31 to
98 ms, 24 splits over four on-sale runs, with 9 and with 16 shards at the
start (0.6.10: 122 to 314 ms). The drill passed with 16 shards before the
doors open and 22 by the end, 0 failed buyers, and the end-to-end drill
checks a workspace at 16 shards.
