/**
 * The shard seam (ADR 0002, phase 0): directories, the router, and the `moved`
 * answer. Every workspace still has one shard, named after itself, so the
 * Durable Object each request reaches is the one it always reached.
 */

import { describe, expect, test } from "bun:test";

import { HASH_SPACE, directoryProblems, hashKey, shardForHash, shardForKey, shardsOf, singleShardDirectory, type ShardDirectory } from "../src/shards/directory";
import { MOVED_CLOSE_CODE, MOVED_STATUS, movedEpoch, movedResponse } from "../src/shards/moved";
import { ShardRouter, sendToShard, type DirectorySource } from "../src/shards/router";
import { QuerySocket, type WebSocketLike } from "../src/client/socket";
import { MemoryOutbox } from "../src/client/outbox";
import { createClient } from "../src/model/client";
import { model, schema, t } from "../src/schema";

const WS = "6f1c2f3e-6b1a-4c9a-9a6f-2f3e6b1a4c9a";
const tick = (ms = 0) => new Promise((resolve) => setTimeout(resolve, ms));

const quarters = (epoch = 1): ShardDirectory => ({
  workspaceId: WS,
  epoch,
  ranges: [0, 1, 2, 3].map((i) => ({ from: (HASH_SPACE / 4) * i, shard: `${WS}:${i}` })),
});

describe("directories", () => {
  test("a new workspace has one shard, named after itself, for every key", () => {
    const directory = singleShardDirectory(WS);
    expect(directoryProblems(directory)).toEqual([]);
    for (const key of ["", "a", "section-112", "🎟️"]) expect(shardForKey(directory, key)).toBe(WS);
    expect(shardsOf(directory)).toEqual([WS]);
  });

  test("the hash is FNV-1a over UTF-8 with Murmur3's finaliser, the same in every runtime", () => {
    expect(hashKey("")).toBe(2872998923);
    expect(hashKey("a")).toBe(444641715);
    expect(hashKey("foobar")).toBe(202221276);
  });

  test("short keys that differ in one character still spread over the ranges", () => {
    // Plain FNV-1a put r0..r9 all in the first quarter: its high bits barely
    // move for a change in the last byte, and ranges split on the high bits.
    const directory = quarters();
    for (const prefix of ["r", "room-", "s", "section-1"]) {
      const shards = new Set(Array.from({ length: 16 }, (_, i) => shardForKey(directory, `${prefix}${i}`)));
      expect(shards.size).toBe(4);
    }
  });

  test("a hash goes to the range that starts at or before it", () => {
    const directory = quarters();
    expect(shardForHash(directory, 0)).toBe(`${WS}:0`);
    expect(shardForHash(directory, HASH_SPACE / 4 - 1)).toBe(`${WS}:0`);
    expect(shardForHash(directory, HASH_SPACE / 4)).toBe(`${WS}:1`);
    expect(shardForHash(directory, HASH_SPACE - 1)).toBe(`${WS}:3`);
  });

  test("keys spread over the ranges", () => {
    const directory = quarters();
    const counts = new Map<string, number>();
    for (let i = 0; i < 4000; i++) {
      const shard = shardForKey(directory, `seat-${i}`);
      counts.set(shard, (counts.get(shard) ?? 0) + 1);
    }
    expect(counts.size).toBe(4);
    for (const count of counts.values()) expect(count).toBeGreaterThan(800);
  });

  test("a broken directory names what is wrong", () => {
    expect(directoryProblems({ workspaceId: WS, epoch: 0, ranges: [] })).toContain("no ranges");
    expect(directoryProblems({ workspaceId: WS, epoch: 0, ranges: [{ from: 5, shard: "a" }] })).toContain("the first range does not start at 0");
    expect(directoryProblems({ workspaceId: WS, epoch: 0, ranges: [{ from: 0, shard: "a" }, { from: 0, shard: "b" }] })).toContain("range 1 does not start after range 0");
  });
});

describe("the router", () => {
  function counting(directories: ShardDirectory[]): DirectorySource & { loads: number } {
    const source = { loads: 0, load: async () => directories[Math.min(source.loads++, directories.length - 1)]! };
    return source;
  }

  test("a directory is loaded once and kept", async () => {
    const source = counting([quarters()]);
    const router = new ShardRouter(source);
    await Promise.all(Array.from({ length: 20 }, () => router.shardFor(WS, "seat-1")));
    await router.shardFor(WS);
    expect(source.loads).toBe(1);
  });

  test("without a key a request goes to the control shard, the workspace's own object", async () => {
    expect(await new ShardRouter(counting([quarters()])).shardFor(WS)).toBe(WS);
  });

  test("a moved answer drops a stale directory and keeps a newer one", async () => {
    const source = counting([quarters(1), quarters(2)]);
    const router = new ShardRouter(source);
    await router.directory(WS);
    router.invalidate(WS, 0);
    expect((await router.directory(WS)).epoch).toBe(1);
    router.invalidate(WS, 2);
    expect((await router.directory(WS)).epoch).toBe(2);
    expect(source.loads).toBe(2);
  });

  test("an invalid directory is refused, not used", async () => {
    const router = new ShardRouter({ load: async () => ({ workspaceId: WS, epoch: 0, ranges: [] }) });
    await expect(router.shardFor(WS)).rejects.toThrow(/invalid: no ranges/);
  });
});

describe("sendToShard", () => {
  const moved = () => movedResponse(2);
  const ok = (shard: string) => new Response(shard);

  test("a moved answer is followed once, to the new owner", async () => {
    const source = { n: 0, load: async () => (source.n++ === 0 ? quarters(1) : { ...quarters(2), ranges: [{ from: 0, shard: "new-owner" }] }) };
    const router = new ShardRouter(source);
    const asked: string[] = [];
    const response = await sendToShard(router, WS, async (shard) => (asked.push(shard), asked.length === 1 ? moved() : ok(shard)), { key: "seat-1", replayable: true });
    expect(await response.text()).toBe("new-owner");
    expect(asked).toHaveLength(2);
  });

  test("a request with a spent body hands the moved answer back", async () => {
    const router = new ShardRouter({ load: async () => quarters() });
    let asked = 0;
    const response = await sendToShard(router, WS, async () => (asked++, moved()), { replayable: false });
    expect(response.status).toBe(MOVED_STATUS);
    expect(movedEpoch(response)).toBe(2);
    expect(asked).toBe(1);
  });

  test("any other answer passes through untouched", async () => {
    const router = new ShardRouter();
    const response = await sendToShard(router, WS, async (shard) => new Response(shard, { status: 409 }), { replayable: true });
    expect(response.status).toBe(409);
    expect(await response.text()).toBe(WS);
  });
});

describe("clients follow a move", () => {
  test("a socket closed as moved reconnects at once, not after its backoff", async () => {
    const wires: WebSocketLike[] = [];
    const socket = new QuerySocket({
      baseUrl: "wss://example.test",
      getToken: async () => "h.p.s",
      onMessage() {},
      minReconnectDelayMs: 5,
      maxReconnectDelayMs: 60_000,
      createWebSocket() {
        const ws: WebSocketLike = { send() {}, close() {}, onopen: null, onmessage: null, onerror: null, onclose: null };
        wires.push(ws);
        return ws;
      },
    });
    void socket.connect().catch(() => undefined);
    await tick(5);
    // Twelve plain drops in a row push the backoff to its cap...
    for (let i = 0; i < 12; i++) {
      wires.at(-1)!.onclose?.({ code: 1006 });
      await tick(5);
      (socket as unknown as { clearRetryTimer(): void }).clearRetryTimer();
      void socket.connect().catch(() => undefined);
      await tick(5);
    }
    const before = wires.length;
    // ...and a moved close still reconnects within milliseconds.
    wires.at(-1)!.onclose?.({ code: MOVED_CLOSE_CODE });
    await tick(40);
    expect(wires.length).toBe(before + 1);
    socket.close();
  });

  test("a write answered moved stays queued and lands on the retry", async () => {
    const appSchema = schema({ tile: model({ ownerId: t.string() }) });
    let calls = 0;
    const db = createClient(
      { schema: appSchema, url: "http://engine.test", workspace: WS, getToken: async () => "h.e30.s" },
      {
        outbox: new MemoryOutbox(),
        createWebSocket: () => ({ send() {}, close() {}, onopen: null, onmessage: null, onerror: null, onclose: null }),
        fetch: async () => (++calls === 1 ? movedResponse(3) : new Response(JSON.stringify({ ok: true, result: { seq: 1 } }), { status: 200 })),
      }
    );
    expect(await db.tile.create({ data: { id: "a", ownerId: "ana" } })).toMatchObject({ status: "queued" });
    await db.$flushOutbox?.();
    for (let i = 0; i < 40 && calls < 2; i++) await tick(100);
    expect(calls).toBeGreaterThanOrEqual(2);
    db.$close();
  });
});
