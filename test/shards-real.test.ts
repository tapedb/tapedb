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
import { model, role, schema, t } from "../src/schema";
import { isShardName, parseShardName, shardName, workspacePrefix } from "../src/engine/r2-keys";
import { HASH_SPACE, shardForKey, type ShardDirectory } from "../src/shards/directory";
import { singleShardSource, useDirectorySource } from "../src/shards/router";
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
    return { data, rooms, call };
  }

  test("writes land on the shard that owns their key, and a merged read sees them all in order", async () => {
    useDirectorySource({ load: async () => four });
    const h = harness();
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

  test("each shard ships its log to its own folder in R2", async () => {
    useDirectorySource({ load: async () => four });
    const h = harness();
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
});
