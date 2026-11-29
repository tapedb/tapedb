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
import { MOVED_STATUS, movedResponse } from "../src/shards/moved";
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

  test("a write with a streamed body is not sent twice; moved goes back to the client", async () => {
    const { response, asked } = await call([() => movedResponse(1)], {
      path: "/transact",
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ clientTxId: "c1", ops: [] }),
    });
    expect(response.status).toBe(MOVED_STATUS);
    expect(asked).toHaveLength(1);
  });
});
