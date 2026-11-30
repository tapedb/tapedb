/**
 * A socket the server has closed, and the runtime still reports as closing:
 * Node keeps one in that state for seconds after the server's close frame
 * (a split's 4421) and drops what is sent into it. The client opens a new
 * socket instead of waiting for the close event, and resubscribes there.
 */

import { describe, expect, test } from "bun:test";

import { MemoryOutbox } from "../src/client/outbox";
import { createClient } from "../src/model/client";
import { model, schema, t } from "../src/schema";

const WORKSPACE = "6f1c2f3e-6b1a-4c9a-9a6f-2f3e6b1a4c9b";
const appSchema = schema({ todo: model({ title: t.string() }) });

class FakeSocket {
  readyState = 0;
  sent: Array<Record<string, unknown>> = [];
  onopen: ((event: unknown) => void) | null = null;
  onmessage: ((event: { data: unknown }) => void) | null = null;
  onerror: ((event: unknown) => void) | null = null;
  onclose: ((event: unknown) => void) | null = null;
  send(data: string) { if (this.readyState === 1) this.sent.push(JSON.parse(data)); }
  close() { this.readyState = 3; }
  ready() {
    this.readyState = 1;
    this.onopen?.({});
    this.onmessage?.({ data: JSON.stringify({ type: "session:ready", workspaceId: WORKSPACE, connections: 1 }) });
  }
}

const tick = (ms = 0) => new Promise((resolve) => setTimeout(resolve, ms));

describe("a socket stuck closing", () => {
  test("is replaced on the next send, and the query is subscribed on the new socket", async () => {
    const sockets: FakeSocket[] = [];
    const db = createClient(
      { schema: appSchema, url: "http://engine.test", workspace: WORKSPACE, getToken: async () => "token" },
      { outbox: new MemoryOutbox(), createWebSocket: () => { const socket = new FakeSocket(); sockets.push(socket); return socket; } }
    );
    const states: Array<{ data?: unknown[] | null }> = [];
    db.todo.findMany({}).subscribe((state) => states.push(state as never));
    await tick();
    sockets[0]!.ready();
    await tick();
    expect(sockets[0]!.sent.filter((m) => m.type === "query:subscribe")).toHaveLength(1);

    // The server closed it; no close event has arrived.
    sockets[0]!.readyState = 2;
    const stop = db.todo.findMany({ where: { title: "x" } }).subscribe(() => undefined);
    await tick();
    expect(sockets).toHaveLength(2);
    sockets[1]!.ready();
    await tick();
    const subscribed = sockets[1]!.sent.filter((m) => m.type === "query:subscribe");
    expect(subscribed).toHaveLength(2);
    const second = subscribed.find((m) => JSON.stringify(m.query).includes('"x"'))!;
    sockets[1]!.onmessage?.({ data: JSON.stringify({ type: "query:data", id: second.id, seq: 1, data: { todo: [] }, pageInfo: {} }) });
    // The late close event of the old socket changes nothing.
    sockets[0]!.onclose?.({ code: 4421, reason: "This shard split; reconnect." });
    await tick(20);
    expect(sockets).toHaveLength(2);
    stop();
    db.$close();
  });
});
