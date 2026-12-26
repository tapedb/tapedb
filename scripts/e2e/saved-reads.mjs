// A till that restarts without a network: saved rows and queued sales, then the real rows, in workerd.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { createClient, MemoryOutbox, MemorySavedReads } from "@tapedb/tapedb";
import { BASE, s, until } from "./common.mjs";

const workspace = randomUUID();
const store = new MemorySavedReads();
const outbox = new MemoryOutbox();
const network = { up: true };
const realFetch = globalThis.fetch;
globalThis.fetch = (...args) => (network.up ? realFetch(...args) : Promise.reject(new TypeError("fetch failed")));
const open = () => createClient({ schema: s, url: BASE, workspace, userId: "dev-user", outbox, savedReads: { models: ["task", "column", "board"], store } });
const watch = (query) => {
  const seen = [];
  query.subscribe((state) => seen.push(state));
  return { seen, get last() { return seen.at(-1); } };
};
const titles = (view) => (view.last.data ?? []).map((row) => row.title);
const query = (db) => db.task.findMany({ orderBy: { title: "asc" }, include: { column: true } });

const first = open();
await first.task.create({ data: { id: "a", title: "a" } });
await first.task.create({ data: { id: "b", title: "b" } });
const before = watch(query(first));
await until(() => titles(before).join() === "a,b", "the rows live", before.seen);
await until(() => store.values.size === 1, "the rows saved");
first.$close();

// Offline: a new client over the same disk.
network.up = false;
const offline = open();
const saved = watch(query(offline));
await until(() => saved.last.stale === true, "the saved rows", saved.seen);
assert.deepEqual(titles(saved), ["a", "b"]);
assert.ok(saved.last.savedAt <= Date.now());
await assert.rejects(async () => { await offline.task.findMany({}); }, /fetch failed/);
for (const id of ["c", "d", "e"]) assert.equal((await offline.task.create({ data: { id, title: id } })).status, "queued");
offline.$close();

const restarted = open();
const queued = watch(query(restarted));
await until(() => titles(queued).length === 5, "the saved rows with all three writes", queued.seen);
assert.equal(queued.last.stale, true);

// Someone else deletes a row meanwhile; then this one is back online.
network.up = true;
const other = createClient({ schema: s, url: BASE, workspace, userId: "dev-user", outbox: new MemoryOutbox() });
await other.task.delete({ where: { id: "a" } });
restarted.$disconnect();
restarted.$reconnect();
await until(() => queued.last.stale === undefined && titles(queued).join() === "b,c,d,e", "the server's rows", queued.seen);
await restarted.$flush();
assert.equal((await outbox.list(workspace)).length, 0);
await until(() => titles(queued).join() === "b,c,d,e", "the same rows once sent", queued.seen);
assert.deepEqual((await other.task.findMany({ orderBy: { title: "asc" } })).map((row) => row.title), ["b", "c", "d", "e"]);

await restarted.$clearSavedReads();
assert.equal(store.values.size, 0);
restarted.$close();
other.$close();
globalThis.fetch = realFetch;
console.log("drive-saved-reads: ok");
