/**
 * Live queries across shards (ADR 0002, phase 1, step 3b-2): the client opens
 * a read-only socket per shard a query touches and merges their answers.
 */

import { describe, expect, test } from "bun:test";

import { MemoryOutbox } from "../src/client/outbox";
import { createClient } from "../src/model/client";
import { model, schema, t } from "../src/schema";
import { HASH_SPACE, shardForKey, type ShardDirectory } from "../src/shards/directory";

const WS = "6f1c2f3e-6b1a-4c9a-9a6f-2f3e6b1a4c9a";
const tick = (ms = 0) => new Promise((resolve) => setTimeout(resolve, ms));
const app = schema({
  venue: model({ name: t.string(), events: t.hasMany("event") }),
  event: model({ name: t.string(), venue: t.belongsTo("venue") }),
  section: model({ name: t.string(), seats: t.hasMany("seat") }),
  seat: model({ number: t.number(), section: t.belongsTo("section") }).partitionBy("section"),
});
const four: ShardDirectory = { workspaceId: WS, epoch: 1, ranges: [0, 1, 2, 3].map((i) => ({ from: (HASH_SPACE / 4) * i, shard: i === 0 ? WS : `${WS}:${i}` })) };

class FakeSocket {
  sent: Array<Record<string, unknown>> = [];
  onopen: ((event: unknown) => void) | null = null;
  onmessage: ((event: { data: unknown }) => void) | null = null;
  onerror: ((event: unknown) => void) | null = null;
  onclose: ((event: unknown) => void) | null = null;
  constructor(readonly url: string) {}
  send(data: string) { this.sent.push(JSON.parse(data)); }
  close() {}
  push(message: unknown) { this.onmessage?.({ data: JSON.stringify(message) }); }
}

function harness(directory: ShardDirectory) {
  const sockets: FakeSocket[] = [];
  let claims = 0;
  let directoryReads = 0;
  const db = createClient(
    { schema: app, url: "http://engine.test", workspace: WS, getToken: async () => (claims++, `h.${btoa(JSON.stringify({ exp: Math.floor(Date.now() / 1000) + 600 }))}.s`) },
    {
      outbox: new MemoryOutbox(),
      createWebSocket: (url) => {
        const socket = new FakeSocket(url);
        sockets.push(socket);
        setTimeout(() => socket.onopen?.({}), 0);
        return socket;
      },
      fetch: async (url) => {
        if (String(url).endsWith("/shards")) {
          directoryReads++;
          return new Response(JSON.stringify({ ok: true, workspaceId: WS, epoch: directory.epoch, ranges: directory.ranges }));
        }
        return new Response(JSON.stringify({ ok: true, data: {}, pageInfo: {} }));
      },
    }
  );
  const shardOf = (socket: FakeSocket) => new URL(socket.url).searchParams.get("shard");
  return { db, sockets, shardOf, claims: () => claims, directoryReads: () => directoryReads };
}

/** Readies every shard socket, as a real shard does when it accepts one. */
async function ready(h: ReturnType<typeof harness>) {
  for (const socket of h.sockets.filter((s) => h.shardOf(s) !== null)) socket.push({ type: "session:ready", workspaceId: WS, connections: 1, shards: { count: 4, epoch: 1 } });
  await tick(10);
}

/** Answers every subscription a socket sent with `rows`. */
function answer(socket: FakeSocket, rows: Array<Record<string, unknown>>) {
  for (const message of socket.sent.filter((m) => m.type === "query:subscribe")) {
    socket.push({ type: "query:data", id: message.id, seq: 1, data: { seat: rows }, pageInfo: { seat: { limit: 3, returned: rows.length, hasMore: false } } });
  }
}

describe("live queries across shards", () => {
  test("with one shard nothing changes: one socket, no directory read", async () => {
    const h = harness(four);
    const stop = h.db.seat.findMany({ orderBy: { number: "desc" }, take: 3 }).subscribe(() => {});
    await tick(10);
    h.sockets[0]!.push({ type: "session:ready", workspaceId: WS, connections: 1, shards: { count: 1, epoch: 0 } });
    await tick(10);
    expect(h.sockets).toHaveLength(1);
    expect(h.directoryReads()).toBe(0);
    stop();
    h.db.$close();
  });

  test("with four shards a live query subscribes on each shard and merges in order", async () => {
    const h = harness(four);
    const states: Array<{ data?: Array<{ number: number }> }> = [];
    const stop = h.db.seat.findMany({ orderBy: { number: "desc" }, take: 3 }).subscribe((state) => states.push(state as never));
    await tick(10);
    h.sockets[0]!.push({ type: "session:ready", workspaceId: WS, connections: 1, shards: { count: 4, epoch: 1 } });
    await tick(30);
    const shardSockets = h.sockets.filter((s) => h.shardOf(s) !== null);
    expect(new Set(shardSockets.map(h.shardOf))).toEqual(new Set(four.ranges.map((r) => r.shard)));
    await ready(h);
    for (const socket of shardSockets) {
      const n = four.ranges.findIndex((r) => r.shard === h.shardOf(socket));
      answer(socket, [{ id: `a${n}`, number: n * 10 + 1, sectionId: "s", createdAt: 0, updatedAt: 0 }, { id: `b${n}`, number: n * 10, sectionId: "s", createdAt: 0, updatedAt: 0 }]);
    }
    await tick(10);
    expect(states.at(-1)!.data!.map((r) => r.number)).toEqual([31, 30, 21]);
    stop();
    h.db.$close();
  });

  test("loadMore across shards widens every shard a page and shows the next rows of the workspace", async () => {
    const h = harness(four);
    const states: Array<{ data?: unknown }> = [];
    const query = h.db.seat.findPage({ orderBy: { number: "desc" }, take: 2 });
    const stop = query.subscribe((state) => states.push(state as never));
    await tick(10);
    h.sockets[0]!.push({ type: "session:ready", workspaceId: WS, connections: 1, shards: { count: 4, epoch: 1 } });
    await tick(30);
    await ready(h);
    const shardSockets = h.sockets.filter((s) => h.shardOf(s) !== null);
    const index = (socket: FakeSocket) => four.ranges.findIndex((r) => r.shard === h.shardOf(socket));
    const row = (n: number, number: number) => ({ id: `s${n}-${number}`, number, sectionId: "s", createdAt: 0, updatedAt: 0 });
    // Shard n holds 100+n, 90+n, 80+n, 70+n: its first page is the top two.
    for (const socket of shardSockets) {
      const n = index(socket);
      for (const message of socket.sent.filter((m) => m.type === "query:subscribe")) {
        socket.push({ type: "query:data", id: message.id, seq: 1, data: { seat: [row(n, 100 + n), row(n, 90 + n)] }, pageInfo: { seat: { limit: 2, returned: 2, hasMore: true, nextCursor: `after-${n}` } } });
      }
    }
    await tick(10);
    const numbers = () => (JSON.stringify(states.at(-1)!.data).match(/"number":(\d+)/g) ?? []).map((text) => Number(text.slice(9)));
    expect(numbers()).toEqual([103, 102]);

    const more = query.loadMore();
    await tick(20);
    for (const socket of shardSockets) {
      const n = index(socket);
      const next = socket.sent.filter((m) => m.type === "query:subscribe" && JSON.stringify(m).includes(`after-${n}`));
      expect(next).toHaveLength(1);
      socket.push({ type: "query:data", id: next[0]!.id, seq: 1, data: { seat: [row(n, 80 + n), row(n, 70 + n)] }, pageInfo: { seat: { limit: 2, returned: 2, hasMore: false } } });
    }
    expect(await more).toBe(true);
    await tick(10);
    // The first four of the workspace, not two from each of two shards' second pages.
    expect(numbers()).toEqual([103, 102, 101, 100]);
    stop();
    h.db.$close();
  });

  test("every shard socket uses the parent's claim: one claim, not one per shard", async () => {
    const h = harness(four);
    const stop = h.db.seat.findMany({}).subscribe(() => {});
    await tick(10);
    h.sockets[0]!.push({ type: "session:ready", workspaceId: WS, connections: 1, shards: { count: 4, epoch: 1 } });
    await tick(40);
    expect(h.sockets.filter((s) => h.shardOf(s) !== null).length).toBe(4);
    expect(h.claims()).toBe(1);
    stop();
    h.db.$close();
  });

  test("a query pinned to one key reads that key's shard alone", async () => {
    const h = harness(four);
    const key = "s-17";
    const stop = h.db.seat.findMany({ where: { sectionId: key } }).subscribe(() => {});
    await tick(10);
    h.sockets[0]!.push({ type: "session:ready", workspaceId: WS, connections: 1, shards: { count: 4, epoch: 1 } });
    await tick(30);
    const owner = shardForKey(four, key);
    const opened = h.sockets.filter((s) => h.shardOf(s) !== null).map(h.shardOf);
    expect(opened).toEqual(owner === WS ? [] : [owner]);
    stop();
    h.db.$close();
  });

  test("an include across shards shows the refusal, not one shard's rows", async () => {
    const h = harness(four);
    const states: Array<{ error: { code: string } | null }> = [];
    const stop = h.db.venue.findMany({ include: { events: true } }).subscribe((state) => states.push(state as never));
    await tick(10);
    h.sockets[0]!.push({ type: "session:ready", workspaceId: WS, connections: 1, shards: { count: 4, epoch: 1 } });
    await tick(30);
    expect(states.at(-1)!.error?.code).toBe("include_across_shards");
    stop();
    h.db.$close();
  });

  test("a merged snapshot is the same object while no shard changed, for useSyncExternalStore", async () => {
    const h = harness(four);
    const query = () => h.db.seat.findMany({ orderBy: { number: "asc" } });
    const stop = query().subscribe(() => {});
    await tick(10);
    h.sockets[0]!.push({ type: "session:ready", workspaceId: WS, connections: 1, shards: { count: 4, epoch: 1 } });
    await tick(30);
    await ready(h);
    for (const socket of h.sockets.filter((s) => h.shardOf(s) !== null)) answer(socket, []);
    await tick(10);
    expect(query().snapshot()).toBe(query().snapshot());
    stop();
    h.db.$close();
  });
});
