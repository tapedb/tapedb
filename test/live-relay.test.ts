/**
 * Relays for live queries (ADR 0002, phase 4): past `live.relayAt` sockets a
 * shard sends new ones to a relay, which shares one subscription at the
 * shard among the viewers of the same query and role. On a real shard room
 * and real relay rooms, linked by in-memory sockets.
 */

import { Database } from "bun:sqlite";
import { afterEach, describe, expect, mock, test } from "bun:test";

import { WORKSPACE_ROLE_LEVELS, type RoleClaim } from "../src/claims";
import { signRoleClaim } from "../src/mint";
import { check, filter, model, role, schema, t } from "../src/schema";
import { encodeTrustedRoleClaim } from "../src/verify";
import { parseRelayName, relayName, type UpstreamSocket } from "../src/engine/live-relay";
import { socketProtocols } from "../src/socket-protocol";
import { useStoredDirectorySource } from "../src/shards/router";
import { FakeR2Bucket } from "./fixtures/test-support";
import { FakeRoomContext } from "./fixtures/room-harness";

class MockDurableObject {
  constructor(protected ctx: unknown, protected env: unknown) {}
}
mock.module("cloudflare:workers", () => ({ DurableObject: MockDurableObject }));

/** One end of an in-memory socket: what is sent is recorded, and passed to whoever listens. */
class Sock {
  readonly sent: string[] = [];
  attachment: unknown = null;
  closed: { code: number; reason: string } | null = null;
  readyState = 1;
  private readonly listeners: { message: Array<(event: { data: unknown }) => void>; close: Array<(event: { code: number; reason: string }) => void> } = { message: [], close: [] };
  send(data: string) {
    if (this.closed) throw new Error("closed");
    this.sent.push(data);
    for (const listener of this.listeners.message) listener({ data });
  }
  close(code = 1000, reason = "") {
    if (this.closed) return;
    this.closed = { code, reason };
    this.readyState = 3;
    for (const listener of this.listeners.close) listener({ code, reason });
  }
  serializeAttachment(value: unknown) { this.attachment = JSON.parse(JSON.stringify(value)); }
  deserializeAttachment() { return this.attachment === null ? null : JSON.parse(JSON.stringify(this.attachment)); }
  accept() {}
  addEventListener(type: "message" | "close", listener: never) {
    (this.listeners[type] as unknown[]).push(listener);
    if (type === "message") for (const data of this.sent) (listener as (event: { data: unknown }) => void)({ data });
  }
  messages() { return this.sent.map((text) => JSON.parse(text) as Record<string, any>); }
}
(globalThis as { WebSocketPair?: unknown }).WebSocketPair = class { 0 = new Sock(); 1 = new Sock(); };

const { defineTapeDB } = await import("../src/worker/index");

const SECRET = "relay-test-secret-long-enough-32-chars";
const WS = "0190a5b2-7c3d-4e8f-9a0b-1c2d3e4f5f66";
const models = () => ({
  seat: model({ section: t.string(), held: t.boolean().default(false) }).access({ read: role("guest"), create: role("member"), update: role("member"), delete: role("member") }),
  note: model({ owner: t.string(), text: t.string() }).access({ read: filter(({ auth }) => ({ owner: auth.sub })), create: role("member"), update: check(() => true), delete: role("member") }),
});
const tick = (ms = 0) => new Promise((resolve) => setTimeout(resolve, ms));

function harness(live: { relayAt: number | false; relays?: number } = { relayAt: 2, relays: 2 }) {
  useStoredDirectorySource();
  const app = defineTapeDB({ schema: schema(models()), live });
  const rooms = new Map<string, { context: FakeRoomContext; room: InstanceType<typeof app.WorkspaceRoom> }>();
  /** How many sockets each relay opened to the shard. */
  const upstreams: Array<{ relay: string; private: boolean }> = [];
  const open = (name: string) => {
    let entry = rooms.get(name);
    if (!entry) {
      const context = new FakeRoomContext(new Database(":memory:"), name);
      const room = new app.WorkspaceRoom(context as never, env as never, { relayConnector: connector(name) } as never);
      entry = { context, room };
      rooms.set(name, entry);
    }
    return entry;
  };
  // A relay's socket to the shard: the shard's real upgrade, then frames both ways.
  const connector = (relay: string) => async (shard: string, headers: Headers): Promise<UpstreamSocket> => {
    const target = open(shard);
    await target.context.ready;
    const before = target.context.sockets.length;
    const response = await target.room.fetch(new Request("https://room.internal/websocket", { headers }));
    if (response.status !== 101) throw new Error(`upgrade answered ${response.status}`);
    const server = target.context.sockets[before] as Sock;
    upstreams.push({ relay, private: headers.has("x-tapedb-relay-client") });
    const listeners: Record<string, Array<(event: any) => void>> = { message: [], close: [] };
    // What the shard sends on its end reaches the relay.
    server.addEventListener("message", ((event: { data: unknown }) => { for (const listener of listeners.message!) listener(event); }) as never);
    server.addEventListener("close", ((event: { code: number; reason: string }) => { for (const listener of listeners.close!) listener(event); }) as never);
    const pending: string[] = [...server.sent];
    return {
      send: (data: string) => { void target.room.webSocketMessage(server as never, data); },
      close: (code?: number, reason?: string) => { target.room.webSocketClose(server as never, code ?? 1000, reason ?? ""); },
      addEventListener: ((type: "message" | "close", listener: (event: any) => void) => {
        listeners[type]!.push(listener);
        if (type === "message") for (const data of pending.splice(0)) listener({ data });
      }) as UpstreamSocket["addEventListener"],
    };
  };
  const env = {
    DATA: new FakeR2Bucket(), FILES: new FakeR2Bucket(), TAPEDB_CLAIM_SECRET: SECRET, ENVIRONMENT: "development",
    WORKSPACE: { idFromName: (name: string) => name, get: (name: string) => new Proxy({}, { get: (_t, method: string) => async (...args: unknown[]) => {
      const entry = open(name);
      await entry.context.ready;
      if (method === "fetch") { const [input, init] = args as [Request | string, RequestInit | undefined]; return entry.room.fetch(typeof input === "string" ? new Request(input, init) : input); }
      return (entry.room as unknown as Record<string, (...a: unknown[]) => unknown>)[method]!(...args);
    } }) },
  } as never;

  /** A viewer connected through the Worker: which object took it, and its socket there. */
  const connect = async (sub = "viewer", level: number = WORKSPACE_ROLE_LEVELS.GUEST) => {
    const { token } = await signRoleClaim(SECRET, { sub, workspaceId: WS, role: level });
    const counts = new Map([...rooms].map(([name, entry]) => [name, entry.context.sockets.length]));
    const response = await app.worker.fetch(new Request(`https://tapedb.test/engine/workspaces/${WS}/websocket`, { headers: { upgrade: "websocket", "sec-websocket-protocol": socketProtocols(token).join(", ") } }), env, {} as ExecutionContext);
    expect(response.status).toBe(101);
    for (const [name, entry] of rooms) {
      const before = counts.get(name) ?? 0;
      if (entry.context.sockets.length > before) {
        const ws = entry.context.sockets[before] as Sock;
        return { at: name, ws, send: (message: unknown) => entry.room.webSocketMessage(ws as never, JSON.stringify(message)), close: () => entry.room.webSocketClose(ws as never, 1000, "") };
      }
    }
    throw new Error("no room took the socket");
  };
  const transact = async (ops: unknown[], sub = "writer") => {
    const room = open(WS);
    await room.context.ready;
    const claim: RoleClaim = { sub, workspaceId: WS, role: WORKSPACE_ROLE_LEVELS.MEMBER, iat: 0, exp: Math.floor(Date.now() / 1000) + 600 };
    const response = await room.room.fetch(new Request("https://room.internal/transact", { method: "POST", headers: { "x-tapedb-claims": encodeTrustedRoleClaim(claim), "content-type": "application/json" }, body: JSON.stringify({ txId: crypto.randomUUID(), ops }) }));
    expect(response.status, await response.clone().text()).toBe(200);
    await tick(80);
  };
  const subscriptionsAtShard = () => (rooms.get(WS)!.context.sockets as Sock[]).filter((ws) => !ws.closed).reduce((n, ws) => n + (((ws.deserializeAttachment() as { subscriptions?: unknown[] } | null)?.subscriptions ?? []).length), 0);
  /** The same object's storage and sockets, in a new instance: an eviction. */
  const reopen = (name: string) => {
    const entry = rooms.get(name)!;
    const room = new app.WorkspaceRoom(entry.context as never, env as never, { relayConnector: connector(name) } as never);
    rooms.set(name, { context: entry.context, room });
    return rooms.get(name)!;
  };
  return { app, rooms, open, reopen, connect, transact, upstreams, subscriptionsAtShard };
}

afterEach(() => useStoredDirectorySource());

describe("relay names", () => {
  test("name a shard and a number, and nothing else parses as one", () => {
    expect(parseRelayName(relayName(`${WS}.s3`, 7))).toEqual({ shard: `${WS}.s3`, index: 7 });
    expect(parseRelayName(WS)).toBeNull();
    expect(parseRelayName(`${WS}#relayx`)).toBeNull();
    expect(parseRelayName(`not-a-shard#relay1`)).toBeNull();
  });

  test("relayAt and relays are checked when the deployment is defined", () => {
    expect(() => defineTapeDB({ schema: schema(models()), live: { relayAt: -1 } })).toThrow("relayAt");
    expect(() => defineTapeDB({ schema: schema(models()), live: { relays: 0 } })).toThrow("relays");
  });
});

describe("a shard past relayAt", () => {
  test("sends new sockets to relays, which share one subscription per query among many viewers", async () => {
    const h = harness({ relayAt: 2, relays: 2 });
    await h.transact([{ op: "insert", namespace: "seat", id: "a1", values: { section: "A", held: false } }]);
    // The first two are the shard's own.
    const direct = [await h.connect(), await h.connect()];
    expect(direct.every((viewer) => viewer.at === WS)).toBe(true);
    const viewers = [];
    for (let n = 0; n < 30; n += 1) viewers.push(await h.connect(`viewer-${n}`));
    expect(viewers.every((viewer) => parseRelayName(viewer.at)?.shard === WS)).toBe(true);
    expect(new Set(viewers.map((viewer) => viewer.at)).size).toBe(2);
    for (const viewer of viewers) expect(viewer.ws.messages()[0]).toMatchObject({ type: "session:ready", workspaceId: WS });

    const query = { seat: { $: { where: { section: "A" }, order: { id: "asc" } } } };
    for (const [n, viewer] of viewers.entries()) await viewer.send({ type: "query:subscribe", id: `q${n % 3}`, query });
    await tick(20);
    for (const viewer of viewers) {
      const data = viewer.ws.messages().find((message) => message.type === "query:data")!;
      expect(data.data.seat.map((row: { id: string }) => row.id)).toEqual(["a1"]);
      expect(data.seq).toBe(1);
    }
    // Thirty viewers, two relays: two subscriptions at the shard.
    expect(h.subscriptionsAtShard()).toBe(2);
    expect(h.upstreams.filter((upstream) => !upstream.private)).toHaveLength(2);

    await h.transact([{ op: "insert", namespace: "seat", id: "a2", values: { section: "A", held: false } }, { op: "patch", namespace: "seat", id: "a1", values: { held: true } }]);
    for (const [n, viewer] of viewers.entries()) {
      const diffs = viewer.ws.messages().filter((message) => message.type === "query:diff");
      expect(diffs.length).toBeGreaterThan(0);
      expect(diffs.every((diff) => diff.id === `q${n % 3}` && diff.seq === 2)).toBe(true);
      expect(diffs.flatMap((diff) => diff.added.map((row: { id: string }) => row.id))).toEqual(["a2"]);
      expect(diffs.flatMap((diff) => diff.updated.map((row: { id: string; held: boolean }) => [row.id, row.held]))).toEqual([["a1", true]]);
    }

    // A late viewer gets the current answer from the relay, without asking the shard.
    const late = await h.connect("late");
    await late.send({ type: "query:subscribe", id: "mine", query });
    expect(late.ws.messages().find((message) => message.type === "query:data")).toMatchObject({ id: "mine", seq: 1, data: { seat: [{ id: "a1", held: true }, { id: "a2" }] } });
    expect(h.subscriptionsAtShard()).toBe(2);

    // When every viewer of a relay has gone, its subscription at the shard goes too.
    for (const viewer of [...viewers, late]) viewer.close();
    await tick(10);
    expect(h.subscriptionsAtShard()).toBe(0);
  });

  test("viewers whose read rule depends on who they are do not share an answer", async () => {
    const h = harness({ relayAt: 0, relays: 1 });
    await h.transact([{ op: "insert", namespace: "note", id: "n-ann", values: { owner: "ann", text: "for ann" } }, { op: "insert", namespace: "note", id: "n-bob", values: { owner: "bob", text: "for bob" } }]);
    const ann = await h.connect("ann", WORKSPACE_ROLE_LEVELS.MEMBER);
    const bob = await h.connect("bob", WORKSPACE_ROLE_LEVELS.MEMBER);
    expect(parseRelayName(ann.at)).not.toBeNull();
    expect(bob.at).toBe(ann.at);
    const query = { note: {} };
    await ann.send({ type: "query:subscribe", id: "q", query });
    await bob.send({ type: "query:subscribe", id: "q", query });
    await tick(20);
    expect(ann.ws.messages().find((message) => message.type === "query:data")!.data.note.map((row: { id: string }) => row.id)).toEqual(["n-ann"]);
    expect(bob.ws.messages().find((message) => message.type === "query:data")!.data.note.map((row: { id: string }) => row.id)).toEqual(["n-bob"]);
    expect(h.subscriptionsAtShard()).toBe(2);
  });

  test("presence and topics go over the viewer's own socket, as the viewer", async () => {
    const h = harness({ relayAt: 0, relays: 1 });
    const viewer = await h.connect("pat", WORKSPACE_ROLE_LEVELS.MEMBER);
    const clientId = viewer.ws.messages()[0]!.clientId as string;
    await viewer.send({ type: "topic:join", topic: "chat" });
    await tick(10);
    expect(viewer.ws.messages().some((message) => message.type === "topic:joined" && message.topic === "chat")).toBe(true);
    expect(h.upstreams.filter((upstream) => upstream.private)).toHaveLength(1);
    // The shard knows that socket by the id the viewer was given.
    const own = (h.rooms.get(WS)!.context.sockets as Sock[]).find((ws) => (ws.deserializeAttachment() as { clientId?: string } | null)?.clientId === clientId);
    expect(own).toBeDefined();
    expect((own!.deserializeAttachment() as { sub: string }).sub).toBe("pat");
    viewer.close();
    await tick(10);
    expect(own!.closed).not.toBeNull();
  });

  test("a viewer whose claim has expired is closed by the relay", async () => {
    const h = harness({ relayAt: 0, relays: 1 });
    await h.transact([{ op: "insert", namespace: "seat", id: "b1", values: { section: "B", held: false } }]);
    const fresh = await h.connect("fresh");
    const stale = await h.connect("stale");
    const query = { seat: {} };
    await fresh.send({ type: "query:subscribe", id: "q", query });
    await stale.send({ type: "query:subscribe", id: "q", query });
    stale.ws.attachment = { ...(stale.ws.attachment as object), exp: Math.floor(Date.now() / 1000) - 1 };
    await h.transact([{ op: "insert", namespace: "seat", id: "b2", values: { section: "B", held: false } }]);
    expect(stale.ws.closed?.code).toBe(1008);
    expect(stale.ws.messages().some((message) => message.type === "session:error" && message.code === "claim_expired")).toBe(true);
    expect(fresh.ws.messages().filter((message) => message.type === "query:diff")).toHaveLength(1);
  });

  test("when the shard closes the shared socket (a split), every viewer on it is told to reconnect with the same code", async () => {
    const h = harness({ relayAt: 0, relays: 1 });
    const viewers = [];
    for (let n = 0; n < 5; n += 1) viewers.push(await h.connect(`v${n}`));
    for (const viewer of viewers) await viewer.send({ type: "query:subscribe", id: "q", query: { seat: {} } });
    await tick(10);
    for (const ws of h.rooms.get(WS)!.context.sockets as Sock[]) ws.close(4421, "This shard split; reconnect.");
    expect(viewers.every((viewer) => viewer.ws.closed?.code === 4421)).toBe(true);
  });

  test("a relay woken from hibernation joins its viewers' subscriptions again", async () => {
    const h = harness({ relayAt: 0, relays: 1 });
    await h.transact([{ op: "insert", namespace: "seat", id: "c1", values: { section: "C", held: false } }]);
    const viewer = await h.connect("sleepy");
    await viewer.send({ type: "query:subscribe", id: "q", query: { seat: {} } });
    await tick(10);
    // The relay object is evicted; its sockets and their attachments stay.
    for (const ws of h.rooms.get(WS)!.context.sockets as Sock[]) if (!ws.closed && (ws.deserializeAttachment() as { sub?: string }).sub === "__tapedb_relay") ws.closed = { code: 1006, reason: "" };
    const woken = h.reopen(viewer.at);
    await woken.context.ready;
    await woken.room.webSocketMessage(viewer.ws as never, JSON.stringify({ type: "ping" }));
    await tick(10);
    await h.transact([{ op: "insert", namespace: "seat", id: "c2", values: { section: "C", held: false } }]);
    const last = viewer.ws.messages().filter((message) => message.type === "query:data" || message.type === "query:diff").at(-1)!;
    const rows = last.type === "query:data" ? last.data.seat : last.added;
    expect(rows.map((row: { id: string }) => row.id)).toContain("c2");
  });

  test("relayAt: false keeps every socket on the shard", async () => {
    const h = harness({ relayAt: false });
    const viewers = [];
    for (let n = 0; n < 5; n += 1) viewers.push(await h.connect(`v${n}`));
    expect(viewers.every((viewer) => viewer.at === WS)).toBe(true);
  });
});
