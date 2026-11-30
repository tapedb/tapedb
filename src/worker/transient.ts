import { apiError } from "../http";

/**
 * A Durable Object that is overloaded ("Requests queued for too long") or
 * whose call failed in a way the runtime marks retryable answers 503 with
 * Retry-After, which clients retry, rather than an unhandled 500. Nothing
 * was applied by a request the object never ran; one it ran is retried
 * under the same client transaction id, which applies once.
 */
export function transientShardAnswer(error: unknown): Response | null {
  const flags = (error ?? {}) as { overloaded?: unknown; retryable?: unknown; message?: unknown };
  const message = typeof flags.message === "string" ? flags.message : "";
  const overloaded = flags.overloaded === true || /overloaded/i.test(message);
  if (!overloaded && flags.retryable !== true) return null;
  const response = apiError(503, overloaded ? "shard_overloaded" : "shard_unavailable",
    overloaded ? "This shard has more requests waiting than it can take. Retry shortly." : `A call to this shard failed and can be retried (${message.slice(0, 200)}).`);
  response.headers.set("retry-after", "1");
  return response;
}

