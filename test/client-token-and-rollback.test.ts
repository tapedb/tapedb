/**
 * The client reuses a claim until shortly before it expires (asking for one per
 * request ran apps into the claim route's per-subject limit), renews it once on
 * a 401, and rolls back a refused write without bringing back another refused
 * write that was in flight beside it.
 */

import { describe, expect, test } from "bun:test";

import { MemoryOutbox } from "../src/client/outbox";
import { createClient } from "../src/model/client";
import { model, schema, t } from "../src/schema";

const WORKSPACE = "6f1c2f3e-6b1a-4c9a-9a6f-2f3e6b1a4c9a";
/** TOKEN_REFRESH_MARGIN_SECONDS in src/client/data-client.ts. */
const MARGIN = 30;
const appSchema = schema({ tile: model({ ownerId: t.string() }) });

const b64 = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
/** A token shaped like a claim, expiring `inSeconds` from now. */
const token = (inSeconds: number, n = 0) => `${b64({ alg: "HS256" })}.${b64({ sub: "ana", n, exp: Math.floor(Date.now() / 1000) + inSeconds })}.sig`;

class FakeSocket {
  sent: Array<Record<string, unknown>> = [];
  onopen: ((event: unknown) => void) | null = null;
  onmessage: ((event: { data: unknown }) => void) | null = null;
  onerror: ((event: unknown) => void) | null = null;
  onclose: ((event: unknown) => void) | null = null;
  send(data: string) { this.sent.push(JSON.parse(data)); }
  close() {}
  push(message: unknown) { this.onmessage?.({ data: JSON.stringify(message) }); }
  ready() {
    this.onopen?.({});
    this.push({ type: "session:ready", workspaceId: WORKSPACE, connections: 1 });
  }
}

const tick = (ms = 0) => new Promise((resolve) => setTimeout(resolve, ms));
const ok = (seq: number) => new Response(JSON.stringify({ ok: true, result: { seq } }), { status: 200, headers: { "content-type": "application/json" } });
const refused = () => new Response(JSON.stringify({ ok: false, error: { code: "permission_denied", message: "not yours" } }), { status: 403, headers: { "content-type": "application/json" } });

function harness(options: { getToken: () => Promise<string>; reply: (body: { clientTxId: string; ops: Array<{ id: string }> }, n: number) => Promise<Response> | Response }) {
  const socket = new FakeSocket();
  const bodies: Array<{ clientTxId: string; ops: Array<{ id: string }>; authorization: string }> = [];
  const db = createClient(
    { schema: appSchema, url: "http://engine.test", workspace: WORKSPACE, getToken: options.getToken },
    {
      outbox: new MemoryOutbox(),
      createWebSocket: () => socket,
      fetch: async (_url, init) => {
        const body = { ...(JSON.parse(String(init?.body)) as { clientTxId: string; ops: Array<{ id: string }> }), authorization: String((init?.headers as Record<string, string>).authorization) };
        bodies.push(body);
        return options.reply(body, bodies.length);
      },
    }
  );
  return { db, socket, bodies };
}

describe("claims are reused", () => {
  test("fifty writes ask for one claim", async () => {
    let asked = 0;
    const { db } = harness({ getToken: async () => (asked++, token(600)), reply: (_body, n) => ok(n) });
    for (let i = 0; i < 50; i++) await db.tile.create({ data: { id: `t${i}`, ownerId: "ana" } });
    expect(asked).toBe(1);
    db.$close();
  });

  test("concurrent writes share one claim request", async () => {
    let asked = 0;
    const { db } = harness({ getToken: async () => (asked++, await tick(20), token(600)), reply: (_body, n) => ok(n) });
    await Promise.all(Array.from({ length: 10 }, (_, i) => db.tile.create({ data: { id: `t${i}`, ownerId: "ana" } }).then()));
    expect(asked).toBe(1);
    db.$close();
  });

  test("a claim inside the refresh margin, or without exp, is asked for again", async () => {
    let asked = 0;
    const soon = harness({ getToken: async () => (asked++, token(MARGIN - 1)), reply: (_body, n) => ok(n) });
    await soon.db.tile.create({ data: { id: "a", ownerId: "ana" } });
    await soon.db.tile.create({ data: { id: "b", ownerId: "ana" } });
    expect(asked).toBe(2);
    soon.db.$close();

    asked = 0;
    const opaque = harness({ getToken: async () => (asked++, "not-a-jwt"), reply: (_body, n) => ok(n) });
    await opaque.db.tile.create({ data: { id: "a", ownerId: "ana" } });
    await opaque.db.tile.create({ data: { id: "b", ownerId: "ana" } });
    expect(asked).toBe(2);
    opaque.db.$close();
  });

  test("a 401 renews the claim once and sends the same transaction again", async () => {
    let asked = 0;
    const { db, bodies } = harness({
      getToken: async () => token(600, ++asked),
      reply: (_body, n) => (n === 1 ? new Response(JSON.stringify({ ok: false, error: { code: "unauthenticated", message: "expired" } }), { status: 401 }) : ok(n)),
    });
    expect(await db.tile.create({ data: { id: "a", ownerId: "ana" } })).toMatchObject({ status: "applied" });
    expect(asked).toBe(2);
    expect(bodies).toHaveLength(2);
    expect(bodies[1]?.clientTxId).toBe(bodies[0]?.clientTxId);
    expect(bodies[1]?.authorization).not.toBe(bodies[0]?.authorization);
    db.$close();
  });

  test("a second 401 is a refusal, not a loop", async () => {
    let asked = 0;
    const { db, bodies } = harness({
      getToken: async () => token(600, ++asked),
      reply: () => new Response(JSON.stringify({ ok: false, error: { code: "unauthenticated", message: "no" } }), { status: 401 }),
    });
    await expect(db.tile.create({ data: { id: "a", ownerId: "ana" } }).then()).rejects.toThrow();
    expect(bodies).toHaveLength(2);
    db.$close();
  });
});

describe("refused writes roll back", () => {
  async function live(reply: (body: { clientTxId: string; ops: Array<{ id: string }> }, n: number) => Promise<Response> | Response) {
    const h = harness({ getToken: async () => token(600), reply });
    const states: Array<{ data?: Array<{ id: string; ownerId: string }> }> = [];
    h.db.tile.findMany().subscribe((state) => states.push(state as never));
    await tick();
    h.socket.ready();
    await tick();
    const subscribes = () => h.socket.sent.filter((m) => m.type === "query:subscribe");
    const sub = subscribes()[0]!;
    h.socket.push({ type: "query:data", id: sub.id, seq: 1, data: { tile: [{ id: "theirs", ownerId: "bo" }] }, pageInfo: {} });
    await tick();
    const ids = () => (states.at(-1)?.data ?? []).map((row) => `${row.id}:${row.ownerId}`).sort();
    return { ...h, ids, subscribes };
  }

  test("two refused writes in flight: neither comes back", async () => {
    // The first refusal answers before the second.
    const { db, ids, subscribes, socket } = await live(async (body) => {
      await tick(body.ops[0]?.id === "x" ? 10 : 40);
      return refused();
    });
    const x = db.tile.create({ data: { id: "x", ownerId: "ana" } }).then(() => "applied", () => "refused");
    await tick();
    const y = db.tile.update({ where: { id: "theirs" }, data: { ownerId: "ana" } }).then(() => "applied", () => "refused");
    expect(await x).toBe("refused");
    expect(await y).toBe("refused");
    // Each refusal asks the server for the rows again; the answer is what the client shows.
    expect(subscribes().length).toBeGreaterThanOrEqual(3);
    const last = subscribes().at(-1)!;
    socket.push({ type: "query:data", id: last.id, seq: 2, data: { tile: [{ id: "theirs", ownerId: "bo" }] }, pageInfo: {} });
    await tick();
    expect(ids()).toEqual(["theirs:bo"]);
    db.$close();
  });

  test("a refusal after a server push is still undone, by the refetch", async () => {
    const { db, ids, subscribes, socket } = await live(async () => {
      await tick(30);
      return refused();
    });
    const sub = subscribes()[0]!;
    const steal = db.tile.update({ where: { id: "theirs" }, data: { ownerId: "ana" } }).then(() => "applied", () => "refused");
    await tick(5);
    // Another client's write lands while ours is in flight.
    socket.push({ type: "query:diff", id: sub.id, seq: 2, namespace: "tile", added: [{ id: "other", ownerId: "cy" }], updated: [], removed: [] });
    expect(await steal).toBe("refused");
    expect(subscribes().length).toBeGreaterThanOrEqual(2);
    const last = subscribes().at(-1)!;
    socket.push({ type: "query:data", id: last.id, seq: 3, data: { tile: [{ id: "theirs", ownerId: "bo" }, { id: "other", ownerId: "cy" }] }, pageInfo: {} });
    await tick();
    expect(ids()).toEqual(["other:cy", "theirs:bo"]);
    db.$close();
  });

  test("a lone refused write rolls back at once, before the refetch", async () => {
    const { db, ids } = await live(() => refused());
    await db.tile.update({ where: { id: "theirs" }, data: { ownerId: "ana" } }).then(() => undefined, () => undefined);
    expect(ids()).toEqual(["theirs:bo"]);
    db.$close();
  });
});
