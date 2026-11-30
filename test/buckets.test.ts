/**
 * Bucketed keys (ADR 0002, phase 4): `partitionBy(field, { buckets })`
 * spreads one key's rows over several shard keys, so one busy key is written
 * on several shards and read back in order. On real rooms behind the Worker.
 */

import { Database } from "bun:sqlite";
import { afterEach, describe, expect, mock, test } from "bun:test";

import { WORKSPACE_ROLE_LEVELS } from "../src/claims";
import { signRoleClaim } from "../src/mint";
import { model, role, schema, t } from "../src/schema";
import { shardName } from "../src/engine/r2-keys";
import { HASH_SPACE, bucketKeys, routingKey, shardForKey, type ShardDirectory } from "../src/shards/directory";
import { partsForOps } from "../src/shards/route-tx";
import { shardsForQuery, type ReadGraph } from "../src/shards/read-fanout";
import { useStoredDirectorySource } from "../src/shards/router";
import { storeDirectory } from "../src/shards/stored";
import { FakeR2Bucket } from "./fixtures/test-support";
import { FakeRoomContext } from "./fixtures/room-harness";

class MockDurableObject {
  constructor(protected ctx: unknown, protected env: unknown) {}
}
mock.module("cloudflare:workers", () => ({ DurableObject: MockDurableObject }));
const { defineTapeDB } = await import("../src/worker/index");

const SECRET = "bucket-test-secret-long-enough-32-chars";
const WS = "0190a5b2-7c3d-4e8f-9a0b-1c2d3e4f5e55";
const anyone = { read: role("member"), create: role("member"), update: role("member"), delete: role("member") } as const;
const four: ShardDirectory = { workspaceId: WS, epoch: 1, ranges: [0, 1, 2, 3].map((i) => ({ from: (HASH_SPACE / 4) * i, shard: shardName(WS, i) })) };
const shards = four.ranges.map((range) => range.shard);
const models = () => ({
  message: model({ roomId: t.string(), body: t.string(), at: t.number() }).access(anyone).partitionBy("roomId", { buckets: 16 }),
  member: model({ roomId: t.string(), name: t.string() }).access(anyone).partitionBy("roomId"),
});

async function harness(directory: ShardDirectory = four) {
  useStoredDirectorySource();
  const app = defineTapeDB({ schema: schema(models()) });
  const data = new FakeR2Bucket();
  await storeDirectory(data as never, directory, null);
  const rooms = new Map<string, { context: FakeRoomContext; room: InstanceType<typeof app.WorkspaceRoom>; db: Database }>();
  const open = (name: string) => {
    let entry = rooms.get(name);
    if (!entry) {
      const db = new Database(":memory:");
      const context = new FakeRoomContext(db, name);
      entry = { context, db, room: new app.WorkspaceRoom(context as never, env as never) };
      rooms.set(name, entry);
    }
    return entry;
  };
  const env = {
    DATA: data, FILES: new FakeR2Bucket(), TAPEDB_CLAIM_SECRET: SECRET, ENVIRONMENT: "development",
    WORKSPACE: { idFromName: (name: string) => name, get: (name: string) => new Proxy({}, { get: (_t, method: string) => async (...args: unknown[]) => {
      const entry = open(name);
      await entry.context.ready;
      if (method === "fetch") { const [input, init] = args as [Request | string, RequestInit | undefined]; return entry.room.fetch(typeof input === "string" ? new Request(input, init) : input); }
      return (entry.room as unknown as Record<string, (...a: unknown[]) => unknown>)[method]!(...args);
    } }) },
  } as never;
  const call = async (path: string, body: unknown, level: number = WORKSPACE_ROLE_LEVELS.MEMBER) => {
    const { token } = await signRoleClaim(SECRET, { sub: "u", workspaceId: WS, role: level });
    const response = await app.worker.fetch(new Request(`https://tapedb.test/engine/workspaces/${WS}${path}`, { method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: JSON.stringify(body) }), env, {} as ExecutionContext);
    return { status: response.status, body: (await response.json()) as Record<string, any> };
  };
  const transact = (ops: unknown[]) => call("/transact", { txId: crypto.randomUUID(), clientTxId: crypto.randomUUID(), ops });
  const query = (document: unknown) => call("/query", { query: document });
  const where = (id: string) => [...rooms.keys()].filter((shard) => rooms.get(shard)!.db.query("SELECT 1 FROM message WHERE id = ?").get(id) !== null);
  const say = (room: string, n: number) => ({ op: "insert", namespace: "message", id: `m-${room}-${String(n).padStart(3, "0")}`, key: room, values: { roomId: room, body: `hello ${n}`, at: n } });
  return { call, transact, query, rooms, where, say };
}

afterEach(() => useStoredDirectorySource());

describe("partitionBy with buckets", () => {
  test("takes 2 to 256 buckets, on a plain field only", () => {
    expect(() => model({ roomId: t.string() }).partitionBy("roomId", { buckets: 1 })).toThrow("2 to 256");
    expect(() => model({ roomId: t.string() }).partitionBy("roomId", { buckets: 1.5 })).toThrow("2 to 256");
    expect(() => model({ roomId: t.string() }).partitionBy("roomId", { buckets: 257 })).toThrow("2 to 256");
    expect(() => schema({ room: model({ name: t.string() }), message: model({ room: t.belongsTo("room") }).partitionBy("room", { buckets: 4 }) })).toThrow("plain field");
    expect((schema(models()).graph as Record<string, { buckets?: number }>).message!.buckets).toBe(16);
  });

  test("a row is placed by its key and its id; a read of the key asks every bucket's shard", () => {
    const placements = { message: { partitionColumn: "roomId", buckets: 16 } };
    const placed = new Set(Array.from({ length: 64 }, (_, n) => [...partsForOps(four, placements, [{ op: "insert", namespace: "message", id: `m${n}`, key: "lobby", values: { roomId: "lobby" } }]).keys()][0]));
    expect(placed.size).toBe(4);
    // The same row always goes to the same shard, so an update finds it.
    const insert = partsForOps(four, placements, [{ op: "insert", namespace: "message", id: "m7", key: "lobby", values: {} }]);
    const patch = partsForOps(four, placements, [{ op: "patch", namespace: "message", id: "m7", key: "lobby", values: { body: "x" } }]);
    expect([...patch.keys()]).toEqual([...insert.keys()]);
    expect([...insert.keys()]).toEqual([shardForKey(four, routingKey("lobby", "m7", 16))]);
    // A bulk write pinned to the key reaches every bucket's shard.
    expect(partsForOps(four, placements, [{ op: "patchMany", namespace: "message", key: "lobby", where: {}, values: {} }]).size).toBe(new Set(bucketKeys("lobby", 16).map((key) => shardForKey(four, key))).size);
    const graph = schema(models()).graph as unknown as ReadGraph;
    expect(shardsForQuery(four, graph, { message: { $: { where: { roomId: "lobby" } } } })).toHaveLength(4);
    expect(shardsForQuery(four, graph, { member: { $: { where: { roomId: "lobby" } } } })).toEqual([shardForKey(four, "lobby")]);
  });

  test("one busy room is written on every shard and read back whole, in order", async () => {
    const h = await harness();
    const results = await Promise.all(Array.from({ length: 120 }, (_, n) => h.transact([h.say("lobby", n)])));
    expect(results.every((result) => result.status === 200)).toBe(true);
    await h.transact([h.say("quiet", 0)]);
    const perShard = shards.map((shard) => (h.rooms.get(shard)?.db.query("SELECT COUNT(*) AS n FROM message WHERE room_id = 'lobby'").get() as { n: number } | null)?.n ?? 0);
    expect(perShard.every((n) => n > 10)).toBe(true);
    expect(perShard.reduce((a, b) => a + b, 0)).toBe(120);

    const latest = await h.query({ message: { $: { where: { roomId: "lobby" }, order: { at: "desc" }, limit: 25 } } });
    expect(latest.status).toBe(200);
    expect(latest.body.data.message.map((row: { at: number }) => row.at)).toEqual(Array.from({ length: 25 }, (_, n) => 119 - n));
    const count = await h.query({ message: { $: { where: { roomId: "lobby" }, count: true, limit: 0 } } });
    expect(count.body.pageInfo.message.count).toBe(120);

    // A row is found where it was put, by its id and key.
    const id = h.say("lobby", 42).id;
    expect(h.where(id)).toHaveLength(1);
    expect((await h.transact([{ op: "patch", namespace: "message", id, key: "lobby", values: { body: "edited" } }])).status).toBe(200);
    expect((await h.query({ message: { $: { where: { id } } } })).body.data.message[0].body).toBe("edited");
    expect((await h.transact([{ op: "delete", namespace: "message", id, key: "lobby" }])).status).toBe(200);
    expect(h.where(id)).toHaveLength(0);
    // A bulk write over the room reaches every bucket.
    expect((await h.transact([{ op: "patchMany", namespace: "message", key: "lobby", where: { roomId: "lobby" }, values: { body: "seen" } }])).status).toBe(200);
    const seen = await h.query({ message: { $: { where: { roomId: "lobby", body: "seen" }, count: true, limit: 0 } } });
    expect(seen.body.pageInfo.message.count).toBe(119);
  });

  test("a split moves a bucketed room's rows by bucket, and nothing is lost or left behind", async () => {
    const one: ShardDirectory = { workspaceId: WS, epoch: 1, ranges: [{ from: 0, shard: shardName(WS, 0) }] };
    const h = await harness(one);
    for (let n = 0; n < 80; n += 1) expect((await h.transact([h.say("lobby", n)])).status).toBe(200);
    const split = await h.call("/shards/split", {}, WORKSPACE_ROLE_LEVELS.OWNER);
    expect(split.body.ok).toBe(true);
    // One room's rows now live on both shards: the room itself was divided.
    const counts = [shardName(WS, 0), shardName(WS, 1)].map((shard) => (h.rooms.get(shard)!.db.query("SELECT COUNT(*) AS n FROM message WHERE id NOT IN (SELECT id FROM _tapedb_split_hidden)").get() as { n: number }).n);
    expect(counts[0]! > 0 && counts[1]! > 0).toBe(true);
    expect(counts[0]! + counts[1]!).toBe(80);
    const all = await h.query({ message: { $: { where: { roomId: "lobby" }, order: { at: "asc" }, limit: 100 } } });
    expect(all.body.data.message.map((row: { at: number }) => row.at)).toEqual(Array.from({ length: 80 }, (_, n) => n));
    // Writes after the split land on the bucket's new shard and read back.
    for (let n = 80; n < 100; n += 1) expect((await h.transact([h.say("lobby", n)])).status).toBe(200);
    const after = await h.query({ message: { $: { where: { roomId: "lobby" }, count: true, limit: 0 } } });
    expect(after.body.pageInfo.message.count).toBe(100);
  });
});
