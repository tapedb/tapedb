# What TapeDB's work costs

A Durable Object is billed for every row and index entry written ($1 per
million past the plan's 50 million a month) and read ($0.001 per million past
25 billion). The rows below are counted in workerd by `bun scripts/cost.ts`, on
a model with no indexes of its own. Each `index()` or `unique()` field adds at least
one row to an insert, a delete and a change of that field.

| Work | Rows written | Of which yours |
| --- | --- | --- |
| Insert, with a client transaction id | 6 | 2 (the row and its id) |
| Update or delete | 5 | 1 |
| An update that changes no value | 5 | 1 (`updatedAt` moves) |
| 100 inserts in one transaction | 204 | 200 |
| With `audit: true`, each row changed | +1 | |
| `limits.writes` | +1 a transaction for each budget it counts against | |
| A retry the workspace recognises | 0 | |
| A refused write | up to 2, rolled back | |
| Presence, joining a topic, reconnecting | 0 | |
| A topic message, `replaySeconds` above 0 | 3 (one when it leaves the buffer) | |
| A topic message, `replaySeconds: 0` | 1 | |
| A snapshot, workspace up to 8 MB | about 5 | |
| A snapshot, larger workspace | every row of it, at most once per half its size in transactions | |
| History ageing out, 15 days after a write | 2 | |
| A quiet workspace, 60 days | under 50, 6 alarms | |

Put writes that belong together in one transaction: the four bookkeeping rows
are per transaction, not per row.

A workspace nobody uses still runs alarms until its history has aged out, up to
the retention after its last write. Erase a workspace you are done with
(`tapedb erase`); test and benchmark workspaces above all.

R2 gets a log segment and a manifest at most every 30 seconds while a workspace
is written to, and a snapshot's chunks of 500 rows every 1,000 transactions.

Logs and traces are billed by size, not by event. In the on-sale drill the
traces were six times the size of the logs. Leave
`observability.traces` off and turn it on to look at something.

## Which options to use

| App | Set | Leave out unless it needs them |
| --- | --- | --- |
| CMS or CRUD, with a public site | the published content served from cache | live queries for visitors, presence, topics, `shards.auto`, `audit` |
| Realtime collaboration | `realtime.authorize`, `maxPresenceRooms`, `replaySeconds: 0` where a missed message does not matter | `audit`, `shards.auto` |
| Money, tickets, stock | a client transaction id on every write, the default R2 storage, `audit` if you must show who changed what, `limits.writes` | `shards.auto` until one object is measured to be too small |
| Development and tests | `tapedb dev`, SQLite-only storage | anything that deploys |

`limits.writes` bounds one workspace. Where anyone can open a workspace, bound
how many there can be as well: a rate limit on opening one, a cap on how many
are open, and an erase when they expire.

No option caps a bill. Cloudflare's spending limits do, per product and for the
whole account, with a delay, and by stopping every app on it.
