/**
 * `adjust`: counting on a number field inside the transaction, from the
 * value the row holds then. On real rooms behind the real Worker.
 */

import { Database } from "bun:sqlite";
import { afterEach, describe, expect, mock, test } from "bun:test";

import { WORKSPACE_ROLE_LEVELS } from "../src/claims";
import { signRoleClaim } from "../src/mint";
import { check, model, role, schema, t } from "../src/schema";
import { shardName } from "../src/engine/r2-keys";
import { HASH_SPACE, shardForKey, type ShardDirectory } from "../src/shards/directory";
import { useStoredDirectorySource } from "../src/shards/router";
import { storeDirectory } from "../src/shards/stored";
import { plan } from "../src/model/plan";
import { FakeR2Bucket } from "./fixtures/test-support";
import { FakeRoomContext } from "./fixtures/room-harness";

class MockDurableObject {
  constructor(protected ctx: unknown, protected env: unknown) {}
}
mock.module("cloudflare:workers", () => ({ DurableObject: MockDurableObject }));
const { defineTapeDB } = await import("../src/worker/index");

const SECRET = "adjust-test-secret-long-enough-32-chars";
const WS = "0190a5b2-7c3d-4e8f-9a0b-1c2d3e4f5c22";
const anyone = { read: role("member"), create: role("member"), update: role("member"), delete: role("member") } as const;
const models = {
  ticket: model({ name: t.string(), left: t.number(), sold: t.number().default(0), note: t.string().optional() }).access(anyone),
  // May only ever go down, and only for the owner.
  wallet: model({ owner: t.string(), balance: t.number() }).access({ ...anyone, update: check(({ auth, row, data }) => row?.owner === auth.sub && (data?.balance === undefined || (data.balance as number) <= (row?.balance as number))) }),
};
const define = () => defineTapeDB({ schema: schema(models) });

async function harness(directory?: ShardDirectory) {
  useStoredDirectorySource();
  const app = define();
  const data = new FakeR2Bucket();
  if (directory) await storeDirectory(data as never, directory, null);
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
  const transact = async (ops: unknown[], sub = "u", clientTxId: string = crypto.randomUUID()) => {
    const { token } = await signRoleClaim(SECRET, { sub, workspaceId: WS, role: WORKSPACE_ROLE_LEVELS.MEMBER });
    const response = await app.worker.fetch(new Request(`https://tapedb.test/engine/workspaces/${WS}/transact`, { method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: JSON.stringify({ txId: crypto.randomUUID(), clientTxId, ops }) }), env, {} as ExecutionContext);
    const body = (await response.json()) as { ok: boolean; error?: { code: string; message: string } };
    return { status: response.status, code: body.error?.code ?? null, message: body.error?.message ?? "" };
  };
  const value = (shard: string, table: string, id: string, column: string) => (rooms.get(shard)?.db.query(`SELECT "${column}" AS v FROM "${table}" WHERE id = ?`).get(id) as { v: number } | null)?.v;
  return { transact, value, rooms, open, data, app };
}

afterEach(() => useStoredDirectorySource());

describe("adjust", () => {
  test("twenty seats, fifty buyers at once: twenty get one, thirty are refused, none is sold twice", async () => {
    const h = await harness();
    expect((await h.transact([{ op: "insert", namespace: "ticket", id: "ga", values: { name: "GA", left: 20, sold: 0 } }])).status).toBe(200);
    const results = await Promise.all(Array.from({ length: 50 }, () => h.transact([
      { op: "adjust", namespace: "ticket", id: "ga", field: "left", by: -1, min: 0 },
      { op: "adjust", namespace: "ticket", id: "ga", field: "sold", by: 1 },
    ])));
    expect(results.filter((r) => r.status === 200)).toHaveLength(20);
    expect(results.filter((r) => r.code === "bound_exceeded" && r.status === 409)).toHaveLength(30);
    expect(h.value(WS, "ticket", "ga", "left")).toBe(0);
    // A refused transaction applied none of its ops.
    expect(h.value(WS, "ticket", "ga", "sold")).toBe(20);
  });

  test("more than one at a time, a ceiling, and what it refuses", async () => {
    const h = await harness();
    await h.transact([{ op: "insert", namespace: "ticket", id: "t", values: { name: "T", left: 5, sold: 0 } }]);
    expect((await h.transact([{ op: "adjust", namespace: "ticket", id: "t", field: "left", by: -3, min: 0 }])).status).toBe(200);
    const short = await h.transact([{ op: "adjust", namespace: "ticket", id: "t", field: "left", by: -3, min: 0 }]);
    expect(short.code).toBe("bound_exceeded");
    expect(short.message).toContain("is 2");
    expect((await h.transact([{ op: "adjust", namespace: "ticket", id: "t", field: "left", by: 4, max: 5 }])).code).toBe("bound_exceeded");
    expect((await h.transact([{ op: "adjust", namespace: "ticket", id: "t", field: "left", by: 3, max: 5 }])).status).toBe(200);
    expect(h.value(WS, "ticket", "t", "left")).toBe(5);
    // Without a bound it is a plain counter, and may go negative.
    expect((await h.transact([{ op: "adjust", namespace: "ticket", id: "t", field: "left", by: -9 }])).status).toBe(200);
    expect(h.value(WS, "ticket", "t", "left")).toBe(-4);

    expect((await h.transact([{ op: "adjust", namespace: "ticket", id: "nope", field: "left", by: 1 }])).code).toBe("not_found");
    expect((await h.transact([{ op: "adjust", namespace: "ticket", id: "t", field: "name", by: 1 }])).code).toBe("invalid_op");
    expect((await h.transact([{ op: "adjust", namespace: "ticket", id: "t", field: "missing", by: 1 }])).code).toBe("unknown_attribute");
    expect((await h.transact([{ op: "adjust", namespace: "ticket", id: "t", field: "left", by: 0 }])).code).toBe("invalid_op");
  });

  test("a retry with the same id counts once", async () => {
    const h = await harness();
    await h.transact([{ op: "insert", namespace: "ticket", id: "r", values: { name: "R", left: 10, sold: 0 } }]);
    const ops = [{ op: "adjust", namespace: "ticket", id: "r", field: "left", by: -4, min: 0 }];
    expect((await h.transact(ops, "u", "same")).status).toBe(200);
    expect((await h.transact(ops, "u", "same")).status).toBe(200);
    expect(h.value(WS, "ticket", "r", "left")).toBe(6);
  });

  test("a row rule sees the value the adjust comes to", async () => {
    const h = await harness();
    await h.transact([{ op: "insert", namespace: "wallet", id: "w", values: { owner: "ann", balance: 10 } }], "ann");
    expect((await h.transact([{ op: "adjust", namespace: "wallet", id: "w", field: "balance", by: -3, min: 0 }], "ann")).status).toBe(200);
    expect((await h.transact([{ op: "adjust", namespace: "wallet", id: "w", field: "balance", by: 5 }], "ann")).code).toBe("permission_denied");
    expect((await h.transact([{ op: "adjust", namespace: "wallet", id: "w", field: "balance", by: -1 }], "bob")).code).toBe("permission_denied");
    expect(h.value(WS, "wallet", "w", "balance")).toBe(7);
  });

  test("the count survives a rebuild from the log in R2", async () => {
    const h = await harness();
    await h.transact([{ op: "insert", namespace: "ticket", id: "d", values: { name: "D", left: 9, sold: 0 } }]);
    for (let i = 0; i < 4; i += 1) await h.transact([{ op: "adjust", namespace: "ticket", id: "d", field: "left", by: -2, min: 0 }]);
    expect((await h.transact([{ op: "adjust", namespace: "ticket", id: "d", field: "left", by: -2, min: 0 }])).code).toBe("bound_exceeded");
    await h.rooms.get(WS)!.room.alarm();
    h.rooms.delete(WS);
    const reborn = h.open(WS);
    await reborn.context.ready;
    for (let i = 0; i < 10 && h.value(WS, "ticket", "d", "left") === undefined; i += 1) await reborn.room.alarm();
    expect(h.value(WS, "ticket", "d", "left")).toBe(1);
  });

  test("across shards: it runs on the row's shard, and in a transaction with other shards all commit or none", async () => {
    const two: ShardDirectory = { workspaceId: WS, epoch: 1, ranges: [{ from: 0, shard: WS }, { from: HASH_SPACE / 2, shard: shardName(WS, 1) }] };
    const h = await harness(two);
    const on = (shard: string, label: string) => { for (let n = 0; ; n += 1) if (shardForKey(two, `${label}${n}`) === shard) return `${label}${n}`; };
    const a = on(WS, "a");
    const b = on(shardName(WS, 1), "b");
    await h.transact([{ op: "insert", namespace: "ticket", id: a, values: { name: "A", left: 3, sold: 0 } }, { op: "insert", namespace: "ticket", id: b, values: { name: "B", left: 1, sold: 0 } }]);
    // One of each: commits on both shards.
    const both = [{ op: "adjust", namespace: "ticket", id: a, field: "left", by: -1, min: 0 }, { op: "adjust", namespace: "ticket", id: b, field: "left", by: -1, min: 0 }];
    expect((await h.transact(both)).status).toBe(200);
    expect([h.value(WS, "ticket", a, "left"), h.value(shardName(WS, 1), "ticket", b, "left")]).toEqual([2, 0]);
    // B is sold out: A is not charged for a bundle that cannot be had.
    expect((await h.transact(both)).code).toBe("bound_exceeded");
    expect([h.value(WS, "ticket", a, "left"), h.value(shardName(WS, 1), "ticket", b, "left")]).toEqual([2, 0]);
  });
});

describe("update({ data: { field: { decrement } } })", () => {
  const graph = schema(models).graph;
  test("plans an adjust, beside a patch only when something is also set", () => {
    const counted = plan(graph, graph.ticket!, "update", { where: { id: "t" }, data: { left: { decrement: 2, min: 0 }, sold: { increment: 2 } } });
    expect(counted).toMatchObject({ kind: "write", ops: [
      { op: "adjust", namespace: "ticket", id: "t", field: "left", by: -2, min: 0 },
      { op: "adjust", namespace: "ticket", id: "t", field: "sold", by: 2 },
    ] });
    const mixed = plan(graph, graph.ticket!, "update", { where: { id: "t" }, data: { note: "last few", left: { decrement: 1, min: 0 } } }) as { ops: Array<{ op: string }> };
    expect(mixed.ops.map((op) => op.op)).toEqual(["patch", "adjust"]);
    expect(() => plan(graph, graph.ticket!, "update", { where: { id: "t" }, data: { left: { decrement: 0 } } })).toThrow(/other than 0/);
    expect(() => plan(graph, graph.ticket!, "update", { where: { id: "t" }, data: { left: { increment: 1, decrement: 1 } } })).toThrow(/not both/);
  });
});
