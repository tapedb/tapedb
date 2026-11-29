/**
 * The Worker sends workspace traffic through the shard router (ADR 0002,
 * phase 0): a request still reaches the Durable Object named after its
 * workspace, and a `moved` answer is followed once when the request can be
 * sent again.
 */

import { describe, expect, mock, test } from "bun:test";

import { useLegacyFixture } from "./fixtures/registry";
useLegacyFixture();

import { WORKSPACE_ROLE_LEVELS } from "../src/claims";
import { signRoleClaim } from "../src/mint";
import { MOVED_STATUS, movedResponse, parseShardsHeader } from "../src/shards/moved";
import { singleShardSource, useDirectorySource } from "../src/shards/router";
import { HASH_SPACE } from "../src/shards/directory";
import { FakeR2Bucket, TEST_WORKSPACE } from "./fixtures/test-support";
import { model, schema, t } from "../src/schema";

class MockDurableObject {
  constructor(protected ctx: unknown, protected env: unknown) {}
}
mock.module("cloudflare:workers", () => ({ DurableObject: MockDurableObject }));
const { defineTapeDB } = await import("../src/worker/index");

const SECRET = "shard-seam-secret-that-is-long-enough-32b";
const tapedb = defineTapeDB({ schema: schema({ note: model({ body: t.string() }) }) });

function namespace(answers: Array<() => Response>) {
  const asked: Array<{ object: string; path: string }> = [];
  return {
    asked,
    binding: {
      idFromName: (name: string) => name,
      get: (id: string) => ({
        fetch: async (request: Request) => {
          asked.push({ object: id, path: new URL(request.url).pathname });
          return (answers[asked.length - 1] ?? (() => new Response("{}")))();
        },
      }),
    },
  };
}

async function call(answers: Array<() => Response>, init: RequestInit & { path: string }) {
  const ns = namespace(answers);
  const { token } = await signRoleClaim(SECRET, { sub: "u", workspaceId: TEST_WORKSPACE, role: WORKSPACE_ROLE_LEVELS.MEMBER });
  const response = await tapedb.worker.fetch(
    new Request(`http://w.test/engine/workspaces/${TEST_WORKSPACE}${init.path}`, { ...init, headers: { authorization: `Bearer ${token}`, ...(init.headers as Record<string, string>) } }),
    { WORKSPACE: ns.binding, DATA: new FakeR2Bucket(), TAPEDB_CLAIM_SECRET: SECRET, ENVIRONMENT: "development" } as never,
    {} as ExecutionContext
  );
  return { response, asked: ns.asked };
}

describe("the Worker routes through shards", () => {
  test("a request reaches the Durable Object named after its workspace, once", async () => {
    const { response, asked } = await call([], { path: "/status" });
    expect(response.status).toBe(200);
    expect(asked.map((a) => a.object)).toEqual([TEST_WORKSPACE]);
  });

  test("a read answered moved is asked again, and the second answer is returned", async () => {
    const { response, asked } = await call([() => movedResponse(1), () => new Response('{"ok":true}')], { path: "/status" });
    expect(response.status).toBe(200);
    expect(asked).toHaveLength(2);
  });

  test("a request with a streamed body is not sent twice; moved goes back to the client", async () => {
    const { response, asked } = await call([() => movedResponse(1)], {
      path: "/vector/retry",
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ ids: [] }),
    });
    expect(response.status).toBe(MOVED_STATUS);
    expect(asked).toHaveLength(1);
  });

  test("a transaction answered moved is routed again: the Worker read its body, and its txId makes a resend safe", async () => {
    const { response, asked } = await call([() => movedResponse(1), () => new Response('{"ok":true}')], {
      path: "/transact",
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ txId: "c1", ops: [] }),
    });
    expect(response.status).toBe(200);
    expect(asked).toHaveLength(2);
  });
});

describe("the shard directory, for clients (step 3b-1)", () => {
  const four = { workspaceId: TEST_WORKSPACE, epoch: 3, ranges: [0, 1, 2, 3].map((i) => ({ from: (HASH_SPACE / 4) * i, shard: `${TEST_WORKSPACE}:${i}` })) };

  async function get(path: string, headers: Record<string, string> = {}) {
    const seen: Array<{ object: string; shards: string | null }> = [];
    const binding = { idFromName: (n: string) => n, get: (id: string) => ({ fetch: async (r: Request) => (seen.push({ object: id, shards: r.headers.get("x-tapedb-shards") }), new Response("{}")) }) };
    const { token } = await signRoleClaim(SECRET, { sub: "u", workspaceId: TEST_WORKSPACE, role: WORKSPACE_ROLE_LEVELS.MEMBER });
    const response = await tapedb.worker.fetch(
      new Request(`http://w.test/engine/workspaces/${TEST_WORKSPACE}${path}`, { headers: { authorization: `Bearer ${token}`, ...headers } }),
      { WORKSPACE: binding, DATA: new FakeR2Bucket(), TAPEDB_CLAIM_SECRET: SECRET, ENVIRONMENT: "development" } as never,
      {} as ExecutionContext
    );
    return { response, seen };
  }

  test("/shards answers the directory without touching a shard", async () => {
    const one = await get("/shards");
    expect(await one.response.json()).toMatchObject({ ok: true, epoch: 0, ranges: [{ from: 0, shard: TEST_WORKSPACE }] });
    expect(one.seen).toHaveLength(0);
    useDirectorySource({ load: async () => four });
    try {
      const body = (await (await get("/shards")).response.json()) as { epoch: number; ranges: unknown[] };
      expect(body.epoch).toBe(3);
      expect(body.ranges).toHaveLength(4);
    } finally {
      useDirectorySource(singleShardSource);
    }
  });

  test("every forwarded request tells the shard the count and epoch, and a client's copy is replaced", async () => {
    expect((await get("/status")).seen[0]!.shards).toBe("1:0");
    expect((await get("/status", { "x-tapedb-shards": "99:99" })).seen[0]!.shards).toBe("1:0");
  });

  test("?shard= reaches that shard only, and an unknown shard is refused", async () => {
    useDirectorySource({ load: async () => four });
    try {
      const { seen } = await get(`/status?shard=${TEST_WORKSPACE}:2`);
      expect(seen.map((s) => s.object)).toEqual([`${TEST_WORKSPACE}:2`]);
      expect(seen[0]!.shards).toBe("4:3");
      const refused = await get("/status?shard=somewhere-else");
      expect(refused.response.status).toBe(400);
      expect(((await refused.response.json()) as { error: { code: string } }).error.code).toBe("unknown_shard");
      expect(refused.seen).toHaveLength(0);
    } finally {
      useDirectorySource(singleShardSource);
    }
  });

  test("the room reads the header strictly", () => {
    expect(parseShardsHeader("4:3")).toEqual({ count: 4, epoch: 3 });
    expect(parseShardsHeader(null)).toBeUndefined();
    expect(parseShardsHeader("0:1")).toBeUndefined();
    expect(parseShardsHeader("4")).toBeUndefined();
    expect(parseShardsHeader("4:3; drop")).toBeUndefined();
  });
});
