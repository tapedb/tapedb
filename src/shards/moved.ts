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
