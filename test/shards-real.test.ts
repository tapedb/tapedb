/**
 * Real rooms as shards (ADR 0002, phase 1, step 4a-1): four WorkspaceRoom
 * instances behind the real Worker, named as shards are, with writes routed
 * by key, reads merged across them, and each shard's log in its own place in
 * R2. Nothing here is faked but the Durable Object runtime and R2.
 */

import { Database } from "bun:sqlite";
import { afterEach, describe, expect, mock, test } from "bun:test";

import { WORKSPACE_ROLE_LEVELS } from "../src/claims";
import { signRoleClaim } from "../src/mint";
import { model, role, schema, sqlQuery, t } from "../src/schema";
import { isShardName, parseShardName, shardName, workspacePrefix } from "../src/engine/r2-keys";
import { HASH_SPACE, shardForKey, type ShardDirectory } from "../src/shards/directory";
import { singleShardSource, useDirectorySource, useStoredDirectorySource } from "../src/shards/router";
import { StoreDirectoryError, readStoredDirectory, storeDirectory } from "../src/shards/stored";
import { MOVED_STATUS, movedEpoch } from "../src/shards/moved";
import { workerRouter } from "../src/shards/router";
import { FakeR2Bucket } from "./fixtures/test-support";
import { FakeRoomContext } from "./fixtures/room-harness";

class MockDurableObject {
  constructor(protected ctx: unknown, protected env: unknown) {}
}
mock.module("cloudflare:workers", () => ({ DurableObject: MockDurableObject }));
const { defineTapeDB } = await import("../src/worker/index");

const SECRET = "shards-real-test-secret-long-enough-32";
const WS = "0190a5b2-7c3d-4e8f-9a0b-1c2d3e4f5a77";

describe("shard names", () => {
  test("the control shard is the workspace id; shard n is <id>.s<n>", () => {
    expect(shardName(WS, 0)).toBe(WS);
    expect(shardName(WS, 3)).toBe(`${WS}.s3`);
    expect(parseShardName(`${WS}.s3`)).toEqual({ workspaceId: WS, shard: 3 });
    expect(parseShardName(WS)).toEqual({ workspaceId: WS, shard: 0 });
    for (const bad of [`${WS}.s0`, `${WS}.s01`, `${WS}.sx`, "not-a-uuid.s1", `${WS}.s1.s2`]) expect(isShardName(bad)).toBe(false);
  });

  test("each shard has its own R2 prefix, inside the workspace's and apart from the control shard's folders", () => {
    expect(workspacePrefix(WS)).toBe(`ws/${WS}`);
    expect(workspacePrefix(`${WS}.s2`)).toBe(`ws/${WS}/s/2`);
    // The control shard lists log/ and snapshots/ only, which never reach s/.
    expect(`${workspacePrefix(`${WS}.s2`)}/log/1-1.ndjson`.startsWith(`${workspacePrefix(WS)}/log/`)).toBe(false);
  });
});

describe("four real rooms as shards", () => {
  const app = defineTapeDB({
    schema: schema({
      message: model({ room: t.string(), body: t.string(), n: t.number() })
        .partitionBy("room")
        .access({ read: role("member"), create: role("member"), update: role("member"), delete: role("member") }),
    }),
  });
  const four: ShardDirectory = { workspaceId: WS, epoch: 1, ranges: [0, 1, 2, 3].map((i) => ({ from: (HASH_SPACE / 4) * i, shard: shardName(WS, i) })) };
  afterEach(() => useDirectorySource(singleShardSource));

  function harness() {
    const data = new FakeR2Bucket();
    const rooms = new Map<string, { context: FakeRoomContext; room: InstanceType<typeof app.WorkspaceRoom>; db: Database }>();
    const env = {
      DATA: data,
      FILES: new FakeR2Bucket(),
      TAPEDB_CLAIM_SECRET: SECRET,
      ENVIRONMENT: "development",
      WORKSPACE: {
        idFromName: (name: string) => name,
        get: (name: string) => ({
          fetch: async (input: Request | string, init?: RequestInit) => {
            let entry = rooms.get(name);
            if (entry === undefined) {
              const db = new Database(":memory:");
              const context = new FakeRoomContext(db, name);
              entry = { context, db, room: new app.WorkspaceRoom(context as never, env as never) };
              rooms.set(name, entry);
            }
            await entry.context.ready;
            return entry.room.fetch(typeof input === "string" ? new Request(input, init) : input);
          },
        }),
      },
    } as never;
    const call = async (path: string, body?: unknown) => {
      const { token } = await signRoleClaim(SECRET, { sub: "u", workspaceId: WS, role: WORKSPACE_ROLE_LEVELS.MEMBER });
      return app.worker.fetch(
        new Request(`https://tapedb.test/engine/workspaces/${WS}${path}`, {
          method: body === undefined ? "GET" : "POST",
          headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
          ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        }),
        env,
        {} as ExecutionContext
      );
    };
    // /health asks for a claim, so a request that passes the fence is refused
  // for want of one (403); the fence answers 421 before that.
  /** One shard directly, the way the Worker sends to it, stamped with `stamp` ("<count>:<epoch>"). */
    const direct = (shard: string, stamp?: string) =>
      (env as unknown as { WORKSPACE: { get(n: string): { fetch(r: Request): Promise<Response> } } }).WORKSPACE.get(shard).fetch(
        new Request("https://room.internal/health", stamp ? { headers: { "x-tapedb-shards": stamp } } : {})
      );
    return { data, rooms, call, direct };
  }

  test("writes land on the shard that owns their key, and a merged read sees them all in order", async () => {
    useStoredDirectorySource();
    const h = harness();
    await storeDirectory(h.data as never, four, null);
    const messages = Array.from({ length: 40 }, (_, i) => ({ id: `m${String(i).padStart(2, "0")}`, room: `r${i % 10}`, body: `hello ${i}`, n: (i * 7) % 40 }));
    for (const m of messages) {
      const response = await h.call("/transact", { txId: `tx-${m.id}`, ops: [{ op: "insert", namespace: "message", id: m.id, key: m.room, values: { room: m.room, body: m.body, n: m.n } }] });
      if (response.status !== 200) throw new Error(await response.text());
    }
    // Each shard holds exactly the rows whose key it owns.
    let total = 0;
    for (const [name, entry] of h.rooms) {
      const rows = entry.db.query("SELECT id, room FROM message").all() as Array<{ id: string; room: string }>;
      for (const row of rows) expect(shardForKey(four, row.room)).toBe(name);
      total += rows.length;
    }
    expect(total).toBe(40);
    expect(h.rooms.size).toBeGreaterThan(1);

    const read = await h.call("/query", { query: { message: { $: { order: { n: "desc" }, limit: 5, count: true } } } });
    const body = (await read.json()) as { ok: boolean; data: { message: Array<{ n: number }> }; pageInfo: { message: { count: number } } };
    expect(body.ok).toBe(true);
    expect(body.data.message.map((m) => m.n)).toEqual([39, 38, 37, 36, 35]);
    expect(body.pageInfo.message.count).toBe(40);
  });

  test("paging with a cursor walks every shard's rows once, in order, whatever is selected", async () => {
    useStoredDirectorySource();
    const h = harness();
    await storeDirectory(h.data as never, four, null);
    const messages = Array.from({ length: 53 }, (_, i) => ({ id: `p${String(i).padStart(2, "0")}`, room: `r${i % 11}`, body: `b${i % 5}`, n: (i * 17) % 53 }));
    for (const m of messages) {
      const response = await h.call("/transact", { txId: `tx-${m.id}`, ops: [{ op: "insert", namespace: "message", id: m.id, key: m.room, values: { room: m.room, body: m.body, n: m.n } }] });
      if (response.status !== 200) throw new Error(await response.text());
    }
    expect(h.rooms.size).toBe(4);
    type Page = { ok: boolean; data: { message: Array<{ id: string; n?: number }> }; pageInfo: { message: { hasMore: boolean; nextCursor?: string; cursors?: unknown } } };
    const walk = async (options: Record<string, unknown>) => {
      const ids: string[] = [];
      let after: string | undefined;
      for (let pages = 0; pages < 40; pages += 1) {
        const body = (await (await h.call("/query", { query: { message: { $: { ...options, limit: 7, ...(after ? { after } : {}) } } } })).json()) as Page;
        expect(body.ok).toBe(true);
        // What the Worker asked the shards for stays between them.
        expect(body.pageInfo.message.cursors).toBeUndefined();
        ids.push(...body.data.message.map((m) => m.id));
        if (!body.pageInfo.message.hasMore) return { ids, pages: pages + 1 };
        expect(body.data.message).toHaveLength(7);
        after = body.pageInfo.message.nextCursor;
        expect(typeof after).toBe("string");
      }
      throw new Error("paging did not end");
    };
    const byN = [...messages].sort((a, b) => b.n - a.n).map((m) => m.id);
    const first = await walk({ order: { n: "desc" } });
    expect(first.ids).toEqual(byN);
    expect(first.pages).toBe(8);
    // Two ordering columns, one descending, and neither among the fields returned.
    const byBody = [...messages].sort((a, b) => (a.body < b.body ? -1 : a.body > b.body ? 1 : 0) || (a.id < b.id ? 1 : -1)).map((m) => m.id);
    expect((await walk({ order: { body: "asc", id: "desc" }, select: ["room"] })).ids).toEqual(byBody);
    // A filter narrows every page alike.
    const some = await walk({ order: { n: "asc" }, where: { body: "b3" } });
    expect(some.ids).toEqual([...messages].filter((m) => m.body === "b3").sort((a, b) => a.n - b.n).map((m) => m.id));
  });

  test("each shard ships its log to its own folder in R2", async () => {
    useStoredDirectorySource();
    const h = harness();
    await storeDirectory(h.data as never, four, null);
    for (let i = 0; i < 12; i++) {
      await h.call("/transact", { txId: `t${i}`, ops: [{ op: "insert", namespace: "message", id: `x${i}`, key: `room-${i}`, values: { room: `room-${i}`, body: "b", n: i } }] });
    }
    for (const entry of h.rooms.values()) await entry.room.alarm();
    const keys = [...h.data.objects.keys()].filter((key) => key.includes("/log/"));
    for (const [name, entry] of h.rooms) {
      const count = (entry.db.query("SELECT COUNT(*) AS n FROM message").get() as { n: number }).n;
      if (count === 0) continue;
      const own = keys.filter((key) => key.startsWith(`${workspacePrefix(name)}/log/`));
      expect(own.length).toBeGreaterThan(0);
    }
    // Every log object belongs to exactly one shard, and that shard wrote rows.
    const names = [...h.rooms.keys()];
    for (const key of keys) {
      const owners = names.filter((name) => key.startsWith(`${workspacePrefix(name)}/log/`));
      expect(owners.length).toBe(1);
    }
    expect(h.rooms.size).toBeGreaterThan(1);
  });

  test("the Worker assumes one shard, is fenced by the control shard, and reads the stored directory", async () => {
    useStoredDirectorySource();
    const h = harness();
    await storeDirectory(h.data as never, four, null);
    expect((await workerRouter().directory(WS)).epoch).toBe(0);
    const response = await h.call("/transact", { txId: "first", ops: [{ op: "insert", namespace: "message", id: "a", key: "r1", values: { room: "r1", body: "b", n: 1 } }] });
    expect(response.status).toBe(200);
    expect(await workerRouter().directory(WS)).toEqual(four);
    // The row is on the shard that owns r1, and nowhere else.
    const holders = [...h.rooms].filter(([, entry]) => (entry.db.query("SELECT COUNT(*) AS n FROM message").get() as { n: number }).n > 0).map(([name]) => name);
    expect(holders).toEqual([shardForKey(four, "r1")]);
    const shards = (await (await h.call("/shards")).json()) as { epoch: number; ranges: unknown[] };
    expect(shards).toMatchObject({ epoch: 1, ranges: four.ranges });
  });

  test("a shard fences requests routed by an older directory, and reads a newer one when asked by it", async () => {
    useStoredDirectorySource();
    const h = harness();
    const stored = await storeDirectory(h.data as never, four, null);
    const s2 = shardName(WS, 2);
    expect((await h.direct(s2, "4:1")).status).not.toBe(MOVED_STATUS);
    const old = await h.direct(s2, "1:0");
    expect(old.status).toBe(MOVED_STATUS);
    expect(movedEpoch(old)).toBe(1);

    // A split publishes epoch 2; the shard has not heard, but a request
    // routed by epoch 2 makes it read the stored directory before answering.
    const next: ShardDirectory = { ...four, epoch: 2 };
    await storeDirectory(h.data as never, next, stored);
    expect((await h.direct(s2, "4:2")).status).not.toBe(MOVED_STATUS);
    expect(movedEpoch(await h.direct(s2, "4:1"))).toBe(2);
    // Calls a room makes to itself carry no stamp and pass.
    expect((await h.direct(s2)).status).not.toBe(MOVED_STATUS);
  });

  test("a shard the directory does not list answers moved, whatever it is asked", async () => {
    useStoredDirectorySource();
    const h = harness();
    expect(movedEpoch(await h.direct(shardName(WS, 7)))).toBe(0);
    // The control shard of a workspace never split serves as it always did.
    expect((await h.direct(WS, "1:0")).status).not.toBe(MOVED_STATUS);
    await storeDirectory(h.data as never, four, null);
    expect(movedEpoch(await h.direct(shardName(WS, 9), "4:1"))).toBe(1);
  });
});

describe("storing a directory", () => {
  const two: ShardDirectory = { workspaceId: WS, epoch: 1, ranges: [{ from: 0, shard: WS }, { from: HASH_SPACE / 2, shard: shardName(WS, 1) }] };
  const refused = async (work: Promise<unknown>, code: string) => {
    const error = await work.then(() => null, (e: unknown) => e);
    expect(error).toBeInstanceOf(StoreDirectoryError);
    expect((error as StoreDirectoryError).code).toBe(code);
  };

  test("needs a higher epoch and the copy it replaces", async () => {
    const bucket = new FakeR2Bucket() as never;
    const first = await storeDirectory(bucket, two, null);
    expect((await readStoredDirectory(bucket, WS))?.directory).toEqual(two);
    await refused(storeDirectory(bucket, two, first), "directory_invalid");
    await refused(storeDirectory(bucket, { ...two, epoch: 2 }, null), "directory_conflict");
    const second = await storeDirectory(bucket, { ...two, epoch: 2 }, first);
    await refused(storeDirectory(bucket, { ...two, epoch: 3 }, first), "directory_conflict");
    await storeDirectory(bucket, { ...two, epoch: 3 }, second);
  });

  test("refuses shards of another workspace, and a directory without its control shard", async () => {
    const bucket = new FakeR2Bucket() as never;
    const other = "0190a5b2-7c3d-4e8f-9a0b-1c2d3e4f5a78";
    await refused(storeDirectory(bucket, { ...two, ranges: [{ from: 0, shard: WS }, { from: 9, shard: `${other}.s1` }] }, null), "directory_invalid");
    await refused(storeDirectory(bucket, { ...two, ranges: [{ from: 0, shard: shardName(WS, 1) }] }, null), "directory_invalid");
    await refused(storeDirectory(bucket, { ...two, epoch: 0 }, null), "directory_invalid");
  });

  test("the directory lives under the workspace's prefix, apart from its log and snapshots", () => {
    expect(`ws/${WS}/shards.json`.startsWith(`ws/${WS}/log/`)).toBe(false);
  });
});

describe("named SQL across shards", () => {
  afterEach(() => useStoredDirectorySource());
  const WS2 = "0190a5b2-7c3d-4e8f-9a0b-1c2d3e4f5a66";
  const four: ShardDirectory = { workspaceId: WS2, epoch: 1, ranges: [0, 1, 2, 3].map((i) => ({ from: (HASH_SPACE / 4) * i, shard: shardName(WS2, i) })) };
  const models = { message: model({ room: t.string(), body: t.string(), n: t.number() }).partitionBy("room").access({ read: role("member"), create: role("member"), update: role("member"), delete: role("member") }) };
  const define = () => defineTapeDB({
    schema: schema(models, {
      queries: {
        // One partition key: the shard that owns it has all of its rows.
        roomTotal: sqlQuery({ params: { room: t.string() }, returns: { total: t.number(), rows: t.number() }, sql: `SELECT coalesce(sum(n), 0) AS total, count(*) AS rows FROM message WHERE room = :room`, shards: { key: "room" } }),
        // Each shard's top five, put together and cut to five.
        top: sqlQuery({ params: { min: t.number() }, returns: { id: t.string(), n: t.number() }, sql: `SELECT id, n FROM message WHERE n >= :min ORDER BY n DESC, id LIMIT 5`, shards: { merge: { orderBy: { n: "desc", id: "asc" }, limit: 5 } } }),
        everything: sqlQuery({ returns: { id: t.string() }, sql: `SELECT id FROM message`, shards: { merge: {} } }),
        // Says nothing about shards: one shard's count would pass for the workspace's.
        countAll: sqlQuery({ returns: { rows: t.number() }, sql: `SELECT count(*) AS rows FROM message` }),
      },
    }),
  });

  test("a query runs on its key's shard, or on every shard with the rows merged; one that says neither is refused", async () => {
    useStoredDirectorySource();
    const app = define();
    const data = new FakeR2Bucket();
    await storeDirectory(data as never, four, null);
    const rooms = new Map<string, { context: FakeRoomContext; room: InstanceType<typeof app.WorkspaceRoom> }>();
    const env = {
      DATA: data, FILES: new FakeR2Bucket(), TAPEDB_CLAIM_SECRET: SECRET, ENVIRONMENT: "development",
      WORKSPACE: { idFromName: (name: string) => name, get: (name: string) => ({ fetch: async (input: Request | string, init?: RequestInit) => {
        let entry = rooms.get(name);
        if (!entry) { const context = new FakeRoomContext(new Database(":memory:"), name); entry = { context, room: new app.WorkspaceRoom(context as never, env as never) }; rooms.set(name, entry); }
        await entry.context.ready;
        return entry.room.fetch(typeof input === "string" ? new Request(input, init) : input);
      } }) },
    } as never;
    const call = async (path: string, body: unknown) => {
      const { token } = await signRoleClaim(SECRET, { sub: "u", workspaceId: WS2, role: WORKSPACE_ROLE_LEVELS.MEMBER });
      return app.worker.fetch(new Request(`https://tapedb.test/engine/workspaces/${WS2}${path}`, { method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: JSON.stringify(body) }), env, {} as ExecutionContext);
    };
    const messages = Array.from({ length: 48 }, (_, i) => ({ id: `q${String(i).padStart(2, "0")}`, room: `r${i % 12}`, n: (i * 13) % 48 }));
    for (const m of messages) {
      const response = await call("/transact", { txId: `tx-${m.id}`, ops: [{ op: "insert", namespace: "message", id: m.id, key: m.room, values: { room: m.room, body: "b", n: m.n } }] });
      if (response.status !== 200) throw new Error(await response.text());
    }
    expect(rooms.size).toBe(4);
    const rows = async (name: string, params: Record<string, unknown> = {}) => {
      const response = await call("/sql", { name, params });
      const body = (await response.json()) as { ok: boolean; data?: { rows: Array<Record<string, unknown>> }; error?: { code: string } };
      return response.ok ? body.data!.rows : body.error!.code;
    };
    const inRoom = messages.filter((m) => m.room === "r5");
    expect(await rows("roomTotal", { room: "r5" })).toEqual([{ total: inRoom.reduce((sum, m) => sum + m.n, 0), rows: inRoom.length }]);
    const top = [...messages].filter((m) => m.n >= 10).sort((a, b) => b.n - a.n || (a.id < b.id ? -1 : 1)).slice(0, 5).map((m) => ({ id: m.id, n: m.n }));
    expect(await rows("top", { min: 10 })).toEqual(top);
    expect(((await rows("everything")) as Array<{ id: string }>).map((row) => row.id).sort()).toEqual(messages.map((m) => m.id).sort());
    expect(await rows("countAll")).toBe("sql_across_shards");
    expect(await rows("roomTotal", {})).toBe("invalid_query_params");
    expect(await rows("nope")).toBe("unknown_query");
  });

  test("the schema refuses a key that is not a required string or number param, and an order by a column not returned", () => {
    const q = (shards: unknown) => () => schema(models, { queries: { x: sqlQuery({ params: { room: t.string(), flag: t.boolean() }, returns: { id: t.string() }, sql: `SELECT id FROM message WHERE room = :room AND :flag`, shards: shards as never }) } });
    expect(q({ key: "nope" })).toThrow(/not one of the query's params/);
    expect(q({ key: "flag" })).toThrow(/required string or number/);
    expect(q({ merge: { orderBy: { n: "desc" } } })).toThrow(/not a column the query returns/);
    expect(q({ merge: { limit: 0 } })).toThrow(/at least 1/);
    expect(q({ key: "room" })).not.toThrow();
  });
});

