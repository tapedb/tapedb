/**
 * One-off reads across shards (ADR 0002, phase 1, step 3a): the Worker asks
 * every shard a query may touch and merges the answers into the one a single
 * shard holding every row would give.
 */

import { afterEach, describe, expect, mock, test } from "bun:test";

import { useLegacyFixture } from "./fixtures/registry";
useLegacyFixture();

import { WORKSPACE_ROLE_LEVELS } from "../src/claims";
import { signRoleClaim } from "../src/mint";
import { model, schema, t } from "../src/schema";
import { HASH_SPACE, shardForKey, type ShardDirectory } from "../src/shards/directory";
import { ReadRouteError, checkReadAcrossShards, mergeAnswers, shardDocument, shardsForQuery, sortRows, type ReadGraph, type ShardAnswer } from "../src/shards/read-fanout";
import { singleShardSource, useDirectorySource } from "../src/shards/router";
import { FakeR2Bucket, TEST_WORKSPACE } from "./fixtures/test-support";

class MockDurableObject {
  constructor(protected ctx: unknown, protected env: unknown) {}
}
mock.module("cloudflare:workers", () => ({ DurableObject: MockDurableObject }));
const { defineTapeDB } = await import("../src/worker/index");

const app = schema({
  venue: model({ name: t.string(), events: t.hasMany("event") }),
  event: model({ name: t.string(), venue: t.belongsTo("venue") }),
  section: model({ name: t.string(), seats: t.hasMany("seat") }),
  seat: model({ number: t.number(), price: t.number().optional(), section: t.belongsTo("section") }).partitionBy("section"),
});
const graph = app.graph as unknown as ReadGraph;
const four: ShardDirectory = { workspaceId: TEST_WORKSPACE, epoch: 1, ranges: [0, 1, 2, 3].map((i) => ({ from: (HASH_SPACE / 4) * i, shard: `${TEST_WORKSPACE}:${i}` })) };

/** A deterministic random number generator, so a failure can be replayed. */
function rng(seed: number) {
  return () => ((seed = (seed * 1103515245 + 12345) % 2 ** 31) / 2 ** 31);
}

describe("merging answers equals one shard holding every row", () => {
  const random = rng(7);
  const rows = Array.from({ length: 200 }, (_, i) => ({
    id: `seat-${String(i).padStart(3, "0")}`,
    sectionId: `s${Math.floor(random() * 12)}`,
    number: Math.floor(random() * 50),
    price: random() < 0.2 ? null : Math.round(random() * 100),
  }));
  const onShard = (shard: string) => rows.filter((r) => shardForKey(four, r.sectionId) === shard);
  const shards = [0, 1, 2, 3].map((i) => `${TEST_WORKSPACE}:${i}`);

  test("ordered, limited rows: the merged top N is the true top N", () => {
    for (const [order, limit] of [[{ price: "desc", number: "asc" }, 25], [{ number: "asc" }, 7], [{ price: "asc" }, 60]] as const) {
      const document = { seat: { $: { order, limit } } };
      const answers: ShardAnswer[] = shards.map((s) => {
        const sorted = sortRows(onShard(s), order as Record<string, "asc" | "desc">);
        return { data: { seat: sorted.slice(0, limit) }, pageInfo: { seat: { limit, returned: Math.min(limit, sorted.length), hasMore: sorted.length > limit } } };
      });
      const merged = mergeAnswers(document, answers);
      const truth = sortRows(rows, order as Record<string, "asc" | "desc">).slice(0, limit);
      expect(merged.data.seat!.map((r) => r.id)).toEqual(truth.map((r) => r.id));
      expect(merged.pageInfo.seat!.hasMore).toBe(true);
      expect(merged.pageInfo.seat!.nextCursor).toBeUndefined();
    }
  });

  test("counts add up", () => {
    const document = { seat: { $: { count: true, limit: 0 } } };
    const answers = shards.map((s) => ({ data: { seat: [] }, pageInfo: { seat: { limit: 0, returned: 0, hasMore: false, count: onShard(s).length } } }));
    expect(mergeAnswers(document, answers).pageInfo.seat!.count).toBe(200);
  });

  test("aggregate groups combine: count, sum, average, min, max, order and limit", () => {
    const spec = { groupBy: ["sectionId"], count: true, sum: ["price"], avg: ["price"], min: ["number"], max: ["price"], order: { sectionId: "desc" as const }, limit: 5 };
    const document = { seat: { $: { limit: 0, aggregate: spec } } };
    const sent = shardDocument(document).seat!.$!.aggregate!;
    expect(sent.limit).toBeUndefined();
    expect(sent.countOf).toContain("price");
    const groupsOf = (subset: typeof rows) => {
      const by = new Map<string, typeof rows>();
      for (const r of subset) by.set(r.sectionId, [...(by.get(r.sectionId) ?? []), r]);
      return [...by].map(([sectionId, rs]) => {
        const prices = rs.map((r) => r.price).filter((p): p is number => p !== null);
        return {
          key: { sectionId },
          count: rs.length,
          countOf: { price: prices.length },
          sum: { price: prices.length ? prices.reduce((a, b) => a + b, 0) : null },
          avg: { price: prices.length ? prices.reduce((a, b) => a + b, 0) / prices.length : null },
          min: { number: Math.min(...rs.map((r) => r.number)) },
          max: { price: prices.length ? Math.max(...prices) : null },
        };
      });
    };
    const answers = shards.map((s) => ({ data: { seat: [] }, pageInfo: { seat: { limit: 0, returned: 0, hasMore: false, aggregate: groupsOf(onShard(s)) } } }));
    const merged = mergeAnswers(document, answers).pageInfo.seat!.aggregate!;
    const truth = groupsOf(rows).sort((a, b) => (a.key.sectionId < b.key.sectionId ? 1 : -1)).slice(0, 5);
    expect(merged.map((g) => g.key)).toEqual(truth.map((g) => g.key));
    for (const [i, group] of merged.entries()) {
      expect(group.count).toBe(truth[i]!.count);
      expect(group.sum!.price).toBe(truth[i]!.sum.price);
      expect(group.avg!.price).toBeCloseTo(truth[i]!.avg.price ?? NaN, 9);
      expect(group.min!.number).toBe(truth[i]!.min.number);
      expect(group.max!.price).toBe(truth[i]!.max.price);
      expect(group.countOf).toBeUndefined(); // asked for by the Worker, not by the query
    }
  });
});

describe("what a read across shards may do", () => {
  test("a query pinning the partition key goes to that key's shard only", () => {
    expect(shardsForQuery(four, graph, { seat: { $: { where: { sectionId: "s3" } } } })).toEqual([shardForKey(four, "s3")]);
    expect(shardsForQuery(four, graph, { seat: { $: { where: { number: 3 } } } })).toHaveLength(4);
  });

  test("includes between models placed together are allowed, either way round", () => {
    expect(() => checkReadAcrossShards(graph, { seat: { section: {} } })).not.toThrow();
    expect(() => checkReadAcrossShards(graph, { section: { seats: {} } })).not.toThrow();
  });

  test("an include that may cross shards, and paging with a cursor, are refused with codes", () => {
    const code = (document: Record<string, Record<string, unknown>>) => { try { checkReadAcrossShards(graph, document); return null; } catch (e) { return (e as ReadRouteError).code; } };
    expect(code({ venue: { events: {} } })).toBe("include_across_shards");
    expect(code({ event: { venue: {} } })).toBe("include_across_shards");
    expect(code({ seat: { $: { order: { number: "asc" }, after: "cursor" } } })).toBe("paging_across_shards");
  });
});

describe("the Worker merges /query across shards", () => {
  const SECRET = "partition-reads-secret-long-enough-32by";
  const tapedb = defineTapeDB({ schema: app });
  afterEach(() => useDirectorySource(singleShardSource));

  async function query(document: unknown, answer: (shard: string, body: { query: Record<string, { $?: { order?: Record<string, "asc" | "desc">; limit?: number } }> }) => unknown) {
    const asked: string[] = [];
    const binding = {
      idFromName: (n: string) => n,
      get: (id: string) => ({
        fetch: async (r: Request) => {
          asked.push(id);
          return new Response(JSON.stringify(answer(id, (await r.json()) as never)), { headers: { "content-type": "application/json" } });
        },
      }),
    };
    const { token } = await signRoleClaim(SECRET, { sub: "u", workspaceId: TEST_WORKSPACE, role: WORKSPACE_ROLE_LEVELS.MEMBER });
    const response = await tapedb.worker.fetch(
      new Request(`http://w.test/engine/workspaces/${TEST_WORKSPACE}/query`, { method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: JSON.stringify({ query: document }) }),
      { WORKSPACE: binding, DATA: new FakeR2Bucket(), TAPEDB_CLAIM_SECRET: SECRET, ENVIRONMENT: "development" } as never,
      {} as ExecutionContext
    );
    return { response, asked };
  }

  test("with one shard the query goes to the workspace's own object, unread", async () => {
    const { asked } = await query({ seat: {} }, () => ({ ok: true, data: { seat: [] }, pageInfo: {} }));
    expect(asked).toEqual([TEST_WORKSPACE]);
  });

  test("with four shards every shard is asked and the answer is merged in order", async () => {
    useDirectorySource({ load: async () => four });
    const { response, asked } = await query({ seat: { $: { order: { number: "desc" }, limit: 3 } } }, (shard) => {
      const n = Number(shard.split(":")[1]);
      return { ok: true, data: { seat: [{ id: `a${n}`, number: n * 10 + 1 }, { id: `b${n}`, number: n * 10 }] }, pageInfo: { seat: { limit: 3, returned: 2, hasMore: false } } };
    });
    expect(asked).toHaveLength(4);
    const body = (await response.json()) as { ok: boolean; data: { seat: { number: number }[] } };
    expect(body.ok).toBe(true);
    expect(body.data.seat.map((r) => r.number)).toEqual([31, 30, 21]);
  });

  test("a refusal from any shard is the answer", async () => {
    useDirectorySource({ load: async () => four });
    const { response } = await query({ seat: {} }, (shard) => (shard.endsWith(":2") ? { ok: false, error: { code: "permission_denied", message: "no" } } : { ok: true, data: { seat: [] }, pageInfo: {} }));
    expect(((await response.json()) as { error: { code: string } }).error.code).toBe("permission_denied");
  });

  test("an include across shards is refused before any shard is asked", async () => {
    useDirectorySource({ load: async () => four });
    const { response, asked } = await query({ venue: { events: {} } }, () => ({ ok: true, data: {}, pageInfo: {} }));
    expect(response.status).toBe(409);
    expect(asked).toHaveLength(0);
  });
});
