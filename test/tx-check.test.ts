/**
 * Checks: the conditions a transaction runs on. A rule that reads before it
 * writes (no single-seat gap, a channel's limit, a seat still free) sends
 * its reads as `check` ops; unmet, the transaction writes nothing. On real
 * rooms behind the real Worker, on one shard and on four.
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

const SECRET = "check-test-secret-long-enough-32-chars!";
const WS = "0190a5b2-7c3d-4e8f-9a0b-1c2d3e4f5e88";
const anyone = { read: role("member"), create: role("member"), update: role("member"), delete: role("member") } as const;
const four: ShardDirectory = { workspaceId: WS, epoch: 1, ranges: [0, 1, 2, 3].map((i) => ({ from: (HASH_SPACE / 4) * i, shard: shardName(WS, i) })) };
const models = () => ({
  // Seats by section: a section's seats are on one shard.
  seat: model({ section: t.string(), number: t.number(), status: t.string(), channel: t.string().optional() }).partitionBy("section").access(anyone),
  order: model({ buyer: t.string(), seat: t.string() }).access(anyone),
  // Only its owner reads a note.
  note: model({ owner: t.string(), text: t.string() }).access({ ...anyone, read: check(({ auth, row }) => row?.owner === auth.sub) }),
});
const appSchema = () => schema(models());

afterEach(() => useStoredDirectorySource());

async function harness(directory?: ShardDirectory) {
  useStoredDirectorySource();
  const app = defineTapeDB({ schema: appSchema() });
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
  const transact = async (ops: unknown[], sub = "u") => {
    const { token } = await signRoleClaim(SECRET, { sub, workspaceId: WS, role: WORKSPACE_ROLE_LEVELS.MEMBER });
    const response = await app.worker.fetch(new Request(`https://tapedb.test/engine/workspaces/${WS}/transact`, { method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: JSON.stringify({ txId: crypto.randomUUID(), ops }) }), env, {} as ExecutionContext);
    const body = (await response.json()) as { ok: boolean; result?: { matched?: Record<string, number> }; error?: { code: string; message: string; opIndex?: number } };
    return { status: response.status, code: body.error?.code ?? null, message: body.error?.message ?? "", opIndex: body.error?.opIndex, matched: body.result?.matched };
  };
  const count = (sql: string) => [...rooms.values()].reduce((n, entry) => n + ((entry.db.query(sql).get() as { n: number } | null)?.n ?? 0), 0);
  const seat = (section: string, number: number, status = "free", channel?: string) => ({ op: "insert", namespace: "seat", id: `${section}-${number}`, key: section, values: { section, number, status, ...(channel ? { channel } : {}) } });
  return { transact, rooms, count, seat };
}

const sell = (id: string, section: string) => ({ op: "patch", namespace: "seat", id, key: section, values: { status: "sold" } });
const free = (id: string, section: string) => ({ op: "check", namespace: "seat", id, key: section, where: { status: "free" } });

describe("checks on one shard", () => {
  test("a seat is sold only while it is free; the second buyer writes nothing", async () => {
    const h = await harness();
    expect((await h.transact([h.seat("A", 1)])).status).toBe(200);
    const buy = (buyer: string) => h.transact([free("A-1", "A"), sell("A-1", "A"), { op: "insert", namespace: "order", id: `order-${buyer}`, values: { buyer, seat: "A-1" } }]);
    expect((await buy("first")).status).toBe(200);
    const second = await buy("second");
    expect(second.status).toBe(409);
    expect(second.code).toBe("check_failed");
    expect(second.opIndex).toBe(0);
    expect(h.count(`SELECT COUNT(*) AS n FROM "order"`)).toBe(1);
  });

  test("a row that is not there fails a check by id", async () => {
    const h = await harness();
    expect((await h.transact([{ op: "check", namespace: "seat", id: "nowhere", key: "A" }])).code).toBe("check_failed");
  });

  test("a count: no single-seat gap, and a channel's limit", async () => {
    const h = await harness();
    for (const n of [1, 2, 3, 4]) await h.transact([h.seat("B", n)]);
    await h.transact([h.seat("B", 5, "sold", "box")]);
    // The box office may sell at most 2 seats in B.
    const boxLimit = { op: "check", namespace: "seat", key: "B", where: { section: "B", channel: "box", status: "sold" }, count: { max: 1 } };
    const sellBox = (id: string) => ({ op: "patch", namespace: "seat", id, key: "B", values: { status: "sold", channel: "box" } });
    expect((await h.transact([boxLimit, free("B-4", "B"), sellBox("B-4")])).status).toBe(200);
    expect((await h.transact([boxLimit, free("B-3", "B"), sellBox("B-3")])).code).toBe("check_failed");
    // Selling B-2 alone would leave B-1 a single free seat between the aisle and B-2: refused.
    const gap = (left: number) => ({ op: "check", namespace: "seat", key: "B", where: { section: "B", number: left, status: "free" }, count: { max: 0 } });
    expect((await h.transact([free("B-2", "B"), gap(1), sell("B-2", "B")])).code).toBe("check_failed");
    expect((await h.transact([free("B-1", "B"), free("B-2", "B"), sell("B-1", "B"), sell("B-2", "B")])).status).toBe(200);
    expect(h.count(`SELECT COUNT(*) AS n FROM seat WHERE status = 'sold'`)).toBe(4);
    // min: at least one free seat left in B.
    expect((await h.transact([{ op: "check", namespace: "seat", key: "B", where: { section: "B", status: "free" }, count: { min: 1 } }])).status).toBe(200);
    expect((await h.transact([{ op: "check", namespace: "seat", key: "B", where: { section: "B", status: "free" }, count: { min: 2 } }])).code).toBe("check_failed");
  });

  test("checks read what the writer may read, and nothing else", async () => {
    const h = await harness();
    await h.transact([{ op: "insert", namespace: "note", id: "n1", values: { owner: "alice", text: "mine" } }], "alice");
    expect((await h.transact([{ op: "check", namespace: "note", id: "n1" }], "alice")).status).toBe(200);
    expect((await h.transact([{ op: "check", namespace: "note", id: "n1" }], "bob")).code).toBe("check_failed");
    expect((await h.transact([{ op: "check", namespace: "note", where: {}, count: { max: 0 } }], "bob")).status).toBe(200);
  });

  test("checks see the rows before the transaction's writes, are not logged, and keep a bulk op's count at its index", async () => {
    const h = await harness();
    await h.transact([h.seat("C", 1), h.seat("C", 2)]);
    const result = await h.transact([
      free("C-1", "C"),
      { op: "patchMany", namespace: "seat", key: "C", where: { section: "C" }, values: { status: "held" } },
      // Still free as far as checks go: they run before every write.
      free("C-2", "C"),
    ]);
    expect(result.status).toBe(200);
    expect(result.matched).toEqual({ 1: 2 });
    const db = [...h.rooms.values()][0]!.db;
    const logged = (db.query(`SELECT ops FROM _tx_log ORDER BY seq DESC LIMIT 1`).get() as { ops: string }).ops + JSON.stringify(db.query(`SELECT * FROM _tx_log_parts`).all());
    expect(logged.includes('"check"')).toBe(false);
  });

  test("a transaction of checks alone is a read: it answers and writes no log", async () => {
    const h = await harness();
    await h.transact([h.seat("D", 1)]);
    const db = [...h.rooms.values()][0]!.db;
    const before = (db.query(`SELECT MAX(seq) AS s FROM _tx_log`).get() as { s: number }).s;
    expect((await h.transact([free("D-1", "D")])).status).toBe(200);
    expect((db.query(`SELECT MAX(seq) AS s FROM _tx_log`).get() as { s: number }).s).toBe(before);
  });

  test("bad checks are refused before anything runs", async () => {
    const h = await harness();
    expect((await h.transact([{ op: "check", namespace: "seat", key: "A", where: { section: "A" } }])).code).toBe("invalid_op");
    expect((await h.transact([{ op: "check", namespace: "seat", key: "A", where: { section: "A" }, count: { min: 3, max: 1 } }])).code).toBe("invalid_op");
    expect((await h.transact([{ op: "check", namespace: "seat", id: "A-1", key: "A", count: { max: 1 } }])).code).toBe("invalid_op");
    expect((await h.transact([{ op: "check", namespace: "$stock", where: {}, count: { max: 1 } }])).code).toBe("unknown_namespace");
  });
});

describe("checks across shards", () => {
  const onShard = (index: number, label: string) => {
    for (let n = 0; ; n += 1) if (shardForKey(four, `${label}-${n}`) === shardName(WS, index)) return `${label}-${n}`;
  };

  test("a check on one shard and the writes on another: unmet, neither shard writes", async () => {
    const h = await harness(four);
    const section = onShard(0, "S");
    await h.transact([h.seat(section, 1, "sold")]);
    const order = onShard(2, "order");
    const refused = await h.transact([free(`${section}-1`, section), { op: "insert", namespace: "order", id: order, values: { buyer: "u", seat: `${section}-1` } }]);
    expect(refused.code).toBe("check_failed");
    expect(h.count(`SELECT COUNT(*) AS n FROM "order"`)).toBe(0);
    await h.transact([{ op: "patch", namespace: "seat", id: `${section}-1`, key: section, values: { status: "free" } }]);
    expect((await h.transact([free(`${section}-1`, section), sell(`${section}-1`, section), { op: "insert", namespace: "order", id: order, values: { buyer: "u", seat: `${section}-1` } }])).status).toBe(200);
    expect(h.count(`SELECT COUNT(*) AS n FROM "order"`)).toBe(1);
  });

  test("a count goes to its key's shard, and without a key is refused", async () => {
    const h = await harness(four);
    const section = onShard(1, "T");
    for (const n of [1, 2]) await h.transact([h.seat(section, n)]);
    expect((await h.transact([{ op: "check", namespace: "seat", key: section, where: { section, status: "free" }, count: { min: 2, max: 2 } }])).status).toBe(200);
    const unkeyed = await h.transact([{ op: "check", namespace: "seat", where: { status: "free" }, count: { max: 5 } }]);
    expect(unkeyed.code).toBe("invalid_op");
    expect(unkeyed.message).toContain("needs key");
  });
});

describe("checks from the client", () => {
  const graph = (appSchema() as never as { graph: Record<string, never> }).graph;

  test("update and delete send what their where says beyond the row as a check", () => {
    const updated = plan(graph, graph.seat!, "update", { where: { id: "A-1", section: "A", status: "held" }, data: { status: "sold" } }) as { ops: unknown[] };
    expect(updated.ops).toEqual([
      { op: "check", namespace: "seat", id: "A-1", key: "A", where: { status: "held" } },
      { op: "patch", namespace: "seat", id: "A-1", key: "A", values: { status: "sold" } },
    ]);
    // Only the row: no check.
    expect((plan(graph, graph.seat!, "update", { where: { id: "A-1", section: "A" }, data: { status: "sold" } }) as { ops: unknown[] }).ops).toHaveLength(1);
    expect((plan(graph, graph.order!, "delete", { where: { id: "o1", buyer: "u" } }) as { ops: unknown[] }).ops).toEqual([
      { op: "check", namespace: "order", id: "o1", where: { buyer: "u" } },
      { op: "delete", namespace: "order", id: "o1" },
    ]);
  });

  test("check names a row or counts rows, with the partition key it routes by", () => {
    expect((plan(graph, graph.seat!, "check", { where: { id: "A-1", section: "A", status: "free" } }) as { ops: unknown[] }).ops).toEqual([
      { op: "check", namespace: "seat", id: "A-1", key: "A", where: { section: "A", status: "free" } },
    ]);
    expect((plan(graph, graph.seat!, "check", { where: { section: "A", status: { in: ["free", "held"] } }, count: { min: 1 } }) as { ops: unknown[] }).ops).toEqual([
      { op: "check", namespace: "seat", where: { section: "A", status: { $in: ["free", "held"] } }, count: { min: 1 }, key: "A" },
    ]);
    expect(() => plan(graph, graph.seat!, "check", { where: { section: "A" } })).toThrow("count");
    expect(() => plan(graph, graph.seat!, "check", { where: { id: "A-1", status: "free" } })).toThrow("partitioned by section");
  });

  test("an update whose where no longer matches is refused on the engine", async () => {
    const h = await harness();
    await h.transact([h.seat("E", 1, "held")]);
    const ops = (plan(graph, graph.seat!, "update", { where: { id: "E-1", section: "E", status: "held" }, data: { status: "sold" } }) as { ops: unknown[] }).ops;
    expect((await h.transact(ops)).status).toBe(200);
    expect((await h.transact(ops)).code).toBe("check_failed");
  });
});
