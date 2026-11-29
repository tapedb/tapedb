/**
 * Writes carry their partition key, and the Worker routes a transaction to
 * the shard its rows live on (ADR 0002, phase 1, step 2).
 */

import { afterEach, describe, expect, mock, test } from "bun:test";

import { useLegacyFixture } from "./fixtures/registry";
useLegacyFixture();

import { WORKSPACE_ROLE_LEVELS } from "../src/claims";
import { signRoleClaim } from "../src/mint";
import { plan } from "../src/model/plan";
import { model, schema, t } from "../src/schema";
import { HASH_SPACE, hashKey, shardForKey, type ShardDirectory } from "../src/shards/directory";
import { RouteError, partsForOps } from "../src/shards/route-tx";
import { singleShardSource, useDirectorySource } from "../src/shards/router";
import { FakeR2Bucket, TEST_WORKSPACE } from "./fixtures/test-support";

class MockDurableObject {
  constructor(protected ctx: unknown, protected env: unknown) {}
}
mock.module("cloudflare:workers", () => ({ DurableObject: MockDurableObject }));
const { defineTapeDB } = await import("../src/worker/index");

const app = schema({
  venue: model({ name: t.string() }),
  section: model({ name: t.string(), seats: t.hasMany("seat") }),
  seat: model({ number: t.number(), heldBy: t.string().optional(), section: t.belongsTo("section") }).partitionBy("section"),
  message: model({ room: t.string(), body: t.string() }).partitionBy("room"),
});
const g = app.graph;
type Op = { op: string; namespace: string; id?: string; key?: string };
const ops = (method: string, model: string, args: unknown) => {
  const p = plan(g, g[model]!, method, args) as { ops?: Op[]; op?: Op };
  return p.ops ?? [p.op!];
};

describe("the client puts the partition key on every write", () => {
  test("a model placed by its id sends no key: the id is the key", () => {
    for (const op of ops("update", "venue", { where: { id: "v1" }, data: { name: "x" } })) expect(op.key).toBeUndefined();
  });

  test("create takes the key from the data", () => {
    expect(ops("create", "seat", { data: { number: 1, sectionId: "s1" } })[0]).toMatchObject({ op: "insert", key: "s1" });
    expect(ops("create", "seat", { data: { number: 1, section: { connect: "s1" } } }).find((o) => o.op === "insert")).toMatchObject({ key: "s1" });
    expect(ops("create", "message", { data: { room: "lobby", body: "hi" } })[0]).toMatchObject({ key: "lobby" });
  });

  test("update, upsert and delete need the key in where, and say so", () => {
    expect(() => ops("update", "seat", { where: { id: "a" }, data: { heldBy: "u" } })).toThrow(/partitioned by sectionId: update needs sectionId in where/);
    expect(() => ops("delete", "message", { where: { id: "a" } })).toThrow(/needs room in where/);
    expect(ops("update", "seat", { where: { id: "a", sectionId: "s1" }, data: { heldBy: "u" } })[0]).toMatchObject({ op: "patch", key: "s1" });
    expect(ops("delete", "message", { where: { id: "a", room: "lobby" } })[0]).toMatchObject({ op: "delete", key: "lobby" });
  });

  test("the key cannot change", () => {
    expect(() => ops("update", "message", { where: { id: "a", room: "lobby" }, data: { room: "elsewhere" } })).toThrow(/cannot change/);
    expect(() => ops("update", "seat", { where: { id: "a", sectionId: "s1" }, data: { section: { connect: "s2" } } })).toThrow(/cannot change/);
    expect(ops("update", "message", { where: { id: "a", room: "lobby" }, data: { room: "lobby", body: "same room" } })[0]).toMatchObject({ key: "lobby" });
    expect(() => ops("upsert", "message", { where: { id: "a", room: "lobby" }, create: { room: "other", body: "x" }, update: {} })).toThrow(/must match/);
    expect(() => ops("updateMany", "message", { where: { room: "lobby" }, data: { room: "x" } })).toThrow(/cannot change/);
  });

  test("a bulk write carries a key only when where pins it", () => {
    expect(ops("updateMany", "message", { where: { room: "lobby" }, data: { body: "x" } })[0]).toMatchObject({ op: "patchMany", key: "lobby" });
    expect(ops("deleteMany", "message", { where: { body: "spam" } })[0]!.key).toBeUndefined();
  });
});

/** Four shards over the hash space. */
const four: ShardDirectory = { workspaceId: TEST_WORKSPACE, epoch: 1, ranges: [0, 1, 2, 3].map((i) => ({ from: (HASH_SPACE / 4) * i, shard: `${TEST_WORKSPACE}:${i}` })) };
/** Two keys known to land on different shards of `four`. */
const [k1, k2] = (() => {
  const first = "room-0";
  for (let i = 1; i < 100; i++) if (shardForKey(four, `room-${i}`) !== shardForKey(four, first)) return [first, `room-${i}`];
  throw new Error("no two keys on different shards");
})();

describe("routing a transaction", () => {
  const placements = Object.fromEntries(Object.entries(g).map(([k, v]) => [k, { partitionColumn: v.partitionColumn }]));
  const msg = (key: string, id = "m1") => ({ op: "insert", namespace: "message", id, key, values: { room: key, body: "x" } });

  /** The shards a transaction's ops land on. */
  const shardsFor = (...args: Parameters<typeof partsForOps>) => [...partsForOps(...args).keys()];

  test("ops on one key go to that key's shard", () => {
    expect(shardsFor(four, placements, [msg(k1, "a"), msg(k1, "b")])).toEqual([shardForKey(four, k1)]);
  });

  test("a model placed by id routes by its id", () => {
    expect(shardsFor(four, placements, [{ op: "patch", namespace: "venue", id: "v1", values: {} }])).toEqual([shardForKey(four, "v1")]);
  });

  test("ops on two shards are split by shard, each part keeping its order", () => {
    const parts = partsForOps(four, placements, [msg(k1, "a"), msg(k2, "b"), msg(k1, "c")]);
    expect(parts.size).toBe(2);
    expect((parts.get(shardForKey(four, k1)) as Array<{ id: string }>).map((op) => op.id)).toEqual(["a", "c"]);
    expect((parts.get(shardForKey(four, k2)) as Array<{ id: string }>).map((op) => op.id)).toEqual(["b"]);
  });

  test("a bulk write without a key goes to every shard", () => {
    expect(shardsFor(four, placements, [{ op: "deleteMany", namespace: "message", where: {} }]).sort()).toEqual([...new Set(four.ranges.map((range) => range.shard))].sort());
  });

  test("a partitioned op without a key, or one changing it, is refused", () => {
    const code = (fn: () => unknown) => { try { fn(); return null; } catch (error) { return (error as RouteError).code; } };
    expect(code(() => partsForOps(four, placements, [{ op: "patch", namespace: "message", id: "m", values: {} }]))).toBe("partition_key_missing");
    expect(code(() => partsForOps(four, placements, [{ op: "patch", namespace: "message", id: "m", key: k1, values: { room: k2 } }]))).toBe("partition_key_immutable");
  });

  test("with one shard everything lands on it", () => {
    const one: ShardDirectory = { workspaceId: TEST_WORKSPACE, epoch: 0, ranges: [{ from: 0, shard: TEST_WORKSPACE }] };
    expect(shardsFor(one, placements, [msg(k1), msg(k2, "m2"), { op: "deleteMany", namespace: "message", where: {} }])).toEqual([TEST_WORKSPACE]);
  });
});

describe("the Worker routes /transact", () => {
  const SECRET = "partition-writes-secret-long-enough-32by";
  const tapedb = defineTapeDB({ schema: app });
  afterEach(() => useDirectorySource(singleShardSource));

  async function transact(body: unknown) {
    const asked: string[] = [];
    const binding = { idFromName: (n: string) => n, get: (id: string) => ({ fetch: async (r: Request) => (asked.push(`${id} ${await r.text()}`.slice(0, 80)), new Response('{"ok":true,"result":{}}')) }) };
    const { token } = await signRoleClaim(SECRET, { sub: "u", workspaceId: TEST_WORKSPACE, role: WORKSPACE_ROLE_LEVELS.MEMBER });
    const response = await tapedb.worker.fetch(
      new Request(`http://w.test/engine/workspaces/${TEST_WORKSPACE}/transact`, { method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: JSON.stringify(body) }),
      { WORKSPACE: binding, DATA: new FakeR2Bucket(), TAPEDB_CLAIM_SECRET: SECRET, ENVIRONMENT: "development" } as never,
      {} as ExecutionContext
    );
    return { response, asked };
  }

  test("with one shard the transaction goes to the workspace's own object, as before", async () => {
    const { response, asked } = await transact({ clientTxId: "c", ops: [{ op: "insert", namespace: "message", id: "a", key: k1, values: { room: k1, body: "x" } }] });
    expect(response.status).toBe(200);
    expect(asked.map((a) => a.split(" ")[0])).toEqual([TEST_WORKSPACE]);
  });

  test("with four shards it goes to the shard that owns its key, body intact", async () => {
    useDirectorySource({ load: async () => four });
    const { response, asked } = await transact({ clientTxId: "c", ops: [{ op: "insert", namespace: "message", id: "a", key: k2, values: { room: k2, body: "x" } }] });
    expect(response.status).toBe(200);
    expect(asked).toHaveLength(1);
    expect(asked[0]!.split(" ")[0]).toBe(shardForKey(four, k2));
    expect(asked[0]).toContain('"clientTxId":"c"');
  });

  test("a transaction across shards needs a transaction id before any shard sees it (the commit is in shards-tx.test.ts)", async () => {
    useDirectorySource({ load: async () => four });
    const { response, asked } = await transact({ clientTxId: "c", ops: [
      { op: "insert", namespace: "message", id: "a", key: k1, values: { room: k1, body: "x" } },
      { op: "insert", namespace: "message", id: "b", key: k2, values: { room: k2, body: "y" } },
    ] });
    expect(response.status).toBe(400);
    expect(((await response.json()) as { error: { code: string } }).error.code).toBe("invalid_envelope");
    expect(asked).toHaveLength(0);
  });

  test("hashKey is what decides: the same key always lands on the same shard", () => {
    expect(shardForKey(four, k1)).toBe(shardForKey(four, k1));
    expect(hashKey(k1)).toBe(hashKey(k1));
  });
});
