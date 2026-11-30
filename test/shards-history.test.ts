/**
 * A randomized history checker for transactions across shards (ADR 0002,
 * phase 2's check): many concurrent transfers and seat sales over four
 * shards, with calls between objects cut off before or after they run,
 * delayed, retried by the client, and shards rebuilt from R2 between rounds.
 * Afterwards, with the faults gone and every shard settled:
 *
 * - the money is all there, no balance is below zero, and every balance is
 *   exactly what the recorded transfers make it, so no transfer applied on
 *   one side only or twice;
 * - in every section the tickets sold plus the seats left are the capacity;
 * - every transaction the client saw succeed is recorded, and none it saw
 *   refused for good is;
 * - no shard still holds a prepared part.
 *
 * `HISTORY_SEEDS=n` runs n seeds; a failure names its seed so it replays.
 */

import { Database } from "bun:sqlite";
import { afterEach, describe, expect, mock, test } from "bun:test";

import { WORKSPACE_ROLE_LEVELS } from "../src/claims";
import { signRoleClaim } from "../src/mint";
import { model, role, schema, t } from "../src/schema";
import { shardName } from "../src/engine/r2-keys";
import { HASH_SPACE, hashKey, shardForKey, type ShardDirectory } from "../src/shards/directory";
import { useStoredDirectorySource } from "../src/shards/router";
import { storeDirectory } from "../src/shards/stored";
import { FakeR2Bucket } from "./fixtures/test-support";
import { FakeRoomContext } from "./fixtures/room-harness";

class MockDurableObject {
  constructor(protected ctx: unknown, protected env: unknown) {}
}
mock.module("cloudflare:workers", () => ({ DurableObject: MockDurableObject }));
const { defineTapeDB } = await import("../src/worker/index");

const SECRET = "shards-history-secret-long-enough-32b";
const WS = "0190a5b2-7c3d-4e8f-9a0b-1c2d3e4f5c77";
const anyone = { read: role("member"), create: role("member"), update: role("member"), delete: role("member") } as const;
const four: ShardDirectory = { workspaceId: WS, epoch: 1, ranges: [0, 1, 2, 3].map((i) => ({ from: (HASH_SPACE / 4) * i, shard: shardName(WS, i) })) };
const shards = four.ranges.map((range) => range.shard);
const PREPARE_TIMEOUT = 40;

const define = () => defineTapeDB({
  schema: schema({
    account: model({ balance: t.number() }).access(anyone),
    transfer: model({ from: t.string(), to: t.string(), amount: t.number() }).access(anyone),
    section: model({ name: t.string(), seats: t.stock() }).access(anyone),
    ticket: model({ section: t.string(), n: t.number() }).access(anyone),
    order: model({ section: t.string(), n: t.number(), status: t.string() }).access(anyone),
  }),
});
type App = ReturnType<typeof define>;

/** mulberry32: small, seedable, good enough to pick operations. */
function rng(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let x = a;
    x = Math.imul(x ^ (x >>> 15), x | 1);
    x ^= x + Math.imul(x ^ (x >>> 7), x | 61);
    return ((x ^ (x >>> 14)) >>> 0) / 4294967296;
  };
}

function idOn(index: number, label: string): string {
  for (let n = 0; ; n += 1) {
    const id = `${label}-${n}`;
    if (shardForKey(four, id) === shards[index]) return id;
  }
}

const RPC = ["txPrepare", "txDecide", "txCommit", "txAbort", "txOutcome", "stockGive", "stockAccept", "stockSettle"];

async function harness() {
  useStoredDirectorySource();
  const app: App = define();
  const data = new FakeR2Bucket();
  await storeDirectory(data as never, four, null);
  const rooms = new Map<string, { context: FakeRoomContext; room: InstanceType<App["WorkspaceRoom"]>; db: Database }>();
  /** Faults: decided per call between two objects. */
  const faults = { on: false, random: Math.random, cutBefore: 0, cutAfter: 0, delay: 0, log: [] as string[], trace: [] as string[], answers: [] as string[], splits: [] as string[] };
  const open = (name: string) => {
    let entry = rooms.get(name);
    if (entry === undefined) {
      const db = new Database(":memory:");
      const context = new FakeRoomContext(db, name);
      entry = { context, db, room: new app.WorkspaceRoom(context as never, env as never, { prepareTimeoutMs: PREPARE_TIMEOUT, stockSettleMs: PREPARE_TIMEOUT } as never) };
      rooms.set(name, entry);
    }
    return entry;
  };
  const env = {
    DATA: data, FILES: new FakeR2Bucket(), TAPEDB_CLAIM_SECRET: SECRET, ENVIRONMENT: "development",
    WORKSPACE: {
      idFromName: (name: string) => name,
      get: (name: string) => new Proxy({}, {
        get: (_target, method: string) => async (...args: unknown[]) => {
          const entry = open(name);
          await entry.context.ready;
          if (method === "fetch") {
            const [input, init] = args as [Request | string, RequestInit | undefined];
            return entry.room.fetch(typeof input === "string" ? new Request(input, init) : input);
          }
          const faulty = faults.on && RPC.includes(method);
          if (faulty && faults.random() < faults.delay) await new Promise((resolve) => setTimeout(resolve, Math.floor(faults.random() * 15)));
          const about = (() => { const first = args[0] as { txId?: string; attempt?: string; envelope?: { clientTxId?: string } } | string; return typeof first === "string" ? first : `${first?.envelope?.clientTxId ?? first?.txId ?? ""}/${first?.attempt ?? ""}`; })();
          if (faulty && faults.random() < faults.cutBefore) { faults.log.push(`cut before ${method}@${name.slice(-3)} ${about}`); throw new Error(`cut before ${method}`); }
          const result = await (entry.room as unknown as Record<string, (...a: unknown[]) => unknown>)[method]!(...args);
          if (RPC.includes(method)) faults.trace.push(`${method}@${name.slice(-3)} ${about} -> ${JSON.stringify(result)?.slice(0, 80)}`);
          if (faulty && faults.random() < faults.cutAfter) { faults.log.push(`cut after ${method}@${name.slice(-3)} ${about}`); throw new Error(`answer to ${method} lost`); }
          return result;
        },
      }),
    },
  } as never;
  const call = async (path: string, body: unknown, role: number = WORKSPACE_ROLE_LEVELS.MEMBER) => {
    const { token } = await signRoleClaim(SECRET, { sub: "u", workspaceId: WS, role });
    return app.worker.fetch(new Request(`https://tapedb.test/engine/workspaces/${WS}${path}`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify(body),
    }), env, {} as ExecutionContext);
  };
  /** One transaction as a client sends it: the same `clientTxId` on every try. */
  const transact = async (clientTxId: string, ops: unknown[]) => {
    try {
      const response = await call("/transact", { txId: crypto.randomUUID(), clientTxId, ops });
      const body = (await response.json()) as { ok: boolean; error?: { code: string; message?: string } };
      faults.answers.push(`${clientTxId} -> ${response.status} ${body.error?.code ?? ""} ${body.error?.message?.slice(0, 120) ?? ""}`);
      return { status: response.status, code: body.error?.code ?? null };
    } catch (error) {
      return { status: 0, code: `threw: ${error instanceof Error ? error.message : String(error)}` };
    }
  };
  /** Splits a shard while the load runs, as an operator or `shards.auto` would. */
  const split = async (shard: string, at?: number) => {
    try {
      const response = await call("/shards/split", at === undefined ? { shard } : { shard, at }, WORKSPACE_ROLE_LEVELS.OWNER);
      const body = (await response.json()) as { ok: boolean; error?: { code: string } };
      faults.splits.push(`${shard.slice(-3)} -> ${response.status} ${body.error?.code ?? "ok"}`);
      return response.status === 200;
    } catch (error) {
      faults.splits.push(`${shard.slice(-3)} -> threw ${error instanceof Error ? error.message : String(error)}`);
      return false;
    }
  };
  /** Every shard there is now, splits included. */
  const live = () => [...rooms.keys()].filter((name) => !name.includes("#"));
  const query = <T>(shard: string, sql: string, ...args: string[]): T[] => {
    try { return (rooms.get(shard)?.db.query(sql).all(...args) ?? []) as T[]; } catch { return []; }
  };
  const everywhere = <T>(sql: string, ...args: string[]) => live().flatMap((shard) => query<T>(shard, sql, ...args));
  const prepared = () => live().reduce((n, shard) => n + (query<{ n: number }>(shard, "SELECT COUNT(*) AS n FROM _tapedb_tx_prepared")[0]?.n ?? 0), 0);
  /** Every shard's alarm, until nothing is left prepared or in flight. */
  const settle = async () => {
    for (let round = 0; round < 40; round += 1) {
      await new Promise((resolve) => setTimeout(resolve, PREPARE_TIMEOUT + 10));
      for (const shard of live()) await open(shard).room.alarm();
      const flying = everywhere<{ n: number }>(`SELECT COUNT(*) AS n FROM tapedb_stock WHERE transfer IS NOT NULL`).reduce((n, row) => n + row.n, 0);
      if (prepared() === 0 && flying === 0) return;
    }
  };
  /** Ship a shard's log to R2, then lose its storage: the next call rebuilds it from R2. */
  const rebuild = async (shard: string) => {
    await open(shard).room.alarm();
    rooms.delete(shard);
    await open(shard).context.ready;
  };
  return { transact, faults, settle, rebuild, everywhere, prepared, open, split, live };
}

afterEach(() => useStoredDirectorySource());

type Op = { kind: "transfer" | "sale" | "hold" | "confirm"; clientTxId: string; ops: unknown[]; from?: string; to?: string; amount?: number; section?: string; order?: string };
type Outcome = "applied" | "refused" | "unknown";

/** Answers that mean "try again" to a client. */
const retryable = (status: number) => status === 0 || status >= 500;

async function runHistory(seed: number, size: { rounds: number; perRound: number }, splits: boolean, rebuilds: boolean) {
  const random = rng(seed);
  const h = await harness();
  const accounts = [0, 1, 2, 3].flatMap((shard) => [0, 1, 2].map((k) => idOn(shard, `acct${k}`)));
  const sections = [0, 1, 2, 3].map((shard) => idOn(shard, "sec"));
  const START = 100;
  const CAPACITY = 40;
  // Seed: accounts and sections, one transaction each, no faults.
  for (const id of accounts) expect((await h.transact(`seed-${id}`, [{ op: "insert", namespace: "account", id, values: { balance: START } }])).status).toBe(200);
  for (const id of sections) expect((await h.transact(`seed-${id}`, [{ op: "insert", namespace: "section", id, values: { name: id, seats: CAPACITY } }])).status).toBe(200);

  const pick = <T>(list: readonly T[]) => list[Math.floor(random() * list.length)]!;
  const outcomes = new Map<string, Outcome>();
  const all: Op[] = [];
  let ticketNo = 0;
  const paying = new Set<string>();

  const make = (round: number, i: number): Op => {
    const clientTxId = `s${seed}-r${round}-${i}`;
    if (random() < 0.6) {
      const from = pick(accounts);
      let to = pick(accounts);
      while (to === from) to = pick(accounts);
      const amount = 1 + Math.floor(random() * 60);
      return {
        kind: "transfer", clientTxId, from, to, amount,
        ops: [
          { op: "adjust", namespace: "account", id: from, field: "balance", by: -amount, min: 0 },
          { op: "adjust", namespace: "account", id: to, field: "balance", by: amount },
          { op: "insert", namespace: "transfer", id: clientTxId, values: { from, to, amount } },
        ].sort(() => random() - 0.5),
      };
    }
    const section = pick(sections);
    const n = 1 + Math.floor(random() * 3);
    if (random() < 0.5) {
      // An order that holds its seats for a second, under its own id, as a
      // buyer who has not paid yet; a later round may pay for it.
      return {
        kind: "hold", clientTxId, section, amount: n, order: clientTxId,
        ops: [
          { op: "insert", namespace: "order", id: clientTxId, values: { section, n, status: "held" } },
          { op: "adjust", namespace: "section", id: section, field: "seats", by: -n, hold: { id: clientTxId, seconds: 1 } },
        ],
      };
    }
    const tickets = Array.from({ length: n }, () => ({ op: "insert", namespace: "ticket", id: `${clientTxId}-t${ticketNo++}`, values: { section, n: 1 } }));
    return { kind: "sale", clientTxId, section, amount: n, ops: [...tickets, { op: "adjust", namespace: "section", id: section, field: "seats", by: -n }] };
  };

  /** A client: tries, and tries again on an answer that says so, up to `tries` times. */
  const send = async (op: Op, tries: number) => {
    for (let attempt = 0; attempt < tries; attempt += 1) {
      const answer = await h.transact(op.clientTxId, op.ops);
      if (answer.status === 200) { outcomes.set(op.clientTxId, "applied"); return; }
      if (!retryable(answer.status)) { outcomes.set(op.clientTxId, "refused"); return; }
      outcomes.set(op.clientTxId, "unknown");
    }
  };

  h.faults.random = random;
  const watchdog = setTimeout(() => {
    console.log(`HISTORY WATCHDOG seed ${seed}`, "prepared:", h.prepared(), "faults:", h.faults.log.length);
    for (const shard of h.live()) {
      const room = h.open(shard).room as unknown as { preparedTx: unknown; activeWrites: number; deciding: Set<string>; splitRecord: unknown };
      console.log("   room", shard.slice(-3), JSON.stringify({ preparedTx: room.preparedTx, activeWrites: room.activeWrites, deciding: [...(room.deciding ?? [])], split: room.splitRecord }).slice(0, 400));
    }
    console.log("   last answers", JSON.stringify(h.faults.answers.slice(-8)));
    console.log("   last faults", JSON.stringify(h.faults.log.slice(-8)));
    console.log("   last trace", JSON.stringify(h.faults.trace.slice(-8)));
  }, 60_000);
  for (let round = 0; round < size.rounds; round += 1) {
    const batch = Array.from({ length: size.perRound }, (_, i) => make(round, i));
    // Buyers from earlier rounds pay, some of them after their hold ran out.
    for (const held of all.filter((op) => op.kind === "hold" && outcomes.get(op.clientTxId) === "applied" && !paying.has(op.clientTxId))) {
      if (random() < 0.5) continue;
      paying.add(held.clientTxId);
      batch.push({
        kind: "confirm", clientTxId: `${held.clientTxId}-pay`, section: held.section, amount: held.amount, order: held.order,
        ops: [
          { op: "patch", namespace: "order", id: held.order, values: { status: "paid" } },
          { op: "adjust", namespace: "section", id: held.section, field: "seats", by: 0, hold: { id: held.order, action: "confirm" } },
        ],
      });
    }
    all.push(...batch);
    const rate = Number(process.env.HISTORY_FAULT_RATE ?? 0.08);
    Object.assign(h.faults, { on: true, cutBefore: rate, cutAfter: rate, delay: 0.3 });
    // A split of some shard sometimes runs while the round does.
    const splitting = splits && random() < 0.5 ? h.split(pick(h.live())) : Promise.resolve(false);
    await Promise.all([...batch.map((op) => send(op, 1 + Math.floor(random() * 3))), splitting]);
    h.faults.on = false;
    // Between rounds a shard sometimes loses its storage and comes back from R2.
    if (rebuilds && random() < 0.4) await h.rebuild(pick(h.live()));
  }

  // The faults are gone. Settle every shard, then send again whatever the
  // client never got an answer for, as a client that comes back would.
  await h.settle();
  for (const op of all) if (outcomes.get(op.clientTxId) === "unknown") await send(op, 5);
  // Every hold has run out by now; the alarms give their seats back.
  await new Promise((resolve) => setTimeout(resolve, 1_100));
  await h.settle();

  clearTimeout(watchdog);
  const context = `seed ${seed}; faults: ${h.faults.log.length}`;
  // No prepared part is left anywhere.
  expect(h.prepared(), context).toBe(0);
  // Nothing is still passing between shards.
  expect(h.everywhere<{ n: number }>(`SELECT COUNT(*) AS n FROM tapedb_stock WHERE transfer IS NOT NULL`).reduce((n, row) => n + row.n, 0), context).toBe(0);
  const unknown = all.filter((op) => outcomes.get(op.clientTxId) === "unknown");
  if (unknown.length > 0) {
    console.log(`HISTORY DIAG seed ${seed} unanswered`, unknown.length, "prepared:", h.prepared());
    for (const shard of h.live()) {
      const room = h.open(shard).room as unknown as { preparedTx: unknown; activeWrites: number; deciding: Set<string> };
      console.log("   room", shard.slice(-3), JSON.stringify({ preparedTx: room.preparedTx === null ? null : (room.preparedTx as { txId?: string; attempt?: string; at?: number }), activeWrites: room.activeWrites, deciding: [...(room.deciding ?? [])] }).slice(0, 300));
    }
    for (const op of unknown.slice(0, 3)) {
      console.log("  ", op.clientTxId, op.kind, JSON.stringify(op.ops.map((o) => (o as { namespace: string; id: string }).namespace + ":" + (o as { id: string }).id)));
      for (const line of [...h.faults.answers, ...h.faults.log].filter((l) => l.includes(op.clientTxId)).slice(-12)) console.log("     ", line);
    }
  }
  // Every transaction has an answer now.
  expect(all.filter((op) => outcomes.get(op.clientTxId) === "unknown").map((op) => op.clientTxId), context).toEqual([]);

  // Money: all there, none below zero, and each balance is what the recorded transfers make it.
  const balances = new Map(h.everywhere<{ id: string; balance: number }>("SELECT id, balance FROM account").map((row) => [row.id, row.balance]));
  expect(balances.size, context).toBe(accounts.length);
  const recorded = h.everywhere<{ id: string; from: string; to: string; amount: number }>(`SELECT id, "from", "to", amount FROM transfer`);
  expect(new Set(recorded.map((row) => row.id)).size, `${context}: a transfer recorded twice`).toBe(recorded.length);
  const expected = new Map(accounts.map((id) => [id, START]));
  for (const row of recorded) {
    expected.set(row.from, expected.get(row.from)! - row.amount);
    expected.set(row.to, expected.get(row.to)! + row.amount);
  }
  const off = accounts.filter((id) => balances.get(id) !== expected.get(id));
  if (off.length > 0) {
    const touched = all.filter((op) => op.kind === "transfer" && (off.includes(op.from!) || off.includes(op.to!)));
    const ids = new Set(recorded.map((row) => row.id));
    console.log(`HISTORY DIAG seed ${seed}`, JSON.stringify({ off: off.map((id) => ({ id, actual: balances.get(id), expected: expected.get(id) })) }));
    for (const op of touched) {
      const mine = (line: string) => line.includes(op.clientTxId + " ") || line.includes(op.clientTxId + "/") || line.endsWith(op.clientTxId);
      console.log("  ", op.clientTxId, op.from, "->", op.to, op.amount, "recorded:", ids.has(op.clientTxId), "outcome:", outcomes.get(op.clientTxId));
      for (const line of [...h.faults.answers, ...h.faults.log, ...h.faults.trace].filter(mine)) console.log("     ", line);
    }
  }
  expect([...balances.values()].reduce((a, b) => a + b, 0), context).toBe(START * accounts.length);
  expect(Math.min(...balances.values()), context).toBeGreaterThanOrEqual(0);
  expect(Object.fromEntries(balances), `${context}: a transfer applied on one side only`).toEqual(Object.fromEntries(expected));

  // Seats: per section, tickets sold plus seats left is the capacity, and every sale is whole.
  const visible = (table: string) => `id NOT IN (SELECT id FROM _tapedb_split_hidden WHERE table_name = '${table}')`;
  const tickets = h.everywhere<{ id: string; section: string }>(`SELECT id, section FROM ticket WHERE ${visible("ticket")}`);
  const orders = h.everywhere<{ id: string; section: string; n: number; status: string }>(`SELECT id, section, n, status FROM "order" WHERE ${visible("order")}`);
  expect(new Set(orders.map((row) => row.id)).size, `${context}: an order on two shards`).toBe(orders.length);
  expect(h.everywhere<{ n: number }>(`SELECT COUNT(*) AS n FROM tapedb_stock WHERE hold IS NOT NULL AND ${visible("tapedb_stock")}`).reduce((n, row) => n + row.n, 0), `${context}: a hold left after its time`).toBe(0);
  for (const section of sections) {
    const column = h.everywhere<{ v: number }>(`SELECT seats AS v FROM section WHERE id = ? AND ${visible("section")}`, section).reduce((n, row) => n + row.v, 0);
    const pools = h.everywhere<{ v: number }>(`SELECT amount AS v FROM tapedb_stock WHERE id = ? AND ${visible("tapedb_stock")}`, `section:${section}:seats`).reduce((n, row) => n + row.v, 0);
    const sold = tickets.filter((row) => row.section === section).length + orders.filter((row) => row.section === section && row.status === "paid").reduce((n, row) => n + row.n, 0);
    if (column + pools + sold !== CAPACITY) {
      console.log(`HISTORY DIAG seats ${section} seed ${seed}`, JSON.stringify({ column, pools, sold, splits: h.faults.splits }));
      for (const shard of h.live()) {
        const db = h.open(shard).db;
        const q = (sql: string, ...a: string[]) => { try { return db.query(sql).all(...a); } catch (e) { return String(e); } };
        console.log("   shard", shard.slice(-3), JSON.stringify({
          section: q("SELECT id, seats FROM section WHERE id = ?", section),
          stock: q("SELECT id, amount, hold, transfer, \"to\" FROM tapedb_stock WHERE \"row\" = ?", section),
          hidden: q("SELECT table_name, id FROM _tapedb_split_hidden"),
          orders: q("SELECT id, n, status FROM \"order\" WHERE section = ?", section),
          split: (h.open(shard).room as unknown as { splitRecord: unknown }).splitRecord,
        }).slice(0, 1500));
      }
      for (const op of all.filter((o) => o.section === section)) console.log("   op", op.clientTxId, op.kind, op.amount, outcomes.get(op.clientTxId), "applied:", tickets.some((t) => t.id.startsWith(op.clientTxId + "-t")) || orders.some((o) => o.id === op.order && (op.kind === "hold" || o.status === "paid")));
    }
    expect({ section, total: column + pools + sold }, `${context}; splits ${h.faults.splits.join(", ")}`).toEqual({ section, total: CAPACITY });
    expect(column, context).toBeGreaterThanOrEqual(0);
  }
  // An order is paid exactly when its buyer was told it was.
  for (const op of all.filter((o) => o.kind === "confirm")) {
    const order = orders.find((row) => row.id === op.order);
    const outcome = outcomes.get(op.clientTxId);
    if (outcome === "applied") expect(order?.status, `${context}: ${op.order} paid but not marked`).toBe("paid");
    if (outcome === "refused") expect(order?.status, `${context}: ${op.order} refused but marked paid`).not.toBe("paid");
  }
  const salesWithTickets = new Set(tickets.map((row) => row.id.replace(/-t\d+$/, "")));
  for (const op of all.filter((o) => o.kind === "sale")) {
    const count = tickets.filter((row) => row.id.startsWith(`${op.clientTxId}-t`)).length;
    expect([0, op.amount], `${context}: sale ${op.clientTxId} applied in part`).toContain(count);
  }

  // What the client was told matches what happened.
  const applied = new Set([...recorded.map((row) => row.id), ...salesWithTickets, ...orders.map((row) => row.id)]);
  for (const op of all.filter((o) => o.kind !== "confirm")) {
    const outcome = outcomes.get(op.clientTxId);
    if (outcome === "applied") expect(applied.has(op.clientTxId), `${context}: ${op.clientTxId} answered 200 but not applied`).toBe(true);
    if (outcome === "refused" && applied.has(op.clientTxId)) {
      console.log(`HISTORY DIAG ${op.clientTxId} ${op.kind}`, JSON.stringify(op.ops).slice(0, 300));
      for (const shard of h.live()) console.log("   receipt", shard.slice(-3), JSON.stringify(h.everywhere.length && (h.open(shard).db.query(`SELECT seq, ops_hash FROM _tx_receipts WHERE id = ?`).all(op.clientTxId))), JSON.stringify(h.open(shard).db.query(`SELECT tx_id, attempt, outcome FROM _tapedb_tx_outcomes WHERE tx_id = ?`).all(op.clientTxId)));
      console.log("   trace", JSON.stringify(h.faults.trace.filter((l) => l.includes(op.clientTxId))));
      console.log("   splits", JSON.stringify(h.faults.splits));
      for (const line of [...h.faults.answers, ...h.faults.log, ...h.faults.trace, ...h.faults.splits].filter((l) => l.includes(op.clientTxId) || l.includes("->") && !l.includes("s"+seed))) console.log("     ", line);
    }
    if (outcome === "refused") expect(applied.has(op.clientTxId), `${context}: ${op.clientTxId} refused but applied`).toBe(false);
  }
  return { faults: h.faults.log.length, applied: applied.size, total: all.length, splits: h.faults.splits.filter((line) => line.endsWith("ok")).length };
}

describe("a retry after a split", () => {
  test("a transaction that committed is recognised, though a split has since divided its ops differently", async () => {
    const h = await harness();
    const quarter = HASH_SPACE / 4;
    const within = (label: string, from: number, to: number) => {
      for (let n = 0; ; n += 1) if (hashKey(`${label}-${n}`) >= from && hashKey(`${label}-${n}`) < to) return `${label}-${n}`;
    };
    // On shard 0: the payer low in its range, the transfer's record high; the payee on shard 1.
    const from = within("acct", 0, quarter / 2);
    const record = within("xfer", quarter / 2, quarter);
    const to = within("acct", quarter, quarter * 2);
    for (const id of [from, to]) expect((await h.transact(`seed-${id}`, [{ op: "insert", namespace: "account", id, values: { balance: 100 } }])).status).toBe(200);
    const ops = [
      { op: "adjust", namespace: "account", id: from, field: "balance", by: -30, min: 0 },
      { op: "adjust", namespace: "account", id: to, field: "balance", by: 30 },
      { op: "insert", namespace: "transfer", id: record, values: { from, to, amount: 30 } },
    ];
    expect((await h.transact(record, ops)).status).toBe(200);
    // Shard 0 splits between the payer and the record: the retry's ops now go to three shards.
    expect(await h.split(shards[0]!, quarter / 2)).toBe(true);
    const retry = await h.transact(record, ops);
    expect(retry).toEqual({ status: 200, code: null });
    const balances = Object.fromEntries(h.everywhere<{ id: string; balance: number }>("SELECT id, balance FROM account WHERE id NOT IN (SELECT id FROM _tapedb_split_hidden)").map((row) => [row.id, row.balance]));
    expect(balances).toEqual({ [from]: 70, [to]: 130 });
  });
});

describe("a write that reaches a row a split handed away", () => {
  test("is answered moved, and the hidden copy is not changed", async () => {
    const h = await harness();
    const quarter = HASH_SPACE / 4;
    const within = (label: string, from: number, to: number) => {
      for (let n = 0; ; n += 1) if (hashKey(`${label}-${n}`) >= from && hashKey(`${label}-${n}`) < to) return `${label}-${n}`;
    };
    const moving = within("acct", quarter / 2, quarter);
    expect((await h.transact(`seed-${moving}`, [{ op: "insert", namespace: "account", id: moving, values: { balance: 100 } }])).status).toBe(200);
    const row = h.open(shards[0]!).db.query("SELECT * FROM account WHERE id = ?").get(moving) as Record<string, unknown>;
    expect(await h.split(shards[0]!, quarter / 2)).toBe(true);
    // The old shard as it is while it still deletes what it gave away.
    const old = h.open(shards[0]!);
    const columns = Object.keys(row);
    old.db.query(`INSERT OR REPLACE INTO account (${columns.map((c) => `"${c}"`).join(", ")}) VALUES (${columns.map(() => "?").join(", ")})`).run(...(Object.values(row) as never[]));
    old.db.query("INSERT OR REPLACE INTO _tapedb_split_hidden (table_name, id) VALUES ('account', ?)").run(moving);
    const epoch = (old.room as unknown as { shardDirectory: { epoch: number } }).shardDirectory.epoch;
    const claim = { sub: "u", workspaceId: WS, role: WORKSPACE_ROLE_LEVELS.MEMBER, iat: 0, exp: Math.floor(Date.now() / 1000) + 600 };
    const vote = await (old.room as unknown as { txPrepare(part: unknown): Promise<unknown> }).txPrepare({
      txId: "late", attempt: "a1", decider: shards[1]!, claim, epoch,
      envelope: { txId: "t", clientTxId: "late", ops: [{ op: "adjust", namespace: "account", id: moving, field: "balance", by: -40, min: 0 }] },
    });
    expect(vote).toEqual({ ok: false, moved: epoch });
    expect(old.db.query("SELECT balance FROM account WHERE id = ?").get(moving)).toEqual({ balance: 100 });
  });
});

describe("history under faults, across four shards", () => {
  const seeds = Number(process.env.HISTORY_SEEDS ?? 4);
  const only = process.env.HISTORY_SEED === undefined ? null : Number(process.env.HISTORY_SEED);
  const from = Number(process.env.HISTORY_FROM ?? 1);
  for (let seed = only ?? from; seed <= (only ?? from + seeds - 1); seed += 1) {
    test(`seed ${seed}: money and seats add up, and every answer was true`, async () => {
      const result = await runHistory(seed, { rounds: 6, perRound: 12 }, true, true);
      expect(result.faults).toBeGreaterThan(0);
      expect(result.applied).toBeGreaterThan(0);
    }, 120_000);
  }
});
