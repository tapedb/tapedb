/**
 * The `moved` answer (ADR 0002): a shard asked about rows it no longer owns
 * says so, with the directory epoch it knows, and the caller refreshes its
 * directory and asks the right shard.
 *
 * Over HTTP it is 421 Misdirected Request with the code `moved`. On a socket
 * it is close code 4421, and the client reconnects at once instead of backing
 * off, because the next attempt is routed to the new owner.
 */

export const MOVED_STATUS = 421;
/** The code of a `moved` answer. */
export type MovedErrorCode = "moved";
export const MOVED_CODE: MovedErrorCode = "moved";
export const MOVED_CLOSE_CODE = 4421;
export const MOVED_EPOCH_HEADER = "x-tapedb-moved-epoch";

export function movedResponse(epoch: number): Response {
  return new Response(
    JSON.stringify({ ok: false, error: { code: MOVED_CODE, message: "These rows moved to another shard; refresh the directory and ask again.", epoch } }),
    { status: MOVED_STATUS, headers: { "content-type": "application/json", [MOVED_EPOCH_HEADER]: String(epoch) } }
  );
}

/** The epoch a `moved` answer carries, or null when the response is not one. */
export function movedEpoch(response: Response): number | null {
  if (response.status !== MOVED_STATUS) return null;
  const epoch = Number(response.headers.get(MOVED_EPOCH_HEADER));
  return Number.isInteger(epoch) && epoch >= 0 ? epoch : null;
}

/**
 * Set by the Worker on every request it forwards to a shard: the workspace's
 * shard count and directory epoch, as `<count>:<epoch>`. The room echoes it in
 * `session:ready`, so a client learns that a workspace has more than one shard
 * without asking. A copy sent by a client is dropped before forwarding.
 */
export const SHARDS_HEADER = "x-tapedb-shards";

/** `<count>:<epoch>` from the shards header, or undefined when absent or malformed. */
export function parseShardsHeader(value: string | null): { count: number; epoch: number } | undefined {
  const match = value === null ? null : /^(\d+):(\d+)$/.exec(value);
  if (!match) return undefined;
  const count = Number(match[1]);
  const epoch = Number(match[2]);
  return count >= 1 ? { count, epoch } : undefined;
}
