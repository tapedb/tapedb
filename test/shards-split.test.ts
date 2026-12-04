/**
 * Splitting a shard (ADR 0002, phase 1, step 4b), on real rooms behind the
 * real Worker: rows and receipts move to a new shard, the directory is
 * stored with the next epoch, reads and writes find every row where it now
 * lives, and the new shard rebuilds from its own log in R2.
 */

import { Database } from "bun:sqlite";
import { SHARDS_HEADER } from "../src/shards/moved";
import { afterEach, describe, expect, mock, test } from "bun:test";

import { WORKSPACE_ROLE_LEVELS } from "../src/claims";
import { signRoleClaim } from "../src/mint";
import { model, role, schema, t } from "../src/schema";
import { shardName } from "../src/engine/r2-keys";
import { HASH_SPACE, hashKey, shardForKey, type ShardDirectory } from "../src/shards/directory";
import { useStoredDirectorySource } from "../src/shards/router";
import { readStoredDirectory } from "../src/shards/stored";
import { durableObjectSqlExecutor } from "../src/engine/tx-sql";
import { colocationProblems, planSplit, releaseReceiving, splitReceiving, SPLIT_RECEIVING_TABLE } from "../src/shards/split";
import { FakeR2Bucket } from "./fixtures/test-support";
import { FakeRoomContext } from "./fixtures/room-harness";
import { MemoryVectorIndex } from "../src/engine/vector-index/memory";
import { shardsCommand } from "../src/cli/shards";

class MockDurableObject {
  constructor(protected ctx: unknown, protected env: unknown) {}
}
mock.module("cloudflare:workers", () => ({ DurableObject: MockDurableObject }));
const { defineTapeDB } = await import("../src/worker/index");

const SECRET = "shards-split-test-secret-long-enough-32";
const WS = "0190a5b2-7c3d-4e8f-9a0b-1c2d3e4f5a99";
const anyone = { read: role("member"), create: role("member"), update: role("member"), delete: role("member") } as const;

const app = defineTapeDB({
  schema: schema({
    message: model({ room: t.string(), body: t.string(), n: t.number() }).partitionBy("room").access(anyone),
  }),
});

type Room = InstanceType<typeof app.WorkspaceRoom>;

function harness(worker = app, extraEnv: Record<string, unknown> = {}, roomOptions: Record<string, unknown> = {}) {
  const data = new FakeR2Bucket();
  const rooms = new Map<string, { context: FakeRoomContext; room: Room; db: Database }>();
  const hooks: { beforeAccept?: (shard: string) => void | Promise<void> } = {};
  const open = (name: string) => {
    let entry = rooms.get(name);
    if (entry === undefined) {
      const db = new Database(":memory:");
      const context = new FakeRoomContext(db, name);
      entry = { context, db, room: new worker.WorkspaceRoom(context as never, env as never, roomOptions as never) as Room };
      rooms.set(name, entry);
    }
    return entry;
  };
  const env = {
    DATA: data,
    FILES: new FakeR2Bucket(),
    TAPEDB_CLAIM_SECRET: SECRET,
    ENVIRONMENT: "development",
    ...extraEnv,
    WORKSPACE: {
      idFromName: (name: string) => name,
      // A stub forwards fetch and RPC calls, as a Durable Object stub does.
      get: (name: string) => new Proxy({}, {
        get: (_target, method: string) => async (...args: unknown[]) => {
          const entry = open(name);
          await entry.context.ready;
          if (method === "fetch") {
            const [input, init] = args as [Request | string, RequestInit | undefined];
            return entry.room.fetch(typeof input === "string" ? new Request(input, init) : input);
          }
          if (method === "acceptSplitRows") await hooks.beforeAccept?.(name);
          return (entry.room as unknown as Record<string, (...a: unknown[]) => unknown>)[method]!(...args);
        },
      }),
    },
  } as never;
  const call = async (path: string, body?: unknown, level: number = WORKSPACE_ROLE_LEVELS.MEMBER, method?: string, sub = "u") => {
    const { token } = await signRoleClaim(SECRET, { sub, workspaceId: WS, role: level });
    return worker.worker.fetch(
      new Request(`https://tapedb.test/engine/workspaces/${WS}${path}`, {
        method: method ?? (body === undefined ? "GET" : "POST"),
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      }),
      env,
      {} as ExecutionContext
    );
  };
  const insert = (id: string, room: string, n: number, clientTxId = `tx-${id}`) =>
    call("/transact", { txId: crypto.randomUUID(), clientTxId, ops: [{ op: "insert", namespace: "message", id, key: room, values: { room, body: `hello ${n}`, n } }] });
  const split = (body: unknown = {}) => call("/shards/split", body, WORKSPACE_ROLE_LEVELS.OWNER);
  const room = (name: string) => { const entry = open(name); return entry.context.ready.then(() => entry.room); };
  const rowsOn = (name: string) => (rooms.get(name)?.db.query("SELECT id, room FROM message ORDER BY id").all() ?? []) as Array<{ id: string; room: string }>;
  const viaFetch = (input: Request | string | URL, init?: RequestInit) => worker.worker.fetch(new Request(input as string, init), env, {} as ExecutionContext);
  return { data, rooms, hooks, call, insert, split, rowsOn, open, room, viaFetch };
}

const roomKeys = Array.from({ length: 12 }, (_, i) => `room-${i}`);

describe("splitting a shard", () => {
  afterEach(() => useStoredDirectorySource());

  test("moves the upper half of the control shard's rows to a new shard and stores the next directory", async () => {
    useStoredDirectorySource();
    const h = harness();
    for (let i = 0; i < 48; i++) expect((await h.insert(`m${String(i).padStart(2, "0")}`, roomKeys[i % 12]!, i)).status).toBe(200);

    const response = await h.split();
    const body = (await response.json()) as { ok: boolean; shard: string; moved: number; epoch: number; ranges: ShardDirectory["ranges"] };
    expect(response.status).toBe(200);
    expect(body).toMatchObject({ ok: true, shard: shardName(WS, 1), epoch: 1 });
    expect(body.ranges).toEqual([{ from: 0, shard: WS }, { from: HASH_SPACE / 2, shard: shardName(WS, 1) }]);
    const stored = (await readStoredDirectory(h.data as never, WS))!.directory;
    expect(stored.epoch).toBe(1);

    // Every row is on exactly the shard that owns its key, and none is lost.
    const source = h.rowsOn(WS);
    const target = h.rowsOn(shardName(WS, 1));
    for (const row of source) expect(shardForKey(stored, row.room)).toBe(WS);
    for (const row of target) expect(shardForKey(stored, row.room)).toBe(shardName(WS, 1));
    expect(source.length + target.length).toBe(48);
    expect(target.length).toBe(body.moved);
    expect(target.length).toBeGreaterThan(0);
    expect(source.length).toBeGreaterThan(0);

    // Reads merge both shards; writes land on the new owner.
    const read = (await (await h.call("/query", { query: { message: { $: { order: { n: "desc" }, limit: 3, count: true } } } })).json()) as { data: { message: Array<{ n: number }> }; pageInfo: { message: { count: number } } };
    expect(read.data.message.map((m) => m.n)).toEqual([47, 46, 45]);
    expect(read.pageInfo.message.count).toBe(48);
    const upper = roomKeys.find((key) => hashKey(key) >= HASH_SPACE / 2)!;
    expect((await h.insert("after", upper, 99)).status).toBe(200);
    expect(h.rowsOn(shardName(WS, 1)).some((row) => row.id === "after")).toBe(true);
  });

  test("a write retried after the split is recognised on the shard its row moved to", async () => {
    useStoredDirectorySource();
    const h = harness();
    const upper = roomKeys.find((key) => hashKey(key) >= HASH_SPACE / 2)!;
    expect((await h.insert("once", upper, 1, "retry-me")).status).toBe(200);
    expect((await h.split()).status).toBe(200);
    const again = await h.insert("once", upper, 1, "retry-me");
    expect(again.status).toBe(200);
    expect(((await again.json()) as { result: { deduped?: boolean } }).result.deduped).toBe(true);
    expect(h.rowsOn(shardName(WS, 1)).filter((row) => row.id === "once")).toHaveLength(1);
  });

  test("a shard splits again, and the new shard can be split too", async () => {
    useStoredDirectorySource();
    const h = harness();
    for (let i = 0; i < 40; i++) await h.insert(`r${i}`, `k${i}`, i);
    expect((await h.split()).status).toBe(200);
    expect((await h.split({ shard: shardName(WS, 1) })).status).toBe(200);
    const third = (await (await h.split()).json()) as { epoch: number; ranges: ShardDirectory["ranges"] };
    expect(third.epoch).toBe(3);
    expect(third.ranges.map((r) => r.shard)).toEqual([WS, shardName(WS, 3), shardName(WS, 1), shardName(WS, 2)]);
    const all = [WS, shardName(WS, 1), shardName(WS, 2), shardName(WS, 3)].flatMap((name) => h.rowsOn(name).map((row) => ({ ...row, name })));
    expect(all).toHaveLength(40);
    const stored = (await readStoredDirectory(h.data as never, WS))!.directory;
    for (const row of all) expect(shardForKey(stored, row.room)).toBe(row.name);
    const count = (await (await h.call("/query", { query: { message: { $: { limit: 0, count: true } } } })).json()) as { pageInfo: { message: { count: number } } };
    expect(count.pageInfo.message.count).toBe(40);
  });

  test("a split that stopped part-way publishes nothing, takes writes meanwhile, and goes on by itself", async () => {
    useStoredDirectorySource();
    const h = harness();
    for (let i = 0; i < 30; i++) await h.insert(`p${i}`, `key-${i}`, i);
    let fail = true;
    h.hooks.beforeAccept = () => { if (fail) throw new Error("the new shard went away"); };
    const stopped = await h.split();
    expect(stopped.status).toBe(503);
    expect(((await stopped.json()) as { error: { code: string } }).error.code).toBe("shard_splitting");
    expect(await readStoredDirectory(h.data as never, WS)).toBeNull();
    // The copy holds no writes: only the last step does.
    expect((await h.insert("during", "key-0", 0)).status).toBe(200);
    expect((await h.call("/query", { query: { message: { $: { limit: 0, count: true } } } })).status).toBe(200);
    fail = false;
    // Nobody asks again: the shard's alarm resumes it.
    await h.rooms.get(WS)!.room.alarm();
    const stored = (await readStoredDirectory(h.data as never, WS))!.directory;
    expect(stored.epoch).toBe(1);
    const everything = [...h.rowsOn(WS).map((row) => ({ ...row, on: WS })), ...h.rowsOn(shardName(WS, 1)).map((row) => ({ ...row, on: shardName(WS, 1) }))];
    expect(everything).toHaveLength(31);
    for (const row of everything) expect(shardForKey(stored, row.room)).toBe(row.on);
    expect((await h.insert("unblocked", "key-0", 0)).status).toBe(200);
    // The triggers that noted writes during the copy are gone.
    expect(h.rooms.get(WS)!.db.query("SELECT name FROM sqlite_master WHERE name LIKE '%tapedb_split_a%' OR name = '_tapedb_split_dirty'").all()).toEqual([]);
  });

  test("a split whose last step fails takes writes again at once and goes on by itself soon", async () => {
    useStoredDirectorySource();
    const h = harness();
    for (let i = 0; i < 30; i++) await h.insert(`q${i}`, `key-${i}`, i);
    // Storing the directory fails once with a storage error, inside the last step.
    const put = h.data.put.bind(h.data);
    let fail = true;
    h.data.put = (async (key: string, ...rest: unknown[]) => {
      if (fail && key.endsWith("shards.json")) { fail = false; throw new Error("put: Unspecified error (0)"); }
      return (put as (k: string, ...r: unknown[]) => Promise<unknown>)(key, ...rest);
    }) as typeof h.data.put;
    const stopped = await h.split();
    expect(stopped.status).toBe(503);
    expect(await readStoredDirectory(h.data as never, WS)).toBeNull();
    // Not held behind the split that stopped.
    expect((await h.insert("right-after", "key-1", 1)).status).toBe(200);
    // The alarm, due within a second, finishes it.
    const context = h.rooms.get(WS)!.context as unknown as { alarmAt?: number | null; storage?: { getAlarm?: () => Promise<number | null> } };
    const due = (await context.storage?.getAlarm?.()) ?? context.alarmAt ?? null;
    expect(due).not.toBeNull();
    expect(due! - Date.now()).toBeLessThanOrEqual(1_000);
    await h.rooms.get(WS)!.room.alarm();
    const stored = (await readStoredDirectory(h.data as never, WS))!.directory;
    expect(stored.epoch).toBe(1);
    const everything = [...h.rowsOn(WS), ...h.rowsOn(shardName(WS, 1))];
    expect(everything).toHaveLength(31);
  });

  test("rows written while the directory is stored go across before writes are held; the last of them carry the release", async () => {
    useStoredDirectorySource();
    const h = harness();
    for (let i = 0; i < 30; i++) await h.insert(`c${i}`, `key-${i}`, i);
    // Every batch the new shard takes: how many rows, whether it releases, and whether writes were held.
    const batches: Array<{ rows: number; release: boolean; fenced: boolean }> = [];
    let releaseCalls = 0;
    h.hooks.beforeAccept = async () => {
      const room = h.rooms.get(shardName(WS, 1))!.room as unknown as { acceptSplitRows(b: { rows: unknown[]; release?: boolean }): Promise<number>; releaseSplit(i: unknown): Promise<boolean>; watched?: boolean };
      if (room.watched) return;
      room.watched = true;
      const accept = room.acceptSplitRows.bind(room);
      room.acceptSplitRows = async (batch) => {
        const source = h.rooms.get(WS)!.room as unknown as { splitRecord: { state: string } | null };
        batches.push({ rows: batch.rows.length, release: batch.release === true, fenced: source.splitRecord?.state === "fencing" });
        return accept(batch);
      };
      const release = room.releaseSplit.bind(room);
      room.releaseSplit = async (input) => { releaseCalls += 1; return release(input); };
    };
    // While the directory is stored, 200 rows are written on keys of both halves.
    const put = h.data.put.bind(h.data);
    h.data.put = (async (key: string, ...rest: unknown[]) => {
      const done = await (put as (k: string, ...r: unknown[]) => Promise<unknown>)(key, ...rest);
      if (key.endsWith("shards.json")) for (let i = 0; i < 200; i++) await h.insert(`late${i}`, `key-${i % 12}`, i);
      return done;
    }) as typeof h.data.put;
    expect((await h.split()).status).toBe(200);
    const fenced = batches.filter((batch) => batch.fenced);
    // Inside the fence: one call, at most the last few rows, and it releases.
    expect(fenced).toHaveLength(1);
    expect(fenced[0]!.rows).toBeLessThanOrEqual(20);
    expect(fenced[0]!.release).toBe(true);
    expect(releaseCalls).toBe(0);
    expect([...h.rowsOn(WS), ...h.rowsOn(shardName(WS, 1))]).toHaveLength(230);
  });

  test("a shard that wakes after release sees an empty receiving table as released", () => {
    const context = new FakeRoomContext(new Database(":memory:"), shardName(WS, 1));
    const sql = durableObjectSqlExecutor(context.storage as never);
    expect(splitReceiving(sql)).toBe(false);
    sql.exec(`CREATE TABLE "${SPLIT_RECEIVING_TABLE}" (id TEXT NOT NULL)`);
    sql.exec(`INSERT INTO "${SPLIT_RECEIVING_TABLE}" (id) VALUES ('copy')`);
    expect(splitReceiving(sql)).toBe(true);
    releaseReceiving(sql);
    expect(splitReceiving(sql)).toBe(false);
  });

  test("a split keeps a recovery alarm armed before advertising its new shard", async () => {
    useStoredDirectorySource();
    const h = harness();
    for (let i = 0; i < 30; i++) await h.insert(`alarm${i}`, `key-${i}`, i);
    const { context, room } = h.open(WS);
    // The existing durability alarm can run before the split starts.
    await context.storage.deleteAlarm();
    const put = h.data.put.bind(h.data);
    let recoveryAlarm: number | null = null;
    let nextAlarm: number | null = null;
    h.data.put = (async (key: string, ...args: unknown[]) => {
      const result = await (put as (k: string, ...rest: unknown[]) => Promise<unknown>)(key, ...args);
      if (key.endsWith("shards.json")) {
        recoveryAlarm = await context.storage.getAlarm();
        // Cloudflare consumes the alarm on delivery. The split is still active
        // while the conditional directory write's reply is in flight.
        await context.storage.deleteAlarm();
        await room.alarm();
        nextAlarm = await context.storage.getAlarm();
      }
      return result;
    }) as typeof h.data.put;
    expect((await h.split()).status).toBe(200);
    expect(recoveryAlarm).not.toBeNull();
    expect(nextAlarm).not.toBeNull();
  });

  test("the directory is stored before writes are held, and the new shard serves nothing until the old one releases it", async () => {
    useStoredDirectorySource();
    const h = harness();
    for (let i = 0; i < 30; i++) await h.insert(`e${i}`, `key-${i}`, i);
    const seen: Array<{ fenced: boolean; status: number; code: string | null; busy: boolean }> = [];
    const put = h.data.put.bind(h.data);
    h.data.put = (async (key: string, ...rest: unknown[]) => {
      const done = await (put as (k: string, ...r: unknown[]) => Promise<unknown>)(key, ...rest);
      if (key.endsWith("shards.json")) {
        // Stored: the old shard still takes writes; the new one, named now, answers "retry".
        const source = h.rooms.get(WS)!.room as unknown as { splitRecord: { state: string } | null };
        const target = h.rooms.get(shardName(WS, 1))!.room as unknown as { fetch(r: Request): Promise<Response>; stockGive(i: unknown): Promise<{ busy?: boolean }> };
        const answer = await target.fetch(new Request("https://room/transact", { method: "POST", headers: { [SHARDS_HEADER]: "2:1", "content-type": "application/json" }, body: "{}" }));
        const body = (await answer.json().catch(() => ({}))) as { error?: { code?: string } };
        const gift = await target.stockGive({ namespace: "message", id: "x", field: "n", need: 1, to: WS });
        seen.push({ fenced: source.splitRecord?.state === "fencing", status: answer.status, code: body.error?.code ?? null, busy: gift.busy === true });
      }
      return done;
    }) as typeof h.data.put;
    expect((await h.split()).status).toBe(200);
    expect(seen).toEqual([{ fenced: false, status: 503, code: "shard_splitting", busy: true }]);
    // Released: the new shard serves, and every row is on exactly one shard.
    expect((await h.insert("after-release", "key-3", 3)).status).toBe(200);
    expect([...h.rowsOn(WS), ...h.rowsOn(shardName(WS, 1))]).toHaveLength(31);
  });

  test("a split that stopped right after storing its directory goes on with it, and plans no other", async () => {
    useStoredDirectorySource();
    const h = harness();
    for (let i = 0; i < 30; i++) await h.insert(`r${i}`, `key-${i}`, i);
    // The directory reaches R2, then the call fails as if the shard stopped there.
    const put = h.data.put.bind(h.data);
    let fail = true;
    h.data.put = (async (key: string, ...rest: unknown[]) => {
      const done = await (put as (k: string, ...r: unknown[]) => Promise<unknown>)(key, ...rest);
      if (fail && key.endsWith("shards.json")) { fail = false; throw new Error("put: network connection lost"); }
      return done;
    }) as typeof h.data.put;
    expect((await h.split()).status).toBe(503);
    expect((await readStoredDirectory(h.data as never, WS))!.directory.epoch).toBe(1);
    await h.rooms.get(WS)!.room.alarm();
    const directory = (await readStoredDirectory(h.data as never, WS))!.directory;
    expect(directory.epoch).toBe(1);
    expect(directory.ranges.map((range) => range.shard)).toEqual([WS, shardName(WS, 1)]);
    expect((await h.insert("after", "key-5", 5)).status).toBe(200);
    expect([...h.rowsOn(WS), ...h.rowsOn(shardName(WS, 1))]).toHaveLength(31);
  });

  test("shipping a shard's log stops at what was there when asked, while writes keep coming", async () => {
    useStoredDirectorySource();
    const h = harness();
    for (let i = 0; i < 5; i++) await h.insert(`f${i}`, `key-${i}`, i);
    // Every segment put lets one more write in, as a shard serving under load does.
    const put = h.data.put.bind(h.data);
    let segments = 0;
    let written = 0;
    h.data.put = (async (key: string, ...rest: unknown[]) => {
      const done = await (put as (k: string, ...r: unknown[]) => Promise<unknown>)(key, ...rest);
      if (key.includes("/log/") && written < 50) { segments += 1; written += 1; await h.insert(`more${written}`, `key-${written}`, written); }
      return done;
    }) as typeof h.data.put;
    const room = (await h.room(WS)) as unknown as { flushShardLog(input?: { segmentsOnly?: boolean }): Promise<boolean> };
    expect(await room.flushShardLog({ segmentsOnly: true })).toBe(true);
    // One segment, maybe two: not one for every write that came in meanwhile.
    expect(segments).toBeLessThanOrEqual(2);
  });

  test("the new shard's log reaches R2 after writes resume, and the old shard deletes its copy only once it has", async () => {
    useStoredDirectorySource();
    const h = harness();
    for (let i = 0; i < 30; i++) await h.insert(`d${i}`, `key-${i}`, i);
    // The new shard's segment-only flush, the one before the deletes, fails until let through.
    let shipping = false;
    h.hooks.beforeAccept = async () => {
      const room = h.rooms.get(shardName(WS, 1))!.room as unknown as { flushShardLog(input?: { segmentsOnly?: boolean }): Promise<boolean>; patched?: boolean };
      if (room.patched) return;
      const flush = room.flushShardLog.bind(room);
      room.flushShardLog = async (input) => (input?.segmentsOnly && !shipping ? false : flush(input));
      room.patched = true;
    };
    const stopped = await h.split();
    expect(stopped.status).toBe(503);
    // Published: the directory names the new shard, and writes are taken.
    expect((await readStoredDirectory(h.data as never, WS))!.directory.epoch).toBe(1);
    expect((await h.insert("after", "key-2", 2)).status).toBe(200);
    // The moved rows are still on the old shard, hidden, not deleted.
    const hidden = () => (h.rooms.get(WS)!.db.query(`SELECT COUNT(*) AS n FROM "_tapedb_split_hidden"`).get() as { n: number }).n;
    expect(hidden()).toBeGreaterThan(0);
    // Once the log ships, the alarm finishes the split and the copy goes.
    shipping = true;
    await h.rooms.get(WS)!.room.alarm();
    expect(hidden()).toBe(0);
    expect([...h.rowsOn(WS), ...h.rowsOn(shardName(WS, 1))]).toHaveLength(31);
  });

  test("rows written, changed and deleted while the copy runs arrive as they ended up", async () => {
    useStoredDirectorySource();
    const h = harness();
    const keys = Array.from({ length: 40 }, (_, i) => `key-${i}`);
    for (const [i, key] of keys.entries()) await h.insert(`w${String(i).padStart(2, "0")}`, key, i);
    const write = (ops: unknown[], clientTxId = crypto.randomUUID()) => h.call("/transact", { txId: crypto.randomUUID(), clientTxId, ops });
    let calls = 0;
    const statuses: number[] = [];
    h.hooks.beforeAccept = async () => {
      calls += 1;
      if (calls !== 1) return;
      // The first batch is on its way. Meanwhile, on rows of both halves:
      for (const [i, key] of keys.entries()) {
        const id = `w${String(i).padStart(2, "0")}`;
        if (i % 4 === 0) statuses.push((await write([{ op: "update", namespace: "message", id, key, values: { body: "edited" } }])).status);
        if (i % 4 === 1) statuses.push((await write([{ op: "delete", namespace: "message", id, key }])).status);
        if (i % 4 === 2) statuses.push((await write([{ op: "insert", namespace: "message", id: `new-${i}`, key, values: { room: key, body: "new", n: 100 + i } }], `late-${i}`)).status);
      }
    };
    const response = await h.split();
    expect(response.status).toBe(200);
    expect(((await response.json()) as { fenceMs: number }).fenceMs).toBeGreaterThanOrEqual(0);
    expect(statuses.filter((status) => status !== 200)).toEqual([]);
    expect(statuses).toHaveLength(30);

    const stored = (await readStoredDirectory(h.data as never, WS))!.directory;
    const on = (name: string) => (h.rooms.get(name)!.db.query("SELECT id, room, body FROM message ORDER BY id").all() as Array<{ id: string; room: string; body: string }>);
    const all = [WS, shardName(WS, 1)].flatMap((name) => on(name).map((row) => ({ ...row, name })));
    for (const row of all) expect(shardForKey(stored, row.room)).toBe(row.name);
    const expected = new Map<string, string>();
    for (const [i] of keys.entries()) {
      const id = `w${String(i).padStart(2, "0")}`;
      if (i % 4 === 0) expected.set(id, "edited");
      else if (i % 4 !== 1) expected.set(id, `hello ${i}`);
      if (i % 4 === 2) expected.set(`new-${i}`, "new");
    }
    expect(new Map(all.map((row) => [row.id, row.body]))).toEqual(expected);
    // Both halves saw writes during the copy, or this test proves nothing.
    expect(on(shardName(WS, 1)).some((row) => row.body === "edited")).toBe(true);
    expect(on(shardName(WS, 1)).some((row) => row.body === "new")).toBe(true);

    // A write that landed during the copy is recognised on the shard its row moved to.
    const moved = on(shardName(WS, 1)).find((row) => row.body === "new")!;
    const i = Number(moved.id.slice(4));
    const again = await write([{ op: "insert", namespace: "message", id: moved.id, key: moved.room, values: { room: moved.room, body: "new", n: 100 + i } }], `late-${i}`);
    expect(((await again.json()) as { result: { deduped?: boolean } }).result.deduped).toBe(true);
  });

  test("a split under a stream of writes loses none and doubles none", async () => {
    useStoredDirectorySource();
    const h = harness();
    const expected = new Map<string, number>();
    for (let i = 0; i < 60; i++) { await h.insert(`s${i}`, `key-${i % 25}`, i); expected.set(`s${i}`, i); }
    let running = true;
    let refused = 0;
    const writer = (async () => {
      for (let n = 0; running || n < 150; n += 1) {
        const pick = n % 60;
        const key = `key-${pick % 25}`;
        const id = n % 3 === 0 ? `fresh${n}` : `s${pick}`;
        const op = n % 3 === 0 ? { op: "insert", namespace: "message", id, key: `key-${n % 25}`, values: { room: `key-${n % 25}`, body: "b", n } }
          : n % 3 === 1 ? { op: "update", namespace: "message", id, key, values: { n: 1000 + n } }
          : { op: "delete", namespace: "message", id, key };
        const clientTxId = `stream-${n}`;
        // What a client does with a 503: the same write again.
        for (let attempt = 0; attempt < 200; attempt += 1) {
          const response = await h.call("/transact", { txId: crypto.randomUUID(), clientTxId, ops: [op] });
          if (response.status === 200) break;
          if (response.status === 503) { refused += 1; await new Promise((resolve) => setTimeout(resolve, 2)); continue; }
          // An update or delete of a row an earlier delete removed.
          expect([404, 409]).toContain(response.status);
          break;
        }
        if (n % 3 === 0) expected.set(id, n);
        else if (n % 3 === 1) { if (expected.has(id)) expected.set(id, 1000 + n); }
        else expected.delete(id);
        if (n > 2_000) break;
      }
    })();
    expect((await h.split()).status).toBe(200);
    expect((await h.split({ shard: shardName(WS, 1) })).status).toBe(200);
    running = false;
    await writer;
    const stored = (await readStoredDirectory(h.data as never, WS))!.directory;
    const got = new Map<string, number>();
    for (const name of [WS, shardName(WS, 1), shardName(WS, 2)]) {
      for (const row of (h.rooms.get(name)?.db.query("SELECT id, room, n FROM message").all() ?? []) as Array<{ id: string; room: string; n: number }>) {
        expect(shardForKey(stored, row.room)).toBe(name);
        expect(got.has(row.id)).toBe(false);
        got.set(row.id, row.n);
      }
    }
    expect(got).toEqual(expected);
  });

  test("while the moved rows are deleted the shard serves: every read counts each row once, and writes land", async () => {
    useStoredDirectorySource();
    const h = harness();
    const total = 2_400;
    for (let start = 0; start < total; start += 200) {
      const ops = Array.from({ length: 200 }, (_, i) => ({ op: "insert", namespace: "message", id: `d${String(start + i).padStart(4, "0")}`, key: `key-${(start + i) % 300}`, values: { room: `key-${(start + i) % 300}`, body: "b", n: start + i } }));
      expect((await h.call("/transact", { txId: crypto.randomUUID(), ops })).status).toBe(200);
    }
    const stateOf = () => {
      try { return (JSON.parse((h.rooms.get(WS)!.db.query("SELECT data FROM _tapedb_split").get() as { data: string } | null)?.data ?? "{}") as { state?: string }).state ?? null; } catch { return null; }
    };
    // Each batch of the delete waits a moment before it starts, as a busy
    // shard's would, so the reader below meets the shard while it deletes
    // however loaded the machine running the test is.
    const room = h.rooms.get(WS)!.room as never as { enterWrite: (...args: unknown[]) => Promise<boolean> };
    const enterWrite = room.enterWrite.bind(room);
    room.enterWrite = async (...args: unknown[]) => {
      if (stateOf() === "dropping") await new Promise((resolve) => setTimeout(resolve, 15));
      return enterWrite(...args);
    };
    let done = false;
    let whileDropping = 0;
    let written = 0;
    const statuses = new Set<number>();
    const reader = (async () => {
      while (!done) {
        const state = stateOf();
        const response = await h.call("/query", { query: { message: { $: { order: { id: "asc" }, limit: 5_000, count: true } } } });
        statuses.add(response.status);
        if (response.status === 200) {
          const body = (await response.json()) as { data: { message: Array<{ id: string }> }; pageInfo: { message: { count: number } } };
          // Never a row twice, never one missing, whatever the split is doing.
          expect(body.pageInfo.message.count).toBe(total + written);
          expect(new Set(body.data.message.map((m) => m.id)).size).toBe(total + written);
          if (state === "dropping" && stateOf() === "dropping") {
            whileDropping += 1;
            const id = `mid-${written}`;
            const insert = await h.insert(id, `key-${written % 300}`, written);
            expect(insert.status).toBe(200);
            written += 1;
          }
        }
        await new Promise((resolve) => setTimeout(resolve, 0));
      }
    })();
    const response = await h.split();
    done = true;
    await reader;
    expect(response.status).toBe(200);
    // The deletion took several batches, and reads and writes went through between them.
    expect(whileDropping).toBeGreaterThan(0);
    expect([...statuses].filter((status) => status !== 200 && status !== 503)).toEqual([]);
    expect(h.rowsOn(WS).length + h.rowsOn(shardName(WS, 1)).length).toBe(total + written);
    expect(h.rooms.get(WS)!.db.query("SELECT COUNT(*) AS n FROM _tapedb_split_hidden").get()).toEqual({ n: 0 });
    const stored = (await readStoredDirectory(h.data as never, WS))!.directory;
    for (const row of h.rowsOn(WS)) expect(shardForKey(stored, row.room)).toBe(WS);
  });

  test("the new shard rebuilds its rows from its own log in R2", async () => {
    useStoredDirectorySource();
    const h = harness();
    for (let i = 0; i < 30; i++) await h.insert(`d${i}`, `key-${i}`, i);
    expect((await h.split()).status).toBe(200);
    const name = shardName(WS, 1);
    const before = h.rowsOn(name);
    expect(before.length).toBeGreaterThan(0);
    for (const entry of h.rooms.values()) await entry.room.alarm();
    // Its Durable Object storage is lost; the next request boots it from R2.
    h.rooms.delete(name);
    const reborn = h.open(name);
    await reborn.context.ready;
    for (let i = 0; i < 20 && h.rowsOn(name).length < before.length; i++) await reborn.room.alarm();
    expect(h.rowsOn(name)).toEqual(before);
    // The source's deletes are in its log too: it holds no moved row.
    for (const row of h.rowsOn(WS)) expect(hashKey(row.room)).toBeLessThan(HASH_SPACE / 2);
  });

  test("a flush that puts only the segment, as a split's last step does, is enough to recover from", async () => {
    useStoredDirectorySource();
    const h = harness();
    for (let i = 0; i < 10; i++) await h.insert(`s${i}`, `key-${i}`, i);
    const room = h.rooms.get(WS)!.room as unknown as { flushShardLog(input?: { segmentsOnly?: boolean }): Promise<boolean> };
    expect(await room.flushShardLog()).toBe(true);
    const manifestKey = `ws/${WS}/manifest.json`;
    const manifestBefore = await (await h.data.get(manifestKey))!.text();
    // More rows, then a flush of the segment alone: the manifest stays behind.
    for (let i = 10; i < 20; i++) await h.insert(`s${i}`, `key-${i}`, i);
    expect(await room.flushShardLog({ segmentsOnly: true })).toBe(true);
    expect(await (await h.data.get(manifestKey))!.text()).toBe(manifestBefore);
    const before = h.rowsOn(WS);
    expect(before).toHaveLength(20);
    // Its storage is lost; it boots from R2 and replays every segment it lists.
    h.rooms.delete(WS);
    const reborn = h.open(WS);
    await reborn.context.ready;
    for (let i = 0; i < 20 && h.rowsOn(WS).length < before.length; i++) await reborn.room.alarm();
    expect(h.rowsOn(WS)).toEqual(before);
  });

  test("only an owner splits; a bad shard or point is refused", async () => {
    useStoredDirectorySource();
    const h = harness();
    expect((await h.call("/shards/split", {}, WORKSPACE_ROLE_LEVELS.ADMIN)).status).toBe(403);
    expect((await h.split({ shard: "nope" })).status).toBe(400);
    expect((await h.split({ at: 0 })).status).toBe(400);
    const missing = await h.split({ shard: shardName(WS, 4) });
    expect(((await missing.json()) as { error: { code: string } }).error.code).toBe("invalid_split");
  });
});

describe("what a split carries", () => {
  const KEY_SECRET = "split-personal-key-secret-at-least-32-chars";
  afterEach(() => useStoredDirectorySource());

  test("personal fields move as ciphertext, open on the new shard, and erasure reaches every shard", async () => {
    useStoredDirectorySource();
    const people = defineTapeDB({ schema: schema({ person: model({ name: t.string().personal({ subject: "self" }), n: t.number() }).access(anyone) }) });
    const h = harness(people as never, { TAPEDB_KEY_SECRET: KEY_SECRET });
    const ids = Array.from({ length: 24 }, (_, i) => `person-${i}`);
    for (const [i, id] of ids.entries()) {
      const response = await h.call("/transact", { txId: crypto.randomUUID(), ops: [{ op: "insert", namespace: "person", id, values: { name: `Secret ${i}`, n: i } }] });
      expect(response.status).toBe(200);
    }
    expect((await h.split()).status).toBe(200);
    const moved = h.rooms.get(shardName(WS, 1))!.db.query("SELECT id, name FROM person").all() as Array<{ id: string; name: string }>;
    expect(moved.length).toBeGreaterThan(0);
    expect(JSON.stringify(moved)).not.toContain("Secret");

    const names = async () => {
      const body = (await (await h.call("/query", { query: { person: { $: { order: { n: "asc" } } } } })).json()) as { data: { person: Array<{ id: string; name: string | null }> } };
      return new Map(body.data.person.map((p) => [p.id, p.name]));
    };
    const before = await names();
    expect(before.size).toBe(24);
    for (const [i, id] of ids.entries()) expect(before.get(id)).toBe(`Secret ${i}`);

    // The new shard has read (and holds in memory) the key of a person it
    // now owns. Erasing that person through the control shard must reach it.
    const victim = moved[0]!.id;
    expect((await h.call(`/subjects/${victim}`, undefined, WORKSPACE_ROLE_LEVELS.OWNER, "DELETE")).status).toBe(200);
    const after = await names();
    expect(after.get(victim)).toBeNull();
    expect(after.size).toBe(24);
    expect([...after.values()].filter((name) => name === null)).toHaveLength(1);
  });

  test("auth profiles are on every shard: copied whole, kept by the source, and synced to all", async () => {
    useStoredDirectorySource();
    const linked = defineTapeDB({
      schema: schema({ post: model({ title: t.string(), author: t.belongsTo("$users") }).access(anyone) }),
      // Built-in auth owns $users; these requests carry signed claims, so it is never asked.
      auth: { handler: () => new Response(null, { status: 404 }), api: {} } as never,
    });
    const h = harness(linked as never, { TAPEDB_KEY_SECRET: KEY_SECRET });
    const control = await h.room(WS);
    await control.syncAuthUsers([{ id: "ann", name: "Ann", image: null }, { id: "bob", name: "Bob", image: null }]);
    for (let i = 0; i < 20; i++) {
      const author = i % 2 === 0 ? "ann" : "bob";
      expect((await h.call("/transact", { txId: crypto.randomUUID(), ops: [{ op: "insert", namespace: "post", id: `post-${i}`, values: { title: `t${i}`, authorId: author } }] })).status).toBe(200);
    }
    expect((await h.split()).status).toBe(200);
    const usersOn = (name: string) => (h.rooms.get(name)!.db.query("SELECT id FROM tapedb_users ORDER BY id").all() as Array<{ id: string }>).map((u) => u.id);
    expect(usersOn(WS)).toEqual(["ann", "bob"]);
    expect(usersOn(shardName(WS, 1))).toEqual(["ann", "bob"]);

    // A new member reaches every shard.
    await control.syncAuthUsers([{ id: "cy", name: "Cy", image: null }]);
    expect(usersOn(shardName(WS, 1))).toEqual(["ann", "bob", "cy"]);

    // Reading profiles asks the control shard alone, so each is counted once;
    // posts on either shard include their author from their own copy.
    const users = (await (await h.call("/query", { query: { $users: { $: { count: true } } } })).json()) as { data: { $users: Array<{ name: string }> }; pageInfo: { $users: { count: number } } };
    expect(users.pageInfo.$users.count).toBe(3);
    const posts = (await (await h.call("/query", { query: { post: { author: {} } } })).json()) as { ok: boolean; data: { post: Array<{ author: { name: string } | null }> } };
    expect(posts.ok).toBe(true);
    expect(posts.data.post).toHaveLength(20);
    for (const post of posts.data.post) expect(["Ann", "Bob"]).toContain(post.author?.name);
    // One export of the workspace carries each profile once, not once per shard.
    const exported = (await (await h.call("/export", undefined, WORKSPACE_ROLE_LEVELS.OWNER)).text()).split("\n").filter(Boolean).map((line) => JSON.parse(line) as { type: string; model?: string; rows?: number; consistent?: boolean });
    expect(exported.filter((line) => line.type === "row" && line.model === "$users")).toHaveLength(3);
    expect(exported.filter((line) => line.type === "row" && line.model === "post")).toHaveLength(20);
    expect(exported.at(-1)).toMatchObject({ type: "end", rows: 23, consistent: true });
    const mixed = await h.call("/query", { query: { $users: {}, post: {} } });
    expect(((await mixed.json()) as { error: { code: string } }).error.code).toBe("replicated_across_shards");
  });
});

describe("a moved row is not a change", () => {
  afterEach(() => useStoredDirectorySource());
  const upperKey = roomKeys.find((key) => hashKey(key) >= HASH_SPACE / 2)!;
  const messages = { message: model({ room: t.string(), body: t.string(), n: t.number() }).partitionBy("room").access(anyone) };

  test("its audit history goes with it, without an entry for the move, and survives recovery", async () => {
    useStoredDirectorySource();
    const audited = defineTapeDB({ schema: schema(messages), audit: true });
    const h = harness(audited as never);
    const write = (ops: unknown[], sub: string) => h.call("/transact", { txId: crypto.randomUUID(), ops }, WORKSPACE_ROLE_LEVELS.MEMBER, "POST", sub);
    for (let i = 0; i < 12; i++) await write([{ op: "insert", namespace: "message", id: `a${i}`, key: roomKeys[i]!, values: { room: roomKeys[i]!, body: "b", n: i } }], "alice");
    const id = `a${roomKeys.indexOf(upperKey)}`;
    expect((await write([{ op: "update", namespace: "message", id, key: upperKey, values: { body: "edited" } }], "bob")).status).toBe(200);
    const history = async () => ((await (await h.call(`/history?model=message&id=${id}`, undefined, WORKSPACE_ROLE_LEVELS.ADMIN)).json()) as { data: Array<{ sub: string | null; action: string; seq: number }> }).data;
    const before = await history();
    expect(before.map((e) => [e.sub, e.action])).toEqual([["alice", "insert"], ["bob", "update"]]);
    const sourceSeq = (h.rooms.get(WS)!.db.query("SELECT high_water_seq AS seq FROM _tx_state").get() as { seq: number }).seq;

    expect((await h.split()).status).toBe(200);
    const name = shardName(WS, 1);
    expect(await history()).toEqual(before);
    expect(h.rooms.get(WS)!.db.query("SELECT COUNT(*) AS n FROM _tx_audit WHERE row_id = ?").get(id)).toEqual({ n: 0 });
    expect(h.rooms.get(name)!.db.query("SELECT COUNT(*) AS n FROM _tx_audit WHERE user_id IS NULL").get()).toEqual({ n: 0 });
    expect(h.rooms.get(WS)!.db.query("SELECT COUNT(*) AS n FROM _tx_audit WHERE action = 'delete'").get()).toEqual({ n: 0 });

    // The new shard counts from above the source, so the row's sequence went up.
    const moved = h.rooms.get(name)!.db.query("SELECT updated_seq AS seq FROM message WHERE id = ?").get(id) as { seq: number };
    expect(moved.seq).toBeGreaterThan(sourceSeq);
    expect((await write([{ op: "update", namespace: "message", id, key: upperKey, values: { body: "again" } }], "cy")).status).toBe(200);
    const after = await history();
    expect(after.map((e) => e.sub)).toEqual(["alice", "bob", "cy"]);
    expect(after[2]!.seq).toBeGreaterThan(after[1]!.seq);

    for (const entry of h.rooms.values()) await entry.room.alarm();
    h.rooms.delete(name);
    const reborn = h.open(name);
    await reborn.context.ready;
    for (let i = 0; i < 20 && (h.rooms.get(name)!.db.query("SELECT COUNT(*) AS n FROM message").get() as { n: number }).n === 0; i++) await reborn.room.alarm();
    // A shard restored from R2 first checks that it holds no other shard's rows.
    await reborn.room.alarm();
    expect(await history()).toEqual(after);
  });

  test("webhooks hear nothing of the move, and the log's readers skip it", async () => {
    useStoredDirectorySource();
    const sent: unknown[] = [];
    const hooked = defineTapeDB({ schema: schema(messages), webhooks: [{ url: "https://consumer.test/hook", events: ["create", "update", "delete"], secret: "webhook-signing-secret-of-32-chars-xx" }] });
    const h = harness(hooked as never, { TAPEDB_KEY_SECRET: "split-webhook-key-secret-at-least-32-chars" }, { webhookTransport: async (request: unknown) => { sent.push(request); return { ok: true, status: 200 }; } });
    for (let i = 0; i < 12; i++) await h.insert(`w${i}`, roomKeys[i]!, i);
    for (const entry of h.rooms.values()) await entry.room.alarm();
    const outbox = (name: string) => { try { return (h.rooms.get(name)!.db.query("SELECT COUNT(*) AS n FROM _webhook_outbox").get() as { n: number }).n; } catch { return 0; } };
    const changes = (name: string) => { try { return (h.rooms.get(name)!.db.query("SELECT COUNT(*) AS n FROM _webhook_changes").get() as { n: number }).n; } catch { return 0; } };
    const before = { outbox: outbox(WS), sent: sent.length };
    expect(before.outbox).toBe(12);

    expect((await h.split()).status).toBe(200);
    for (const entry of h.rooms.values()) await entry.room.alarm();
    expect(outbox(WS)).toBe(before.outbox);
    expect(outbox(shardName(WS, 1))).toBe(0);
    expect(changes(WS) + changes(shardName(WS, 1))).toBe(0);
    expect(sent.length).toBe(before.sent);

    // A write after the split is reported by the shard that took it.
    expect((await h.insert("later", upperKey, 99)).status).toBe(200);
    expect(outbox(shardName(WS, 1))).toBe(1);

    for (const shard of [WS, shardName(WS, 1)]) {
      const log = await (await h.call(`/log?shard=${shard}&since=0`, undefined, WORKSPACE_ROLE_LEVELS.OWNER)).text();
      expect(log).not.toContain('"delete"');
      if (shard !== WS) expect((JSON.parse(log) as { data: { entries: Array<{ ops: Array<{ id: string }> }> } }).data.entries.flatMap((e) => e.ops.map((op) => op.id))).toEqual(["later"]);
    }
  });

  test("routes that answer for one shard ask which, and a new isolate finds a named shard", async () => {
    useStoredDirectorySource();
    const h = harness();
    for (let i = 0; i < 12; i++) await h.insert(`e${i}`, roomKeys[i]!, i);
    expect((await h.call("/export", undefined, WORKSPACE_ROLE_LEVELS.OWNER)).status).toBe(200);
    expect((await h.split()).status).toBe(200);
    // A fresh isolate assumes one shard; the control shard's fence corrects it before the route is chosen.
    useStoredDirectorySource();
    const refused = await h.call("/metrics", undefined, WORKSPACE_ROLE_LEVELS.OWNER);
    expect(refused.status).toBe(409);
    expect(((await refused.json()) as { error: { code: string } }).error.code).toBe("shard_required");
    useStoredDirectorySource();
    const one = await h.call(`/export?shard=${shardName(WS, 1)}`, undefined, WORKSPACE_ROLE_LEVELS.OWNER);
    expect(one.status).toBe(200);
    expect((await one.text()).split("\n").filter((line) => line.includes('"type":"row"')).length).toBe(h.rowsOn(shardName(WS, 1)).length);
    const move = await h.call("/move", { to: "eu" }, WORKSPACE_ROLE_LEVELS.OWNER);
    expect(((await move.json()) as { error: { code: string } }).error.code).toBe("move_across_shards");
  });
});

describe("one export and one command for a split workspace", () => {
  afterEach(() => useStoredDirectorySource());
  const fresh = () => defineTapeDB({ schema: schema({ message: model({ room: t.string(), body: t.string(), n: t.number() }).partitionBy("room").access(anyone) }) });

  test("an export of three shards holds every row once and imports into an empty workspace", async () => {
    useStoredDirectorySource();
    const h = harness(fresh() as never);
    for (let i = 0; i < 30; i++) await h.insert(`x${String(i).padStart(2, "0")}`, `key-${i}`, i);
    expect((await h.split()).status).toBe(200);
    expect((await h.split({ shard: shardName(WS, 1) })).status).toBe(200);
    useStoredDirectorySource();
    const response = await h.call("/export", undefined, WORKSPACE_ROLE_LEVELS.OWNER);
    expect(response.status).toBe(200);
    const text = await response.text();
    const lines = text.split("\n").filter(Boolean).map((line) => JSON.parse(line) as Record<string, unknown> & { data?: { id: string } });
    expect(lines[0]).toMatchObject({ type: "header", workspaceId: WS, shards: 3 });
    const ids = lines.filter((line) => line.type === "row").map((line) => line.data!.id).sort();
    expect(ids).toEqual(Array.from({ length: 30 }, (_, i) => `x${String(i).padStart(2, "0")}`));
    expect(lines.at(-1)).toMatchObject({ type: "end", rows: 30, counts: { message: 30 }, consistent: true, seq: lines[0]!.seq, startSeq: lines[0]!.seq });
    // One shard on its own is still there to ask for.
    const one = await (await h.call(`/export?shard=${shardName(WS, 2)}`, undefined, WORKSPACE_ROLE_LEVELS.OWNER)).text();
    expect(one.split("\n").filter((line) => line.includes('"type":"row"')).length).toBe(h.rowsOn(shardName(WS, 2)).length);

    // The same workspace, empty again elsewhere: the import takes the joined export as it is.
    useStoredDirectorySource();
    const target = harness(fresh() as never);
    const owner = (await signRoleClaim(SECRET, { sub: "u", workspaceId: WS, role: WORKSPACE_ROLE_LEVELS.OWNER })).token;
    const imported = await target.viaFetch(`https://tapedb.test/engine/workspaces/${WS}/import`, { method: "POST", headers: { authorization: `Bearer ${owner}`, "content-type": "application/x-ndjson" }, body: text });
    expect(await imported.json()).toMatchObject({ ok: true, imported: { rows: 30 } });
    expect(target.rowsOn(WS)).toHaveLength(30);
  });

  test("tapedb shards lists the directory, splits, and resumes a split that was cut off", async () => {
    useStoredDirectorySource();
    const h = harness(fresh() as never);
    for (let i = 0; i < 20; i++) await h.insert(`c${i}`, `key-${i}`, i);
    const owner = (await signRoleClaim(SECRET, { sub: "u", workspaceId: WS, role: WORKSPACE_ROLE_LEVELS.OWNER })).token;
    const realFetch = globalThis.fetch;
    const realLog = console.log;
    const out: string[] = [];
    globalThis.fetch = h.viaFetch as never;
    console.log = (...args: unknown[]) => { out.push(args.join(" ")); };
    try {
      const args = ["--workspace", WS, "--url", "https://tapedb.test", "--token", owner];
      expect(await shardsCommand(args)).toBe(0);
      expect(out.join("\n")).toContain("1 shard(s)");
      let failures = 2;
      h.hooks.beforeAccept = () => { if (failures-- > 0) throw new Error("cut off"); };
      expect(await shardsCommand(["split", ...args], { retryMs: 1 })).toBe(0);
      expect(out.join("\n")).toMatch(/Split done: \d+ rows moved to .*\.s1; directory epoch 1/);
      out.length = 0;
      expect(await shardsCommand(args)).toBe(0);
      expect(out.join("\n")).toContain("2 shard(s), directory epoch 1");
    } finally {
      globalThis.fetch = realFetch;
      console.log = realLog;
    }
    expect(h.rowsOn(WS).length + h.rowsOn(shardName(WS, 1)).length).toBe(20);
  });
});

describe("a split and a shard that loses its storage", () => {
  afterEach(() => useStoredDirectorySource());
  const fresh = () => defineTapeDB({ schema: schema({ message: model({ room: t.string(), body: t.string(), n: t.number() }).partitionBy("room").access(anyone) }) });
  const wipe = async (h: ReturnType<typeof harness>, name: string) => {
    h.rooms.delete(name);
    const reborn = h.open(name);
    await reborn.context.ready;
    return reborn;
  };

  test("the old shard, restored to before it deleted what it gave away, deletes it again before it serves", async () => {
    useStoredDirectorySource();
    const h = harness(fresh() as never);
    for (let i = 0; i < 60; i++) await h.insert(`l${String(i).padStart(2, "0")}`, `key-${i}`, i);
    // Everything so far is in R2; the split's deletes will not be.
    await h.rooms.get(WS)!.room.alarm();
    expect((await h.split()).status).toBe(200);
    const moved = h.rowsOn(shardName(WS, 1)).length;
    expect(moved).toBeGreaterThan(0);
    expect(h.rowsOn(WS)).toHaveLength(60 - moved);
    // The object's storage is gone before its log shipped again: R2 has all 60 rows for it.
    const reborn = await wipe(h, WS);
    expect(h.rowsOn(WS)).toHaveLength(60);
    // Until it has checked, it does not answer: it would show the moved rows twice.
    expect((await h.call("/query", { query: { message: { $: { limit: 0, count: true } } } })).status).toBe(503);
    await reborn.room.alarm();
    expect(h.rowsOn(WS)).toHaveLength(60 - moved);
    const stored = (await readStoredDirectory(h.data as never, WS))!.directory;
    for (const row of h.rowsOn(WS)) expect(shardForKey(stored, row.room)).toBe(WS);
    const count = (await (await h.call("/query", { query: { message: { $: { limit: 0, count: true } } } })).json()) as { pageInfo: { message: { count: number } } };
    expect(count.pageInfo.message.count).toBe(60);
  });

  test("the new shard, lost part-way through the copy, is filled again from nothing", async () => {
    useStoredDirectorySource();
    const h = harness(fresh() as never);
    for (let i = 0; i < 1_300; i += 100) {
      const ops = Array.from({ length: 100 }, (_, n) => ({ op: "insert", namespace: "message", id: `c${String(i + n).padStart(4, "0")}`, key: `key-${(i + n) % 400}`, values: { room: `key-${(i + n) % 400}`, body: "b", n: i + n } }));
      expect((await h.call("/transact", { txId: crypto.randomUUID(), ops })).status).toBe(200);
    }
    const name = shardName(WS, 1);
    let calls = 0;
    let lost = false;
    h.hooks.beforeAccept = async () => {
      calls += 1;
      // After its second batch the new object's storage is gone, with rows already sent to it.
      if (calls === 3 && !lost) { lost = true; h.rooms.delete(name); }
    };
    const first = await h.split();
    expect(first.status).toBe(503);
    expect(await readStoredDirectory(h.data as never, WS)).toBeNull();
    h.hooks.beforeAccept = undefined;
    // Asked again, the copy starts over; nothing sent before the loss is assumed.
    expect((await h.split()).status).toBe(200);
    const stored = (await readStoredDirectory(h.data as never, WS))!.directory;
    const expected = Array.from({ length: 1_300 }, (_, i) => `key-${i % 400}`).filter((room) => shardForKey(stored, room) === name).length;
    expect(h.rowsOn(name)).toHaveLength(expected);
    expect(h.rowsOn(WS).length + h.rowsOn(name).length).toBe(1_300);
  });

  test("rows left in a new shard by a copy that was abandoned do not come back", async () => {
    useStoredDirectorySource();
    const h = harness(fresh() as never);
    for (let i = 0; i < 40; i++) await h.insert(`g${i}`, `key-${i}`, i);
    let fail = false;
    let calls = 0;
    h.hooks.beforeAccept = () => { calls += 1; if (fail && calls > 2) throw new Error("cut off"); };
    fail = true;
    expect((await h.split()).status).toBe(503);
    fail = false;
    h.hooks.beforeAccept = undefined;
    const left = h.rowsOn(shardName(WS, 1));
    expect(left.length).toBeGreaterThan(0);
    // The old shard forgets the split entirely (as a restore from R2 would), and a row it had sent is deleted.
    h.rooms.get(WS)!.db.exec(`DELETE FROM "_tapedb_split"`);
    for (const trigger of h.rooms.get(WS)!.db.query("SELECT name FROM sqlite_master WHERE type = 'trigger' AND name GLOB '_tapedb_split_a*'").all() as Array<{ name: string }>) h.rooms.get(WS)!.db.exec(`DROP TRIGGER "${trigger.name}"`);
    (h.rooms.get(WS)!.room as unknown as { splitRecord: unknown }).splitRecord = null;
    const gone = left[0]!;
    expect((await h.call("/transact", { txId: crypto.randomUUID(), ops: [{ op: "delete", namespace: "message", id: gone.id, key: gone.room }] })).status).toBe(200);
    expect((await h.split()).status).toBe(200);
    expect(h.rowsOn(shardName(WS, 1)).some((row) => row.id === gone.id)).toBe(false);
    expect(h.rowsOn(WS).length + h.rowsOn(shardName(WS, 1)).length).toBe(39);
  });
});

describe("shards that split by themselves", () => {
  afterEach(() => useStoredDirectorySource());
  const messages = { message: model({ room: t.string(), body: t.string(), n: t.number() }).partitionBy("room").access(anyone) };
  const count = async (h: ReturnType<typeof harness>) => ((await (await h.call("/query", { query: { message: { $: { limit: 0, count: true } } } })).json()) as { pageInfo: { message: { count: number } } }).pageInfo.message.count;
  const alarms = async (h: ReturnType<typeof harness>) => { for (const entry of [...h.rooms.values()]) await entry.room.alarm(); };

  test("by size: a growing workspace becomes several shards, up to the cap, with no one asking", async () => {
    useStoredDirectorySource();
    const growing = defineTapeDB({ schema: schema(messages), shards: { auto: { atBytes: 150_000, max: 4 } } });
    const h = harness(growing as never, {}, { autoSplitCooldownMs: 0 });
    const body = "x".repeat(400);
    let written = 0;
    for (let round = 0; round < 12; round += 1) {
      for (let i = 0; i < 120; i += 1, written += 1) {
        const room = `room-${written % 97}`;
        const response = await h.call("/transact", { txId: crypto.randomUUID(), ops: [{ op: "insert", namespace: "message", id: `g${written}`, key: room, values: { room, body, n: written } }] });
        expect(response.status).toBe(200);
      }
      await alarms(h);
    }
    const stored = (await readStoredDirectory(h.data as never, WS))!.directory;
    const names = [...new Set(stored.ranges.map((range) => range.shard))];
    expect(names.length).toBe(4);
    // Every shard holds a fair share, and each row is where the directory says.
    let total = 0;
    for (const name of names) {
      const rows = h.rowsOn(name);
      expect(rows.length).toBeGreaterThan(written / 16);
      for (const row of rows) expect(shardForKey(stored, row.room)).toBe(name);
      total += rows.length;
    }
    expect(total).toBe(written);
    expect(await count(h)).toBe(written);
  });

  test("by write rate, and not at all when the rows share one key", async () => {
    useStoredDirectorySource();
    const busy = defineTapeDB({ schema: schema(messages), shards: { auto: { atWritesPerSecond: 2, max: 2 } } });
    const h = harness(busy as never, {}, { autoSplitCooldownMs: 0 });
    for (let i = 0; i < 80; i += 1) await h.insert(`one-${i}`, "the-only-room", i);
    await alarms(h);
    // 80 writes in a moment is well past 2 a second, but one key cannot be divided.
    expect(await readStoredDirectory(h.data as never, WS)).toBeNull();
    for (let i = 0; i < 80; i += 1) await h.insert(`many-${i}`, `room-${i}`, i);
    await alarms(h);
    expect((await readStoredDirectory(h.data as never, WS))!.directory.ranges).toHaveLength(2);
    expect(await count(h)).toBe(160);
    // At the cap: no third shard however busy.
    for (let i = 0; i < 80; i += 1) await h.insert(`more-${i}`, `room-${i}`, i);
    await alarms(h);
    expect((await readStoredDirectory(h.data as never, WS))!.directory.ranges).toHaveLength(2);
  });

  test("is refused at definition for a schema it could not split, or a cap below two", () => {
    const linked = schema({ author: model({ name: t.string() }).access(anyone), post: model({ title: t.string(), author: t.belongsTo("author") }).access(anyone) });
    expect(() => defineTapeDB({ schema: linked, shards: { auto: true } })).toThrow(/rows can be placed/);
    expect(() => defineTapeDB({ schema: schema(messages), shards: { auto: { max: 1 } } })).toThrow(/at least 2/);
    // Off, the same schema is fine: nothing splits unless asked.
    expect(() => defineTapeDB({ schema: linked })).not.toThrow();
  });
});

describe("vector search across a split", () => {
  afterEach(() => useStoredDirectorySource());

  test("vectors stay in the workspace's index, search merges every shard, and an erase purges them all", async () => {
    useStoredDirectorySource();
    const notes = defineTapeDB({
      schema: schema({ note: model({ title: t.string(), embedding: t.vector({ dimensions: 3 }).optional() }).access(anyone) }),
      vectorize: { index: "NOTES_VECTORIZE", model: "note", field: "embedding" },
    });
    const index = new MemoryVectorIndex("NOTES_VECTORIZE", 3);
    const h = harness(notes as never, {}, { vectorIndex: index });
    const drain = async () => { for (const entry of h.rooms.values()) await entry.room.alarm(); };
    const ids = Array.from({ length: 16 }, (_, i) => `note-${String(i).padStart(2, "0")}`);
    for (const [i, id] of ids.entries()) {
      expect((await h.call("/transact", { txId: crypto.randomUUID(), ops: [{ op: "insert", namespace: "note", id, values: { title: id, embedding: [1, i / 50, 0] } }] })).status).toBe(200);
    }
    await drain();
    expect(index.size).toBe(16);
    const search = async (body: Record<string, unknown> = {}) => {
      const response = await h.call("/search", { model: "note", vector: [1, 0, 0], ...body });
      expect(response.status).toBe(200);
      return (await response.json()) as { data: { note: Array<{ id: string }> }; search: { scores: Record<string, number>; truncated: boolean } };
    };
    const before = await search({ limit: 16 });
    expect(before.data.note.map((n) => n.id)).toEqual(ids);

    const upserts = index.upsertCalls.length;
    expect((await h.split()).status).toBe(200);
    await drain();
    const moved = h.rooms.get(shardName(WS, 1))!.db.query("SELECT id FROM note ORDER BY id").all() as Array<{ id: string }>;
    expect(moved.length).toBeGreaterThan(0);
    expect(moved.length).toBeLessThan(16);
    // Nothing was deleted from the index, and no unchanged vector was sent again.
    expect(index.size).toBe(16);
    expect(index.deleteCalls.flat()).toEqual([]);
    expect(index.upsertCalls.length).toBe(upserts);

    // A fresh isolate, then the same answer from two shards as from one.
    useStoredDirectorySource();
    // (A moved row's updatedSeq went up, so the rows are compared by id and score.)
    const after = await search({ limit: 16 });
    expect(after.data.note.map((n) => n.id)).toEqual(ids);
    expect(after.search.scores).toEqual(before.search.scores);
    const top = await search({ limit: 5 });
    expect(top.data.note.map((n) => n.id)).toEqual(ids.slice(0, 5));
    expect(Object.keys(top.search.scores).sort()).toEqual(ids.slice(0, 5));
    expect(top.search.truncated).toBe(true);

    // The new shard keeps the index current for the rows it took.
    const victim = moved[0]!.id;
    expect((await h.call("/transact", { txId: crypto.randomUUID(), ops: [{ op: "delete", namespace: "note", id: victim }] })).status).toBe(200);
    await drain();
    expect(index.size).toBe(15);
    expect((await search({ limit: 16 })).data.note.map((n) => n.id)).toEqual(ids.filter((id) => id !== victim));

    // Erasing the workspace purges every shard's vectors.
    expect((await h.call("/", undefined, WORKSPACE_ROLE_LEVELS.OWNER, "DELETE")).status).toBe(200);
    await drain();
    expect(index.size).toBe(0);
  });
});

describe("erasing a workspace with several shards", () => {
  afterEach(() => useStoredDirectorySource());

  test("wipes every shard's rows and objects, and resumes when a shard failed", async () => {
    useStoredDirectorySource();
    // Defining a deployment installs its schema, and the test before this one defined another.
    const h = harness(defineTapeDB({ schema: schema({ message: model({ room: t.string(), body: t.string(), n: t.number() }).partitionBy("room").access(anyone) }) }) as never);
    for (let i = 0; i < 30; i++) await h.insert(`z${i}`, `key-${i}`, i);
    expect((await h.split()).status).toBe(200);
    expect((await h.split({ shard: shardName(WS, 1) })).status).toBe(200);
    for (const entry of h.rooms.values()) await entry.room.alarm();
    const names = [WS, shardName(WS, 1), shardName(WS, 2)];
    for (const name of names) expect([...h.data.objects.keys()].some((key) => key.startsWith(name === WS ? `ws/${WS}/log/` : `ws/${WS}/s/${name.split(".s")[1]}/`))).toBe(true);
    const tables = (name: string) => (h.rooms.get(name)!.db.query("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'message'").all()).length;

    // The second shard fails once: nothing of the control shard is deleted yet.
    const last = h.rooms.get(shardName(WS, 2))!.room as unknown as { eraseShard(): Promise<void> };
    const real = last.eraseShard.bind(last);
    let fail = true;
    last.eraseShard = async () => { if (fail) throw new Error("shard unavailable"); return real(); };
    const first = await h.call("/", undefined, WORKSPACE_ROLE_LEVELS.OWNER, "DELETE");
    expect(first.status).toBe(500);
    expect(tables(WS)).toBe(1);
    expect(await readStoredDirectory(h.data as never, WS)).not.toBeNull();

    fail = false;
    const second = await h.call("/", undefined, WORKSPACE_ROLE_LEVELS.OWNER, "DELETE");
    expect(second.status).toBe(200);
    for (const name of names) expect(tables(name)).toBe(0);
    expect([...h.data.objects.keys()].filter((key) => key.startsWith(`ws/${WS}/`))).toEqual([]);

    // No shard writes anything back, and each answers that it is gone.
    for (const entry of h.rooms.values()) await entry.room.alarm();
    expect([...h.data.objects.keys()].filter((key) => key.startsWith(`ws/${WS}/`))).toEqual([]);
    for (const name of names.slice(1)) expect((await h.call(`/status?shard=${name}`)).status).toBeGreaterThanOrEqual(400);
    expect((await h.call("/query", { query: { message: {} } })).status).toBe(410);
  });
});

describe("what a split cannot carry yet", () => {
  test("a relation between rows that may live on different shards", async () => {
    const linked = defineTapeDB({
      schema: schema({
        author: model({ name: t.string() }).access(anyone),
        post: model({ title: t.string(), author: t.belongsTo("author") }).access(anyone),
      }),
    });
    const h = harness(linked as never);
    const response = await h.split();
    expect(response.status).toBe(409);
    expect(((await response.json()) as { error: { code: string; message: string } }).error.code).toBe("split_unsupported");
  });

  test("children placed with their parent split together", () => {
    const graph = {
      event: { partitionColumn: "id", relations: { sections: { kind: "hasMany" as const, target: "section", foreignKey: "eventId" } } },
      section: { partitionColumn: "eventId", relations: { event: { kind: "belongsTo" as const, target: "event", foreignKey: "eventId" } } },
    };
    expect(colocationProblems(graph)).toEqual([]);
    expect(colocationProblems({ ...graph, section: { ...graph.section, partitionColumn: "id" } })).toHaveLength(1);
  });

  test("planning names the next free shard and refuses a point outside the range", () => {
    const two: ShardDirectory = { workspaceId: WS, epoch: 4, ranges: [{ from: 0, shard: WS }, { from: 100, shard: shardName(WS, 5) }] };
    expect(planSplit(two, WS).target).toBe(shardName(WS, 6));
    expect(planSplit(two, WS).at).toBe(50);
    expect(planSplit(two, WS).next.epoch).toBe(5);
    expect(() => planSplit(two, WS, 100)).toThrow();
    expect(() => planSplit(two, shardName(WS, 5), 99)).toThrow();
  });
});
