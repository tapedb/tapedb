/**
 * The on-sale's `t.stock()` traffic, on one machine, in numbers that do not
 * depend on the machine: how many calls the shards make to each other per
 * buyer, how many of them find nothing, and how many seats are left unsold
 * while buyers are told "sold out". The real engine, the real Worker, 8
 * shards, in one process.
 *
 * Skipped unless STOCK_SIM=1. To compare two versions, run it in a checkout
 * of each:
 *
 *   STOCK_SIM=1 bun test bench/onsale/stock-sim.test.ts
 *
 * SIM_COLOCATE=1 picks each order's id so it lands on its section's shard:
 * the hold (placed by the order's id) then never needs seats from another
 * shard. It measures what borrowing costs.
 *
 * Latency here is this process's, not Cloudflare's; the call counts are what
 * carry over (the 0.6.6 drill's telemetry showed shards asking each other
 * about 120 times a second for seats they almost never found).
 */

import { Database } from "bun:sqlite";
import { mock, test } from "bun:test";

import { WORKSPACE_ROLE_LEVELS } from "../../src/claims";
import { signRoleClaim } from "../../src/mint";
import { model, role, schema, t } from "../../src/schema";
import { shardName } from "../../src/engine/r2-keys";
import { HASH_SPACE, shardForKey, type ShardDirectory } from "../../src/shards/directory";
import { useStoredDirectorySource } from "../../src/shards/router";
import { storeDirectory } from "../../src/shards/stored";
import { FakeR2Bucket } from "../../test/fixtures/test-support";
import { FakeRoomContext } from "../../test/fixtures/room-harness";

class MockDurableObject {
  constructor(protected ctx: unknown, protected env: unknown) {}
}
mock.module("cloudflare:workers", () => ({ DurableObject: MockDurableObject }));
const { defineTapeDB } = await import("../../src/worker/index");

const SECRET = "stock-sim-secret-long-enough-32-chars";
const WS = "0190a5b2-7c3d-4e8f-9a0b-1c2d3e4f5d77";
const SHARDS = Number(process.env.SIM_SHARDS ?? 8);
const SECTIONS = Number(process.env.SIM_SECTIONS ?? 40);
const SEATS = Number(process.env.SIM_SEATS ?? 50);
const BUYERS = Number(process.env.SIM_BUYERS ?? 5_000);
const CONCURRENCY = Number(process.env.SIM_CONCURRENCY ?? 100);
const HOLD_SECONDS = 1;
const RPC_DELAY_MS = Number(process.env.SIM_RPC_MS ?? 2);
const SEED = Number(process.env.SIM_SEED ?? 1);
/** SIM_KEYED=1: each hold keyed by its section (`hold.key`), so it lives with the section's seats. */
const KEYED = process.env.SIM_KEYED === "1";

const anyone = { read: role("member"), create: role("member"), update: role("member"), delete: role("member") } as const;

test.skipIf(process.env.STOCK_SIM !== "1")("stock traffic of an on-sale across shards", async () => {
  let state = SEED >>> 0;
  const random = () => ((state = (state * 1664525 + 1013904223) >>> 0) / 2 ** 32);
  const directory: ShardDirectory = { workspaceId: WS, epoch: 1, ranges: Array.from({ length: SHARDS }, (_, i) => ({ from: Math.floor((HASH_SPACE / SHARDS) * i), shard: shardName(WS, i) })) };
  useStoredDirectorySource();
  const app = defineTapeDB({ schema: schema({
    section: model({ name: t.string(), seats: t.stock() }).access(anyone),
    order: model({ buyer: t.string(), section: t.string(), n: t.number(), status: t.string() }).access(anyone),
  }) });
  const data = new FakeR2Bucket();
  await storeDirectory(data as never, directory, null);
  const rooms = new Map<string, { context: FakeRoomContext; room: InstanceType<typeof app.WorkspaceRoom>; db: Database }>();
  const calls = new Map<string, number>();
  let gaveNothing = 0;
  let gaveSome = 0;
  const open = (name: string) => {
    let entry = rooms.get(name);
    if (!entry) {
      const db = new Database(":memory:");
      const context = new FakeRoomContext(db, name);
      entry = { context, db, room: new app.WorkspaceRoom(context as never, env as never, { stockSettleMs: 200 } as never) };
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
      calls.set(method, (calls.get(method) ?? 0) + 1);
      if (RPC_DELAY_MS > 0) await new Promise((resolve) => setTimeout(resolve, RPC_DELAY_MS));
      const answer = await (entry.room as unknown as Record<string, (...a: unknown[]) => unknown>)[method]!(...args);
      if (method === "stockGive") { if (((answer as { amount?: number }).amount ?? 0) > 0) gaveSome += 1; else gaveNothing += 1; }
      return answer;
    } }) },
  } as never;
  const { token } = await signRoleClaim(SECRET, { sub: "u", workspaceId: WS, role: WORKSPACE_ROLE_LEVELS.OWNER });
  const transact = async (ops: unknown[], clientTxId: string = crypto.randomUUID()) => {
    const response = await app.worker.fetch(new Request(`https://tapedb.test/engine/workspaces/${WS}/transact`, { method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: JSON.stringify({ txId: crypto.randomUUID(), clientTxId, ops }) }), env, {} as ExecutionContext);
    const body = (await response.json()) as { error?: { code: string } };
    return { status: response.status, code: body.error?.code ?? null };
  };

  const sections = Array.from({ length: SECTIONS }, (_, i) => `sec-${i}`);
  for (const id of sections) await transact([{ op: "insert", namespace: "section", id, values: { name: id, seats: SEATS } }]);

  // Alarms, as Durable Objects run them: holds run out, transfers are delivered.
  let running = true;
  const alarms = (async () => {
    while (running) {
      await new Promise((resolve) => setTimeout(resolve, 100));
      for (const entry of [...rooms.values()]) await entry.room.alarm().catch(() => undefined);
    }
  })();

  const latencies: number[] = [];
  let soldOut = 0;
  // Refused as sold out while that many seats were free on some shard (not held, not in flight).
  let refusedWhileFree = 0;
  const free = (section: string) => [...rooms.values()].reduce((n, entry) => {
    const one = (sql: string) => { try { return (entry.db.query(sql).get(section) as { v: number | null } | null)?.v ?? 0; } catch { return 0; } };
    return n + one(`SELECT seats AS v FROM section WHERE id = ?`) + one(`SELECT COALESCE(SUM(amount), 0) AS v FROM tapedb_stock WHERE "row" = ? AND hold IS NULL AND transfer IS NULL`);
  }, 0);
  let held = 0;
  let paid = 0;
  let failed = 0;
  const pays: Promise<void>[] = [];
  const buyer = async (n: number) => {
    for (let attempt = 0; attempt < 5; attempt += 1) {
      const section = sections[Math.floor(random() * sections.length)]!;
      let order = `o-${n}-${attempt}`;
      if (process.env.SIM_COLOCATE === "1") for (let k = 0; shardForKey(directory, order) !== shardForKey(directory, section); k += 1) order = `o-${n}-${attempt}-${k}`;
      const seats = 1 + Math.floor(random() * 2);
      const started = performance.now();
      let answer = { status: 0, code: null as string | null };
      for (let retry = 0; retry < 8; retry += 1) {
        answer = await transact([
          { op: "insert", namespace: "order", id: order, values: { buyer: `b${n}`, section, n: seats, status: "held" } },
          { op: "adjust", namespace: "section", id: section, field: "seats", by: -seats, hold: { id: order, seconds: HOLD_SECONDS, ...(KEYED ? { key: section } : {}) } },
        ], order);
        if (answer.status !== 503 && answer.status !== 421 && answer.code !== "transaction_pending" && answer.code !== "transaction_aborted") break;
        await new Promise((resolve) => setTimeout(resolve, 20 * (retry + 1)));
      }
      latencies.push(performance.now() - started);
      if (answer.status === 200) {
        held += 1;
        if (random() < 0.6) {
          pays.push((async () => {
            await new Promise((resolve) => setTimeout(resolve, random() * 300));
            const done = await transact([
              { op: "patch", namespace: "order", id: order, values: { status: "paid" } },
              { op: "adjust", namespace: "section", id: section, field: "seats", by: 0, hold: { id: order, action: "confirm", ...(KEYED ? { key: section } : {}) } },
            ], `${order}-pay`);
            if (done.status === 200) paid += seats;
          })());
        }
        return;
      }
      if (answer.code === "bound_exceeded") { soldOut += 1; if (free(section) >= seats) refusedWhileFree += 1; continue; }
      failed += 1;
      return;
    }
  };
  const started = performance.now();
  let next = 0;
  await Promise.all(Array.from({ length: CONCURRENCY }, async () => {
    while (next < BUYERS) await buyer(next++);
  }));
  await Promise.all(pays);
  const buyingSeconds = (performance.now() - started) / 1000;
  // Every hold has run out: the alarms give their seats back.
  await new Promise((resolve) => setTimeout(resolve, HOLD_SECONDS * 1000 + 600));
  running = false;
  await alarms;
  for (const entry of rooms.values()) await entry.room.alarm().catch(() => undefined);

  const sum = (sql: string) => [...rooms.values()].reduce((n, entry) => { try { return n + ((entry.db.query(sql).get() as { v: number | null } | null)?.v ?? 0); } catch { return n; } }, 0);
  const left = sum(`SELECT COALESCE(SUM(seats), 0) AS v FROM section`) + sum(`SELECT COALESCE(SUM(amount), 0) AS v FROM tapedb_stock WHERE hold IS NULL`);
  const capacity = SECTIONS * SEATS;
  latencies.sort((a, b) => a - b);
  const p = (q: number) => Math.round(latencies[Math.min(latencies.length - 1, Math.floor(latencies.length * q))] ?? 0);
  const between = [...calls.values()].reduce((a, b) => a + b, 0);
  const report = {
    shards: SHARDS, capacity, buyers: BUYERS, buyingSeconds: Math.round(buyingSeconds),
    held, paid, unsold: left, accounted: left + paid === capacity, soldOutAnswers: soldOut, refusedWhileFree, failed,
    callsBetweenShards: between, callsPerBuyer: Number((between / BUYERS).toFixed(2)),
    stockGive: { found: gaveSome, nothing: gaveNothing },
    calls: Object.fromEntries([...calls.entries()].sort((a, b) => b[1] - a[1])),
    attemptLatencyMs: { p50: p(0.5), p99: p(0.99) },
  };
  console.log(`STOCK SIM ${JSON.stringify(report)}`);
  if (process.env.SIM_OUT) await Bun.write(process.env.SIM_OUT, JSON.stringify(report, null, 2));
}, 1_800_000);
