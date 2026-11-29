/**
 * $disconnect() goes offline on purpose: the socket closes, writes stay in the
 * outbox and apply optimistically, nothing is sent. $reconnect() opens a new
 * socket, resubscribes, and sends what queued, in order.
 */

import { describe, expect, test } from "bun:test";

import { MemoryOutbox } from "../src/client/outbox";
import { createClient } from "../src/model/client";
import { model, schema, t } from "../src/schema";

const WORKSPACE = "6f1c2f3e-6b1a-4c9a-9a6f-2f3e6b1a4c9a";
const appSchema = schema({ todo: model({ title: t.string(), done: t.boolean().default(false) }) });

class FakeSocket {
  sent: Array<Record<string, unknown>> = [];
  closed = false;
  onopen: ((event: unknown) => void) | null = null;
  onmessage: ((event: { data: unknown }) => void) | null = null;
  onerror: ((event: unknown) => void) | null = null;
  onclose: ((event: unknown) => void) | null = null;
  send(data: string) { this.sent.push(JSON.parse(data)); }
  close() { this.closed = true; }
  ready() {
    this.onopen?.({});
    this.onmessage?.({ data: JSON.stringify({ type: "session:ready", workspaceId: WORKSPACE, connections: 1 }) });
  }
}

const tick = (ms = 0) => new Promise((resolve) => setTimeout(resolve, ms));

function harness() {
  const sockets: FakeSocket[] = [];
  const sent: Array<Array<Record<string, unknown>>> = [];
  const outbox = new MemoryOutbox();
  const db = createClient(
    { schema: appSchema, url: "http://engine.test", workspace: WORKSPACE, getToken: async () => "token" },
    {
      outbox,
      createWebSocket: () => {
        const socket = new FakeSocket();
        sockets.push(socket);
        return socket;
      },
      fetch: async (_url, init) => {
        sent.push((JSON.parse(String(init?.body)) as { ops: Array<Record<string, unknown>> }).ops);
        return new Response(JSON.stringify({ ok: true, result: { seq: sent.length } }), { status: 200, headers: { "content-type": "application/json" } });
      },
    }
  );
  return { db, sockets, sent, outbox };
}

describe("$disconnect and $reconnect", () => {
  test("writes made while disconnected wait in the outbox, apply locally, and go out in order on reconnect", async () => {
    const { db, sockets, sent, outbox } = harness();
    const states: Array<{ data?: Array<{ title: string }> }> = [];
    db.todo.findMany({ orderBy: { title: "asc" } }).subscribe((state) => states.push(state as never));
    await tick();
    sockets[0].ready();
    await tick();
    const sub = sockets[0].sent.find((m) => m.type === "query:subscribe")!;
    sockets[0].onmessage?.({ data: JSON.stringify({ type: "query:data", id: sub.id, seq: 1, data: { todo: [] }, pageInfo: {} }) });

    db.$disconnect();
    expect(sockets[0].closed).toBe(true);

    expect(await db.todo.create({ data: { id: "a", title: "Milk" } })).toMatchObject({ status: "queued" });
    expect(await db.todo.create({ data: { id: "b", title: "Bread" } })).toMatchObject({ status: "queued" });
    await db.$flush();
    await tick(50);

    expect(sent).toHaveLength(0);
    expect(sockets).toHaveLength(1);
    expect((await outbox.list(WORKSPACE)).map((entry) => entry.ops[0].id)).toEqual(["a", "b"]);
    expect(states.at(-1)?.data?.map((row) => row.title).sort()).toEqual(["Bread", "Milk"]);

    db.$reconnect();
    await tick();
    expect(sockets).toHaveLength(2);
    sockets[1].ready();
    for (let n = 0; n < 40 && sent.length < 2; n += 1) await tick(5);

    expect(sent.map((ops) => ops[0].id)).toEqual(["a", "b"]);
    expect(await outbox.list(WORKSPACE)).toEqual([]);
    expect(sockets[1].sent.some((m) => m.type === "query:subscribe")).toBe(true);
    db.$close();
  });

  test("a query opened while disconnected waits for the reconnect", async () => {
    const { db, sockets } = harness();
    db.$disconnect();
    db.todo.findMany().subscribe(() => {});
    await tick(20);
    expect(sockets).toHaveLength(0);
    db.$reconnect();
    await tick();
    expect(sockets).toHaveLength(1);
    sockets[0].ready();
    await tick();
    expect(sockets[0].sent.some((m) => m.type === "query:subscribe")).toBe(true);
    db.$close();
  });

  test("disconnect and reconnect are idempotent, and nothing reopens after $close", async () => {
    const { db, sockets } = harness();
    db.todo.findMany().subscribe(() => {});
    await tick();
    db.$reconnect();
    await tick();
    expect(sockets).toHaveLength(1);
    db.$disconnect();
    db.$disconnect();
    db.$reconnect();
    db.$reconnect();
    await tick();
    expect(sockets).toHaveLength(2);
    db.$close();
    db.$reconnect();
    await tick();
    expect(sockets).toHaveLength(2);
  });
});
