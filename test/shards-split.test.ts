/**
 * Splitting a shard (ADR 0002, phase 1, step 4b), on real rooms behind the
 * real Worker: rows and receipts move to a new shard, the directory is
 * stored with the next epoch, reads and writes find every row where it now
 * lives, and the new shard rebuilds from its own log in R2.
 */

import { Database } from "bun:sqlite";
import { afterEach, describe, expect, mock, test } from "bun:test";

import { WORKSPACE_ROLE_LEVELS } from "../src/claims";
import { signRoleClaim } from "../src/mint";
import { model, role, schema, t } from "../src/schema";
import { shardName } from "../src/engine/r2-keys";
import { HASH_SPACE, hashKey, shardForKey, type ShardDirectory } from "../src/shards/directory";
import { useStoredDirectorySource } from "../src/shards/router";
import { readStoredDirectory } from "../src/shards/stored";
import { colocationProblems, planSplit } from "../src/shards/split";
import { FakeR2Bucket } from "./fixtures/test-support";
import { FakeRoomContext } from "./fixtures/room-harness";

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

function harness(worker = app) {
  const data = new FakeR2Bucket();
  const rooms = new Map<string, { context: FakeRoomContext; room: Room; db: Database }>();
  const hooks: { beforeAccept?: (shard: string) => void } = {};
  const open = (name: string) => {
    let entry = rooms.get(name);
    if (entry === undefined) {
      const db = new Database(":memory:");
      const context = new FakeRoomContext(db, name);
      entry = { context, db, room: new worker.WorkspaceRoom(context as never, env as never) as Room };
      rooms.set(name, entry);
    }
    return entry;
  };
  const env = {
    DATA: data,
    FILES: new FakeR2Bucket(),
    TAPEDB_CLAIM_SECRET: SECRET,
    ENVIRONMENT: "development",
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
          if (method === "acceptSplitRows") hooks.beforeAccept?.(name);
          return (entry.room as unknown as Record<string, (...a: unknown[]) => unknown>)[method]!(...args);
        },
      }),
    },
  } as never;
  const call = async (path: string, body?: unknown, level: number = WORKSPACE_ROLE_LEVELS.MEMBER) => {
    const { token } = await signRoleClaim(SECRET, { sub: "u", workspaceId: WS, role: level });
    return worker.worker.fetch(
      new Request(`https://tapedb.test/engine/workspaces/${WS}${path}`, {
        method: body === undefined ? "GET" : "POST",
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
  const rowsOn = (name: string) => (rooms.get(name)?.db.query("SELECT id, room FROM message ORDER BY id").all() ?? []) as Array<{ id: string; room: string }>;
  return { data, rooms, hooks, call, insert, split, rowsOn, open };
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

  test("a split that stopped part-way resumes, and publishes nothing until the copy is done", async () => {
    useStoredDirectorySource();
    const h = harness();
    for (let i = 0; i < 30; i++) await h.insert(`p${i}`, `key-${i}`, i);
    let fail = true;
    h.hooks.beforeAccept = () => { if (fail) throw new Error("the new shard went away"); };
    const stopped = await h.split();
    expect(stopped.status).toBe(503);
    expect(((await stopped.json()) as { error: { code: string } }).error.code).toBe("shard_splitting");
    expect(await readStoredDirectory(h.data as never, WS)).toBeNull();
    // Writes wait while the split is unfinished; reads go on.
    expect((await h.insert("blocked", "key-0", 0)).status).toBe(503);
    expect((await h.call("/query", { query: { message: { $: { limit: 0, count: true } } } })).status).toBe(200);
    fail = false;
    expect((await h.split()).status).toBe(200);
    expect(h.rowsOn(WS).length + h.rowsOn(shardName(WS, 1)).length).toBe(30);
    expect((await h.insert("unblocked", "key-0", 0)).status).toBe(200);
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
