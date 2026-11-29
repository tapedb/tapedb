/**
 * A claim the claim route refused for good: 401 (not signed in) or 403 (not
 * a member of the workspace). Asking again returns the same answer, and every
 * ask counts against the person's claim limit, so the client stops asking and
 * reports `unauthenticated` instead.
 *
 * Throw it from your `getToken` when the claim route says no:
 *
 * ```ts
 * if (response.status === 401 || response.status === 403) throw new ClaimRefusedError(response.status);
 * ```
 *
 * Any error with a numeric `status` of 401 or 403 counts the same.
 */
export class ClaimRefusedError extends Error {
  readonly status: number;

  constructor(status: number, message?: string) {
    super(message ?? `tapedb: the claim route refused the claim (HTTP ${status}).`);
    this.name = "ClaimRefusedError";
    this.status = status;
  }
}

/**
 * True when an error thrown by `getToken` is a refusal that asking again will
 * not change. Only for errors from `getToken`: a write the engine refuses can
 * also carry status 403, and that is a different thing.
 */
export function isClaimRefused(error: unknown): boolean {
  if (error instanceof ClaimRefusedError) return true;
  if (typeof error !== "object" || error === null) return false;
  const status = (error as { status?: unknown }).status;
  return status === 401 || status === 403;
}

/** An error from `getToken`, as a ClaimRefusedError when it is a refusal. */
export function asClaimRefused(error: unknown): unknown {
  if (error instanceof ClaimRefusedError || !isClaimRefused(error)) return error;
  const status = (error as { status: number }).status;
  return new ClaimRefusedError(status, error instanceof Error ? error.message : undefined);
}
