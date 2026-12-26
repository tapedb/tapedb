# Changelog

## 0.6.18 - 2026-12-26

Types only; nothing changes at run time.

- Fixed: an extension that does not type its models (`Record<string, any>`, as `@tapedb/cms` up to 0.4.0 does) erased the field types of the app's own models and of every other extension's. Named models now keep their types, and only the untyped extension's own are loose. `@tapedb/cms` 0.4.1 types its models.
- Fixed: an app model with a relation to an extension's model (`t.belongsTo("dish")` where the CMS adds `dish`) was refused by the compiler as "refers to a missing model", though it works. A relation to a model that neither has is still refused.

## 0.6.17 - 2026-12-26

Live queries can have rows after a restart without a network. Writes made offline were already kept; what had been read was not, so a till that restarted offline could sell but not show its menu.

- **Saved reads**: `createClient({ savedReads: { models: ["category", "dish"], maxAgeDays: 30 } })` keeps the latest server result of each live query on the device, when every model it reads is listed. After a restart the first `subscribe` shows it without waiting for a claim or the socket, marked `stale: true` with `savedAt`, until the server answers. Off unless set. An awaited read still goes to the network. See [Saved reads](API.md#saved-reads).
- With saved reads on, every write still queued from an earlier session is laid over the rows, in order. A flush used to stop at the first network failure and show only the first.
- `db.$clearSavedReads()` deletes them, for signing out. A claim refused for good deletes the workspace's too; a network failure does not.
- `LiveState`, `LivePage` and `AcrossLiveState` gain `stale?` and `savedAt?`.
- `@tapedb/react-native` keeps saved reads in the same AsyncStorage as the queue. Its documentation said it exports the React hooks; they come from `@tapedb/react`.
- Fixed: on a workspace with several shards, adding to a sold-out `t.stock()` quantity could be refused with `not_found` for up to 30 seconds, when the write went through a shard that had just found none left.

## 0.6.16 - 2026-12-19

The engine writes far less besides your own rows. A Durable Object bills every row and index entry written; counted in workerd by `bun scripts/cost.ts`, per transaction of one insert: 10 rows before, 6 now; 13 and 7 with `audit: true`. 5,000 inserts into an empty workspace, and the 60 days after them: 106,949 rows before, 40,074 now. Into one that holds 30,000 rows: 281,165 before, 80,518 now.

- A snapshot of a workspace of up to 8 MB (as JSON) is read in one pass and writes nothing. It used to copy every table into staging tables, each row of the workspace written again, every 1,000 transactions. A larger workspace is still copied, and now waits for half its size in transactions between snapshots (1,000 to 20,000), so recovering one can replay up to 20,000 transactions.
- Old receipt hashes are scrubbed a batch at a time: when the oldest reaches half the retention, those up to a day younger go with it (an eighth of the retention, if that is less). A burst of writes used to take a full snapshot every 30 seconds as it came of age, 15 days later and with nobody using the workspace.
- Fixed: a workspace that took more than one snapshot a day put off age-based pruning with each of them, so receipt hashes outlived the retention.
- Each transaction's log row is written once, not inserted empty and then filled in.
- Engine migration `tapedb_0014_fewer_writes` runs at each workspace's next boot. It drops the indexes on receipts and audit rows that only pruning used, and the log's unique key and AUTOINCREMENT. Every row is kept. An older engine runs on the migrated tables, so a rollback needs no data change.
- Fixed: with SQLite-only storage, a transaction over 256 KB left log parts behind that nothing deleted.
- `bun scripts/cost.ts`: what the engine's work costs, in rows written and read, alarms and R2 operations, from the real storage in a local workerd. No account, no network.
- Benchmarks and staging runs against Cloudflare are refused unless an approval covers their worst case (`bench/cloud-guard.mjs`, `bench/onsale/README.md`), and the on-sale drill erases its workspace. The load generator deploys without a cron or logs.

## 0.6.15

- Default new projects to SQLite-only storage with hosted observability disabled. Use `tapedb init --r2` for the R2-backed setup.

## 0.6.14 - 2026-12-06

- Disabled traces by default in newly generated TapeDB projects and the starter.
- Added a pre-deploy summary of configured Cloudflare services that can incur charges, including when deploy runs with `--yes`.

## 0.6.13 - 2026-12-04

- Fixed destination shards returning `shard_splitting` after restarting even though their split had completed.
- Kept the split recovery alarm scheduled while a shard publishes its new directory and finishes moving rows.

## 0.6.12 - 2026-12-03

What an on-sale needs beyond seats that sell once: holds that can be extended, an event when one runs out, and writes that check the rows first. On Cloudflare the on-sale drill ran as it did on 0.6.11 (three runs against two, alternated: 0 failed, every check passed, hold p99 244 to 439 ms against 341 to 405 ms).

- **Holds can be extended**: `{ seats: { extend: orderId, for: "5m", key? } }` gives a hold that has not ended a new end, `for` from now, up to a day. A hold whose time is up cannot be extended (`hold_not_found`), even before the engine has given its units back. The new end is in the log. The engine's expiry no longer releases a hold whose end moved after the alarm looked at it.
- **`hold.expired` events**: a webhook or an extension's `changes` that lists `"hold.expired"` gets one event per hold that ran out, with the hold's id, field, amount and key, recorded in the expiry's own transaction and delivered like every other event. For telling a live seat map the seats are free.
- **Checks: writes that read first.** A `check` op is a condition the transaction runs on, read against the rows before any of its writes while the shard takes no other write: a row exists and matches a `where` (`db.<model>.check({ where: { id, ... } })`), or the rows matching a `where` number between `min` and `max` (`check({ where, count })`). Unmet, the whole transaction is refused with `check_failed` (409). For rules an app used to keep in one object's memory: no single-seat gaps, a channel's limit, a seat still free for a best-available pick. Works across shards as part of the transaction; a count there needs its partition key.
- **`update` and `delete` check the rest of their `where`.** `where: { id, status: "held" }` writes only a row still held, and is refused with `check_failed` otherwise. Before, every field but the id and the partition key was ignored, and the write went ahead.
- Webhooks without `models` get the app's models only. They also got the engine's own `$stock` rows (pools and holds), which said nothing an app could use.

## 0.6.11 - 2026-12-02

Every split holds writes for under 100 ms at peak load on Cloudflare: 31 to 98 ms over 24 splits in four on-sale runs, against 122 to 314 ms for 0.6.10 in the same runs. The on-sale drill also passes with 16 shards before the doors open.

- A split holds writes for less at peak load. It catches up once more just before the fence (down to 20 noted rows, for at most 2 s), since shipping the new shard's log and storing the directory take moments while writes go on; and the new shard is released by the batch that carries the last rows, one call instead of two. On Cloudflare the last drain had taken up to 626 ms at the busiest moment of a sale.
- The end-to-end shards drill (`bun run test:e2e`) goes on to 16 shards, splitting the widest range each time, and checks ordered reads, transactions across shards, stock, unique indexes and an export at that size.

## 0.6.10 - 2026-12-02

What 0.6.9 was to be, with its bug fixed. Splits hold writes for 59 to 449 ms on Cloudflare (0.6.8: 516 to 1,092 ms in the same runs) and finish in seconds.

- Fixed: after a split, the old shard waited minutes under load before deleting the rows it gave away (220 to 240 s for a split on Cloudflare, against 3 to 13 s on 0.6.8). It waits for the new shard's log to reach R2, and the new shard, already serving, kept adding to it; the wait ended only at a quiet moment. It now waits only for the log up to when it asked. 0.6.9 has this bug and was not published to npm.

## 0.6.9 - 2026-12-02 (tagged, not published; see 0.6.10)

Splits hold writes for 65 to 244 ms on Cloudflare, down from 0.6 to 1.3 s on 0.6.8 (the on-sale drill with the keyed schema, 6 splits under load, 0 failed buyers).

- A split holds writes only for the last rows to go across. The new directory is stored in R2 before writes are held, while the new shard answers every request, transaction part and call for stock "retry shortly" until the old shard releases it at the fence; then the old shard hides what it gave away and serves again. On Cloudflare storing the directory took 0.2 to 0.6 s of the time writes were held. A split begun on an older version finishes the old way.
- A split holds writes for less: the new shard's log goes to R2 after writes resume, before the old shard deletes the rows it gave away, instead of while writes are held. On Cloudflare that step took 0.3 to 0.6 s of the 0.6 to 1.3 s writes were held. Until the log is in R2 the old shard keeps its hidden copy; if it cannot be shipped, the split goes on by itself later.

## 0.6.8 - 2026-12-02

Holds can be kept with their section (`hold.key`), and shards ask each other for stock one at a time again. On Cloudflare, the on-sale drill with the keyed schema had hold p99 782 ms (0.6.6: 11.7 s; 0.6.3: 4.7 s) and 0 to 1 failed buyers. 0.6.7 was tagged but never published to npm; its changes are in this release.

- Holds take a key: `{ decrement: 2, hold: { id, for: "5m", key: section } }`, ended with `{ confirm: id, key: section }`. The hold lives on the shard of that partition key instead of the one its id hashes to, and a split moves it by the key. With orders partitioned by their section and holds keyed by it, a hold takes its section's seats on one shard and never asks another. Measured on Cloudflare with the on-sale drill: holds without borrowing (`--colocate`) had p99 606 ms against 4.7 s, and 1.0 to 1.3 s late in the sale against 11 to 12 s; Cloudflare's traces showed slow holds were chains of 14 to 50 calls asking other shards for seats, each waiting in that shard's queue. A key on the hold with the order on another shard makes each hold a transaction across two shards, which was worse in the stock simulator (API.md, Holds).
- The on-sale drill: `--colocate` (order ids picked on their section's shard) and `--keyed` (the schema in `bench/onsale/tapedb.keyed.schema.ts`, orders partitioned by section, holds keyed by section; `ONSALE_KEYED=1 bash scripts/onsale-cloud.sh` deploys it as its own Worker).
- A shard short of a `t.stock()` quantity asks the other shards one at a time, in a random order, and stops once it has enough, as 0.6.3 did, instead of all at once (since 0.6.4). Asked all at once, every shard got a call on every sweep, and near a sell-out those calls queued behind buyers on shards that had nothing; late-sale hold latency on Cloudflare was worse on every version since. Measured with `bench/onsale/stock-sim.test.ts`: calls between shards per on-sale down 36% from 0.6.7 and 50% from 0.6.3, with no more buyers refused while seats were free.
- `bench/onsale/stock-sim.test.ts`: the on-sale's stock traffic on 8 shards in one process, counted: calls between shards, calls that found nothing, and buyers refused as sold out while seats were free. Runs in a checkout of any version, for comparing them before a change goes to Cloudflare.
- `scripts/onsale-cloud.sh` with `ONSALE_FROM_CHECKOUT=1` builds and deploys the code of the checkout it runs in, so a change is tried on Cloudflare before it is released.

## 0.6.7 - 2026-12-01 (tagged, not published; in 0.6.8)

From the 0.6.6 drill on Cloudflare, which passed with 0 failed and hold p99 11.7 s (29 s on 0.6.5), but sold 99,457 of 100,000 seats. Cloudflare's telemetry showed the load late in the sale: about 120 `stockGive` calls a second between shards, almost none of which found a seat, from shards asking all the others again each time their 5 s memory of "sold out" ran out.

- A shard remembers that a `t.stock()` quantity is gone everywhere for 30 s instead of 5 s. Every way units come back already tells the other shards, who forget it at once, so the 30 s only bounds a notice that was lost.
- Units given from one shard to another and delivered late, by the giver's alarm, now tell the other shards too. While they were in flight a shard could find the quantity gone everywhere and refuse buyers while the units were on their way.

## 0.6.6 - 2026-12-01

- Fixed: a transaction across shards could commit on some shards and not others when the client sent it again. A shard still holding an earlier attempt gave its part to the new attempt without asking whether the earlier one had committed; when the new attempt was then aborted, or the part asked the earlier attempt's decider about the new one, a committed part was thrown away (a balance debited without its credit, a transfer row missing). The shard now asks the earlier attempt's decider first: committed, it applies the part; aborted, it lets the new attempt take it; not yet known, it answers `transaction_pending`. Found by the history checker, which caught it about once in fifteen runs of ten seeds, depending on timing.

From the 0.6.5 drill on Cloudflare. Splits held writes for 0.5 to 2.3 s (was 1.5 to 5 s), but hold p99 rose to 29 s: from the first holds running out, every seat given back sent a call to every other shard, and the request that gave it back waited for all of them.

- Seats given back are told to the other shards without waiting, gathered for 50 ms into one call per shard. A seat given back on one shard is for sale on the others within about 50 ms, not before the request that gave it back answers.
- A shard told that seats came back asks the shard that has them first, alone, instead of every shard at once.

## 0.6.5 - 2026-12-01

From the 0.6.4 drill on Cloudflare, which passed but had 840 buyers refused with `shard_splitting`, splits holding writes up to 2 s, and hold p99 at 6.7 s:

- Fixed: a split whose last step failed (a Durable Object storage error while it stored its state) kept the shard holding writes until its alarm retried, so buyers were refused `shard_splitting` for seconds. The shard now takes writes again at once and the split goes on by itself shortly after.
- A split holds writes for less. Inside the fence, the shard receiving the rows now only puts its last log segment in R2; the manifest, which recovery treats as a lower bound because it lists every segment in R2 anyway, is updated by the next ordinary flush. That is one R2 call where there were three.
- `t.stock()` near a sell-out makes far fewer calls between shards. Every way seats come back (a hold released or run out, a transaction committed across shards, stock added) now tells the other shards, so a shard that found none anywhere remembers that for 5 s instead of 0.5 s and asks again only when told seats returned.
- `scripts/onsale-cloud.sh` tries the deploy three times, as Cloudflare's API answers 503 now and then.

## 0.6.4 - 2026-11-30

From the on-sale drill on Cloudflare, which passed on 0.6.3 with a split holding writes 1.5 to 5 s and hold p99 rising to 12 s as sections sold out:

- A split holds writes for less. The shard that split serves again as soon as it has the new directory, taking the one it just stored rather than reading it back from R2; the other shards learn it afterwards and in parallel, from the directory sent to them (a shard that has not yet reloads it when a request routed by the newer one arrives). Before, writes waited while each other shard read the directory from R2 in turn. `fenceMs` now counts from the first write held, including the wait for writes in progress, and the split's answer carries `phases` (`quiesceMs`, `drainMs`, `flushMs`, `storeMs`, `publishMs`).
- A `t.stock()` quantity running short asks the other shards at once instead of one after another, so near a sell-out a sale costs one round of calls, not one per shard; the gifts are then taken in one at a time. A shard that could not look (it held a transaction's part) says so, and is no longer counted as having none: a sale was refused as sold out while seats were on that shard.

## 0.6.3 - 2026-11-30

Found by the on-sale drill on real Cloudflare, which failed (seats sold past capacity, 144,000 of 250,000 buyers refused), and by the history checker once it split shards while holds were open:

- Fixed: a `t.stock()` hold could give its seats back twice after a split. The old shard keeps a split's rows hidden until it has deleted them, and its alarm released expired holds without leaving those copies out, so the seats came back there while the hold also ended (paid or expired) on the shard it moved to. Seats were sold past capacity. Every read of holds, pools and transfers now leaves hidden rows out.
- Fixed: a write that reached a row a split had handed away changed the old shard's hidden copy, which was then deleted, so the write was lost (a balance credited without its debit, a ticket row gone). A write that meets such a row is now answered `moved` and routed again; a write or a part of a transaction that waited while the shard split is checked against the new directory before it runs.
- Fixed: a transaction across shards retried after a split had divided its rows differently was refused with `conflict` ("already used with different ops"), though it had committed, so a buyer who had paid was told it failed. Each shard's receipt now records the hash of the whole transaction.
- A Durable Object that is overloaded ("Requests queued for too long") or briefly unreachable now answers 503 `shard_overloaded` or `shard_unavailable` with `Retry-After`, which clients retry, instead of 500.
- The history checker (`test/shards-history.test.ts`) now also splits shards under load and sells seats on holds that are paid or run out.
- `scripts/onsale.mjs --presplit n` splits the workspace n times before the first buyer, as an operator does for an on-sale they know is coming; `scripts/onsale-cloud.sh` uses 8.

## 0.6.2 - 2026-11-30

- Invites for built-in auth. An owner invites with a role and, optionally, an email address (`POST /_tapedb/auth/invites`); the invite's link is in the response and, with the app's email sender, in an email to that address. The invitee opens it, signs in, and accepts (`POST /_tapedb/auth/invites/accept`), joining with the invite's role or keeping a higher one. A token is 32 random bytes, shown once, and stored only as its SHA-256; an invite works once and expires after 7 days by default (up to 30). An invite bound to an email needs that address, verified. Owners revoke pending invites; admins and owners list them. At most 100 pending invites per workspace, and 50 new ones an hour. The members list (`GET /_tapedb/auth/members`, admins and owners) now carries each member's email address, so people with the same name can be told apart.

## 0.6.1 - 2026-11-30

- Fixed: a transaction across shards could leave its deciding shard answering "pending" for good. When the deciding shard gave up waiting for its turn (or found the attempt already aborted, or a borrow of stock threw), it returned without forgetting that it was deciding, so a shard that had prepared its part kept asking, kept hearing "pending", and refused every write until the object restarted. Every way out of a decision now ends it. Found by a new randomized history checker (`test/shards-history.test.ts`): concurrent transfers and seat sales over four shards with calls between objects cut before and after they run, delayed, retried, and shards rebuilt from R2, checked afterwards for money, seats, partial or doubled transactions and answers that were not true.

## 0.6.0 - 2026-11-30

- `index({ global: true })`: a global secondary index for a string or number field. Entries are placed by the value, so a read across shards whose `where` pins the field to one value asks only the shards that hold matching rows (falling back to every shard past 512 rows or while the directory changes). Writes to the field keep the entries, across shards when they live elsewhere. New engine migration `tapedb_0013_global_index`.
- Unique fields are unique across shards. Each value has a row in an engine index placed by the value; a write that takes or frees a value another shard keeps becomes a transaction across shards, which the Worker builds by itself. Existing rows are indexed when a shard first runs this version; no app migration is needed. New engine migration `tapedb_0012_unique_index`.
- Holds on `t.stock()`: `{ seats: { decrement: 2, hold: { id: orderId, for: "5m" } } }` takes units until the hold is confirmed (`{ confirm: orderId }`), released (`{ release: orderId }`) or ends, when the engine gives them back. New errors `hold_exists` and `hold_not_found`; `stock()` also answers `held`; new metric `stock.expired`. With several shards a hold lives on the shard of its id and moves with it in a split.
- `scripts/onsale.mjs`: the on-sale drill of ADR 0002, against `tapedb dev` or a deployment (`bench/onsale/`). `test:e2e` runs a small one.
- Published views: `sqlQuery({ role: "guest", published: { every: "1s" } })` is readable by anyone at `GET /engine/workspaces/<id>/views/<name>?<params>`, with no claim. The Worker runs it at most once per interval for each parameter set and serves the edge cache's copy between, with an ETag for 304s. `db.$view()` reads one and `db.$watchView()` follows one.
- Relays for live queries: a shard that holds `live.relayAt` sockets (2,000 by default) sends new ones to relays (`live.relays`, 16), Durable Objects of the same class that need no new binding. Viewers on a relay who watch the same query with the same role share one subscription at the shard; presence and topics go over each viewer's own socket to the shard. `live: { relayAt: false }` turns it off. New metric `sockets.relayed`.
- Fixed: in Node, a live query started after a shard split could wait about ten seconds for its first answer, and a split could leave a client's live queries on a socket the server had closed. Node keeps a socket closing for seconds after the server's close frame and drops what is sent into it; the client now opens a new socket as soon as it finds one closing.
- `partitionBy(field, { buckets: n })` spreads one key's rows over n shard keys, so one busy key (a chat room, a feed) is written on several shards instead of one. Writes are unchanged; a read of the key asks each bucket's shard and merges them in order, and a split can divide one bucketed key. 2 to 256 buckets, plain fields only.
- `t.stock()`: a field for a quantity many writers take from at once, such as seats or units in stock. It is a whole number that never goes below zero, set by `create` and changed only by `increment` and `decrement`. With several shards the quantity is kept as one pool per shard, a change runs on the shard of the rest of its transaction, and a shard that runs short borrows from the others, so one quantity is no longer held to one shard's write rate and no unit is sold twice. Read the quantity with `db.<model>.stock({ id })` (`POST /stock`): with several shards the row holds only its own shard's part. The engine adds the model `$stock` for the pools; new metrics `stock.borrowed` and `stock.given`. An export of a workspace with several shards carries each quantity whole in its row and leaves the pools out; deleting a row removes its pools on every shard.
- `update` can count: `data: { left: { decrement: 1, min: 0 } }` (and `increment`, `max`) adds to a number field inside the transaction, from the value the row holds then, and refuses the whole transaction with `bound_exceeded` when the result would pass a bound. Before this there was no way to decrement a value without two writers being able to read the same number. New engine op `adjust`; new error code `bound_exceeded`.

- Splits survive a shard losing its storage. A shard restored from R2 in a workspace with several shards first finds and deletes any row the directory gives to another shard, and answers 503 until it has, so a restore that reaches back before a split finished cannot show moved rows twice. The new shard's log is shipped to R2 before the old shard gives its rows up, so moved rows are never only in one object's storage. A new shard that loses its storage part-way through a copy refuses the next batch and the copy starts again; a full copy empties the new shard first, so rows left by an abandoned copy cannot come back.

- A split no longer holds a shard while it deletes the rows it gave away. When the new directory is stored, those rows are hidden from every read on the old shard in the same step (a new engine table, `_tapedb_split_hidden`, which every top-level read leaves out), the shard serves again, and it deletes them a batch at a time in the background. The time writes are held no longer grows with the rows moved. Receipts written during the copy are noted by a trigger instead of searched for at the end. Engine migration `tapedb_0011_split_hidden` runs on each workspace's next boot.

- Paging works across shards. A cursor is the values the last row was ordered by, so `nextCursor` from a merged page resumes every shard, and `loadMore()` on a live query that reads several shards widens each one a page. A merged page is ordered by those values as stored, so a `select` that leaves an ordering field out is still in order. `paging_across_shards` is gone.
- Named SQL queries can run across shards: `sqlQuery({ shards: { key: "<param>" } })` runs on the shard that owns that parameter's value, and `shards: { merge: { orderBy, limit } }` runs on every shard and puts the rows together. A query that says neither is still refused with `sql_across_shards`; `shards.auto` now only refuses named queries without `shards`.

- Shards can split by themselves: `defineTapeDB({ shards: { auto: true } })`. A shard splits when its SQLite reaches 4 GB or it has committed 400 writes a second for half a minute (both configurable), at the point that halves its rows, up to 64 shards a workspace. Off by default, and refused at definition for a schema with named SQL queries or a relation between models not placed together, since those stop working across shards.

- A split no longer holds writes while it copies. The shard goes on taking reads and writes; triggers note each row written during the copy, and those rows are sent again as they ended up. Writes wait only for the last step (the last noted rows, storing the directory, deleting the moved rows), and the split's answer reports that time as `fenceMs`; the `splitFence` timer in `/metrics` records it. A split that was cut off goes on by itself from the shard's alarm instead of holding writes until someone asks again.

- The steps of a transaction across shards are on the tape: the part a shard holds, an abort, and an attempt a deciding shard declared aborted are log entries, and a shard's own entry for the transaction is its record that it committed. A shard rebuilt from R2 in the middle of such a transaction holds its part again and finishes it. Not for workspaces with personal fields, whose held part would put personal values on the tape in the clear; there the steps stay in the shard's SQLite.

- A transaction whose rows land on several shards commits on all of them or none. The Worker splits its ops by shard; every shard but the last checks its part and holds its other writes; the last shard's commit is the decision; the rest then apply. A shard left waiting asks the deciding shard for the outcome, so a Worker that dies mid-commit leaves no shard half-done or locked. A retry with the same `clientTxId` applies nothing twice. New error codes: `transaction_pending` and `transaction_aborted` (503, retried by the client), `commit_failed`. A query across shards can see one shard's part a few milliseconds before another's.

- `/export` of a workspace with several shards is one stream again: every shard's export joined in the usual format, each row once (auth profiles from the control shard only), so `tapedb export`, `backup` and `restore` cover the whole workspace. New command: `tapedb shards --workspace <uuid>` shows a workspace's shards, and `tapedb shards split` splits one, waiting while rows are copied and resuming a split that was cut off.

- Vector search works across shards. A split leaves vectors in the workspace's index: the new shard takes over each moved row's index state, the source forgets it without deleting the vector, and unchanged vectors are not sent again. `/search` asks every shard and merges by score (one embedding and one index query per shard; hybrid order without a reranker is approximate across shards). Erasing a workspace purges the vectors of every shard.

- Erasing a workspace erases every shard. `DELETE /engine/workspaces/<id>` has each other shard wipe its rows and its own log and snapshots before the control shard deletes the rest, and a shard that fails stops the erase so that asking again finishes it. Before, a split workspace's other shards kept their rows after an erase.

- A split carries the audit log and works with webhooks and extensions. A moved row is not reported as a change: no webhook or extension event, nothing in `/log`, and no audit entry for the move; the row's audit history moves with it, and `/history` asks every shard. The new shard's sequence starts above the source's, so a row's `updatedSeq` never goes backwards. With several shards, `/export`, `/import`, `/log`, `/metrics`, `/search` and the `/webhooks` routes need `?shard=<name>` (`shard_required`) rather than answering for the control shard alone, and `/move` is refused (`move_across_shards`). `?shard=` no longer answers `unknown_shard` from a Worker isolate that had not yet heard of a split.

- A split carries personal fields, auth profiles and files. Personal values move as ciphertext, and erasing a subject now reaches every shard, including the keys and plaintext each holds in memory. `$users` is kept whole on every shard: the auth server writes profiles to all of them, rows on any shard include their author, and a query of `$users` goes to the control shard (one that reads it beside another model at the top level is refused with `replicated_across_shards`). Files stay on the control shard; only files whose rules attach them to rows still refuse a split.

- An owner can split a shard: `POST /engine/workspaces/<id>/shards/split` copies the rows whose partition key falls in the upper half of its range, and its write receipts, to a new shard, then stores the next directory and deletes them from the source. Writes to that shard answer 503 `shard_splitting` (retried by clients) while rows are copied, and a split that stops part-way resumes when asked again. A workspace with personal fields, files, vector search, webhooks or extensions, the audit log, auth profiles, or a relation between models not placed together is refused with `split_unsupported` for now. A shard other than the control shard could not read its own R2 manifest back, so it could not recover; it can now.

- A split workspace's shard directory is stored in R2 at `ws/<id>/shards.json`, and every shard fences on its epoch: a request routed by an older directory is answered `moved`, and the Worker reads the stored directory and routes it again. The Worker assumes one shard per workspace until a shard says otherwise, so a workspace never split costs no lookup. `/transact` and `/query` are routed again in the Worker after a `moved` instead of returning it to the client. Shards read the stored directory when they boot, alongside the move marker.

- A workspace's shards are their own Durable Objects: shard 0 is the workspace id as before, and shard *n* is `<workspace id>.s<n>`, which answers as its workspace and keeps its log and snapshots under `ws/<id>/s/<n>/` in R2. The partition key hash now spreads short keys that differ in one character across every shard; no released version placed rows by the old hash.

- Live queries span shards: when a workspace has more than one shard, the client subscribes a live query on a read-only socket per shard it may touch, sharing one claim, and merges their answers. A query pinned to one key reads that shard alone. Paging a live query across shards with `loadMore` is refused for now.

- `GET /engine/workspaces/<id>/shards` answers a workspace's shard directory, `?shard=<name>` addresses one shard (`unknown_shard` when the directory has no such shard), and `session:ready` carries `shards: { count, epoch }`, for clients that read live queries across shards.

- Reads span shards once a workspace has more than one: the Worker sends a query to every shard it may touch, or only the partition key's shard when `where` pins it, and merges the answers into the one a single shard would give. Paging with a cursor, includes between models not placed together and named SQL are refused across shards for now (`paging_across_shards`, `include_across_shards`, `sql_across_shards`).

- Writes to a model with `partitionBy` name its key: `update`, `upsert` and `delete` take it in `where` (`where: { id, sectionId }`), `create` in `data`, and it cannot change after a row is created. The client puts it on each op, and the Worker routes a transaction by it once a workspace has more than one shard. New error codes: `moved`, `partition_key_missing`, `partition_key_immutable`. `Placement`, `PartitionKey` and `RowAddress` are exported from `@tapedb/tapedb/schema`; the previous release of this work left `Placement` out, which broke declaration output for a schema file.

- `model(...).partitionBy(key)` declares where a model's rows will live once a workspace has more than one shard (ADR 0002): by a required string or number field, or with the parent of a required relation. The schema refuses a key that is optional, personal or of another kind, and a child placed by a parent that is not placed by its id. Nothing routes by it yet; a workspace still has one shard.

- Workspace traffic goes through a shard router, the first step of ADR 0002. Every workspace still has one shard, the Durable Object it always had, so nothing moves and every request reaches the same object. A shard can now answer `moved` (HTTP 421, socket close 4421): the Worker asks again once for a request without a body, the outbox retries a write answered `moved`, and a socket closed as moved reconnects without backing off.

- `tapedb deploy` keeps an email sending domain the zone already has. It ran `wrangler email sending enable` on every deploy with auth, and Cloudflare answers "Subdomain already exists" (code 2040) the second time, so a project whose domain was already set up stopped before deploying. That answer is now reported as `kept`, like an existing bucket; any other failure still stops the deploy.

## 0.5.5 - 2026-11-29

- A refused claim stops the client from asking again. When `getToken` failed, the socket reconnected with a backoff capped at five seconds, forever, and a refusal was treated like a network error; the outbox retried on its own timer as well. A tab whose claims the route refused (a stale page, a person no longer in the workspace) asked about a dozen times a minute per client, every ask counted against the person's 30-a-minute claim limit, and the same person was locked out of every other app on the same sign-in with "Too many claim requests". Now a `ClaimRefusedError`, or any error from `getToken` with `status` 401 or 403, is asked once: live queries report `unauthenticated`, queued writes stay queued without a retry timer, and the client waits for `db.$reconnect()`, a new subscription, or the browser's `online` event. Network errors, 5xx and 429 still back off and retry. The dev token provider throws `ClaimRefusedError` for 401 and 403. New exports: `ClaimRefusedError`, `isClaimRefused`.

## 0.5.4 - 2026-11-29

- The client reuses a claim until 30 seconds before its `exp`, and calls waiting at the same time share one `getToken` call. It used to ask `getToken` again for every write and read, so an app past 30 writes a minute per user ran into the claim route's per-subject limit, and those writes failed with an invalid token. A `401` on a write now asks for a fresh token and sends the same write once more; a second `401` is a refusal. A token without a readable `exp` is still asked for each time.

- A refused write no longer comes back after its rollback. The client restored the snapshot taken when a write started, and with several writes in flight that snapshot could hold another write the server had already refused, which then reappeared; after a server push in the meantime, the refused write was not rolled back at all. A refused write now rolls back at once only when it was the only write in flight, and in every case the client asks for its live queries again, so what it shows is the server's rows with the still-pending writes over them.

## 0.5.3 - 2026-11-29

- `db.$disconnect()` and `db.$reconnect()` take a client offline and back on purpose. While disconnected the socket is closed, writes apply optimistically and wait in the outbox (they resolve as `queued`), live reads keep their rows and queries opened meanwhile wait; the browser's `online` event does not end it. `$reconnect()` opens a new socket, which resubscribes, rejoins presence rooms and topics, and sends the queued writes in order. For a "work offline" switch, or to show what an app does without a network.

## 0.5.2 - 2026-11-28

- Extensions are stable: `schema(models, { extensions })`, `defineTapeDB({ extensions })`, `@tapedb/tapedb/extension` and their types (`SchemaExtension`, `ExtensionModels`, `TapeDBExtension`, `ExtensionContext`, `ExtensionChanges`, `TapeDBCliExtension`, `ExtensionProject`, `ExtensionCommand`). They change only in a major release from here, as the rest of the stable API does; before 1.0 a breaking change bumps the minor version and is listed under "Breaking". `@tapedb/cms` is built on exactly this contract and runs on it deployed. No code changes.

## 0.5.1 - 2026-11-28

- The CLI loads a schema whose relative imports leave out the extension, as TypeScript and bundlers allow: `import { content } from "./cms.content"` finds `cms.content.ts`, dot in the name included (then `.mts`, `.tsx`, `.js`, `.mjs`, and `index.ts` or `index.js` in a directory). Node's ESM resolver wants the extension, so `migrate` stopped at the first such import; `tapedb add @tapedb/cms` writes exactly that import, so a project set up by it could not migrate. The Worker was never affected: its bundler resolves them. In a package with `"type": "commonjs"`, Node reads a `.ts` file as CommonJS, so a helper the schema imports there needs the `.mts` extension.

## 0.5.0 - 2026-11-28

- Extensions (**experimental**): a package adds to a TapeDB app in the schema, the Worker and the CLI, declared with the rest of it. `@tapedb/cms` is the first. The contract is in API.md under Extensions.

- `schema(models, { extensions })` takes `SchemaExtension`s `{ name, models, files? }`. Their models join the app's, typed, and a name clash throws. `files: { prefix, read?, write?, delete? }` rules apply under `prefix` only: a file takes the rule of the longest prefix that defines the action, else the app's `files` rule, else the default.

- `defineTapeDB({ extensions })` takes `TapeDBExtension`s. `fetch` serves the requests TapeDB does not answer, `scheduled` runs on the Worker's cron triggers (`worker` now has a `scheduled` handler), and `changes.handle` receives the change events of the models it names. Those go through the webhook outbox, so they are captured in the write's transaction, handed over after the commit in sequence order and retried while later events wait, but end in a call inside the workspace's Durable Object rather than a request: no URL, secret or public address. `/webhooks` lists each as the endpoint `tapedb-extension:<name>`. Each hook gets an `ExtensionContext`: `fetch` into the deployment in process, `signClaim` and `verifyClaim`.

- The CLI loads extensions a project lists under `"tapedb": { "extensions": [...] }` in package.json, each from `<package>/tapedb` (`defineExtension` from the new `@tapedb/tapedb/extension` entry). `tapedb add <package>` installs and lists one and runs its set-up, which may write files, add R2 buckets, cron triggers, vars and bindings to wrangler.jsonc, and add itself to the `extensions` of `schema()` and `defineTapeDB()` together with its imports; code not written as literal options is left alone and reported. `tapedb dev` runs each extension's build before it starts and again when a file the build names changes; `tapedb deploy` runs it before deploying; `tapedb build` runs it, and the auth page build, on its own. `tapedb <extension> <command>` runs an extension's commands. `tapedb init --cms` adds `@tapedb/cms` before the first migration.

## 0.4.2 - 2026-11-26

- `init` adds `@tapedb/cli` to the project, pinned to the same version as `@tapedb/tapedb`, and updating an older tapedb moves it too. Every instruction the CLI prints says `npx tapedb-cli …`, and that bin is `@tapedb/cli`'s: in a project made by `init`, which installed only `@tapedb/tapedb` (bin `tapedb`), npx resolved `tapedb-cli` on the registry and ran the deprecated unscoped `tapedb-cli` package, an old engine, instead. Projects made before this can run `npm install -D @tapedb/cli@<their tapedb version>`, or use the `tapedb:*` scripts, which were never affected.

## 0.4.1 - 2026-11-26

- 0.4.0 on npm was packed from a stale build: its `dist/` predates 0.4.0 and has none of its code (no `/metrics`, `/webhooks`, `/queries`, `$across` concurrency). 0.4.1 is 0.4.0 as tagged, built from its source. Use 0.4.1; 0.4.0 is deprecated.

- `bun run release:publish` deletes `dist/` and builds it from the tagged source before staging, and refuses if the build changes tracked files. `dist/` is ignored by git, so the clean-tree check could not see what an earlier build had left there.

- AUTH-COMPATIBILITY.md said three concurrent redemptions of one authorization code produce exactly one token. They produce at most one: Better Auth treats a reused code as a replay and revokes what it issued, so when a losing request's revocation lands first the redemption that consumed the code is refused too (`grant revoked during token issuance`). The test asserted exactly one and failed about one run in six; it now asserts at most one, every other answer `invalid_grant`.

## 0.4.0 - 2026-11-26

- `GET /engine/workspaces/:id/metrics` answers how hard one workspace is being worked: counters for writes, reads, named SQL, sockets, live queries, presence, broadcast, flushes, snapshots and recoveries; latency histograms for `query`, `transaction`, `sql`, `subscriptionUpdate`, `flush`, `snapshot` and `recovery`; and gauges read from SQLite and the socket list — connections, live queries, `storageBytes`, `txLogRows` and the durability state, including how far ahead of R2 the log is. ADMIN or higher. It carries counts, sizes and durations only: no row values, no subjects, no claims, nothing from a personal field.

- The instrumentation is in the Durable Object's memory and bounded there. Nothing is written to SQLite or R2, because a metric that cost a transaction would slow the path it measures; samples are kept as fixed buckets rather than values, so memory per timer is a constant whatever the traffic. The cost of that is a window and an approximation, and the answer states both rather than leaving them to be discovered: `restartsCounters: true`, `since` and `uptimeMs` say the counters describe one object's lifetime and start again after an eviction, `latency.estimated` and `latency.bucketsMs` say the quantiles are bucket bounds while `sumMs`, `maxMs` and `meanMs` are exact, and `measurement` labels every field `measured` or `estimated` so a dashboard cannot present an estimate as a reading. Every timer records failures as well as successes: a flush that never reached R2 is the sample most worth having.

- `/metrics` leads with `health`: `ok`, `degraded` or `failing`, and one coded reason per problem (`recovering`, `recovery_failing`, `flush_failing`, `flush_lagging`, `snapshot_overdue`, `webhooks_dead_lettered`, `write_latency_high`, `live_updates_slow`). It is computed only from numbers the answer already carries, so it costs nothing and a reader can check it. `gauges.durability` gained `oldestPendingAt`, `snapshotCompletedAt` and `snapshotDueAt`, which the lag and overdue rules read. `db.$metrics()` returns `health`, or null from an older Worker.

- `TxResult` gained an optional `deduped: true`, set when a `clientTxId` was answered from an existing receipt. `applied: 0` alone could not tell a replay from a no-op delete, which a client retrying a write also wants to know.

- `bun run bench` (`scripts/bench.ts`) measures the engine: writes at four
  batch sizes, bulk writes, the dedupe path, thirteen read shapes from an
  indexed lookup to a named SQL query with a CTE, invalidation cost as live
  queries multiply, flush, snapshot and recovery at two workspace sizes with
  and without a snapshot to start from, and bytes per row. Exact quantiles
  from kept samples, reproducible from `--seed`, configurable with `--rows`,
  `--iterations` and `--only`, and `--json` records the run with the
  environment and version that produced it.

- The load scenario takes `BENCH_JSON` and records what a Worker and a socket
  actually serve. The two suites are reported apart, and labelled in their own
  output, because only one of them can speak about a deployment: bun's SQLite
  allows 32,766 bound parameters against a Durable Object's 100, R2 is a `Map`
  in process, and nothing local pays for the runtime, the socket or a cold
  start. Neither asserts a threshold — a benchmark that failed a target
  invented in this repo would be measuring the machine it ran on.

- BENCHMARKS.md records a run of each, four bottlenecks and the operating
  guidelines that follow from them. The contrast is the useful part: the
  engine inserts a row in 0.022 ms, and a client observes the same write
  107 ms later. Live queries are a per-write tax a single-threaded object pays
  before serving the next request (100 of them add about 18 ms to every
  write); `patchMany` is the most expensive write by an order of magnitude; an
  unindexed filter costs about 7x an indexed one at 20,000 rows and the gap
  grows; cursor pagination does not degrade with depth.

- `bun run bench:e2e` widens the load scenario into a suite: writes at three
  concurrencies and three transaction sizes, a contended row, bursts and a
  sustained load; eleven reads through the client at two sizes; live-update,
  presence and broadcast fan-out at 10/50/200 sockets; how far R2 trails
  commits under load, from `/metrics`; and many workspaces, from first touch to
  `$across` at 10, 100 and 1,000 with a refused token. It runs against `tapedb dev` or
  a deployed Worker, records every measurement with its environment in one
  file, and `scripts/bench-report.mjs` renders it. BENCHMARKS.md gains its run
  and four more bottlenecks: presence fan-out growing with the square of the
  room, one writer saturating past about four concurrent writers, R2 trailing
  commits by up to the 30 s alarm delay, and first-touch and per-workspace
  `$across` cost.

- `bun run typecheck` now covers `scripts/` as well as `src` and `test/types`,
  and `scripts/soak.ts` runs again. It had been broken since the deployment
  config stopped being a module global: `runTransaction`, `recordFileEntry`
  and `forgetFileEntry` gained a required argument, and the soak is a script
  rather than a test, so nothing failed. `test/fixtures/test-support.ts` was
  importing two types from a file that does not exist, which a type-only
  import hides from bun entirely. `@types/bun` is a new devDependency so the
  scripts can be checked against bun's own published types rather than a
  hand-written shim.

- `$across(ids, { concurrency })` bounds how many workspaces a one-off read asks at once, claims included. The default is 64, chosen from a deployed run: at 1,000 workspaces it read as fast as unbounded (3.9 s against 4.0 s p50) where 16 took 11.2 s. Before, every workspace's request and claim started together: 1,000 workspaces meant about 2,000 simultaneous requests from one client (docs/adr/0001-cross-workspace-reads.md). Live queries still open one socket per workspace.

- `$across` uses a `getToken` given after a call for the same workspace without one. It kept one client per workspace, and a client first made without `getToken` (the development claim route) kept using that route, so the later call's tokens were never sent. It now keeps one client per workspace and token source.

- Three admin routes for operating the webhook outbox, and `db.$webhooks()`, `db.$webhookDeliveries()` and `db.$webhookRetry()` to reach them. `GET /webhooks` reports each endpoint's counts, whether it is backing off, and the one delivery it is waiting on — which, because nothing overtakes a failing event, is the whole explanation of a stalled endpoint. `GET /webhooks/deliveries` lists the same bookkeeping per delivery. `POST /webhooks/retry` makes deliveries due now, by id or by a bounded filter. ADMIN or higher: a retry sends data to a third party.

- A retry re-queues the existing outbox row rather than capturing a new event, so the event id, the sequence and the signed body are the ones first captured; nothing re-reads the database, so a retry cannot pick up a row's later state and pass it off as the original change. The attempt count and age window restart (recorded as `revivedAt`), because a dead event has exhausted both and re-queuing one without resetting them would be a no-op dressed up as a retry. A revived event keeps its sequence, so it becomes its endpoint's head again and that endpoint's newer events wait behind it until it lands — the ordering guarantee doing its job, and worth knowing before reviving something old. A delivered event is never re-sent, even when named by id, because the engine cannot tell a deliberate redelivery from a duplicate.

- The inspection routes never return the signed body. It holds the row's non-personal values and was written for the endpoint rather than filtered through the caller's read rules, so returning it would show an admin row values their own rules may hide. What comes back is what the event was about, not what it contained.

- An endpoint the deployment has since dropped is still reported, with `retired: true` and the url its queued events carry. Those events can no longer be signed, so they dead-letter; hiding the endpoint would hide why a count never falls.

- The outbox gained a `revived_at` column, added in place for workspaces whose outbox predates this. The outbox is local Durable Object state — not in `ENGINE_TABLES`, so neither snapshotted nor restored — which is why this is not an engine migration: there is no other copy to keep in step.

- Query profiles. `db.$queryProfile()` (`GET /engine/workspaces/:id/queries`, ADMIN or higher) lists the read statements that have cost a workspace the most: typed reads, live queries and named SQL, each with its run count, rows returned, rows SQLite read (from the Durable Object cursor, which is what Cloudflare bills), and wall time. Each comes with SQLite's own plan, the model tables it scanned whole, and the columns it compared on them as candidates for `.index()`. Statements are recorded by their SQL text, whose values are always bound, so no filter value is kept. The record is in memory, bounded to 200 statements, and starts again with the object. `reset: true` clears it. Nothing changes an index or a migration.

- AUTH-COMPATIBILITY.md, shipped in the package, says which Better Auth capabilities work on tapedb's adapter and how that was checked. `scripts/auth/plugins.vitest.ts` (part of `test:auth`) runs real flows in workerd against the AuthRoom: session revocation, a ban ending sessions, magic link, TOTP and backup codes, organizations and roles, JWT and JWKS, the OAuth 2.1 provider (registration, authorization code with PKCE, refresh-token rotation with reuse detection, revocation), device authorization, and passkey registration options. Every single-use step is raced by concurrent requests and must succeed exactly once. With a deliberately non-atomic `consumeOne`, six of those tests fail. Flows Better Auth writes inside `runWithTransaction` (organization member changes, OAuth client registration, passkey registration with a session) are listed as able to leave partial writes, since the adapter has no multi-call transactions. Account linking and a full WebAuthn ceremony are listed as not verified. `@better-auth/oauth-provider` and `@better-auth/passkey` are new devDependencies, for the tests only.

## 0.3.6 - 2026-11-22

- Named SQL queries. `schema(models, { queries: { name: sqlQuery({ sql, params, returns, role?, bypassReadRules? }) } })` declares a SQLite statement in the schema file, and `db.$query(name, params)` runs it, typed from `params` and `returns`. Use it for what the query builder cannot express: recursive CTEs, window functions, joins with their own grouping. A request names a query and passes values, which are always bound; the client never sends SQL.
- The engine runs a named query read-only: one `SELECT` (or `WITH … SELECT`, or `VALUES`), inside a transaction that is always rolled back. Before the first run it reads SQLite's own plan for the statement (`EXPLAIN`), so it knows every table and column read, through CTEs and subqueries, and refuses engine tables, `sqlite_schema` and personal fields. Each run checks the query's `role` and, for every model read, that its read rule is a role the caller meets; a model with a `filter()` or `check()` read rule needs `bypassReadRules: true` and filtering in the SQL with `:authSub` and `:authRole`, which the engine binds from the claim. Results come back in API form and must match `returns` exactly, with null only in optional columns.
- `migrate check` and `deploy` prepare every named query against the tables the migrations build, with the engine's checks, so a renamed column or a refused read fails in CI rather than on a request. New route `POST /engine/workspaces/:id/sql` and error codes `unknown_query`, `invalid_query_params`, `query_refused`, `query_failed`, `query_forbidden` and `query_result_mismatch`.
- Named queries are one-off reads of one workspace; they do not take part in live updates.

## 0.3.5 - 2026-11-21

- No runtime change: this release corrects what 0.3.4 said about itself. 0.3.4 shipped with no changelog section and an empty GitHub release body, and `README.md`, which ships in the tarball, closed its vector section by saying that embedding generation stays with the application, that tapedb never calls a model, and that text-to-vector and hybrid search were not part of the release. The section above it documents all three, and `API.md` does too. The paragraph now says what a write calls and what a search calls, and names the three things that really are absent: subscriptions to search results, ranking across workspaces, and providers other than Vectorize.

- `API.md` no longer lists `VectorizeOptions`, `VectorIndex`, `VectorRecord`, `VectorIndexMutation`, `VectorQueryOptions`, `VectorQueryResult`, `VectorMatch` and `VectorIndexDescription` as experimental. 0.3.4 removed the tag from those types and the inventory paragraph was not updated with it.

- The two doc comments that generate the API reference no longer mark `search` or the `vectorize` option experimental, and the `vectorize` block documents `embed`, `keywordFields` and `rerank` instead of saying search is not part of the option. `api/surface.json` records the new shapes, and the public-surface test fails if any `Vector*` or `Search*` export is tagged experimental again.

- The docs site gates its generated API pages: the generator's `--check` mode compares every page with what the current package build produces and refuses when the build is older than the source, so a reference from a previous release cannot deploy.

## 0.3.4 - 2026-11-21

- `db.<model>.search({ text })` searches with words. The deployment embeds the query itself through the Workers AI binding named by `vectorize.embed` (default `@cf/baai/bge-base-en-v1.5`), so the question and the corpus go through one model and the caller never runs one. `text` and `vector` are alternatives and sending both is refused; empty or non-string text is refused before the binding is called; a configured binding missing from `Env` answers `503 vector_search_unavailable` naming it; an embedder that throws answers `storage_error` with retry guidance instead of an empty answer that reads as nothing matched. The resulting vector goes through the validator a write uses, so a length that disagrees with the declared dimensions fails with the write's own message.

- `vectorize.keywordFields` adds exact-term recall to a text query. Up to five string attributes of the indexed model are mirrored into an FTS5 table, `_vector_keyword`, in the workspace's own SQLite and maintained by triggers inside the write's transaction. The query's words are tokenised, quoted and OR-ed, so `AND`, `NEAR`, `"` and `-` in a search string are words rather than syntax. The vector list and the keyword list are fused by reciprocal rank (k = 60), and a row in both outranks a row at the top of only one. A keyword hit does not require a current vector digest, which is what makes two rows findable by their words: one whose text changed after its vector was published, and one written a second ago whose vector is still pending. Requires `embed`.

- `vectorize.rerank` scores each candidate's passage against the question with `@cf/baai/bge-reranker-base` and its order replaces the fused one. A reranker that fails leaves the retrieval order and answers `reranked: false` rather than failing the search or passing an unranked answer off as ranked. Requires `embed` and `keywordFields`, because the passages it scores are those fields.

- `search.mode` and `search.reranked` say what a score means: `vector` is the provider's cosine, `hybrid` is a fused rank comparable within one answer only, and `reranked` marks an order produced by the reranker. Leaving `score` documented as cosine while sometimes returning a rank was rejected; changing a documented meaning silently is the defect, not the change. Vector search, `search` and their types leave the experimental set: one indexed model per deployment and one provider stay documented scope rather than an instability.

- Erasing a workspace with `keywordFields` no longer fails. The wipe deleted every table it found, including FTS5's shadow tables, which refuse a direct `DELETE`, so erasure answered `Erasing did not finish (table _vector_keyword_data may not be modified: SQLITE_ERROR)`. It now finds virtual tables, excludes their shadows from both the delete and the drop loops, and drops the virtual table so its shadows go with it. Found while tearing down the benchmark deployment, which is when an erasure has to work; `test/vector-hybrid-search.test.ts` now erases a configured workspace.

- Search is measured rather than described. `scripts/bench-vector.mjs` runs against a real deployment and exits non-zero rather than reporting timings from empty answers: an early run claimed p50 242 ms with `rows: 0` because the provider had not made the batch visible yet. On 200 notes with `embed`, `keywordFields` and `rerank`: text queries p50 504 ms, p95 775 ms, max 1973 ms (two Workers AI calls plus the read); vector queries p50 182 ms, p95 239 ms, max 242 ms. The same run measured 200 vectors accepted in about 20 s and searchable after more than three minutes, against 52 to 69 s for a single row.

- `scripts/e2e-vector.mjs` (`bun run test:e2e:vector`) exercises the provider through a remote Vectorize binding in workerd, since workerd has no local emulation, and asserts the binding is `remote` before asserting anything else so a local one cannot make the run pass vacuously. It leaves a shared index as it found it. The pilot record, including DEP-06 (a deployment that already has workspaces) and the provider's metadata-index lag, is in `docs/`.

- A `filter()` read rule that names a relation compiles with the model graph again. `toEngineWhere` received `graph[key]` without the graph, so a branch naming a relation threw on `graph[relation.target]` being undefined, and a throwing rule renders as `0 = 1`: a silent deny-all that refused creator and grantee alike with no error anywhere. Found building artist-archive, where a per-object ACL rule hid every row. Regression: `test/access-filter-relations.test.ts`.

## 0.3.3 - 2026-11-20

- `tapedb deploy` provisions the vector index instead of leaving it to the app. A deployment declares what it indexes in `tapedb.vectorize.json` (model, field, filter fields); the CLI validates it against the schema, derives the index name from deployment identity, creates the index and one metadata index per filter, records ownership of what it created, and writes the binding the Worker reads. A repeat deploy, two concurrent deploys and a retry after a failed upload converge on one index. Every later deploy reads the live index and refuses to upload on a wrong dimension count, another metric, a metadata index of the wrong type, or an ownership record naming another account or worker, naming both values and deploying nothing. An index that exists without a record is refused rather than adopted; naming it with `index` in that file records it. `eu` and `fedramp` deployments refuse vector search before provisioning, because Vectorize cannot meet that residency and an index cannot be redeployed out of a jurisdiction.

- One workspace's index has an operator surface. `POST …/vector/retry` requeues failed and dead-lettered intents without changing what the provider is expected to hold, because the next drain recomputes each row from the database. `POST …/vector/rebuild` starts, or joins, one crash-resumable job per workspace: it forgets the accepted digests so every row is sent again, turns accepted entries whose row is gone into deletes, enqueues in bounded batches from a cursor in the workspace's own SQLite, and finishes when the queue is empty. Concurrent requests get one `jobId`. `POST …/vector/rows` reports `unindexed`, `pending`, `indexed` or `failed` for rows the caller may read, and omits a row the caller cannot see so it is indistinguishable from one that does not exist. While a rebuild runs, search for that workspace answers `503 vector_search_unavailable` with `retry-after: 30`, and `GET /status` reports the job under `vectorize.rebuild`. All three routes need admin or owner; a member is refused before learning whether vector search is configured.

- `db.<model>.search({ vector })` answers a nearest-neighbour query over the vector field a deployment indexes. The index proposes candidates; every one is re-read from the workspace's own SQLite through the same path a `findMany` takes, so `view`, `where` and row-level rules decide what comes back, an id the database no longer holds is dropped, and a row whose embedding or filter value changed after it was published is dropped rather than ranked on a vector it no longer has. Rows come back nearest first with the score they were found by, and `truncated` says whether the index had more to give. `limit` defaults to 10 and 50 is the ceiling — the provider's limit for a query that returns metadata — with a larger number refused rather than clamped. `filter` is equality on the deployment's declared `filterFields`, applied before the ranking, and an undeclared attribute is refused. The answer is not live and not cached: one provider query and one SQLite read per call.

- `defineTapeDB({ vectorize })` publishes one model's `t.vector({ dimensions })` attribute to a Cloudflare Vectorize index. The intent is committed with the write by a trigger inside its transaction, in the workspace's own SQLite, and drained from the durability alarm, so an index that is slow or down costs a retry and never a commit. Each publish carries a digest over the model, the row, the vector's canonical bytes and the values of the configured filter attributes, so a row whose only change is an indexed filter value is re-sent — a metadata filter evaluated at the provider would otherwise go stale while SQLite says otherwise — and a row that changed nothing is not sent at all. Batches are the platform's: 1,000 vectors per upsert for the Workers binding. Visibility is asynchronous and was measured 73–103 s behind an accepted upsert, so `pending` is the normal state, the mutation ID is recorded for correlation, and nothing assumes the provider's watermark moves forward. `GET /status` counts pending, failing and accepted rows.
- `GET /status` separates the three vector work states an operator has to tell apart — `pending`, `failing` and `deadLettered` — and adds `fenced` plus the purge's own phase for a workspace whose erasure is under way or outstanding. An intent that has failed twelve times stops being retried and stays counted, so an index that has been unreachable for hours reads as dead-lettered rather than as a queue that is merely busy.

## 0.3.2 - 2026-11-20

- 0.3.1's own notes said erasing a workspace's vectors was "not covered" while the same section described the purge that ships in it. `API.md` repeated it. Both are corrected here, and the erasure is documented where it belongs: the fence, the delete's mutation-id confirmation, resumption from the ledger, and the restore rule.
- `GET /status` documents the three vector work states it already reports separately — `pending`, `failing` and `deadLettered` — plus `fenced` and the purge's phase.
- A room addressed by something other than a workspace id no longer asks R2 for a purge marker it cannot have, and a restore reads the fence only when its bookkeeping names another workspace.

## 0.3.1 - 2026-11-20

- `t.vector({ dimensions })` is an embedding field: a fixed-length list of numbers from 1 to 1,536 dimensions, validated at definition time. A write checks the length, requires every element to stay finite as float32, stores `-0` as `+0` and refuses an all-zero vector. The stored value is one string, `f32le:v1:<base64>`, so a row is byte-identical through SQLite, the log, a snapshot, `$export` and backup. Embeddings are left out of default projections and cannot be filtered, sorted, grouped or aggregated.
- `defineTapeDB({ vectorize })` mirrors one model's vector attribute into a Vectorize index. Index work is queued in the workspace's own SQLite inside the write's transaction and drained from the durability alarm, so a commit never waits for the index and a failed drain retries with backoff. A digest over the row id, the stored bytes and the filter values decides what to send: an unchanged row is not re-sent, and a changed filter value still republishes its metadata. Row deletes enqueue a delete of that row's vector.
- Search a model by nearest neighbour: `db.model.search({ vector, limit, filter })` returns the rows with their `score`. The query vector goes through the same codec a write does, so a wrong length fails with the write's message; every returned id is read back from the database, so a vector whose row was deleted or erased is dropped rather than surfacing a row that is gone. `limit` defaults to ten and fifty is the ceiling — a larger value is refused, and the answer reports whether it was truncated. Filters are limited to the fields the deployment declared, and a search runs under the caller's own read rules.
- `@tapedb/react-native` is the runtime package: `AsyncStorageOutbox` and `createReactNativeClient`, and nothing else. It peers on `@react-native-async-storage/async-storage` only. **Breaking:** it no longer re-exports the React hooks and no longer peers on `react` — the hooks are `@tapedb/react`, the same module on web and on device.
- Erasing a workspace purges its vectors. A durable marker in the data bucket is written before anything is deleted and read immediately before each submission, in the same step, so a paused drain and a retry recovered after the room was evicted cannot send an upsert past the fence. Deletion is confirmed against the delete's own mutation id, because the provider's watermark is not monotonic across replicas and its read path goes quiet long before the watermark arrives. A restore re-derives the identity it publishes under, so a backup restored into another workspace cannot carry vectors that were erased under the source.

## 0.2.3 - 2026-11-20

- The client runs on React Native. `topicOrigin` was initialised with `crypto.randomUUID()` and the socket id generator did the same, and React Native has no Web Crypto, so constructing a client threw before the first render. Both now use the fallback the id generator already had.
- The React Native examples now pass the required `workspace`, and `$flush()` is described as it behaves: one delivery attempt that resolves when it finishes, not a wait for acknowledgement. Offline it resolves with the queue unchanged, so it is "try now", not "is synced".

## 0.2.2 - 2026-11-20

- React Native clears its queue again on `@react-native-async-storage/async-storage` v3. v3 renamed the batch delete from `multiRemove` to `removeMany`, so `clear()` threw, was caught by the fallback, and left every entry on disk while reporting an empty queue — a silent leak of queued writes in an app that looks clean. The adapter now takes whichever batch delete the installed release offers, or neither and deletes one key at a time, and the peer range covers v1, v2 and v3.
- Deployment configuration no longer lives in module-level variables. `audit`, file rules, realtime settings, webhooks and the log part size were module-level `let`s that the last `defineTapeDB` in a process overwrote, so a second deployment inherited the first one's settings. Configuration now travels with the room that owns it, so two deployments in one process keep their own settings.
- `CONTRIBUTING.md` now says what a double may and may not stand in for, and that a feature speaking a protocol is not covered until `scripts/e2e/` exercises it in workerd.

## 0.2.1 - 2026-11-20

- React Native keeps its offline writes. The queue was IndexedDB-backed and RN has no IndexedDB, so a write made offline there was fire-and-forget and nothing survived a restart. `createClient({ outbox })` now accepts `Outbox | OutboxFactory`, and `@tapedb/react-native` supplies `AsyncStorageOutbox` — one key per entry under a prefix, ordered by `createdAt` rather than by key order, with a retry replacing its own entry — plus `createReactNativeClient`, which wires AsyncStorage by default. The package peers on `@react-native-async-storage/async-storage` and `react` and does not import `react-native`.
- The 0.2.0 README claimed `npx @tapedb/cli` brings the project's `@tapedb/tapedb` up to the same version. It does not: the wrapper resolves the core from its own pinned dependency, so it runs that release's CLI and leaves the project's copy alone. The paragraph now says what the pin does and why in-project hints read `npx tapedb-cli`.
- API.md contradicted itself about presence: the section on presence said peers include the caller and refusals reach `onError`, while the hooks table still said the caller is left out and one paragraph still claimed there is no error channel. Both were leftovers from the fixes in 0.2.0; the statements now agree everywhere.

## 0.2.0 - 2026-11-20

- Filters gain the three operators InstaQL had and tapedb did not: `$isNull`, `$like` and `$ilike`. `$like` compiles to GLOB rather than LIKE, because SQLite's LIKE is case-insensitive for ASCII and a case-sensitive operator that silently is not would be worse than none; `$ilike` folds with `LOWER()` and is therefore ASCII-only, which the docs say rather than implying otherwise. Both refuse a non-string field and a relation.
- Presence holds several rooms per socket, capped by `realtime.maxPresenceRooms` (4 by default; `1` restores the single-room behaviour, `0` refuses presence), with an 8 KiB per-socket state budget. `client.clientId` names the socket's own session. `realtime.authorize({ auth, kind, target, action })` authorizes presence and topics through one function, called before any state is stored, so a refused join leaves nothing behind; `topics.authorize` stays as a deprecated alias.
- Presence peers include the caller, marked `isSelf: true`, and `{ includeSelf: false }` restores the old list. The previous default dropped your own entry, which meant every app's own cursor vanished on upgrade — a breaking change dressed as a fix. `usePresence` had been reading the same option the opposite way; both now agree, and a parity test holds them together.
- A presence refusal used to be a frame the client dropped. The engine now names the room it refused and the client routes it to `onError` on the subscription; the room keeps its last state and the subscription carries on, so the callback is how an app explains a refused cursor instead of leaving the caller to infer it from one that never appears.
- Broadcast subscriptions report a gap when the replay window no longer holds what a reconnecting listener missed: `onGap` receives `{ topic, expected, received }`, and `lastSeq` and `gap` let a caller resynchronise. Own messages never count as a gap and an exact resume reports none. It reports loss; it does not recover it. Broadcast remains experimental.
- `tapedb backup --workspace <uuid> --url <url> --out <dir>` writes a `backup.json` manifest with a sha256 per part, `rows.ndjson` and `files/<path>`; `tapedb restore --from <dir> [--into <workspace>] [--dry-run]` verifies every hash before writing anything, refuses a non-empty destination and checks the row count.
- `defineTapeDB({ webhooks })` delivers signed change events to an endpoint. Changes are captured by triggers inside the write's own transaction and sent after commit from the durability alarm, so a webhook can never fail a commit. `X-Tapedb-Signature: t=<unix>,v1=<hex>` is HMAC-SHA256 over the timestamp and the exact posted bytes. Delivery is at-least-once and ordered per workspace by `seq`, retried with exponential backoff capped at 30 minutes, then dead-lettered after 24 hours and counted. Personal fields never appear in a payload.
- `defineTapeDB({ limits })` sets per-model and per-workspace write budgets. Counters live in the workspace's own SQLite so they survive eviction, the window is fixed rather than smooth (a caller can spend a full budget at each edge of a window, and the source says so), a refused write is `rate_limited` with the limit, the window and `retryAfterMs` as a 429 with `Retry-After`, an invalid or failed write is refunded and a deduped retry is not charged twice. A deployment without the option creates no table.
- An opt-in HTTP API for backends: `POST /v1/query`, `/v1/transact` and `/v1/claim` behind `authorization: Bearer <token>`, compared in constant time. Every request names the identity it acts as and the engine evaluates the same role, `filter` and `check` rules it would for a socket holding that claim — deliberately not an admin claim that skips rules, because one leaked token would then read every row in every workspace. Without the option the routes 404 rather than 401, so a deployment is not discoverable through them, and admin writes pay the same budgets.
- Every public entry has one scoped name: `@tapedb/cli`, `@tapedb/react`, `@tapedb/auth` and `@tapedb/email`, each pinning the core exactly so a wrapper cannot drift onto an older release. The subpaths (`./react`, `./auth`, `./email`, `./schema`, `./worker`, `./studio`, `./seed`) still resolve to the same module and nothing was removed. `tapedb-cli` is superseded by `@tapedb/cli` under the same bin name.
- A whole-row update could be recorded as an insert. Insert and update were told apart by comparing `created_at` with `updated_at`, which are the same millisecond on an insert, so an update in that millisecond read as a creation — visible in `$history` and the log since the log reader was introduced. The write path now records `created` on the entry and the timestamp comparison survives only as a fallback for entries written before it; those can still be wrong inside that millisecond.

## 0.1.30 - 2026-11-18

- The default auth page uses the Studio brand: cassette mark, signal orange, Space Grotesk/Inter/JetBrains Mono, responsive light/dark layout and reduced-motion support. Email links, passwords, registration and resets have separate focused states.
- A default React component in `tapedb.auth.tsx` replaces the auth page. `dev` watches its imports, `deploy` builds its browser bundle, and `auth build` supports custom pipelines. CSS and local assets are bundled. New auth scaffolds are pre-wired; React is loaded only for a custom page. Components receive a same-origin `redirectTo` prop.

- Optional Better Auth adapter at `@tapedb/tapedb/auth`, backed by one dedicated SQLite AuthRoom for users, sessions, accounts and verification tokens. Single-use token consumption and counter increments are atomic. The official adapter suites run as part of verify.
- `defineTapeDB({ auth })` serves `/api/auth/*` and derives workspace claims from sessions and stored membership. Explicit workspace creation assigns its owner; claims cannot bootstrap membership. Owners manage roles, with last-owner protection.
- `t.belongsTo("$users")` adds managed member profiles to the workspace, using the normal taped transaction and personal-data erasure paths.
- Cloudflare Email Service mailer at `@tapedb/tapedb/email`; local auth setup captures messages in the terminal and Studio instead of sending them.
- `init --auth --email-from <address>` scaffolds verification, reset and magic-link mail, installs Better Auth, generates the auth secret, and adds the AUTH and EMAIL bindings. Deploy onboards the sender domain and keeps existing secrets. Studio has a Users page for sign-in, membership, sessions and account erasure.

## 0.1.29 - 2026-11-18

- `migrate squash` no longer refuses a run that contains a table rebuild. Adding a constraint to an existing table cannot be done in place, so the generated migration creates `<table>__rebuild`, copies the rows into it, drops the original and renames; those inserts are migration mechanics, not a backfill, and the fold now reproduces them instead of rejecting them.
- The fold expands rebuilds the way `migrate dev` does, so a net change that adds a reference or changes a type comes out as the same statements a fresh migration would contain.
- `migrate squash --name <what>` renames the folded migration, because the first migration of a run is often a name that no longer describes it.
- The model graph is a workspace view, opened from the tools beside Query, Access and History, instead of a tab inside a model. A global diagram filed under a model claimed a scope it did not have: the tab did nothing when another model was chosen.
- The graph's layout stacks each column from the heights already placed in it and centres the columns, so nodes no longer overlap; edge labels carry their own background at a readable contrast; the minimap is replaced by a footer strip with the reading key and the model and relation counts, which cannot cover a node.

## 0.1.28 - 2026-11-18

- The studio draws its own controls: one listbox replaces every native select (the field sheet, the filters, the relation picker, the role picker, the history filter and the workspace picker), with Arrow/Home/End/Escape, aria-expanded and aria-selected, and a hidden input so existing callers keep reading `value`. The checkbox keeps the real input for semantics and `.checked`, with the brand's box beside it.
- The studio has a Graph tab: React Flow renders a node per model with its fields, keys, foreign keys and types, and an edge per foreign key labelled with the field and `many → 1`, laid out by dependency depth. Clicking a node opens that model. React, React DOM, React Flow and esbuild are devDependencies and the bundle is committed as a string, so the studio is still one response with no build step and no network, and `@tapedb/tapedb` still has no runtime dependencies.
- The graph's stylesheet joins the page's single style element, because the studio ships a hash-based Content Security Policy; literal script tags inside the bundle are escaped so they cannot end the page's script element early.

## 0.1.27 - 2026-11-18

- `tapedb migrate squash --since <id>` folds that migration and everything after it into the first one, re-deriving the SQL from the snapshots at each end of the run so the result is the net change. The first migration keeps its id, so a development database that already applied the run needs no repair. A run whose net change is nothing is removed rather than left as an empty file, and a run containing a statement that touched rows is refused because a re-derived diff cannot carry it.
- The studio reads and writes `t.enum([...])`: the Structure tab shows the allowed values instead of the field's source, the field form offers the enum type with a values input, and a default outside the set is refused.
- The default control in the field form follows the type: a list for `boolean` and `enum`, a number control for `number`. A text box let the form ask for a value the field cannot hold.
- A test now parses the studio page's inline script, which nothing type-checks.

## 0.1.26 - 2026-11-18

- `t.enum([...])`: a string with a closed set of values. The column stays TEXT and the migration snapshot records only the type, so adding or removing a value needs no migration; the engine refuses a write outside the set with `invalid_value` and lists the values it accepts. `Row`, `CreateData` and `where` narrow to the union, so a typo fails in the editor before the engine sees it.
- `default`, `index`, `unique` and `optional` work on an enum as they do on a string, `default()` rejects a value outside the set, and `personal()` throws: the set is public and the check compares plaintext. A seeder reads the set from `ctx.model(name).fields[field].values`.
- Use it for sets the application owns (status, kind, channel) and not for codes an external standard owns (currency, country), where every addition would be a schema edit.

## 0.1.25 - 2026-11-18

- `@tapedb/tapedb/seed` and `npx tapedb-cli seed`: a seeder is a `tapedb.seed.ts` of plain TypeScript, and the library supplies the bookkeeping around its values. The context offers `create`, `insert`, `listIds`, `ref`, `unique`, `clear`, `model`, `rng`, `rngFor` and `written`; rows are written one transaction per 500 through the engine's own routes, so claims, access rules, the tape and the history behave as they do for a client. Declared defaults are filled in, because the engine wants every column named. A `personal()` field is refused rather than written in the clear, since the encryption key belongs to the application.
- The same `--seed` writes the same rows, and `rngFor(label)` gives a stream that depends only on its label. `rng.past()` and `rng.future()` measure from now, so pass `from` to anchor a date that has to survive tomorrow.
- `tapedb seed --workspace <uuid>` takes `--dry-run`, `--if-empty`, `--model`, `--file` and `--seed`, and refuses a target that is not localhost without `--force`. `loadSchema`'s loader is now `loadProjectModule`, so a seeder loads the same way a schema does.

## 0.1.24 - 2026-11-18

- `createdAt`, `updatedAt` and `updatedSeq` resolve on every read path, not only in `select`. A read can now order, filter and group by them, and the client's `where`, `orderBy`, `groupBy` and aggregate types accept them, so a call no longer passes the client and then fails with `unknown_attribute` at the engine. `updatedSeq` gives "what changed since" as a total order. They stay engine-owned: a create or update that names one is still refused.
- The studio's favicon carries the brand's light and dark pair and follows `prefers-color-scheme`, instead of the dark-theme colours hardcoded on a light tab strip.

## 0.1.23 - 2026-11-17

- Literal schemas report missing relation targets, missing or ambiguous hasMany inverses, invalid inverse names, and missing or invalid personal subjects in the TypeScript editor. Subject and inverse names remain precise through their builders and modifiers. Dynamic definitions still use the existing runtime validation; emitted runtime JavaScript is unchanged.


## 0.1.22 - 2026-11-17

- The studio has a History page: the transaction log, newest first and live, filterable by model, for admins and owners. Each transaction shows what it wrote per model ("task: 5,000 created"), and opens to its operations, row by row with links to the rows, and the values written. With `audit: true` it names the writer and role.
- Values in the history are shown only for models whose read rule is a role the caller meets; for a model with a filter or check read rule, only which fields were written. Personal fields never show a value. Workspaces with personal fields log whole rows after each write; the history reads those as creates, updates and deletes.
- A row's panel lists its changes (with `audit: true`), each linking to its transaction; its last write opens the same way, and so does the counter on the transaction tape.
- New route `GET /engine/workspaces/:id/log` (ADMIN or higher), described in API.md.

## 0.1.21 - 2026-11-17

- The studio has an Access page: each model's read, create, update and delete rule and the files' rules, with the roles a role rule lets through, what a filter rule narrows reads to for the signed-in caller (as a filter in words, such as `done = false`), and under `tapedb dev` each rule as written in `tapedb.schema.ts`.
- The studio can show a workspace as someone else. Under `tapedb dev`, pick any role and user id; on the deployed Worker, your own user at your role or a lower one. The data, counts, query console and Access page then show what that caller sees, and writes go through their rules. A reload starts as yourself again.
- `POST /_tapedb/claim` takes an optional `role`: a claim at the caller's own role or below it, never above (403 `role_above_membership`). The development route also takes `role` and `sub`.
- The schema endpoint reports `access` per model (filter rules evaluated for the caller), `files` rules and the `caller`.

## 0.1.20 - 2026-11-17

- The studio exports a model's rows as CSV or JSON: all of them, the ones a search or filter shows, or the selected ones. Every field is written, dates in ISO 8601, null as an empty CSV cell; CSV is RFC 4180 with a byte order mark, so spreadsheets read it as UTF-8.
- The studio imports CSV and JSON into a model. Before anything is written it checks every value against its field and lists what to fix by row, and says how many rows it creates, how many existing rows it updates (by id), and which columns it leaves out. Rows with an id are upserts, rows without one are created with the field defaults; up to 5,000 rows go in one transaction, larger files in transactions of 5,000.

## 0.1.19 - 2026-11-17

- The studio has a query console. It runs one client call as written in app code (`db.<model>.<method>({ ... })`), read as data and translated by the client's own model code, with the studio's sign-in and access rules. It suggests models, methods, arguments and fields as you type, marks where a call stops making sense, keeps recent calls, and shows results as a table, a count or the JSON the call returns.
- Writes from the console say what they change before they run: how many rows `updateMany` sets and to what, what a delete takes with it (cascade, cleared fields, or refused), or that no row has the id given.
- The model client's translation of each method lives in one place, used by the client and the console alike.
- The schema endpoint marks personal fields (`personal: { required }`) and reports their defaults.

## 0.1.18 - 2026-11-17

- The studio's table has checkboxes. Select rows, or every row shown, and delete them in one transaction.
- Before any delete, from the table or a row, the studio says what it does to rows that point at it, from each relation's `onDelete`. It also deletes rows that belong to it (cascade), clears the field on others (set null), or is refused while rows still point at it (restrict), with the counts.
- Text, number, true/false and date cells edit in place with a double-click. Edits are staged and marked until "Save changes" writes them all in one transaction, or "Discard" drops them. An arrow at the start of each row opens the row panel.
- "Columns" hides and shows columns per model; the choice is kept in the browser.
- Search finds rows whose text fields start with what you type (case sensitive), or the row with that id.
- The schema endpoint reports each relation's `onDelete` under `links[].foreignKey`.

## 0.1.17 - 2026-11-17

- With `studio` passed to `defineTapeDB`, the deployed Worker's own address (`GET /`) opens the studio instead of answering `no_route`. After deploying such a Worker, `tapedb deploy` says where the studio is.

## 0.1.16 - 2026-11-17

- The studio for deployed apps: `import { studio } from "@tapedb/tapedb/studio"` and pass it to `defineTapeDB`, and the Worker serves the studio at `/_tapedb/studio`. It signs in with the app's own session through `/_tapedb/claim`, so the identity adapter decides the role (shown as "Signed in as Owner"), and every read and write passes the app's access rules. Workspaces are opened by id, from recent ones, or with `?workspace=<id>`, and the deployed Worker lists none. The structure is read-only there. The page runs under a content security policy with hashes for its one script and one stylesheet. Without `studio` nothing is served at that path, and the page and fonts are left out of the Worker. `tapedb init` adds it to new projects.
- The schema endpoint reports each field's default.
- The studio's fonts are compiled into the package instead of read from `assets/fonts`; only the font licence ships there now.

## 0.1.15 - 2026-11-17

- The studio edits the schema. Each model has a Structure tab listing its fields: their types, relations, defaults and indexes. From there you can add, edit, rename and delete fields, and create, rename and delete models; deleting a model also removes the relations and access rules that name it. Every change is previewed first: the edit to `tapedb.schema.ts`, the migration SQL, and what it deletes, with the row count. Applying it writes the schema and the migration as `migrate dev` does, and the local database reloads with them. Only the edited entries change in the file.
- The studio's routes answer only the studio's own page: requests from another origin or host name, and writes without a JSON body, are refused. The studio now writes files, so a page on another site must not reach it.

## 0.1.14 - 2026-11-17

- The studio no longer fills the `tapedb dev` log. It checked the workspace list every 2 seconds and the open workspace every 1.5 seconds, and wrangler logged each request. Both now wait for a change: `GET /engine/workspaces/:id/status?after=<seq>` answers when a transaction lands past `seq`, or after 25 seconds, and the local workspace list does the same with `?known=<count>`. An idle studio now adds one log line per 25 seconds, and writes show up sooner.
- The studio's empty screen offers "Create a workspace" in place of a code sample. The PLAY/STOP indicator is gone. The tape and the Models heading appear once a workspace is open.

## 0.1.13 - 2026-11-17

- The studio now uses the tapedb brand from tapedb.dev. It has the cassette mark, whose hubs turn while the studio is live, signal orange, and the Space Grotesk, Inter and JetBrains Mono fonts. The fonts ship in the package, so the studio works offline; they are licensed under the OFL (`assets/fonts/OFL.txt`). A PLAY/REC indicator shows the connection. A transaction tape along the bottom steps on with every write and names it (`task.create`). Rows that just arrived or changed are tagged NEW or CHANGED. True and false values show the landing page's check and ring glyphs. The studio is dark by default and follows the docs' light theme.

## 0.1.12 - 2026-11-17

- `npx tapedb-cli dev` works in a project that has been deployed. Deploying writes `"ENVIRONMENT": "production"` into `wrangler.jsonc`, and local dev read it too, so `http://localhost:8787/` answered `no_route` and the dev claim route refused every request. `dev` now always runs as `development`. Deploys still use `production`.

## 0.1.11 - 2026-11-17

- A new studio. Models are listed with their row counts, and rows show in a table with typed columns: dates are readable, and relations show the related row's name and open it. Rows can be sorted by any column and filtered by field. Clicking a row opens it in an editor, which has a field for each type, a picker for relations, the rows that point to it, and two-step deletion. Rows can be added from the studio. A counter shows the workspace's transaction count, and the table refreshes as writes land. The studio follows the system's light or dark mode and works on a phone.
- The schema endpoint (`GET /engine/workspaces/:id/schema`) also names the field that stores each link (`links[].foreignKey`).
- During `npx tapedb-cli dev` the studio opens the most recent local workspace by itself, without asking for an id. A workspace is listed as soon as the app opens it, and the list holds every workspace with local data. Without workspaces the studio says so and opens the first one when it appears. Deployed Workers have no such list, so the studio still asks for an id there.

## 0.1.10 - 2026-11-17

- `npx tapedb-cli dev` starts the studio with the database and prints both addresses. Opening the local Worker's address (`http://localhost:8787/`) goes to the studio instead of answering `no_route`. The redirect needs dev claims, a non-production environment and a loopback studio address, so a deployed Worker never has it.

## 0.1.9 - 2026-11-17

- New package `tapedb-cli`: run `npx tapedb-cli init`, `npx tapedb-cli dev` and `npx tapedb-cli deploy`, with no flags. `npx @tapedb/tapedb` inside a project ran the project's installed copy, which could be older; `tapedb-cli` isn't installed in the project, so `npx` fetches the newest one. It runs the `@tapedb/tapedb` release of the same version.
- `init`, `dev` and `deploy` bring the project's `@tapedb/tapedb` up to the CLI's version, whatever the dependency says (`^0.1.7` included), using the project's package manager, and say so (`updated  @tapedb/tapedb 0.1.7 → 0.1.9`). Newer versions, `workspace:` and `file:` links are left alone. Before, only an exact older pin was moved, and only by `init`.
- Messages and docs name `npx tapedb-cli` commands.

## 0.1.8 - 2026-11-17

- Running `init` again with a newer tapedb moves the project's `@tapedb/tapedb` to that version when the project pins an exact older one, which an earlier `init` wrote, and says so (`updated  @tapedb/tapedb 0.1.4 → 0.1.8`). Before, the project kept the old version, so `npx @tapedb/tapedb deploy` and the deployed Worker ran it. Ranges, tags, links and newer versions are left as they are.

## 0.1.7 - 2026-11-17

- Cloud setup no longer fails with "R2 bucket creation failed … already exists, and you own it" on an account with more than 20 R2 buckets. `wrangler r2 bucket list` shows only the first 20, so setup missed buckets it had created on an earlier run and created them again. It now creates each bucket and keeps one the account already owns (Cloudflare code 10004); a bucket owned by another account, or any other failure, still stops setup.

## 0.1.6 - 2026-11-16

- A first cloud deploy no longer stops at "Secret lookup failed". Wrangler 4.163 reports a Worker that doesn't exist yet as `Worker "<name>" not found.` without the API's 10007 code, which setup didn't recognise; it now treats that answer, for the Worker being deployed, as "no secrets yet" and generates them.
- Setup recognises existing R2 buckets, and a missing Worker, when Wrangler colours its output. A second run after a failed first deploy reuses the buckets it created.


## 0.1.5 - 2026-11-16

- Setup uses arrow-key menus with visible choices and cancellation. Choosing cloud setup proceeds to deployment without asking the same question again. Standalone deploy has one explicit Deploy now confirmation.


## 0.1.4 - 2026-11-16

- Interactive project setup installs TapeDB and Wrangler, offers local development or cloud deployment, and ignores local secrets.
- Deployment selects the Cloudflare account, reuses existing buckets and secrets, creates missing resources and uploads generated secrets with the Worker.


## 0.1.3 - 2026-11-16

### Fixed

- Loading a schema before installing the package resolves missing TapeDB
  imports through the CLI's own build without rewriting schema values.
  Package-name strings used as field defaults remain unchanged, and relative
  helper modules can resolve their own TapeDB imports too.

### Documentation

- `init` prints local installation, development and studio commands before
  the Cloudflare bucket and secret setup required for deployment.

## 0.1.2 - 2026-11-16

### Fixed

- `npx @tapedb/tapedb init` in a directory with no `node_modules` stopped before
  writing the first migration: the schema it writes imports the package by name,
  and that name cannot resolve from a project that has not installed it. `init`
  now retries the load against the CLI's own build, so the documented first
  command produces `tapedb/migrations/0002_entities.sql` as it says it does. The
  packed-consumer smoke covers the case by running `init` from outside the
  project, the way `npx` does.
- A schema that genuinely cannot resolve the package now says so, and names the
  install command, instead of reporting a schema error.

### Documentation

- The quickstart installs the library as well as scaffolding it: the Worker that
  `init` writes imports `@tapedb/tapedb/worker`, so the project needs it to build
  and deploy.

## 0.1.1 - 2026-11-16

### Documentation

- The `move` example gave `--url https://db.example.com`. `example.com` is
  reserved for documentation (RFC 2606), so that host never exists, and it is
  not the shape `tapedb init` produces: a deployed Worker answers on
  `https://tapedb-app.<account-subdomain>.workers.dev` unless a custom domain is
  attached. The example now uses that shape and says what `--url` refers to.
- The `client({ url })` comment pointed at `api.example.com`, in the shipped
  declarations and on the generated API pages.
- `verify` gains `test:docs`, which fails when a reserved example domain appears
  in a file the tarball ships.

## 0.1.0 - 2026-11-16

### Security

- The Worker refused `/move/*`, `/storage/*` and writes to `/files`, but a
  doubled slash in the request path (`/engine/workspaces/<id>//x/files`)
  reached them: the room URL was resolved relative to the path, so `//x/...`
  became a different URL. An editor could record an index entry pointing at
  any stored object and then read or delete it through the file routes; an
  owner could call the internal move controls. The room URL is now built from
  the path as is, a path with an empty segment outside `/files/` answers 404,
  the index accepts only objects stored under the file's own path, and every
  client `x-tapedb-*` header is removed before forwarding.
- `TAPEDB_CLAIM_SECRET` must be at least 32 bytes. A shorter secret could be
  recovered offline from any claim and used to forge others; signing and
  verifying now refuse it, and the claim routes answer 500
  `claim_secret_missing`. `tapedb init` already generates 32 random bytes.

### Changed

- Requests made while a workspace is being restored from R2 (503
  `workspace_recovering`) wait it out: the client retries reads, writes and
  file requests as `Retry-After` says, for up to a minute.
- A workspace whose move state R2 cannot read at boot (after three tries)
  answers 503 `workspace_recovering` and boots again on the next request,
  instead of resetting with an exception.
- The ops hash of each write (FNV-1a 64) is computed without a BigInt step
  per byte; digests are unchanged.
- Recovery reads each log entry stored in parts as its own unit and may
  stop before it, so a segment holding many large writes is no longer one
  long step.
- Recovery applies consecutive whole-row log entries (imports, and every
  write to a model with personal fields) under one foreign-key switch and
  one check, and none for entries the snapshot already holds. Before, each
  entry synced storage twice and checked every table. A whole-row entry in
  parts may stop between its parts like any other.
- Recovery applies a large log entry a part at a time, with its progress
  kept between steps, and new log entries store their ops in parts of
  256 KiB (was 1 MiB). A restore under way continues on alarms rather than in
  a later boot, and each step stops before a unit as slow as the slowest so
  far would overrun Cloudflare's 30 s of CPU.
- A restore from R2 keeps its progress when an R2 read fails and resumes
  5 seconds later. A restore that fails at boot leaves the workspace answering
  503 `workspace_recovering` while alarms retry, instead of an exception on
  every request.
- `$broadcast(topic).send()` and `useBroadcast`'s `send` return
  `boolean | "queued"`: a send while disconnected is queued, not dropped
  (experimental API).
- Offline retries have no age limit. Transaction receipt ids, sequences and
  times remain for the workspace lifetime; operation hashes are removed after
  half the history retention. Reusing an id with a different body conflicts
  while its hash exists and acknowledges the original write afterwards.
  Snapshots and recovery preserve receipts with removed hashes. Legacy
  upgrades and restores retain a fixed safety boundary for missing receipts.

### Added

- `tapedb migrate rollback [--to <id>]` writes the migration back to an
  earlier schema: renames undone with their values, additions removed with
  `--accept-data-loss`, drops refused. It lists the schema edits that make
  `migrate check` pass. The schema after each migration is kept in
  `tapedb/snapshots/<id>.json`.
- Reads over several workspaces: `db.$across(ids, { getToken })` with
  `findMany`, `findFirst`, `findPage` and `count`, merged in `orderBy` order,
  rows tagged with `workspaceId`, page cursors per workspace, live through
  `subscribe` and `useLive`, and `AcrossError` with the partial result when a
  workspace fails.
- Opt-in write audit: `defineTapeDB({ audit: true })` records each write's
  `sub` and role in the log and its R2 lines, restored by recovery, and a
  per-row history read with `db.$history({ model, id })` (admins and owners,
  `GET /engine/workspaces/:id/history`), pruned with the history retention.
  Engine migration `tapedb_0010_tx_audit`; error code `audit_disabled`.
- Broadcasts survive a dropped connection: sends made while the socket is
  down wait (100 per topic, 60 s) and go out after reconnecting, and the
  workspace keeps the last `topics.replaySeconds` (default 60, at most 1,000
  messages) of each topic, replayed in order to a listener that rejoins.
  Messages carry a per-topic `seq`; `topic:join { since }` answers
  `topic:joined { seq }`. Engine migration `tapedb_0009_topic_buffer`.
- Personal string and JSON fields with per-subject encryption, owner key
  erasure, nullable erased reads, live refresh and resumable encryption of
  existing rows. Queries and exports decrypt; durable history holds ciphertext.
- Quiet workspaces replace receipt-bearing snapshots after hash pruning, so
  old operation hashes leave R2 within retention without another user write.

- `tapedb move --to eu|fedramp|none`: resumable relocation of workspaces,
  durable history, receipt ids and indexed files. Sources freeze writes,
  destinations refuse existing data, and traffic switches before source
  cleanup. Optional discovery lists original R2 workspace prefixes.
- Owner-only NDJSON import into empty workspaces, staged and committed
  atomically with replayable logs, preserved timestamps and file metadata.
- File byte versions keep in-flight uploads from overwriting files during a
  move. Large copies use streamed R2 range bodies and multipart uploads.

- Built-in claim limits, on by default: `identity.limits` with exact, global
  token buckets per caller IP (300 per 60 s, before the session lookup) and per
  subject (30 per 60 s, after it), kept in limiter Durable Objects of the
  workspace class (no new binding). Buckets are keyed by HMACs, never the IP or
  subject. Past a limit: 429 `rate_limited` with `Retry-After`. `limits: false`
  turns them off; `allowRequest` still runs, after the IP limit.
- Per-file access rules: `schema(models, { files: { read, write, delete } })`
  with `role()`, `fileCheck()` over the caller and the file, or
  `attachedTo(model, path => id)` to make a file follow its row's rules. The
  workspace decides every file operation before bytes move and lists only
  readable files. The index records each file's uploader (`uploadedBy`,
  engine migration `tapedb_0006_file_uploader`).
- A workspace's status reports `durability`: its last sequence, how far the
  log has reached R2, the snapshot base and the last flush error.
- Real CI for the frozen install, typecheck, tests, build, package smoke and a
  full-history secret scan on Node 22.18 or newer.
- Security policy, code of conduct, issue and pull-request templates, and
  dependency update configuration.
- Release gates and a documented list of product limitations.
- `homepage`, `packageManager` and provenance publishing metadata.

### Fixed

- The IndexedDB outbox waits for the transaction to commit before acknowledging
  persistence. If a put succeeds but its transaction aborts, the entry remains
  in the fallback queue, including after IndexedDB becomes readable again.
  Removing or clearing entries also clears their fallback copies.
- Packed consumers can emit TypeScript declarations for the generated schema
  and Worker. Public type-only names (`ModelOptions`, `TapeDBSchema`,
  `BundledWorkspaceMigration`, `TapeDBRoom`) keep private names out of inferred
  consumer exports. The room has no new runtime export.
- `init` and the starter explain bucket creation and both deployment secrets;
  generated configurations enable logs and traces.

### Release validation

- `node scripts/e2e.mjs` runs the packed consumer's workerd scenarios and the
  migration, workspace-erasure and R2-recovery drills.
- Chromium tests exercise an offline write across a full page reload,
  transaction replay, workspace isolation and abort-after-success persistence.
- Package smoke tests compile consumer declarations in default npm, CommonJS
  and ESM projects. IndexedDB abort and fallback regressions have unit coverage.

### Fixed

- Personal fields: `aggregate`/`groupBy` accepted them, returning ciphertext
  envelopes (with the subject's pseudonymous hash) as group keys and min/max;
  they are refused like filters and ordering. The decrypted-value cache had no
  bound and could exhaust a Durable Object's memory; it is now capped (8 M
  UTF-16 units, least recently used out), and a read larger than the cap still
  completes. Receipt and log hashes of transactions carrying personal values
  were a plain hash of the plaintext, guessable for short values after the
  subject's erasure; they are an HMAC under `TAPEDB_KEY_SECRET`.
- A workspace whose restore from R2 took longer than 30 seconds could never
  recover, and could be served half restored: recovery ran inside the Durable
  Object's boot, which Cloudflare resets after 30 seconds, and the reset left
  restored rows that the next boot took for a populated workspace (rows
  present, sequence 0). Recovery now commits its progress per snapshot chunk
  and log segment, spends at most 15 seconds per boot, continues on alarms,
  and resumes a run that was cut off. Until it is complete the workspace
  answers 503 `workspace_recovering`.
- A socket's live queries, presence and topics lived in its attachment,
  which Cloudflare caps at 16 KiB: past that (a few dozen ordinary live
  queries on one client, or one large one) every subscribe failed. They now
  move to the workspace's storage when they outgrow it.
- Socket messages above 64 KiB were refused. There is no TapeDB bound now:
  the client sends large messages in parts the workspace joins, and topic
  messages in parts the workspace relays as they come, so a broadcast of any
  size reaches its listeners.
- `executeQuery` compiled the caller's read rules but ran the query without
  them, so a `filter()` or `check()` read rule did not hide rows. No route
  used it (routes use `executeQueryWithPageInfo`, which was correct); it now
  applies the rules.
- A transaction log entry over 10 MB could never reach R2: its multipart
  upload cut parts at line ends, so they differed in size, and R2 refuses
  that. Parts are now cut at exactly 5 MiB of encoded bytes.
- The durability pass flushed one ~1 MB log segment per alarm, every 30
  seconds, so a workspace writing faster than that fell further behind R2
  with every write and could lose its newest writes in a wipe. A pass now
  drains the backlog (up to 20 seconds), and a failed flush is logged as
  `workspace_flush_failed` instead of being retried silently.
- The scratch table that staged queries use is recreated after an erase or a
  recovery reset, which drop every table while the room keeps running.

### Changed

- Files of any size upload. `$files.upload` sends files past 16 MiB as an R2
  multipart upload in 16 MiB parts, through new `?uploads` / `?uploadId=`
  forms of the file route, and abandons the upload if a part fails. One
  request still carries at most 25 MiB (`MAX_UPLOAD_BYTES`). Oversized
  requests now answer `upload_too_large` instead of `file_too_large`, and
  the client's `MAX_STORAGE_UPLOAD_BYTES` is replaced by `UPLOAD_PART_BYTES`.

- `updateMany` and `deleteMany` are queued offline and applied optimistically,
  like single-row writes: the cache changes the rows it holds that certainly
  match (a three-valued local evaluation of the filter, checked against the
  engine on random rows and filters), and the engine settles the rest. While
  queued the result is `{ count, queued: true }`.
- **Breaking:** `updateMany` and `deleteMany` write every matching row in one
  transaction, however many match: they commit whole or not at all. Before,
  past 1000 rows they committed in separate 1000-row transactions and a
  failure left the earlier batches written. `BulkWriteError` is gone; a failed
  bulk write rejects like any write. The filter is resolved once, before the
  write; rows are checked, applied and logged a chunk at a time, and the log
  stores them compactly (ids and values once), in parts when an entry is
  larger than a Durable Object row holds, flushed to R2 as their own object.
- Any transaction, not only a bulk write, can be larger than one Durable
  Object row: its log entry is stored in parts.
- A model whose read rule is a function can be the target of a relation
  filter: the linked rows are read, the rule applied, and only the rows it
  shows count. Before, such a filter was refused.
- `select` and `include` combine at one level: the selected fields plus the
  included relations.
- Relation filters and nested creates are typed at every depth, not one
  level; a wrong field four hops down is a type error. `bun run typecheck`
  now also compiles type tests in `test/types`.
- Relation filters nest without limit and filters can be any length. A Durable
  Object's SQLite refuses expressions deeper than 100 and very long statements,
  which capped relation filters at about eight hops and failed `OR`s of a few
  thousand branches; past a few hops, or past that length, the engine now runs
  part of the filter first into a scratch table and tests membership in it.
- The public API is frozen and documented in `API.md`: every export is stable,
  experimental (`aggregate`, `groupBy`, `$broadcast`, `useBroadcast` and the
  `topics` option) or internal. `test/api-surface.test.ts` checks exports,
  signatures, the CLI usage and the error codes against `api/surface.json`.
- **Breaking:** the `@tapedb/tapedb/cli` subpath export is gone; run the CLI with
  `npx @tapedb/tapedb`. `@tapedb/tapedb` no longer exports the Worker `Env` type (import it
  from `@tapedb/tapedb/worker`). `@tapedb/tapedb/worker` no longer exports `WorkspaceRoom`
  (use `defineTapeDB(...).WorkspaceRoom`, as `tapedb init` writes),
  `authenticateEngineRequest`, `encodeTrustedRoleClaim`, `extractClaimToken`,
  `TRUSTED_CLAIM_HEADER`, `mintClaim`, `mintDevClaim` or
  `MintClaimDependencies`; mint claims with `signRoleClaim`.
- Removed the unused `SERVICE_VERSION`, `ENABLE_SMOKE` and `ALLOWED_ORIGINS`
  settings and the never-produced `duplicate_tx` error code.

- File uploads now read the request stream with a hard 25 MB limit instead of
  buffering an unbounded body before checking its size.
- The package version is `0.1.0` for the private preview. The package remains
  `private` and unpublished until the release gates are satisfied.

### Security

- The public claim route can be rate-limited: `ClaimIdentity` takes an
  optional `allowRequest(key)`, checked before the session lookup. SECURITY.md
  already recommended this, but `defineTapeDB` never passed a limit to the
  route, and since the freeze no exported function could set one. The API
  snapshot now scans all of `src` for error codes; it had missed the claim
  route's `rate_limited`, `rate_limit_unavailable`, `not_a_member`,
  `session_lookup_failed` and `membership_lookup_failed`.
- The workspace file index now checks roles: clients can list it with MEMBER
  or higher and can no longer write it directly; the room checks the claim
  itself as well. Before, any claim holder could list, add or remove index
  entries. (#65)
- Serve uploaded bytes with `X-Content-Type-Options: nosniff` and a sandboxing
  Content-Security-Policy, so a user-controlled HTML or SVG content type cannot
  execute script from the application origin.
- Documented the claim, workspace, file and erasure model, including operator
  responsibilities and the Cloudflare point-in-time recovery caveat.
