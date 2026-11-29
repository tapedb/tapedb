/**
 * A refused claim (401 or 403 from the claim route) is final: the client asks
 * once, reports `unauthenticated`, and stops. It used to reconnect every five
 * seconds forever, and each attempt counted against the person's claim limit,
 * so one stale tab locked them out of every app on the same sign-in.
 */

import { describe, expect, test } from "bun:test";

import { ClaimRefusedError, isClaimRefused } from "../src/client/claim-refused";
import { MemoryOutbox } from "../src/client/outbox";
import { QuerySocket, type WebSocketLike } from "../src/client/socket";
import { createClient } from "../src/model/client";
import { model, schema, t } from "../src/schema";

const WORKSPACE = "6f1c2f3e-6b1a-4c9a-9a6f-2f3e6b1a4c9a";
const tick = (ms = 0) => new Promise((resolve) => setTimeout(resolve, ms));
const wire = (): WebSocketLike => ({ send() {}, close() {}, onopen: null, onmessage: null, onerror: null, onclose: null });

function socketWith(getToken: () => Promise<string>, onClaimRefused?: (error: unknown) => void) {
  let opened = 0;
  const socket = new QuerySocket({
    baseUrl: "wss://example.test",
    getToken,
    onMessage() {},
    createWebSocket() { opened++; return wire(); },
    minReconnectDelayMs: 1,
    maxReconnectDelayMs: 1,
    ...(onClaimRefused ? { onClaimRefused } : {}),
  });
  return { socket, opened: () => opened };
}

describe("a refused claim stops the socket", () => {
  test("a 403 is asked once, not every few seconds", async () => {
    let asked = 0;
    const refusals: unknown[] = [];
    const { socket, opened } = socketWith(async () => { asked++; throw new ClaimRefusedError(403); }, (error) => refusals.push(error));
    await socket.connect().catch(() => undefined);
    await tick(50);
    expect(asked).toBe(1);
    expect(refusals).toHaveLength(1);
    expect(opened()).toBe(0);
    socket.close();
  });

  test("an app's own error with status 401 counts as a refusal", async () => {
    let asked = 0;
    const { socket } = socketWith(async () => { asked++; throw Object.assign(new Error("claim 401"), { status: 401 }); });
    await socket.connect().catch(() => undefined);
    await tick(50);
    expect(asked).toBe(1);
    socket.close();
  });

  test("a network failure still backs off and retries", async () => {
    let asked = 0;
    const { socket } = socketWith(async () => { asked++; throw new Error("network down"); });
    await socket.connect().catch(() => undefined);
    await tick(50);
    expect(asked).toBeGreaterThan(1);
    socket.close();
  });

  test("an explicit connect() asks again, after the person signs in", async () => {
    let refuse = true;
    let asked = 0;
    const { socket, opened } = socketWith(async () => { asked++; if (refuse) throw new ClaimRefusedError(401); return "h.p.s"; });
    await socket.connect().catch(() => undefined);
    await tick(20);
    refuse = false;
    void socket.connect().catch(() => undefined);
    await tick(20);
    expect(asked).toBe(2);
    expect(opened()).toBe(1);
    socket.close();
  });

  test("isClaimRefused knows 401 and 403 and nothing else", () => {
    expect(isClaimRefused(new ClaimRefusedError(403))).toBe(true);
    expect(isClaimRefused({ status: 401 })).toBe(true);
    expect(isClaimRefused({ status: 429 })).toBe(false);
    expect(isClaimRefused(new Error("claim 403"))).toBe(false);
    expect(isClaimRefused(null)).toBe(false);
  });
});

describe("a refused claim in the data client", () => {
  const appSchema = schema({ tile: model({ ownerId: t.string() }) });

  function refusedClient() {
    let asked = 0;
    let sent = 0;
    const db = createClient(
      { schema: appSchema, url: "http://engine.test", workspace: WORKSPACE, getToken: async () => { asked++; throw new ClaimRefusedError(403); } },
      { outbox: new MemoryOutbox(), createWebSocket: () => wire(), fetch: async () => { sent++; return new Response("{}", { status: 500 }); } }
    );
    return { db, asked: () => asked, sent: () => sent };
  }

  test("live queries report unauthenticated and the claim is not asked for again", async () => {
    const { db, asked } = refusedClient();
    const states: Array<{ error?: { code: string } | null }> = [];
    db.tile.findMany({}).subscribe((state) => states.push(state as never));
    await tick(80);
    expect(asked()).toBe(1);
    expect(states.at(-1)?.error?.code).toBe("unauthenticated");
    db.$close();
  });

  test("a write stays queued and is not retried on a timer", async () => {
    const { db, asked, sent } = refusedClient();
    const result = await db.tile.create({ data: { id: "a", ownerId: "ana" } });
    expect(result).toMatchObject({ status: "queued" });
    const before = asked();
    await tick(1_200);
    expect(asked()).toBe(before);
    expect(sent()).toBe(0);
    db.$close();
  });
});
