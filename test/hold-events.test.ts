/**
 * `hold.expired`: a `t.stock()` hold that ran out before it was confirmed or
 * released, as a change event. Captured in the expiry's own transaction and
 * delivered through the webhook outbox, to a URL or to an extension's change
 * handler, like any other event. On the real `WorkspaceRoom` over in-memory
 * SQLite.
 */

import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";

import { WORKSPACE_ROLE_LEVELS, type RoleClaim } from "../src/claims";
import { encodeTrustedRoleClaim } from "../src/verify";
import { model, role, schema, t } from "../src/schema";
import type { WebhookAttemptResult, WebhookEventPayload, WebhookOptions, WebhookRequest, WebhookTransport } from "../src/engine/webhooks";
import type { Env } from "../src/types";
import { FakeR2Bucket } from "./fixtures/test-support";
import { FakeRoomContext } from "./fixtures/room-harness";

class MockDurableObject<EnvShape> {
  protected ctx: DurableObjectState;
  protected env: EnvShape;
  constructor(ctx: DurableObjectState, env: EnvShape) {
    this.ctx = ctx;
    this.env = env;
  }
}
mock.module("cloudflare:workers", () => ({ DurableObject: MockDurableObject }));
const { defineTapeDB } = await import("../src/worker/index");

const ID = "0190a5b2-7c3d-4e8f-9a0b-1c2d3e4f5c77";
const anyone = { read: role("member"), create: role("member"), update: role("member"), delete: role("member") } as const;
const appSchema = schema({
  section: model({ name: t.string(), seats: t.stock() }).access(anyone),
  show: model({ name: t.string(), seats: t.stock() }).access(anyone),
});

function claim(): RoleClaim {
  const now = Math.floor(Date.now() / 1000);
  return { sub: "user-1", workspaceId: ID, role: WORKSPACE_ROLE_LEVELS.DEVELOPER, exp: now + 3600, iat: now };
}

let sent: WebhookRequest[] = [];
const transport: WebhookTransport = async (request): Promise<WebhookAttemptResult> => {
  sent.push(request);
  return { ok: true, status: 200 };
};
beforeEach(() => {
  sent = [];
});
afterEach(() => {
  sent = [];
});

async function workspace(options: { webhooks?: readonly WebhookOptions[]; handle?: (event: WebhookEventPayload) => void; events?: WebhookOptions["events"] }) {
  const app = defineTapeDB({
    schema: appSchema,
    ...(options.webhooks ? { webhooks: options.webhooks } : {}),
    ...(options.handle ? { extensions: [{ name: "seatmap", changes: { events: options.events ?? ["hold.expired"], handle: options.handle } }] } : {}),
  });
  const db = new Database(":memory:");
  const context = new FakeRoomContext(db, ID);
  const env = { DATA: new FakeR2Bucket(), FILES: new FakeR2Bucket(), TAPEDB_KEY_SECRET: "hold-events-test-personal-key-secret-32" } as unknown as Env;
  const room = new app.WorkspaceRoom(context as never, env, { webhookTransport: transport });
  await context.ready;
  const transact = async (ops: unknown[]) => {
    const response = await room.fetch(new Request("http://test/transact", { method: "POST", headers: { "content-type": "application/json", "x-tapedb-claims": encodeTrustedRoleClaim(claim()) }, body: JSON.stringify({ txId: crypto.randomUUID(), ops }) }));
    return { status: response.status, body: (await response.json()) as { error?: { code: string } } };
  };
  const hold = (model: string, row: string, id: string, by: number, ms: number, key?: string) => ({ op: "adjust", namespace: model, id: row, field: "seats", by: -by, hold: { id, ...(key ? { key } : {}), until: Date.now() + ms } });
  const end = (model: string, row: string, id: string, action: "confirm" | "release" | "extend", until?: number) => ({ op: "adjust", namespace: model, id: row, field: "seats", by: 0, hold: { id, action, ...(until === undefined ? {} : { until }) } });
  /** Lets the holds' time run out, then runs the alarm until the outbox is empty. */
  const runOut = async (ms: number) => {
    await new Promise((resolve) => setTimeout(resolve, ms));
    for (let i = 0; i < 3; i += 1) await room.alarm();
  };
  return { db, room, transact, hold, end, runOut };
}

const bodies = () => sent.map((request) => JSON.parse(request.body) as WebhookEventPayload);

describe("hold.expired", () => {
  test("a webhook hears each hold that ran out, with the hold and the row after its units came back, and only those", async () => {
    const w = await workspace({ webhooks: [{ url: "https://hooks.test/holds", events: ["hold.expired"], secret: "s" }] });
    await w.transact([{ op: "insert", namespace: "section", id: "A", values: { name: "A", seats: 10 } }]);
    expect((await w.transact([w.hold("section", "A", "order-1", 2, 150, "A")])).status).toBe(200);
    expect((await w.transact([w.hold("section", "A", "order-2", 3, 150)])).status).toBe(200);
    expect((await w.transact([w.hold("section", "A", "paid", 1, 150)])).status).toBe(200);
    expect((await w.transact([w.hold("section", "A", "gave-up", 1, 150)])).status).toBe(200);
    expect((await w.transact([w.end("section", "A", "paid", "confirm")])).status).toBe(200);
    expect((await w.transact([w.end("section", "A", "gave-up", "release")])).status).toBe(200);
    await w.runOut(200);

    const events = bodies();
    expect(events.map((event) => [event.op, event.hold?.id]).sort()).toEqual([["hold.expired", "order-1"], ["hold.expired", "order-2"]]);
    const first = events.find((event) => event.hold?.id === "order-1")!;
    expect(first).toMatchObject({ workspaceId: ID, model: "section", op: "hold.expired", hold: { id: "order-1", field: "seats", amount: 2, key: "A" } });
    expect(events.find((event) => event.hold?.id === "order-2")!.hold).toEqual({ id: "order-2", field: "seats", amount: 3 });
    // The row as it is once both holds gave their seats back: 10 - 1 sold.
    expect(events.every((event) => event.row?.id === "A" && event.row?.seats === 9)).toBe(true);
    expect(typeof first.seq).toBe("number");
    expect(new Set(events.map((event) => event.eventId)).size).toBe(2);
  });

  test("is opt-in, and the model filter applies", async () => {
    const w = await workspace({
      webhooks: [
        { url: "https://hooks.test/rows", events: ["create", "update", "delete"], secret: "s" },
        { url: "https://hooks.test/shows", events: ["hold.expired"], models: ["show"], secret: "s" },
      ],
    });
    await w.transact([{ op: "insert", namespace: "section", id: "A", values: { name: "A", seats: 4 } }]);
    await w.transact([{ op: "insert", namespace: "show", id: "S", values: { name: "S", seats: 4 } }]);
    await w.runOut(0);
    sent = [];
    await w.transact([w.hold("section", "A", "h1", 1, 100)]);
    await w.transact([w.hold("show", "S", "h2", 1, 100)]);
    await w.runOut(150);
    const expired = sent.filter((request) => JSON.parse(request.body).op === "hold.expired");
    expect(expired.map((request) => [request.url, JSON.parse(request.body).hold.id])).toEqual([["https://hooks.test/shows", "h2"]]);
    // The row hook hears each row taken from and given back as updates, and none of the engine's own $stock rows.
    expect(sent.filter((request) => request.url === "https://hooks.test/rows").map((request) => { const body = JSON.parse(request.body); return `${body.model}:${body.op}`; }).sort()).toEqual(["section:update", "section:update", "show:update", "show:update"]);
  });

  test("a hold extended past its first end is not reported then, and is when it runs out", async () => {
    const w = await workspace({ webhooks: [{ url: "https://hooks.test/holds", events: ["hold.expired"], secret: "s" }] });
    await w.transact([{ op: "insert", namespace: "section", id: "A", values: { name: "A", seats: 5 } }]);
    await w.transact([w.hold("section", "A", "h1", 2, 150)]);
    expect((await w.transact([w.end("section", "A", "h1", "extend", Date.now() + 500)])).status).toBe(200);
    await w.runOut(200);
    expect(sent).toEqual([]);
    await w.runOut(400);
    expect(bodies().map((event) => event.hold?.id)).toEqual(["h1"]);
  });

  test("an extension's change handler gets it in the room, to free seats on a live map", async () => {
    const got: WebhookEventPayload[] = [];
    const w = await workspace({ handle: (event) => void got.push(event) });
    await w.transact([{ op: "insert", namespace: "section", id: "A", values: { name: "A", seats: 3 } }]);
    await w.transact([w.hold("section", "A", "order-9", 3, 100, "A")]);
    await w.runOut(150);
    expect(got.map((event) => [event.op, event.model, event.hold])).toEqual([["hold.expired", "section", { id: "order-9", field: "seats", amount: 3, key: "A" }]]);
    expect(sent).toEqual([]);
    expect(w.db.query(`SELECT url, op, status FROM "_webhook_outbox"`).all()).toEqual([{ url: "tapedb-extension:seatmap", op: "hold.expired", status: "delivered" }]);
  });

  test("with no endpoint, holds still run out and nothing is recorded", async () => {
    const w = await workspace({});
    await w.transact([{ op: "insert", namespace: "section", id: "A", values: { name: "A", seats: 3 } }]);
    await w.transact([w.hold("section", "A", "h1", 3, 100)]);
    await w.runOut(150);
    expect(w.db.query(`SELECT seats FROM section WHERE id = 'A'`).get()).toEqual({ seats: 3 });
    expect(w.db.query(`SELECT name FROM sqlite_master WHERE name = '_webhook_changes'`).get()).toBeNull();
  });

  test("an unknown event name is refused when the Worker is defined", () => {
    expect(() => defineTapeDB({ schema: appSchema, webhooks: [{ url: "https://hooks.test", events: ["hold.expire" as never], secret: "s" }] })).toThrow("hold.expired");
  });
});
