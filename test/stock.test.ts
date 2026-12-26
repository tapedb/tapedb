/**
 * `t.stock()`: a quantity many writers take from at once. With one shard it
 * is a number that stops at zero; with several it is kept as pools, and a
 * shard that runs short borrows from the others. On real rooms behind the
 * real Worker.
 */

import { Database } from "bun:sqlite";
import { afterEach, describe, expect, mock, test } from "bun:test";

import { WORKSPACE_ROLE_LEVELS } from "../src/claims";
import { signRoleClaim } from "../src/mint";
import { check, model, role, schema, t } from "../src/schema";
import { shardName } from "../src/engine/r2-keys";
import { HASH_SPACE, hashKey, shardForKey, type ShardDirectory } from "../src/shards/directory";
import { partsForOps } from "../src/shards/route-tx";
import { useStoredDirectorySource } from "../src/shards/router";
import { storeDirectory } from "../src/shards/stored";
import { FakeR2Bucket } from "./fixtures/test-support";
import { FakeRoomContext } from "./fixtures/room-harness";

class MockDurableObject {
  constructor(protected ctx: unknown, protected env: unknown) {}
}
mock.module("cloudflare:workers", () => ({ DurableObject: MockDurableObject }));
const { defineTapeDB } = await import("../src/worker/index");

const SECRET = "stock-test-secret-long-enough-32-chars";
const WS = "0190a5b2-7c3d-4e8f-9a0b-1c2d3e4f5d33";
const anyone = { read: role("member"), create: role("member"), update: role("member"), delete: role("member") } as const;
const four: ShardDirectory = { workspaceId: WS, epoch: 1, ranges: [0, 1, 2, 3].map((i) => ({ from: (HASH_SPACE / 4) * i, shard: shardName(WS, i) })) };
const shards = four.ranges.map((range) => range.shard);
const models = () => ({
  event: model({ name: t.string(), seats: t.stock() }).access(anyone),
  order: model({ buyer: t.string(), eventId: t.string() }).access(anyone),
});
const define = () => defineTapeDB({ schema: schema(models()) });
const SETTLE = 30;

function idOn(index: number, label: string): string {
  for (let n = 0; ; n += 1) {
    const id = `${label}-${n}`;
    if (shardForKey(four, id) === shards[index]) return id;
  }
}

async function harness(directory?: ShardDirectory) {
  useStoredDirectorySource();
  const app = define();
  const data = new FakeR2Bucket();
  if (directory) await storeDirectory(data as never, directory, null);
  const rooms = new Map<string, { context: FakeRoomContext; room: InstanceType<typeof app.WorkspaceRoom>; db: Database }>();
  const hooks: { rpc?: (shard: string, method: string, args: unknown[]) => void | Promise<void> } = {};
  const open = (name: string) => {
    let entry = rooms.get(name);
    if (!entry) {
      const db = new Database(":memory:");
      const context = new FakeRoomContext(db, name);
      entry = { context, db, room: new app.WorkspaceRoom(context as never, env as never, { stockSettleMs: SETTLE } as never) };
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
      await hooks.rpc?.(name, method, args);
      return (entry.room as unknown as Record<string, (...a: unknown[]) => unknown>)[method]!(...args);
    } }) },
  } as never;
  const transact = async (ops: unknown[], clientTxId: string = crypto.randomUUID()) => {
    const { token } = await signRoleClaim(SECRET, { sub: "u", workspaceId: WS, role: WORKSPACE_ROLE_LEVELS.MEMBER });
    const response = await app.worker.fetch(new Request(`https://tapedb.test/engine/workspaces/${WS}/transact`, { method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: JSON.stringify({ txId: crypto.randomUUID(), clientTxId, ops }) }), env, {} as ExecutionContext);
    const body = (await response.json()) as { ok: boolean; error?: { code: string; message: string } };
    return { status: response.status, code: body.error?.code ?? null, message: body.error?.message ?? "" };
  };
  const left = async (id: string, role: number = WORKSPACE_ROLE_LEVELS.MEMBER) => {
    const { token } = await signRoleClaim(SECRET, { sub: "u", workspaceId: WS, role });
    const response = await app.worker.fetch(new Request(`https://tapedb.test/engine/workspaces/${WS}/stock`, { method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: JSON.stringify({ model: "event", id, field: "seats" }) }), env, {} as ExecutionContext);
    const body = (await response.json()) as { stock?: { left: number; moving: number }; error?: { code: string } };
    return response.ok ? body.stock! : body.error!.code;
  };
  const split = async (body: unknown) => {
    const { token } = await signRoleClaim(SECRET, { sub: "u", workspaceId: WS, role: WORKSPACE_ROLE_LEVELS.OWNER });
    const response = await app.worker.fetch(new Request(`https://tapedb.test/engine/workspaces/${WS}/shards/split`, { method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: JSON.stringify(body) }), env, {} as ExecutionContext);
    return (await response.json()) as { ok: boolean; epoch?: number };
  };
  const exported = async () => {
    const { token } = await signRoleClaim(SECRET, { sub: "u", workspaceId: WS, role: WORKSPACE_ROLE_LEVELS.OWNER });
    const response = await app.worker.fetch(new Request(`https://tapedb.test/engine/workspaces/${WS}/export`, { headers: { authorization: `Bearer ${token}` } }), env, {} as ExecutionContext);
    return (await response.text()).split("\n").filter(Boolean).map((line) => JSON.parse(line) as { type: string; model?: string; data?: Record<string, unknown>; models?: string[]; counts?: Record<string, number> });
  };
  const importLines = async (body: string) => {
    const { token } = await signRoleClaim(SECRET, { sub: "u", workspaceId: WS, role: WORKSPACE_ROLE_LEVELS.OWNER });
    const response = await app.worker.fetch(new Request(`https://tapedb.test/engine/workspaces/${WS}/import`, { method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/x-ndjson" }, body }), env, {} as ExecutionContext);
    return { status: response.status, text: await response.text() };
  };
  const one = (shard: string, sql: string, ...args: string[]) => {
    try { return (rooms.get(shard)?.db.query(sql).get(...args) as { v: number | null } | null)?.v ?? null; } catch { return null; }
  };
  /** What every shard holds of a quantity: the row's column, the pools, and what is in flight. */
  const held = (id: string) => {
    const names = [...rooms.keys()];
    const column = names.map((shard) => one(shard, `SELECT seats AS v FROM event WHERE id = ?`, id) ?? 0);
    const pools = names.map((shard) => one(shard, `SELECT amount AS v FROM tapedb_stock WHERE id = ?`, `event:${id}:seats`) ?? 0);
    const flying = names.map((shard) => one(shard, `SELECT COALESCE(SUM(amount), 0) AS v FROM tapedb_stock WHERE "row" = ? AND transfer IS NOT NULL`, id) ?? 0);
    const sum = (list: number[]) => list.reduce((a, b) => a + b, 0);
    return { column, pools, flying, total: sum(column) + sum(pools) + sum(flying), lowest: Math.min(...column, ...pools) };
  };
  const orders = () => [...rooms.keys()].reduce((n, shard) => n + (one(shard, `SELECT COUNT(*) AS v FROM "order"`) ?? 0), 0);
  const take = (event: string, by = -1) => ({ op: "adjust", namespace: "event", id: event, field: "seats", by });
  const buy = (event: string, order: string) => transact([{ op: "insert", namespace: "order", id: order, values: { buyer: "u", eventId: event } }, take(event)]);
  return { transact, rooms, open, hooks, held, orders, take, buy, left, split, exported, importLines };
}

afterEach(() => useStoredDirectorySource());

describe("t.stock() in the schema", () => {
  test("is a whole number that starts at zero or more, and takes no index, null or rule that reads the row", () => {
    expect(() => t.stock().default(-1)).toThrow("zero or more");
    expect(() => t.stock().default(1.5)).toThrow("whole number");
    expect(() => (t.stock() as never as { optional(): unknown }).optional()).toThrow("cannot be optional");
    expect(() => (t.stock() as never as { index(): unknown }).index()).toThrow("cannot be indexed");
    expect(() => schema({ event: model({ seats: t.stock() }).access({ ...anyone, update: check(({ row }) => row !== undefined) }) })).toThrow("must be a role");
    expect(() => schema({ $stock: model({ a: t.string() }) } as never)).toThrow("managed by tapedb");
    const compiled = schema(models());
    expect(Object.keys((compiled as never as { models: object }).models)).toContain("$stock");
    expect(Object.keys((schema({ plain: model({ n: t.number() }) }) as never as { models: object }).models)).not.toContain("$stock");
  });

  test("a change to it goes with the rest of its transaction, or to the shard its retry key names", () => {
    const placements = { event: { partitionColumn: "id", stock: ["seats"] }, order: { partitionColumn: "id" } };
    const event = idOn(0, "show");
    const order = idOn(2, "order");
    const take = { op: "adjust", namespace: "event", id: event, field: "seats", by: -1 };
    const insert = { op: "insert", namespace: "order", id: order, values: {} };
    const together = partsForOps(four, placements, [insert, take], "k");
    expect([...together.keys()]).toEqual([shards[2]!]);
    expect(together.get(shards[2]!)).toEqual([insert, take]);
    const alone = new Set(Array.from({ length: 64 }, (_, n) => [...partsForOps(four, placements, [take], `retry-${n}`).keys()][0]));
    expect(alone.size).toBe(4);
    expect([...partsForOps(four, placements, [take], "same").keys()]).toEqual([...partsForOps(four, placements, [take], "same").keys()]);
    // Any other field of the row is written where the row is.
    expect([...partsForOps(four, placements, [{ op: "patch", namespace: "event", id: event, values: { name: "x" } }], "k").keys()]).toEqual([shards[0]!]);
  });
});

describe("t.stock() on one shard", () => {
  test("twenty seats, fifty buyers at once: twenty get one, and it is never set directly", async () => {
    const h = await harness();
    expect((await h.transact([{ op: "insert", namespace: "event", id: "show", values: { name: "Show", seats: 20 } }])).status).toBe(200);
    const results = await Promise.all(Array.from({ length: 50 }, (_, n) => h.buy("show", `o${n}`)));
    expect(results.filter((r) => r.status === 200).length).toBe(20);
    expect(results.filter((r) => r.code === "bound_exceeded").length).toBe(30);
    expect(h.orders()).toBe(20);
    expect(h.held("show")).toMatchObject({ total: 0, lowest: 0 });

    expect((await h.transact([{ op: "patch", namespace: "event", id: "show", values: { seats: 500 } }])).message).toContain("stock field");
    expect((await h.transact([{ op: "insert", namespace: "event", id: "bad", values: { name: "Bad", seats: -3 } }])).message).toContain("zero or more");
    expect((await h.transact([{ op: "adjust", namespace: "event", id: "show", field: "seats", by: -1, min: -5 }])).message).toContain("stops at zero");
    expect((await h.transact([h.take("show", 0.5)])).message).toContain("whole numbers");
    expect((await h.transact([h.take("nowhere", 1)])).code).toBe("not_found");
    expect((await h.transact([h.take("show", 3)])).status).toBe(200);
    expect(h.held("show").total).toBe(3);
    expect(await h.left("show")).toEqual({ left: 3, moving: 0, held: 0 });
    expect(await h.left("nowhere")).toBe("not_found");
  });
});

describe("t.stock() across shards", () => {
  test("a hundred seats, three hundred buyers on four shards: a hundred orders, and no seat sold twice", async () => {
    const h = await harness(four);
    const event = idOn(1, "show");
    expect((await h.transact([{ op: "insert", namespace: "event", id: event, values: { name: "Show", seats: 100 } }])).status).toBe(200);
    const results = await Promise.all(Array.from({ length: 300 }, (_, n) => h.buy(event, `order-${n}`)));
    const sold = results.filter((r) => r.status === 200).length;
    const refused = results.filter((r) => r.code === "bound_exceeded").length;
    expect(sold + refused).toBe(300);
    expect(h.orders()).toBe(sold);
    const held = h.held(event);
    // Every seat is either sold or still held somewhere; none was made or lost.
    expect(sold + held.total).toBe(100);
    expect(held.lowest).toBe(0);
    expect(sold).toBeGreaterThan(90);
    // Buyers on every shard were served, not only the one the event is on.
    expect(h.rooms.size).toBe(4);

    // What the rush left behind on other shards is still for sale.
    await new Promise((resolve) => setTimeout(resolve, 520));
    let more = 0;
    for (let n = 0; n < 40 && sold + more < 100; n += 1) if ((await h.buy(event, `late-${n}`)).status === 200) more += 1;
    expect(sold + more).toBe(100);
    expect(h.held(event).total).toBe(0);
    await new Promise((resolve) => setTimeout(resolve, 520));
    expect((await h.buy(event, "too-late")).code).toBe("bound_exceeded");
    expect(h.orders()).toBe(100);
  });

  test("a shard with none borrows half of what another has, and the next sale needs no one else", async () => {
    const h = await harness(four);
    const event = idOn(0, "show");
    await h.transact([{ op: "insert", namespace: "event", id: event, values: { name: "Show", seats: 40 } }]);
    const calls: string[] = [];
    h.hooks.rpc = (shard, method) => { if (method.startsWith("stock")) calls.push(`${method}@${shards.indexOf(shard)}`); };
    expect((await h.buy(event, idOn(2, "order"))).status).toBe(200);
    expect(calls.filter((call) => call === "stockGive@0").length).toBe(1);
    const held = h.held(event);
    expect(held.total).toBe(39);
    expect(held.flying.every((n) => n === 0)).toBe(true);
    expect(Math.max(...held.pools)).toBe(19);
    // The row holds its own shard's part; the quantity is the sum.
    expect(held.column.reduce((x, y) => x + y, 0)).toBe(20);
    expect(await h.left(event)).toEqual({ left: 39, moving: 0, held: 0 });
    expect(await h.left(event, WORKSPACE_ROLE_LEVELS.GUEST)).toBe("permission_denied");
    expect(await h.left("no-such-event")).toBe("not_found");
    calls.length = 0;
    expect((await h.buy(event, idOn(2, "second"))).status).toBe(200);
    expect(calls).toEqual([]);
    expect(h.held(event).total).toBe(38);
  });

  test("a shard too busy to look is not taken for one that has none", async () => {
    const h = await harness(four);
    const event = idOn(0, "busy");
    await h.transact([{ op: "insert", namespace: "event", id: event, values: { name: "Show", seats: 5 } }]);
    // Two seats come back on shard 3, so they are there and not on the event's shard.
    expect((await h.transact([{ op: "insert", namespace: "order", id: idOn(3, "back"), values: { buyer: "u", eventId: event } }, h.take(event, 2)])).status).toBe(200);
    // Shard 3 holds a transaction's part: it cannot give just now.
    const busy = h.rooms.get(shardName(WS, 3))!.room as unknown as { preparedTx: unknown };
    busy.preparedTx = { txId: "held", attempt: "a", decider: shardName(WS, 1), at: Date.now(), envelope: { txId: "t", clientTxId: "held", ops: [] } };
    // Sold on the event's shard (the order lives there), which must borrow from shard 3.
    const sell = (order: string) => h.transact([{ op: "insert", namespace: "order", id: idOn(0, order), values: { buyer: "u", eventId: event } }, h.take(event, -7)]);
    expect((await sell("first")).code).toBe("bound_exceeded");
    busy.preparedTx = null;
    // At once, not after a memory of "none anywhere" fades.
    expect((await sell("second")).status).toBe(200);
    expect(h.held(event).total).toBe(0);
  });

  test("seats come back on any shard, and a row that is nowhere is not found", async () => {
    const h = await harness(four);
    const event = idOn(0, "show");
    await h.transact([{ op: "insert", namespace: "event", id: event, values: { name: "Show", seats: 5 } }]);
    const refund = (order: string) => h.transact([{ op: "insert", namespace: "order", id: order, values: { buyer: "u", eventId: event } }, h.take(event, 2)]);
    expect((await refund(idOn(3, "refund"))).status).toBe(200);
    expect(h.held(event).total).toBe(7);
    expect((await h.transact([{ op: "insert", namespace: "order", id: idOn(3, "ghost"), values: { buyer: "u", eventId: "none" } }, h.take("none", 2)])).code).toBe("not_found");
    expect(h.held("none").total).toBe(0);
    // More than one shard has: the write is refused, with everything still in place.
    expect((await h.transact([h.take(event, -8)])).code).toBe("bound_exceeded");
    expect(h.held(event).total).toBe(7);
    expect((await h.transact([h.take(event, -7)])).status).toBe(200);
    expect(h.held(event).total).toBe(0);
    // Sold out, and a shard has just found that out. Seats put back on
    // another shard are for sale there at once, not after the memory fades.
    const buyer = idOn(2, "eager");
    expect((await h.buy(event, buyer)).code).toBe("bound_exceeded");
    expect((await refund(idOn(1, "restock"))).status).toBe(200);
    // The other shards hear within 50 ms, not before the refund answers.
    await new Promise((resolve) => setTimeout(resolve, 150));
    expect((await h.buy(event, buyer)).status).toBe(200);
    expect(h.held(event).total).toBe(1);
  });

  test("a sold-out quantity can be topped up through a shard that found none, or is still looking", async () => {
    for (const looking of [false, true]) {
      const { transact, buy, held, take } = await harness(four);
      const event = idOn(0, "show");
      await transact([{ op: "insert", namespace: "event", id: event, values: { name: "gig", seats: 0 } }]);
      const topUp = () => transact([{ op: "insert", namespace: "order", id: idOn(2, "restock"), values: { buyer: "box office", eventId: event } }, take(event, 5)]);
      const sale = buy(event, idOn(2, "late"));
      if (!looking) expect((await sale).code).toBe("bound_exceeded");
      expect(await topUp()).toMatchObject({ status: 200, code: null });
      const sold = (await sale).status === 200 ? 1 : 0;
      expect(held(event).total).toBe(5 - sold);
      expect((await buy(event, idOn(2, "after"))).status).toBe(200);
    }
  });

  test("a transfer the asking shard never took is delivered by the giver, once", async () => {
    const h = await harness(four);
    const event = idOn(0, "show");
    await h.transact([{ op: "insert", namespace: "event", id: event, values: { name: "Show", seats: 10 } }]);
    const buyer = idOn(1, "order");
    // The asking shard is cut off after the giver gave: the amount is in flight.
    const original = h.open(shards[1]!).room.stockAccept.bind(h.open(shards[1]!).room);
    let cut = true;
    (h.open(shards[1]!).room as never as { stockAccept: unknown }).stockAccept = async (input: never) => (cut ? false : original(input));
    expect((await h.buy(event, buyer)).code).toBe("bound_exceeded");
    let held = h.held(event);
    expect(held.total).toBe(10);
    expect(held.flying.reduce((a, b) => a + b, 0)).toBe(5);
    expect(await h.left(event)).toEqual({ left: 5, moving: 5, held: 0 });
    cut = false;
    await new Promise((resolve) => setTimeout(resolve, SETTLE + 10));
    await h.open(shards[0]!).room.alarm();
    await h.open(shards[0]!).room.alarm();
    held = h.held(event);
    expect(held.total).toBe(10);
    expect(held.flying.every((n) => n === 0)).toBe(true);
    expect(held.pools[[...h.rooms.keys()].indexOf(shards[1]!)]).toBe(5);
    await new Promise((resolve) => setTimeout(resolve, 520));
    expect((await h.buy(event, buyer)).status).toBe(200);
    expect(h.held(event).total).toBe(9);
  });

  test("shards rebuilt from the tape hold what they held: the row's part, the pools, and nothing twice", async () => {
    const h = await harness(four);
    const event = idOn(0, "show");
    await h.transact([{ op: "insert", namespace: "event", id: event, values: { name: "Show", seats: 40 } }]);
    expect((await h.buy(event, idOn(2, "first"))).status).toBe(200);
    // A snapshot here, so the sales after it come back by replaying the log.
    for (const shard of [shards[0]!, shards[2]!]) await h.open(shard).room.alarm();
    for (let n = 0; n < 2; n += 1) expect((await h.buy(event, idOn(2, `away-${n}`))).status).toBe(200);
    for (let n = 0; n < 2; n += 1) expect((await h.buy(event, idOn(0, `home-${n}`))).status).toBe(200);
    const before = h.held(event);
    expect(before.total).toBe(35);
    for (const shard of [shards[0]!, shards[2]!]) await h.open(shard).room.alarm();
    for (const shard of [shards[0]!, shards[2]!]) {
      h.rooms.delete(shard);
      const reborn = h.open(shard);
      await reborn.context.ready;
      for (let i = 0; i < 12; i += 1) await reborn.room.alarm();
    }
    const after = h.held(event);
    expect(after.total).toBe(35);
    expect([...after.column, ...after.pools].sort()).toEqual([...before.column, ...before.pools].sort());
    expect((await h.buy(event, idOn(2, "after"))).status).toBe(200);
    expect(h.held(event).total).toBe(34);
  });

  test("a split takes the row's part with the row, and the old shard finds it there at once", async () => {
    const two: ShardDirectory = { workspaceId: WS, epoch: 1, ranges: [{ from: 0, shard: shardName(WS, 0) }, { from: HASH_SPACE / 2, shard: shardName(WS, 1) }] };
    const h = await harness(two);
    const within = (label: string, from: number, to: number) => {
      for (let n = 0; ; n += 1) if (hashKey(`${label}-${n}`) >= from && hashKey(`${label}-${n}`) < to) return `${label}-${n}`;
    };
    const quarter = HASH_SPACE / 4;
    const event = within("show", quarter, quarter * 2);
    const stays = (label: string) => within(label, 0, quarter);
    await h.transact([{ op: "insert", namespace: "event", id: event, values: { name: "Show", seats: 1 } }]);
    expect((await h.buy(event, stays("first"))).status).toBe(200);
    // Sold out, and the first shard has just learned that no shard has any.
    expect((await h.buy(event, stays("refused"))).code).toBe("bound_exceeded");
    expect((await h.transact([h.take(event, 3)], stays("restock"))).status).toBe(200);
    expect((await h.split({ at: quarter })).ok).toBe(true);
    const moved = shardName(WS, 2);
    expect(h.rooms.get(moved)?.db.query("SELECT seats FROM event WHERE id = ?").get(event)).toEqual({ seats: 3 });
    expect(await h.left(event)).toEqual({ left: 3, moving: 0, held: 0 });
    expect((await h.buy(event, stays("after"))).status).toBe(200);
    expect(await h.left(event)).toEqual({ left: 2, moving: 0, held: 0 });
  });

  test("an export carries each quantity whole in its row, and no pools; the import is the quantity", async () => {
    const h = await harness(four);
    const event = idOn(0, "show");
    const other = idOn(3, "other");
    await h.transact([{ op: "insert", namespace: "event", id: event, values: { name: "Show", seats: 40 } }]);
    await h.transact([{ op: "insert", namespace: "event", id: other, values: { name: "Other", seats: 7 } }]);
    for (const [index, label] of [[1, "a"], [2, "b"], [2, "c"], [3, "d"]] as const) expect((await h.buy(event, idOn(index, label))).status).toBe(200);
    // One amount is left in flight: given, never confirmed.
    const room = h.open(shards[1]!).room as never as { stockAccept: unknown };
    const accept = h.open(shards[1]!).room.stockAccept.bind(h.open(shards[1]!).room);
    room.stockAccept = async () => false;
    expect((await h.buy(other, idOn(1, "e"))).code).toBe("bound_exceeded");
    room.stockAccept = accept;
    expect(h.held(event).total).toBe(36);
    expect(h.held(other)).toMatchObject({ total: 7 });
    expect(h.held(other).flying.reduce((x, y) => x + y, 0)).toBe(3);

    const lines = await h.exported();
    const rows = lines.filter((line) => line.type === "row" && line.model === "event");
    expect(Object.fromEntries(rows.map((row) => [row.data!.id, row.data!.seats]))).toEqual({ [event]: 36, [other]: 7 });
    expect(lines.some((line) => line.model === "$stock")).toBe(false);
    expect(lines[0]!.models).not.toContain("$stock");
    expect(lines.at(-1)!.counts!.event).toBe(2);
    expect(lines.at(-1)!.counts!.$stock).toBeUndefined();

    // Read into one shard, the quantity is all in the row.
    const single = await harness();
    const imported = await single.importLines(lines.map((line) => JSON.stringify(line)).join("\n"));
    expect(imported.status).toBe(200);
    expect(await single.left(event)).toEqual({ left: 36, moving: 0, held: 0 });
    expect(await single.left(other)).toEqual({ left: 7, moving: 0, held: 0 });
  });

  test("deleting a row removes its pools on every shard", async () => {
    const h = await harness(four);
    const event = idOn(0, "show");
    await h.transact([{ op: "insert", namespace: "event", id: event, values: { name: "Show", seats: 20 } }]);
    for (const index of [1, 2, 3]) expect((await h.buy(event, idOn(index, "x"))).status).toBe(200);
    // Shards ask each other in a random order, so which ones are left holding seats varies; more than one always is.
    expect(h.held(event).total).toBe(17);
    expect(h.held(event).pools.filter((n) => n > 0).length).toBeGreaterThan(1);
    expect((await h.transact([{ op: "delete", namespace: "event", id: event }])).status).toBe(200);
    expect(h.held(event).total).toBe(0);
    for (const shard of h.rooms.keys()) expect(h.rooms.get(shard)!.db.query(`SELECT COUNT(*) AS n FROM tapedb_stock WHERE "row" = ?`).get(event)).toEqual({ n: 0 });
    expect(await h.left(event)).toBe("not_found");
    // The same id made again starts from what it is given, not from old pools.
    await h.transact([{ op: "insert", namespace: "event", id: event, values: { name: "Again", seats: 2 } }]);
    expect(await h.left(event)).toEqual({ left: 2, moving: 0, held: 0 });
  });

  test("inside a transaction on two shards, the shard that is short borrows before it votes", async () => {
    const h = await harness(four);
    const event = idOn(0, "show");
    await h.transact([{ op: "insert", namespace: "event", id: event, values: { name: "Show", seats: 4 } }]);
    const result = await h.transact([
      { op: "insert", namespace: "order", id: idOn(2, "one"), values: { buyer: "u", eventId: event } },
      { op: "insert", namespace: "order", id: idOn(3, "two"), values: { buyer: "u", eventId: event } },
      h.take(event, -2),
    ]);
    expect(result.status).toBe(200);
    expect(h.orders()).toBe(2);
    expect(h.held(event).total).toBe(2);
    const over = await h.transact([
      { op: "insert", namespace: "order", id: idOn(2, "three"), values: { buyer: "u", eventId: event } },
      { op: "insert", namespace: "order", id: idOn(3, "four"), values: { buyer: "u", eventId: event } },
      h.take(event, -3),
    ]);
    expect(over.code).toBe("bound_exceeded");
    expect(h.orders()).toBe(2);
    expect(h.held(event).total).toBe(2);
  });
});

describe("holds on t.stock()", () => {
  const hold = (event: string, id: string, by: number, seconds: number) => ({ op: "adjust", namespace: "event", id: event, field: "seats", by: -by, hold: { id, seconds } });
  const end = (event: string, id: string, action: "confirm" | "release") => ({ op: "adjust", namespace: "event", id: event, field: "seats", by: 0, hold: { id, action } });

  test("seats in flight between shards are for sale once delivered, on a shard that had found none", async () => {
    const h = await harness(four);
    const event = idOn(0, "flight");
    await h.transact([{ op: "insert", namespace: "event", id: event, values: { name: "Show", seats: 2 } }]);
    // Shard 0 gives both seats to shard 2; the transfer is never taken in, so they are in flight.
    const giver = h.rooms.get(shardName(WS, 0))!.room as unknown as { stockGive(input: unknown): Promise<{ amount: number }> };
    expect((await giver.stockGive({ namespace: "event", id: event, field: "seats", need: 2, to: shardName(WS, 2) })).amount).toBe(2);
    // A buyer on shard 1 finds none anywhere, and shard 1 remembers that.
    const buy = (order: string) => h.transact([{ op: "insert", namespace: "order", id: idOn(1, order), values: { buyer: "u", eventId: event } }, { op: "adjust", namespace: "event", id: event, field: "seats", by: -1 }]);
    expect((await buy("early")).code).toBe("bound_exceeded");
    // Shard 0's alarm delivers the transfer to shard 2.
    await new Promise((resolve) => setTimeout(resolve, SETTLE + 20));
    await h.rooms.get(shardName(WS, 0))!.room.alarm();
    await new Promise((resolve) => setTimeout(resolve, 150));
    expect((await buy("after")).status).toBe(200);
  });

  test("seats a hold gives back are for sale at once on a shard that had found none", async () => {
    const h = await harness(four);
    const event = idOn(0, "gone");
    await h.transact([{ op: "insert", namespace: "event", id: event, values: { name: "Show", seats: 3 } }]);
    // Every seat held, on shard 3, for a second.
    const holder = idOn(3, "holder");
    expect((await h.transact([{ op: "insert", namespace: "order", id: holder, values: { buyer: "u", eventId: event } }, hold(event, holder, 3, 1)])).status).toBe(200);
    // A buyer on shard 1 finds none anywhere, and shard 1 remembers that.
    const buy = (order: string) => h.transact([{ op: "insert", namespace: "order", id: idOn(1, order), values: { buyer: "u", eventId: event } }, { op: "adjust", namespace: "event", id: event, field: "seats", by: -1 }]);
    expect((await buy("early")).code).toBe("bound_exceeded");
    // The hold runs out; shard 3's alarm gives the seats back.
    await new Promise((resolve) => setTimeout(resolve, 1_100));
    await h.rooms.get(shardName(WS, 3))!.room.alarm();
    // Notices are gathered for 50 ms, then sent; well before "none" fades at 5 s.
    await new Promise((resolve) => setTimeout(resolve, 150));
    expect((await buy("after")).status).toBe(200);
  });
  const holdsOn = (h: Awaited<ReturnType<typeof harness>>) => [...h.rooms.values()].reduce((n, entry) => n + ((entry.db.query(`SELECT COALESCE(SUM(amount), 0) AS v FROM tapedb_stock WHERE hold IS NOT NULL`).get() as { v: number } | null)?.v ?? 0), 0);
  const alarms = async (h: Awaited<ReturnType<typeof harness>>) => { for (const entry of h.rooms.values()) await entry.room.alarm(); };

  test("a hold takes units until it is confirmed, released or expires", async () => {
    const h = await harness();
    await h.transact([{ op: "insert", namespace: "event", id: "show", values: { name: "Show", seats: 10 } }]);
    expect((await h.transact([hold("show", "h1", 2, 600)])).status).toBe(200);
    expect((await h.transact([hold("show", "h2", 3, 600)])).status).toBe(200);
    expect((await h.transact([hold("show", "h3", 1, 1)])).status).toBe(200);
    expect(await h.left("show")).toEqual({ left: 4, moving: 0, held: 6 });
    // Held units are not for sale.
    expect((await h.transact([h.take("show", -5)])).code).toBe("bound_exceeded");
    expect((await h.transact([hold("show", "h1", 1, 60)])).code).toBe("hold_exists");

    expect((await h.transact([end("show", "h1", "confirm")])).status).toBe(200);
    expect(await h.left("show")).toEqual({ left: 4, moving: 0, held: 4 });
    expect((await h.transact([end("show", "h1", "confirm")])).code).toBe("hold_not_found");
    expect((await h.transact([end("show", "h2", "release")])).status).toBe(200);
    expect(await h.left("show")).toEqual({ left: 7, moving: 0, held: 1 });

    // h3 lasts a second; the alarm gives its seat back.
    await new Promise((resolve) => setTimeout(resolve, 1_050));
    await alarms(h);
    expect(await h.left("show")).toEqual({ left: 8, moving: 0, held: 0 });
    expect((await h.transact([end("show", "h3", "confirm")])).code).toBe("hold_not_found");
    expect(h.held("show").total).toBe(8);
  });

  test("a retried hold is the same write, and its end survives a rebuild from the tape", async () => {
    const h = await harness();
    await h.transact([{ op: "insert", namespace: "event", id: "show", values: { name: "Show", seats: 5 } }]);
    const first = await h.transact([hold("show", "h1", 2, 600)], "same-key");
    await new Promise((resolve) => setTimeout(resolve, 20));
    const retry = await h.transact([hold("show", "h1", 2, 600)], "same-key");
    expect(first.status).toBe(200);
    expect(retry.status).toBe(200);
    expect(await h.left("show")).toEqual({ left: 3, moving: 0, held: 2 });
    const shard = [...h.rooms.keys()][0]!;
    const until = (h.rooms.get(shard)!.db.query("SELECT until FROM tapedb_stock WHERE hold = 'h1'").get() as { until: number }).until;
    expect(until).toBeGreaterThan(Date.now() + 590_000);
    await h.open(shard).room.alarm();
    h.rooms.delete(shard);
    const reborn = h.open(shard);
    await reborn.context.ready;
    for (let i = 0; i < 6; i += 1) await reborn.room.alarm();
    expect((reborn.db.query("SELECT until FROM tapedb_stock WHERE hold = 'h1'").get() as { until: number }).until).toBe(until);
    expect(await h.left("show")).toEqual({ left: 3, moving: 0, held: 2 });
  });

  test("across shards: a hold named for its order is taken and confirmed on one shard, and an expired one comes back", async () => {
    const h = await harness(four);
    const event = idOn(0, "show");
    await h.transact([{ op: "insert", namespace: "event", id: event, values: { name: "Show", seats: 30 } }]);
    const calls: string[] = [];
    h.hooks.rpc = (_shard, method) => { if (method.startsWith("tx")) calls.push(method); };
    const orders = [1, 2, 3].map((index) => idOn(index, "order"));
    for (const order of orders) {
      const taken = await h.transact([{ op: "insert", namespace: "order", id: order, values: { buyer: "u", eventId: event } }, { ...hold(event, order, 2, order === orders[2] ? 1 : 600) }]);
      expect(taken.status).toBe(200);
    }
    expect(calls).toEqual([]);
    expect(await h.left(event)).toEqual({ left: 24, moving: 0, held: 6 });
    // Each hold is on its order's shard.
    for (const order of orders) {
      const where = [...h.rooms.entries()].filter(([, entry]) => entry.db.query("SELECT 1 FROM tapedb_stock WHERE hold = ?").get(order) !== null).map(([name]) => name);
      expect(where).toEqual([shardForKey(four, order)]);
    }
    expect((await h.transact([{ op: "patch", namespace: "order", id: orders[0]!, values: { buyer: "paid" } }, end(event, orders[0]!, "confirm")])).status).toBe(200);
    expect((await h.transact([end(event, orders[1]!, "release")])).status).toBe(200);
    expect(calls).toEqual([]);
    await new Promise((resolve) => setTimeout(resolve, 1_050));
    await alarms(h);
    expect(await h.left(event)).toEqual({ left: 28, moving: 0, held: 0 });
    expect(holdsOn(h)).toBe(0);
    // An export counts what holds keep as still there.
    await h.transact([{ op: "insert", namespace: "order", id: idOn(2, "late"), values: { buyer: "u", eventId: event } }, hold(event, idOn(2, "late"), 3, 600)]);
    const lines = await h.exported();
    expect(lines.find((line) => line.type === "row" && line.model === "event")!.data!.seats).toBe(28);
  });

  test("a split moves a hold with its id, and it is confirmed on the shard it moved to", async () => {
    const two: ShardDirectory = { workspaceId: WS, epoch: 1, ranges: [{ from: 0, shard: shardName(WS, 0) }, { from: HASH_SPACE / 2, shard: shardName(WS, 1) }] };
    const h = await harness(two);
    const within = (label: string, from: number, to: number) => {
      for (let n = 0; ; n += 1) if (hashKey(`${label}-${n}`) >= from && hashKey(`${label}-${n}`) < to) return `${label}-${n}`;
    };
    const quarter = HASH_SPACE / 4;
    const event = within("show", 0, quarter);
    const order = within("order", quarter, quarter * 2);
    await h.transact([{ op: "insert", namespace: "event", id: event, values: { name: "Show", seats: 10 } }]);
    expect((await h.transact([{ op: "insert", namespace: "order", id: order, values: { buyer: "u", eventId: event } }, hold(event, order, 4, 600)])).status).toBe(200);
    expect((await h.split({ at: quarter })).ok).toBe(true);
    const moved = shardName(WS, 2);
    expect(h.rooms.get(moved)!.db.query("SELECT amount FROM tapedb_stock WHERE hold = ?").get(order)).toEqual({ amount: 4 });
    expect(await h.left(event)).toEqual({ left: 6, moving: 0, held: 4 });
    expect((await h.transact([end(event, order, "release")])).status).toBe(200);
    expect(await h.left(event)).toEqual({ left: 10, moving: 0, held: 0 });
  });

  test("a hold keyed by its row lives with the row, takes its units without asking another shard, and ends with the same key", async () => {
    const h = await harness(four);
    const event = idOn(0, "keyed");
    await h.transact([{ op: "insert", namespace: "event", id: event, values: { name: "Show", seats: 5 } }]);
    const calls: string[] = [];
    h.hooks.rpc = (_shard, method) => { if (method.startsWith("stock")) calls.push(method); };
    // The order is on shard 2, its hold on the event's shard 0: two shards, no borrowing.
    const order = idOn(2, "keyed-order");
    const keyed = { op: "adjust", namespace: "event", id: event, field: "seats", by: -2, hold: { id: order, key: event, seconds: 600 } };
    expect((await h.transact([{ op: "insert", namespace: "order", id: order, values: { buyer: "u", eventId: event } }, keyed])).status).toBe(200);
    expect(calls.filter((call) => call === "stockGive")).toEqual([]);
    expect(h.rooms.get(shardName(WS, 0))!.db.query("SELECT amount, hold FROM tapedb_stock WHERE id = ?").get(`hold:event:${event}:seats:${order}`)).toEqual({ amount: 2, hold: event });
    expect(await h.left(event)).toEqual({ left: 3, moving: 0, held: 2 });
    // Without the key the confirm goes where the order's id names: no hold there.
    expect((await h.transact([end(event, order, "confirm")])).code).toBe("hold_not_found");
    expect((await h.transact([{ op: "adjust", namespace: "event", id: event, field: "seats", by: 0, hold: { id: order, key: event, action: "confirm" } }])).status).toBe(200);
    expect(await h.left(event)).toEqual({ left: 3, moving: 0, held: 0 });
  });

  test("a keyed hold that runs out gives its units back", async () => {
    const h = await harness(four);
    const event = idOn(1, "keyed-expiry");
    await h.transact([{ op: "insert", namespace: "event", id: event, values: { name: "Show", seats: 4 } }]);
    const order = idOn(3, "keyed-expiry-order");
    expect((await h.transact([{ op: "adjust", namespace: "event", id: event, field: "seats", by: -4, hold: { id: order, key: event, seconds: 1 } }])).status).toBe(200);
    expect(await h.left(event)).toEqual({ left: 0, moving: 0, held: 4 });
    await new Promise((resolve) => setTimeout(resolve, 1_100));
    await h.rooms.get(shardName(WS, 1))!.room.alarm();
    expect(await h.left(event)).toEqual({ left: 4, moving: 0, held: 0 });
  });

  const extend = (event: string, id: string, until: number, key?: string) => ({ op: "adjust", namespace: "event", id: event, field: "seats", by: 0, hold: { id, ...(key === undefined ? {} : { key }), action: "extend", until } });
  const holdUntil = (event: string, id: string, by: number, until: number, key?: string) => ({ op: "adjust", namespace: "event", id: event, field: "seats", by: -by, hold: { id, ...(key === undefined ? {} : { key }), until } });

  test("an extended hold outlasts its first end and runs out at its new one", async () => {
    const h = await harness();
    await h.transact([{ op: "insert", namespace: "event", id: "show", values: { name: "Show", seats: 5 } }]);
    expect((await h.transact([holdUntil("show", "h1", 2, Date.now() + 300)])).status).toBe(200);
    expect((await h.transact([extend("show", "h1", Date.now() + 900)])).status).toBe(200);
    await new Promise((resolve) => setTimeout(resolve, 400));
    await alarms(h);
    expect(await h.left("show")).toEqual({ left: 3, moving: 0, held: 2 });
    await new Promise((resolve) => setTimeout(resolve, 600));
    await alarms(h);
    expect(await h.left("show")).toEqual({ left: 5, moving: 0, held: 0 });
    expect(h.held("show").total).toBe(5);
  });

  test("a hold whose time is up cannot be extended, even before the alarm gives it back", async () => {
    const h = await harness();
    await h.transact([{ op: "insert", namespace: "event", id: "show", values: { name: "Show", seats: 5 } }]);
    expect((await h.transact([holdUntil("show", "h1", 2, Date.now() + 100)])).status).toBe(200);
    await new Promise((resolve) => setTimeout(resolve, 150));
    expect((await h.transact([extend("show", "h1", Date.now() + 60_000)])).code).toBe("hold_not_found");
    expect((await h.transact([extend("show", "nobody", Date.now() + 60_000)])).code).toBe("hold_not_found");
    await alarms(h);
    expect(await h.left("show")).toEqual({ left: 5, moving: 0, held: 0 });
    // Not past a day, and not a decrement.
    expect((await h.transact([holdUntil("show", "h2", 1, Date.now() + 60_000)])).status).toBe(200);
    expect((await h.transact([extend("show", "h2", Date.now() + 2 * 86_400_000)])).code).toBe("invalid_op");
    expect((await h.transact([{ ...extend("show", "h2", Date.now() + 60_000), by: -1 }])).code).toBe("invalid_op");
  });

  test("an extension's end is on the tape: a shard rebuilt from it keeps the new end", async () => {
    const h = await harness();
    await h.transact([{ op: "insert", namespace: "event", id: "show", values: { name: "Show", seats: 5 } }]);
    await h.transact([hold("show", "h1", 2, 60)]);
    // In seconds, as the client sends it: the room turns them into an end before it logs the write.
    const asked = Date.now();
    expect((await h.transact([{ op: "adjust", namespace: "event", id: "show", field: "seats", by: 0, hold: { id: "h1", action: "extend", seconds: 3_600 } }])).status).toBe(200);
    const shard = [...h.rooms.keys()][0]!;
    const later = (h.rooms.get(shard)!.db.query("SELECT until FROM tapedb_stock WHERE hold = 'h1'").get() as { until: number }).until;
    expect(later).toBeGreaterThanOrEqual(asked + 3_600_000);
    expect(later).toBeLessThan(asked + 3_605_000);
    await h.open(shard).room.alarm();
    h.rooms.delete(shard);
    const reborn = h.open(shard);
    await reborn.context.ready;
    for (let i = 0; i < 6; i += 1) await reborn.room.alarm();
    expect((reborn.db.query("SELECT until FROM tapedb_stock WHERE hold = 'h1'").get() as { until: number }).until).toBe(later);
  });

  test("across shards, a keyed hold is extended where it lives, with its key", async () => {
    const h = await harness(four);
    const event = idOn(1, "keyed-extend");
    await h.transact([{ op: "insert", namespace: "event", id: event, values: { name: "Show", seats: 4 } }]);
    const order = idOn(3, "keyed-extend-order");
    expect((await h.transact([holdUntil(event, order, 4, Date.now() + 300, event)])).status).toBe(200);
    // Without the key it is looked for on the order's shard, where it is not.
    expect((await h.transact([extend(event, order, Date.now() + 60_000)])).code).toBe("hold_not_found");
    expect((await h.transact([extend(event, order, Date.now() + 60_000, event)])).status).toBe(200);
    await new Promise((resolve) => setTimeout(resolve, 400));
    await alarms(h);
    expect(await h.left(event)).toEqual({ left: 0, moving: 0, held: 4 });
  });

  test("an expiry is the engine's own: a client cannot send one", async () => {
    const h = await harness();
    await h.transact([{ op: "insert", namespace: "event", id: "show", values: { name: "Show", seats: 5 } }]);
    await h.transact([hold("show", "h1", 2, 600)]);
    const sent = await h.transact([{ op: "adjust", namespace: "event", id: "show", field: "seats", by: 0, hold: { id: "h1", action: "expire", at: Date.now() + 3_600_000 } }]);
    expect(sent.status).toBe(400);
    expect(sent.code).toBe("invalid_op");
    expect(await h.left("show")).toEqual({ left: 3, moving: 0, held: 2 });
  });

  test("a split moves a keyed hold with its key, and it ends on the shard it moved to", async () => {
    const two: ShardDirectory = { workspaceId: WS, epoch: 1, ranges: [{ from: 0, shard: shardName(WS, 0) }, { from: HASH_SPACE / 2, shard: shardName(WS, 1) }] };
    const h = await harness(two);
    const within = (label: string, from: number, to: number) => {
      for (let n = 0; ; n += 1) if (hashKey(`${label}-${n}`) >= from && hashKey(`${label}-${n}`) < to) return `${label}-${n}`;
    };
    const quarter = HASH_SPACE / 4;
    // The event moves in the split; the order's id hashes to the half that stays.
    const event = within("show", quarter, quarter * 2);
    const order = within("order", 0, quarter);
    await h.transact([{ op: "insert", namespace: "event", id: event, values: { name: "Show", seats: 10 } }]);
    expect((await h.transact([{ op: "adjust", namespace: "event", id: event, field: "seats", by: -4, hold: { id: order, key: event, seconds: 600 } }])).status).toBe(200);
    expect((await h.split({ at: quarter })).ok).toBe(true);
    const moved = shardName(WS, 2);
    expect(h.rooms.get(moved)!.db.query("SELECT amount FROM tapedb_stock WHERE hold = ?").get(event)).toEqual({ amount: 4 });
    expect(await h.left(event)).toEqual({ left: 6, moving: 0, held: 4 });
    expect((await h.transact([{ op: "adjust", namespace: "event", id: event, field: "seats", by: 0, hold: { id: order, key: event, action: "release" } }])).status).toBe(200);
    expect(await h.left(event)).toEqual({ left: 10, moving: 0, held: 0 });
  });

  test("a hold a split moved ends once: the old shard's copy, hidden until it is deleted, is not released there too", async () => {
    const two: ShardDirectory = { workspaceId: WS, epoch: 1, ranges: [{ from: 0, shard: shardName(WS, 0) }, { from: HASH_SPACE / 2, shard: shardName(WS, 1) }] };
    const h = await harness(two);
    const within = (label: string, from: number, to: number) => {
      for (let n = 0; ; n += 1) if (hashKey(`${label}-${n}`) >= from && hashKey(`${label}-${n}`) < to) return `${label}-${n}`;
    };
    const quarter = HASH_SPACE / 4;
    const event = within("show", 0, quarter);
    const paid = within("paid", quarter, quarter * 2);
    const left = within("left", quarter, quarter * 2);
    await h.transact([{ op: "insert", namespace: "event", id: event, values: { name: "Show", seats: 10 } }]);
    for (const order of [paid, left]) {
      expect((await h.transact([{ op: "insert", namespace: "order", id: order, values: { buyer: "u", eventId: event } }, hold(event, order, 3, 1)])).status).toBe(200);
    }
    const source = shardName(WS, 0);
    const moved = shardName(WS, 2);
    const before = h.rooms.get(source)!.db.query("SELECT * FROM tapedb_stock WHERE hold IS NOT NULL").all() as Array<Record<string, unknown>>;
    expect(before.length).toBe(2);
    expect((await h.split({ at: quarter })).ok).toBe(true);
    // The old shard as it is while the split is still deleting what it gave
    // away (under load, minutes): its copies of the holds, hidden.
    const old = h.rooms.get(source)!.db;
    for (const row of before) {
      const columns = Object.keys(row);
      old.query(`INSERT OR REPLACE INTO tapedb_stock (${columns.map((c) => `"${c}"`).join(", ")}) VALUES (${columns.map(() => "?").join(", ")})`).run(...(Object.values(row) as never[]));
      old.query("INSERT OR REPLACE INTO _tapedb_split_hidden (table_name, id) VALUES ('tapedb_stock', ?)").run(row.id as string);
    }
    // One is paid on the shard it moved to; the other runs out.
    expect((await h.transact([end(event, paid, "confirm")])).status).toBe(200);
    await new Promise((resolve) => setTimeout(resolve, 1_100));
    await h.rooms.get(source)!.room.alarm();
    await h.rooms.get(moved)!.room.alarm();
    // Three sold, three back, once: not six back, and not nine left.
    expect(await h.left(event)).toEqual({ left: 7, moving: 0, held: 0 });
  });
});

describe("t.stock() from the client", () => {
  test("update counts on it and refuses to set it", async () => {
    const { plan } = await import("../src/model/plan");
    const graph = (schema(models()) as never as { graph: Record<string, never> }).graph;
    const taken = plan(graph, graph.event!, "update", { where: { id: "show" }, data: { seats: { decrement: 2 } } }) as { ops: unknown[] };
    expect(taken.ops).toEqual([{ op: "adjust", namespace: "event", id: "show", field: "seats", by: -2 }]);
    expect(() => plan(graph, graph.event!, "update", { where: { id: "show" }, data: { seats: 9 } })).toThrow("cannot be set");
    expect(() => plan(graph, graph.event!, "update", { where: { id: "show" }, data: { seats: { decrement: 1, min: 3 } } })).toThrow("stops at zero");
    const held = plan(graph, graph.event!, "update", { where: { id: "show" }, data: { seats: { decrement: 2, hold: { id: "o1", for: "5m" } } } }) as { ops: unknown[] };
    expect(held.ops).toEqual([{ op: "adjust", namespace: "event", id: "show", field: "seats", hold: { id: "o1", seconds: 300 }, by: -2 }]);
    expect((plan(graph, graph.event!, "update", { where: { id: "show" }, data: { seats: { confirm: "o1" } } }) as { ops: unknown[] }).ops).toEqual([{ op: "adjust", namespace: "event", id: "show", field: "seats", by: 0, hold: { id: "o1", action: "confirm" } }]);
    expect(() => plan(graph, graph.event!, "update", { where: { id: "show" }, data: { seats: { decrement: 1, hold: { id: "o1", for: "3d" } } } })).toThrow("seconds");
    // Placed with the event's rows by a key, and ended with the same key.
    const keyed = plan(graph, graph.event!, "update", { where: { id: "show" }, data: { seats: { decrement: 2, hold: { id: "o1", for: "5m", key: "show" } } } }) as { ops: unknown[] };
    expect(keyed.ops).toEqual([{ op: "adjust", namespace: "event", id: "show", field: "seats", hold: { id: "o1", key: "show", seconds: 300 }, by: -2 }]);
    expect((plan(graph, graph.event!, "update", { where: { id: "show" }, data: { seats: { release: "o1", key: "show" } } }) as { ops: unknown[] }).ops).toEqual([{ op: "adjust", namespace: "event", id: "show", field: "seats", by: 0, hold: { id: "o1", key: "show", action: "release" } }]);
    expect(() => plan(graph, graph.event!, "update", { where: { id: "show" }, data: { seats: { confirm: "o1", decrement: 1 } } as never })).toThrow("stands alone");
    // Extended: a new end, for from now, with the key it was placed with.
    expect((plan(graph, graph.event!, "update", { where: { id: "show" }, data: { seats: { extend: "o1", for: "10m", key: "show" } } }) as { ops: unknown[] }).ops).toEqual([{ op: "adjust", namespace: "event", id: "show", field: "seats", by: 0, hold: { id: "o1", key: "show", action: "extend", seconds: 600 } }]);
    expect(() => plan(graph, graph.event!, "update", { where: { id: "show" }, data: { seats: { extend: "o1" } } as never })).toThrow("seconds");
    expect(() => plan(graph, graph.event!, "update", { where: { id: "show" }, data: { seats: { extend: "o1", for: "2m", decrement: 1 } } as never })).toThrow("extend takes");
  });
});
