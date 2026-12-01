/**
 * Transactions across shards (ADR 0002, phase 2), on real rooms behind the
 * real Worker: every shard applies its part or none does, whatever fails
 * and whenever.
 */

import { Database } from "bun:sqlite";
import { afterEach, describe, expect, mock, test } from "bun:test";

import { WORKSPACE_ROLE_LEVELS, type RoleClaim } from "../src/claims";
import { signRoleClaim } from "../src/mint";
import { model, role, schema, t } from "../src/schema";
import { shardName } from "../src/engine/r2-keys";
import { HASH_SPACE, shardForKey, type ShardDirectory } from "../src/shards/directory";
import { useDirectorySource, useStoredDirectorySource } from "../src/shards/router";
import { storeDirectory } from "../src/shards/stored";
import type { TxPart } from "../src/shards/two-phase";
import { FakeR2Bucket } from "./fixtures/test-support";
import { FakeRoomContext } from "./fixtures/room-harness";

class MockDurableObject {
  constructor(protected ctx: unknown, protected env: unknown) {}
}
mock.module("cloudflare:workers", () => ({ DurableObject: MockDurableObject }));
const { defineTapeDB } = await import("../src/worker/index");

const SECRET = "shards-tx-test-secret-long-enough-32b";
const WS = "0190a5b2-7c3d-4e8f-9a0b-1c2d3e4f5b11";
const anyone = { read: role("member"), create: role("member"), update: role("member"), delete: role("member") } as const;
const four: ShardDirectory = { workspaceId: WS, epoch: 1, ranges: [0, 1, 2, 3].map((i) => ({ from: (HASH_SPACE / 4) * i, shard: shardName(WS, i) })) };
const shards = four.ranges.map((range) => range.shard);
const TIMEOUT = 40;

const define = () => defineTapeDB({ schema: schema({ account: model({ owner: t.string(), balance: t.number() }).access(anyone) }) });
type App = ReturnType<typeof define>;

/** An id that lands on shard `index` of the four. */
function idOn(index: number, label: string): string {
  for (let n = 0; ; n += 1) {
    const id = `${label}-${n}`;
    if (shardForKey(four, id) === shards[index]) return id;
  }
}

async function harness(app: App = define(), extraEnv: Record<string, unknown> = {}, prepareTimeoutMs: number | null = TIMEOUT) {
  useStoredDirectorySource();
  const data = new FakeR2Bucket();
  await storeDirectory(data as never, four, null);
  const rooms = new Map<string, { context: FakeRoomContext; room: InstanceType<App["WorkspaceRoom"]>; db: Database }>();
  /** Called before every call from one object to another; throw to cut the call off. */
  const hooks: { rpc?: (shard: string, method: string, args: unknown[]) => void | Promise<void> } = {};
  const open = (name: string) => {
    let entry = rooms.get(name);
    if (entry === undefined) {
      const db = new Database(":memory:");
      const context = new FakeRoomContext(db, name);
      entry = { context, db, room: new app.WorkspaceRoom(context as never, env as never, (prepareTimeoutMs === null ? {} : { prepareTimeoutMs }) as never) };
      rooms.set(name, entry);
    }
    return entry;
  };
  const env = {
    DATA: data, FILES: new FakeR2Bucket(), TAPEDB_CLAIM_SECRET: SECRET, ENVIRONMENT: "development", ...extraEnv,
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
          await hooks.rpc?.(name, method, args);
          return (entry.room as unknown as Record<string, (...a: unknown[]) => unknown>)[method]!(...args);
        },
      }),
    },
  } as never;
  const call = async (path: string, body?: unknown) => {
    const { token } = await signRoleClaim(SECRET, { sub: "u", workspaceId: WS, role: WORKSPACE_ROLE_LEVELS.MEMBER });
    return app.worker.fetch(new Request(`https://tapedb.test/engine/workspaces/${WS}${path}`, {
      method: body === undefined ? "GET" : "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    }), env, {} as ExecutionContext);
  };
  const insert = (id: string, balance = 0) => ({ op: "insert", namespace: "account", id, values: { owner: "u", balance } });
  const transact = (clientTxId: string, ops: unknown[]) => call("/transact", { txId: crypto.randomUUID(), clientTxId, ops });
  const ids = (shard: string) => ((rooms.get(shard)?.db.query("SELECT id FROM account ORDER BY id").all() ?? []) as Array<{ id: string }>).map((row) => row.id);
  const all = () => shards.flatMap((shard) => ids(shard)).sort();
  const prepared = (shard: string) => {
    const entry = rooms.get(shard);
    if (!entry) return 0;
    try { return (entry.db.query("SELECT COUNT(*) AS n FROM _tapedb_tx_prepared").get() as { n: number }).n; } catch { return 0; }
  };
  const settle = async (shard: string) => { await new Promise((resolve) => setTimeout(resolve, TIMEOUT + 10)); await open(shard).room.alarm(); };
  return { rooms, hooks, call, insert, transact, ids, all, prepared, settle, open, data };
}

afterEach(() => useStoredDirectorySource());

describe("a transaction across shards", () => {
  test("commits on every shard, and a retry applies nothing twice", async () => {
    const h = await harness();
    const rows = [idOn(0, "a"), idOn(1, "b"), idOn(3, "c"), idOn(3, "d")];
    const response = await h.transact("pay-1", rows.map((id) => h.insert(id, 10)));
    expect(response.status).toBe(200);
    const body = (await response.json()) as { ok: boolean; result: { applied: number; seq: number; shards: Record<string, number>; deduped?: boolean } };
    expect(body.result.applied).toBe(4);
    expect(Object.keys(body.result.shards).sort()).toEqual([shards[0]!, shards[1]!, shards[3]!]);
    expect(h.ids(shards[0]!)).toEqual([rows[0]!]);
    expect(h.ids(shards[1]!)).toEqual([rows[1]!]);
    expect(h.ids(shards[3]!)).toEqual([rows[2]!, rows[3]!].sort());
    for (const shard of shards) expect(h.prepared(shard)).toBe(0);

    const again = await h.transact("pay-1", rows.map((id) => h.insert(id, 10)));
    expect(again.status).toBe(200);
    expect(((await again.json()) as typeof body).result).toMatchObject({ applied: 0, deduped: true });
    expect(h.all()).toEqual([...rows].sort());
    // Each shard takes ordinary writes again.
    expect((await h.transact("single", [h.insert(idOn(0, "after"))])).status).toBe(200);
  });

  test("a refusal on any shard, first or last, leaves nothing on any of them", async () => {
    for (const failing of [0, 3]) {
      const h = await harness();
      const taken = idOn(failing, "taken");
      expect((await h.transact("seed", [h.insert(taken)])).status).toBe(200);
      const fresh = [idOn(0, "x"), idOn(2, "y"), idOn(3, "z")];
      const response = await h.transact("doomed", [...fresh.map((id) => h.insert(id)), h.insert(taken)]);
      expect(response.status).toBeGreaterThanOrEqual(400);
      expect(response.status).toBeLessThan(500);
      expect(((await response.json()) as { ok: boolean }).ok).toBe(false);
      expect(h.all()).toEqual([taken]);
      for (const shard of shards) expect(h.prepared(shard)).toBe(0);
      // Nothing is left locked.
      expect((await h.transact("next", fresh.map((id) => h.insert(id)))).status).toBe(200);
    }
  });

  test("decided but not delivered: a prepared shard asks the deciding shard and commits", async () => {
    const h = await harness();
    const rows = [idOn(1, "p"), idOn(2, "q")];
    // The Worker is gone right after the decision: its commit call never arrives.
    h.hooks.rpc = (_shard, method) => { if (method === "txCommit") throw new Error("the Worker is gone"); };
    const response = await h.transact("lost-commit", rows.map((id) => h.insert(id)));
    expect(response.status).toBe(200);
    expect(h.ids(shards[2]!)).toEqual([rows[1]!]);
    expect(h.ids(shards[1]!)).toEqual([]);
    expect(h.prepared(shards[1]!)).toBe(1);
    h.hooks.rpc = undefined;

    // An ordinary write to the prepared shard waits, the shard resolves the
    // transaction it holds by asking the decider, and then takes the write.
    const waiting = await h.transact("behind", [h.insert(idOn(1, "later"))]);
    expect(waiting.status).toBe(200);
    expect(h.ids(shards[1]!)).toEqual([idOn(1, "later"), rows[0]!].sort());
    expect(h.prepared(shards[1]!)).toBe(0);
  });

  test("never decided: a prepared shard asks, the attempt is aborted on both, and a retry commits", async () => {
    const h = await harness();
    const rows = [idOn(0, "m"), idOn(3, "n")];
    // The Worker dies between preparing and deciding, and cannot clean up.
    h.hooks.rpc = (_shard, method) => { if (method === "txDecide" || method === "txAbort") throw new Error("the Worker is gone"); };
    const response = await h.transact("never-decided", rows.map((id) => h.insert(id)));
    expect(response.status).toBe(503);
    expect(((await response.json()) as { error: { code: string } }).error.code).toBe("transaction_pending");
    expect(h.prepared(shards[0]!)).toBe(1);
    h.hooks.rpc = undefined;

    await h.settle(shards[0]!);
    expect(h.prepared(shards[0]!)).toBe(0);
    expect(h.all()).toEqual([]);

    // The same transaction, sent again, is a new attempt.
    const retry = await h.transact("never-decided", rows.map((id) => h.insert(id)));
    expect(retry.status).toBe(200);
    expect(h.all()).toEqual([...rows].sort());
  });

  test("a decision that arrives after the attempt was declared aborted is refused", async () => {
    const h = await harness();
    const claim: RoleClaim = { sub: "u", workspaceId: WS, role: WORKSPACE_ROLE_LEVELS.MEMBER, iat: 0, exp: Math.floor(Date.now() / 1000) + 600 };
    const part = (shard: number, id: string): TxPart => ({
      txId: "late", attempt: "attempt-1", decider: shards[3]!, claim, epoch: 1,
      envelope: { txId: "t", clientTxId: "late", ops: [h.insert(id)] },
    });
    const first = h.open(shards[0]!); await first.context.ready;
    const last = h.open(shards[3]!); await last.context.ready;
    expect(await first.room.txPrepare(part(0, idOn(0, "l")))).toEqual({ ok: true });
    await h.settle(shards[0]!);
    expect(h.prepared(shards[0]!)).toBe(0);
    const decision = await last.room.txDecide(part(3, idOn(3, "l")));
    expect(decision).toMatchObject({ ok: false, error: { code: "transaction_aborted" } });
    expect(h.all()).toEqual([]);
    // Another attempt of the same transaction is free to commit.
    expect(await last.room.txDecide({ ...part(3, idOn(3, "l")), attempt: "attempt-2" })).toMatchObject({ ok: true });
  });

  test("a new attempt that finds an earlier one still prepared asks its decider first, and loses no committed part", async () => {
    const h = await harness();
    const claim: RoleClaim = { sub: "u", workspaceId: WS, role: WORKSPACE_ROLE_LEVELS.MEMBER, iat: 0, exp: Math.floor(Date.now() / 1000) + 600 };
    const part = (attempt: string, decider: number, id: string): TxPart => ({
      txId: "twice", attempt, decider: shards[decider]!, claim, epoch: 1,
      envelope: { txId: "t", clientTxId: "twice", ops: [h.insert(id)] },
    });
    const held = h.open(shards[0]!); await held.context.ready;
    const decider = h.open(shards[3]!); await decider.context.ready;
    await h.open(shards[2]!).context.ready;
    // Attempt 1 is prepared on shard 0 and committed by shard 3; the commit never reaches shard 0.
    expect(await held.room.txPrepare(part("attempt-1", 3, idOn(0, "a")))).toEqual({ ok: true });
    expect(await decider.room.txDecide(part("attempt-1", 3, idOn(3, "a")))).toMatchObject({ ok: true });
    // The client, never told, sends it again: attempt 2, decided elsewhere, which then aborts.
    expect(await held.room.txPrepare(part("attempt-2", 2, idOn(0, "a")))).toEqual({ ok: true });
    await held.room.txAbort("twice", "attempt-2");
    await h.settle(shards[0]!);
    // Shard 0's part of the committed attempt is there, and nothing is left held.
    expect(h.all()).toEqual([idOn(0, "a"), idOn(3, "a")].sort());
    expect(h.prepared(shards[0]!)).toBe(0);
  });

  test("a new attempt whose earlier one was never decided takes the part over with its own decider", async () => {
    const h = await harness();
    const claim: RoleClaim = { sub: "u", workspaceId: WS, role: WORKSPACE_ROLE_LEVELS.MEMBER, iat: 0, exp: Math.floor(Date.now() / 1000) + 600 };
    const part = (attempt: string, decider: number, id: string): TxPart => ({
      txId: "moved-on", attempt, decider: shards[decider]!, claim, epoch: 1,
      envelope: { txId: "t", clientTxId: "moved-on", ops: [h.insert(id)] },
    });
    const held = h.open(shards[0]!); await held.context.ready;
    const first = h.open(shards[3]!); await first.context.ready;
    const second = h.open(shards[2]!); await second.context.ready;
    // Attempt 1's decider never decided; attempt 2 is prepared here and committed by another shard.
    expect(await held.room.txPrepare(part("attempt-1", 3, idOn(0, "b")))).toEqual({ ok: true });
    expect(await held.room.txPrepare(part("attempt-2", 2, idOn(0, "b")))).toEqual({ ok: true });
    expect(await first.room.txOutcome("moved-on", "attempt-1")).toBe("aborted");
    expect(await second.room.txDecide(part("attempt-2", 2, idOn(2, "b")))).toMatchObject({ ok: true });
    // The commit is lost; shard 0 asks attempt 2's decider, not attempt 1's, and commits.
    await h.settle(shards[0]!);
    expect(h.all()).toEqual([idOn(0, "b"), idOn(2, "b")].sort());
    expect(h.prepared(shards[0]!)).toBe(0);
  });

  test("a decision that gave up waiting does not leave the transaction pending for good", async () => {
    const h = await harness();
    const claim: RoleClaim = { sub: "u", workspaceId: WS, role: WORKSPACE_ROLE_LEVELS.MEMBER, iat: 0, exp: Math.floor(Date.now() / 1000) + 600 };
    const part: TxPart = { txId: "gave-up", attempt: "attempt-1", decider: shards[3]!, claim, epoch: 1, envelope: { txId: "t", clientTxId: "gave-up", ops: [h.insert(idOn(3, "gu"))] } };
    const decider = h.open(shards[3]!); await decider.context.ready;
    // The deciding shard holds another transaction's part for longer than the decision will wait.
    const room = decider.room as unknown as { preparedTx: unknown };
    room.preparedTx = { ...part, txId: "other", attempt: "x", decider: shards[0]!, at: Date.now() };
    expect(await decider.room.txDecide(part)).toMatchObject({ ok: false, error: { code: "transaction_pending" } });
    room.preparedTx = null;
    // Nothing was decided, so a prepared shard that asks learns it was aborted, not "pending" for ever.
    expect(await decider.room.txOutcome("gave-up", "attempt-1")).toBe("aborted");
    expect(h.all()).toEqual([]);
  });

  test("many at once, over the same shards, with single-shard writes between them: all commit, none deadlocks", async () => {
    // The real timeout: a shard that waits its turn behind others is not given up on.
    const h = await harness(define(), {}, null);
    const work: Array<Promise<Response>> = [];
    const expected: string[] = [];
    for (let i = 0; i < 24; i += 1) {
      // Each picks its shards in a different order.
      const picked = [i % 4, (i + 1 + (i % 3)) % 4].filter((value, index, list) => list.indexOf(value) === index);
      const rows = picked.map((shard) => idOn(shard, `t${i}s${shard}`));
      expected.push(...rows);
      work.push(h.transact(`multi-${i}`, (i % 2 ? rows : [...rows].reverse()).map((id) => h.insert(id))));
      const lone = idOn(i % 4, `lone${i}`);
      expected.push(lone);
      work.push(h.transact(`lone-${i}`, [h.insert(lone)]));
    }
    const answers = await Promise.all(work);
    const statuses = answers.map((response) => response.status);
    expect(statuses.filter((status) => status !== 200)).toEqual([]);
    expect(h.all()).toEqual([...new Set(expected)].sort());
    for (const shard of shards) expect(h.prepared(shard)).toBe(0);
  });

  test("a part routed by an older directory is refused by the shard, and the transaction is routed again", async () => {
    const h = await harness();
    // This isolate still holds a directory from before a split: two shards, epoch 0.
    const old: ShardDirectory = { workspaceId: WS, epoch: 0, ranges: [{ from: 0, shard: shards[0]! }, { from: HASH_SPACE / 2, shard: shards[2]! }] };
    let loads = 0;
    useDirectorySource({ load: async (_id, { refresh }) => { loads += 1; return refresh ? four : old; } });
    const rows = [idOn(1, "r"), idOn(3, "s")];
    const response = await h.transact("rerouted", rows.map((id) => h.insert(id)));
    expect(response.status).toBe(200);
    expect(loads).toBe(2);
    expect(h.ids(shards[1]!)).toEqual([rows[0]!]);
    expect(h.ids(shards[3]!)).toEqual([rows[1]!]);
    for (const shard of shards) expect(h.prepared(shard)).toBe(0);
  });

  test("a shard that loses its storage while prepared gets its part back from the tape and commits it", async () => {
    const h = await harness();
    const rows = [idOn(1, "w"), idOn(2, "v")];
    h.hooks.rpc = (_shard, method) => { if (method === "txCommit") throw new Error("the Worker is gone"); };
    expect((await h.transact("survives", rows.map((id) => h.insert(id)))).status).toBe(200);
    h.hooks.rpc = undefined;
    expect(h.prepared(shards[1]!)).toBe(1);
    // Its log, with the prepared part on it, reaches R2; then the object's storage is gone.
    await h.open(shards[1]!).room.alarm();
    h.rooms.delete(shards[1]!);
    const reborn = h.open(shards[1]!);
    await reborn.context.ready;
    // Rebuilt from R2, it holds the part again, asks the deciding shard, and commits.
    for (let i = 0; i < 10 && h.ids(shards[1]!).length === 0; i += 1) await h.settle(shards[1]!);
    expect(h.ids(shards[1]!)).toEqual([rows[0]!]);
    expect(h.prepared(shards[1]!)).toBe(0);
    expect(h.ids(shards[2]!)).toEqual([rows[1]!]);
  });

  test("a deciding shard rebuilt from the tape still knows what it committed and what it declared aborted", async () => {
    const h = await harness();
    const rows = [idOn(0, "g"), idOn(3, "k")];
    expect((await h.transact("known", rows.map((id) => h.insert(id)))).status).toBe(200);
    const decider = h.open(shards[3]!);
    expect(await decider.room.txOutcome("never-seen", "attempt-9")).toBe("aborted");
    await decider.room.alarm();
    h.rooms.delete(shards[3]!);
    const reborn = h.open(shards[3]!);
    await reborn.context.ready;
    for (let i = 0; i < 10 && h.ids(shards[3]!).length === 0; i += 1) await reborn.room.alarm();
    // A shard restored from R2 first checks that it holds no other shard's rows.
    await reborn.room.alarm();
    expect(await reborn.room.txOutcome("known", "any")).toBe("committed");
    const claim: RoleClaim = { sub: "u", workspaceId: WS, role: WORKSPACE_ROLE_LEVELS.MEMBER, iat: 0, exp: Math.floor(Date.now() / 1000) + 600 };
    const late = await reborn.room.txDecide({ txId: "never-seen", attempt: "attempt-9", decider: shards[3]!, claim, epoch: 1, envelope: { txId: "t", clientTxId: "never-seen", ops: [h.insert(idOn(3, "late"))] } });
    expect(late).toMatchObject({ ok: false, error: { code: "transaction_aborted" } });
    expect(h.ids(shards[3]!)).toEqual([rows[1]!]);
  });

  test("with personal fields: commit and abort alike", async () => {
    const people = defineTapeDB({ schema: schema({ account: model({ owner: t.string().personal({ subject: "self" }), balance: t.number() }).access(anyone) }) });
    const h = await harness(people as never, { TAPEDB_KEY_SECRET: "shards-tx-personal-key-secret-32-chars-x" });
    const rows = [idOn(0, "pa"), idOn(2, "pb")];
    expect((await h.transact("people", rows.map((id) => h.insert(id)))).status).toBe(200);
    expect(h.all()).toEqual([...rows].sort());
    const refused = await h.transact("people-2", [h.insert(idOn(1, "pc")), h.insert(rows[1]!)]);
    expect(refused.status).toBeGreaterThanOrEqual(400);
    expect(h.all()).toEqual([...rows].sort());
    for (const shard of shards) expect(h.prepared(shard)).toBe(0);
    const read = (await (await h.call("/query", { query: { account: {} } })).json()) as { data: { account: Array<{ owner: string }> } };
    expect(read.data.account.map((row) => row.owner)).toEqual(["u", "u"]);
  });
});
