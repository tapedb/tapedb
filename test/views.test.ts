/**
 * Published views (ADR 0002, phase 4): `sqlQuery({ published: { every } })`
 * is readable without a claim at GET /views/<name>, run at most once per
 * interval and served from the cache in between. On real rooms behind the
 * real Worker.
 */

import { Database } from "bun:sqlite";
import { afterEach, describe, expect, mock, test } from "bun:test";

import { WORKSPACE_ROLE_LEVELS } from "../src/claims";
import { signRoleClaim } from "../src/mint";
import { model, role, schema, sqlQuery, t } from "../src/schema";
import { shardName } from "../src/engine/r2-keys";
import { HASH_SPACE, type ShardDirectory } from "../src/shards/directory";
import { useStoredDirectorySource } from "../src/shards/router";
import { storeDirectory } from "../src/shards/stored";
import { memoryViewCache, viewParams } from "../src/worker/views";
import { FakeR2Bucket } from "./fixtures/test-support";
import { FakeRoomContext } from "./fixtures/room-harness";

class MockDurableObject {
  constructor(protected ctx: unknown, protected env: unknown) {}
}
mock.module("cloudflare:workers", () => ({ DurableObject: MockDurableObject }));
const { defineTapeDB, useViewCache } = await import("../src/worker/index");

const SECRET = "views-test-secret-long-enough-32-chars";
const WS = "0190a5b2-7c3d-4e8f-9a0b-1c2d3e4f5a77";
const models = () => ({
  seat: model({ section: t.string(), number: t.number(), held: t.boolean() }).access({ read: role("guest"), create: role("member"), update: role("member"), delete: role("member") }),
  secret: model({ text: t.string() }).access({ read: role("member"), create: role("member") }),
});
const queries = () => ({
  seatMap: sqlQuery({
    role: "guest",
    params: { section: t.string() },
    returns: { id: t.string(), number: t.number(), held: t.boolean() },
    sql: "SELECT id, number, held FROM seat WHERE section = :section ORDER BY number",
    published: { every: "2s" },
    shards: { merge: { orderBy: { number: "asc" } } },
  }),
  leaky: sqlQuery({ role: "guest", returns: { text: t.string() }, sql: "SELECT text FROM secret", published: { every: 1 } }),
  privateCount: sqlQuery({ returns: { n: t.number() }, sql: "SELECT count(*) AS n FROM seat" }),
});

async function harness(directory?: ShardDirectory) {
  useStoredDirectorySource();
  let now = 1_000_000;
  useViewCache(memoryViewCache(() => now));
  const app = defineTapeDB({ schema: schema(models(), { queries: queries() }) });
  const data = new FakeR2Bucket();
  if (directory) await storeDirectory(data as never, directory, null);
  const rooms = new Map<string, { context: FakeRoomContext; room: InstanceType<typeof app.WorkspaceRoom> }>();
  const runs = { sql: 0 };
  const open = (name: string) => {
    let entry = rooms.get(name);
    if (!entry) {
      const context = new FakeRoomContext(new Database(":memory:"), name);
      entry = { context, room: new app.WorkspaceRoom(context as never, env as never) };
      rooms.set(name, entry);
    }
    return entry;
  };
  const env = {
    DATA: data, FILES: new FakeR2Bucket(), TAPEDB_CLAIM_SECRET: SECRET, ENVIRONMENT: "development",
    WORKSPACE: { idFromName: (name: string) => name, get: (name: string) => new Proxy({}, { get: (_t, method: string) => async (...args: unknown[]) => {
      const entry = open(name);
      await entry.context.ready;
      if (method === "fetch") {
        const [input, init] = args as [Request | string, RequestInit | undefined];
        const request = typeof input === "string" ? new Request(input, init) : input;
        if (new URL(request.url).pathname === "/sql") runs.sql += 1;
        return entry.room.fetch(request);
      }
      return (entry.room as unknown as Record<string, (...a: unknown[]) => unknown>)[method]!(...args);
    } }) },
  } as never;
  const transact = async (ops: unknown[]) => {
    const { token } = await signRoleClaim(SECRET, { sub: "u", workspaceId: WS, role: WORKSPACE_ROLE_LEVELS.MEMBER });
    const response = await app.worker.fetch(new Request(`https://tapedb.test/engine/workspaces/${WS}/transact`, { method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: JSON.stringify({ txId: crypto.randomUUID(), ops }) }), env, {} as ExecutionContext);
    expect(response.status).toBe(200);
  };
  /** The durability pass, which writes the manifest a view needs. */
  const flush = async () => { for (const entry of rooms.values()) await entry.room.alarm(); };
  const view = (path: string, headers: Record<string, string> = {}) => app.worker.fetch(new Request(`https://tapedb.test/engine/workspaces/${WS}/views/${path}`, { headers }), env, {} as ExecutionContext);
  return { transact, flush, view, rooms, runs, advance: (ms: number) => { now += ms; } };
}

const seat = (id: string, section: string, number: number, held = false) => ({ op: "insert", namespace: "seat", id, values: { section, number, held } });

afterEach(() => { useStoredDirectorySource(); useViewCache(null); });

describe("published in the schema", () => {
  test("needs role guest and an interval from 1 second to 1 hour", () => {
    expect(() => schema(models(), { queries: { q: sqlQuery({ returns: { n: t.number() }, sql: "SELECT 1 AS n", published: { every: "1s" } }) } })).toThrow('role: "guest"');
    expect(() => sqlQuery({ role: "guest", returns: { n: t.number() }, sql: "SELECT 1 AS n", published: { every: "500ms" } })).toThrow("1 second");
    expect(() => sqlQuery({ role: "guest", returns: { n: t.number() }, sql: "SELECT 1 AS n", published: { every: "2h" } })).toThrow("1 hour");
    expect(() => sqlQuery({ role: "guest", returns: { n: t.number() }, sql: "SELECT 1 AS n", published: { every: "soon" } })).toThrow("every");
    expect(sqlQuery({ role: "guest", returns: { n: t.number() }, sql: "SELECT 1 AS n", published: { every: "5m" } }).publishedEveryMs).toBe(300_000);
  });

  test("parameters come from the URL, typed as declared", () => {
    const params = { section: { kind: "string" as const, optional: false }, n: { kind: "number" as const, optional: true }, on: { kind: "boolean" as const, optional: true } };
    expect(viewParams({ params }, new URLSearchParams("section=A&n=3&on=true"))).toEqual({ params: { section: "A", n: 3, on: true } });
    expect(viewParams({ params }, new URLSearchParams("n=3"))).toEqual({ error: "The view needs ?section=." });
    expect(viewParams({ params }, new URLSearchParams("section=A&n=x"))).toEqual({ error: "?n is a number." });
    expect(viewParams({ params }, new URLSearchParams("section=A&other=1"))).toEqual({ error: '"other" is not a parameter of this view.' });
  });
});

describe("a published view", () => {
  test("is read without a claim, from one run per interval however many viewers ask", async () => {
    const h = await harness();
    await h.transact([seat("a2", "A", 2), seat("a1", "A", 1), seat("b1", "B", 1)]);
    await h.flush();
    const crowd = await Promise.all(Array.from({ length: 200 }, () => h.view("seatMap?section=A")));
    expect(crowd.every((response) => response.status === 200)).toBe(true);
    expect(h.runs.sql).toBe(1);
    const body = (await crowd[0]!.json()) as { data: { rows: Array<{ id: string }> }; view: { every: number } };
    expect(body.data.rows.map((row) => row.id)).toEqual(["a1", "a2"]);
    expect(body.view.every).toBe(2_000);
    expect(crowd[0]!.headers.get("cache-control")).toBe("public, max-age=2");
    expect(crowd[0]!.headers.get("access-control-allow-origin")).toBe("*");

    // Within the interval a change is not seen yet; after it, it is, from one more run.
    await h.transact([{ op: "patch", namespace: "seat", id: "a1", values: { held: true } }]);
    expect(((await (await h.view("seatMap?section=A")).json()) as { data: { rows: Array<{ held: boolean }> } }).data.rows[0]!.held).toBe(false);
    h.advance(2_001);
    const fresh = await h.view("seatMap?section=A");
    expect(fresh.headers.get("x-tapedb-view")).toBe("miss");
    expect(((await fresh.json()) as { data: { rows: Array<{ held: boolean }> } }).data.rows[0]!.held).toBe(true);
    expect(h.runs.sql).toBe(2);

    // Other parameters are another view.
    expect(((await (await h.view("seatMap?section=B")).json()) as { data: { rows: unknown[] } }).data.rows).toHaveLength(1);
    expect(h.runs.sql).toBe(3);
  });

  test("answers 304 to a viewer that already has it", async () => {
    const h = await harness();
    await h.transact([seat("a1", "A", 1)]);
    await h.flush();
    const first = await h.view("seatMap?section=A");
    const etag = first.headers.get("etag")!;
    expect(etag).toMatch(/^"[0-9a-f]{24}"$/);
    expect((await h.view("seatMap?section=A", { "if-none-match": etag })).status).toBe(304);
    // A new run with the same rows keeps the tag.
    h.advance(2_001);
    expect((await h.view("seatMap?section=A", { "if-none-match": etag })).status).toBe(304);
    await h.transact([seat("a2", "A", 2)]);
    h.advance(2_001);
    const changed = await h.view("seatMap?section=A", { "if-none-match": etag });
    expect(changed.status).toBe(200);
    expect(changed.headers.get("etag")).not.toBe(etag);
  });

  test("never creates a workspace, and serves only what a guest may read", async () => {
    const h = await harness();
    // No manifest: nothing is created.
    const missing = await h.view("seatMap?section=A");
    expect(missing.status).toBe(404);
    expect(((await missing.json()) as { error: { code: string } }).error.code).toBe("unknown_workspace");
    expect(h.rooms.size).toBe(0);

    await h.transact([{ op: "insert", namespace: "secret", id: "s1", values: { text: "members only" } }]);
    await h.flush();
    h.advance(10_000);
    const leaky = await h.view("leaky");
    expect(leaky.status).toBeGreaterThanOrEqual(400);
    expect(await leaky.text()).not.toContain("members only");
    expect((await h.view("privateCount")).status).toBe(404);
    expect((await h.view("nothing")).status).toBe(404);
    expect((await h.view("seatMap")).status).toBe(400);
    expect((await h.view("seatMap?section=A&x=1")).status).toBe(400);
  });

  test("on several shards runs as the query says, across them", async () => {
    const two: ShardDirectory = { workspaceId: WS, epoch: 1, ranges: [{ from: 0, shard: shardName(WS, 0) }, { from: HASH_SPACE / 2, shard: shardName(WS, 1) }] };
    const h = await harness(two);
    await h.transact(Array.from({ length: 12 }, (_, n) => seat(`s${n}`, "A", n)));
    await h.flush();
    const body = (await (await h.view("seatMap?section=A")).json()) as { data: { rows: Array<{ number: number }> } };
    expect(body.data.rows.map((row) => row.number)).toEqual(Array.from({ length: 12 }, (_, n) => n));
    expect(h.runs.sql).toBe(2);
  });
});
