import { describe, expect, mock, test } from "bun:test";

class MockDurableObject {
  constructor(protected ctx: unknown, protected env: unknown) {}
}
mock.module("cloudflare:workers", () => ({ DurableObject: MockDurableObject }));
const { transientShardAnswer } = await import("../src/worker/transient");

describe("a shard that is overloaded or briefly unreachable", () => {
  test("answers 503 with Retry-After, which clients retry, not 500", async () => {
    const overloaded = Object.assign(new Error("Durable Object is overloaded. Requests queued for too long."), { overloaded: true });
    const answer = transientShardAnswer(overloaded)!;
    expect(answer.status).toBe(503);
    expect(answer.headers.get("retry-after")).toBe("1");
    expect(((await answer.json()) as { error: { code: string } }).error.code).toBe("shard_overloaded");
    const lost = Object.assign(new Error("Network connection lost."), { retryable: true });
    expect(((await transientShardAnswer(lost)!.json()) as { error: { code: string } }).error.code).toBe("shard_unavailable");
  });

  test("any other error is left as it is", () => {
    expect(transientShardAnswer(new Error("a bug"))).toBeNull();
    expect(transientShardAnswer(undefined)).toBeNull();
  });
});
