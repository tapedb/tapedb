/**
 * A transaction across shards (ADR 0002, phase 2): every shard applies its
 * part, or none does.
 *
 * The Worker drives it and keeps no state; the shards hold all of it.
 *
 * 1. **Prepare**, one shard after another in name order, every participant
 *    but the last. A shard checks its part by running it and rolling it
 *    back, stores it, and stops taking other writes until it hears the
 *    outcome. Any refusal aborts the ones already prepared.
 * 2. **Decide**, on the last participant. It applies its own part and
 *    records the outcome in the same SQLite transaction, so its commit is
 *    the decision: there is no moment at which the outcome is known but not
 *    stored.
 * 3. **Commit** the prepared shards. Each applies the part it stored. It
 *    took no other write since it checked that part, so it applies as checked.
 *
 * A prepared shard that hears nothing asks the deciding shard. If that shard
 * has no outcome for that attempt, it records the attempt as aborted before
 * answering, so a decision that arrives late is refused: both shards then
 * agree. A retry of the transaction is a new attempt and can still commit.
 *
 * Shards are locked in one order by every transaction, so two transactions
 * cannot wait on each other. A write that arrives at a prepared shard waits
 * for it; the wait is two calls between Durable Objects when nothing fails.
 *
 * Each part carries the transaction's id as its `clientTxId`, so a retry of
 * the whole transaction applies nothing twice on any shard.
 */

import type { RoleClaim } from "../claims";

/** How long a prepared shard waits before asking the deciding shard for the outcome. */
export const PREPARE_TIMEOUT_MS = 3_000;
/** How long another write waits for a prepared shard before it is told to retry. */
export const TX_LOCK_WAIT_MS = 8_000;

export interface TxPart {
  /** The transaction's id, the same on every shard. */
  readonly txId: string;
  /**
   * This run of it. A retry of the transaction is a new attempt, so an
   * attempt the deciding shard declared aborted does not stop the next one.
   */
  readonly attempt: string;
  /** This shard's ops, as a transaction envelope. */
  readonly envelope: { txId: string; clientTxId: string; issuedAt?: number; wholeOpsHash?: string; ops: unknown[] };
  readonly claim: RoleClaim;
  /** The shard whose commit decides the transaction. */
  readonly decider: string;
  /** The epoch of the directory the Worker routed by; a shard that knows a newer one answers `moved`. */
  readonly epoch: number;
}

export interface TxPartResult { txId: string; seq: number; applied: number; deduped?: boolean }

export type TxVote =
  | { ok: true; result?: TxPartResult }
  | { ok: false; moved: number }
  | { ok: false; status: number; error: { code: string; message: string; [key: string]: unknown } };

export type TxOutcome = "committed" | "aborted" | "pending";

/** What a shard offers the transaction's driver. */
export interface TxParticipant {
  txPrepare(part: TxPart): Promise<TxVote>;
  txDecide(part: TxPart): Promise<TxVote>;
  txCommit(txId: string): Promise<TxVote>;
  txAbort(txId: string, attempt: string): Promise<void>;
}

export type TxRun =
  | { ok: true; result: { txId: string; seq: number; applied: number; deduped?: boolean; shards: Record<string, number> } }
  | { ok: false; moved: number }
  | { ok: false; status: number; error: { code: string; message: string; [key: string]: unknown } };

/**
 * Runs one transaction over `parts` (ops by shard). `stub` reaches a shard.
 * On any refusal before the decision, every prepared shard is told to abort;
 * one that is not reached finds out from the deciding shard.
 */
export async function runAcrossShards(input: {
  envelope: { txId: string; clientTxId?: string; issuedAt?: number; index?: unknown[] };
  /** The hash of every op the client sent (tx-hash.ts), recorded with each part's receipt. */
  wholeOpsHash?: string;
  parts: ReadonlyMap<string, unknown[]>;
  claim: RoleClaim;
  epoch: number;
  stub: (shard: string) => TxParticipant;
}): Promise<TxRun> {
  const { envelope, claim, epoch, stub } = input;
  const txId = envelope.clientTxId ?? envelope.txId;
  const attempt = crypto.randomUUID();
  const shards = [...input.parts.keys()].sort();
  const decider = shards[shards.length - 1]!;
  const part = (shard: string): TxPart => ({
    txId,
    attempt,
    decider,
    claim,
    epoch,
    envelope: { txId: envelope.txId, clientTxId: txId, ...(envelope.issuedAt === undefined ? {} : { issuedAt: envelope.issuedAt }), ...(envelope.index === undefined ? {} : { index: envelope.index }), ...(input.wholeOpsHash === undefined ? {} : { wholeOpsHash: input.wholeOpsHash }), ops: input.parts.get(shard)! },
  });

  const prepared: string[] = [];
  const abort = () => Promise.all(prepared.map((shard) => stub(shard).txAbort(txId, attempt).catch(() => undefined)));
  const results: Record<string, TxPartResult> = {};
  try {
    for (const shard of shards.slice(0, -1)) {
      const vote = await stub(shard).txPrepare(part(shard));
      if (!vote.ok) { await abort(); return vote; }
      prepared.push(shard);
    }
    const decision = await stub(decider).txDecide(part(decider));
    if (!decision.ok) { await abort(); return decision; }
    results[decider] = decision.result!;
  } catch (error) {
    // The outcome may or may not be decided. Nothing is told to abort after
    // the decision was asked for: the prepared shards find out the truth.
    if (prepared.length < shards.length - 1) await abort();
    return { ok: false, status: 503, error: { code: "transaction_pending", message: `The transaction was interrupted (${error instanceof Error ? error.message : String(error)}); send it again with the same id to learn its outcome.` } };
  }

  // Decided. A shard that is not reached now commits when it asks the decider.
  await Promise.all(prepared.map(async (shard) => {
    try {
      const done = await stub(shard).txCommit(txId);
      if (done.ok && done.result) results[shard] = done.result;
    } catch { /* it resolves itself */ }
  }));
  const all = Object.values(results);
  return {
    ok: true,
    result: {
      txId: envelope.txId,
      seq: Math.max(...all.map((result) => result.seq)),
      applied: all.reduce((sum, result) => sum + result.applied, 0),
      ...(all.length > 0 && all.every((result) => result.deduped) ? { deduped: true } : {}),
      shards: Object.fromEntries(Object.entries(results).map(([shard, result]) => [shard, result.seq])),
    },
  };
}

/** The part a shard checked and holds until it hears the outcome. One row at most. */
export const TX_PREPARED_TABLE = "_tapedb_tx_prepared";
/** What a deciding shard knows: `committed` under attempt '', or an attempt it declared aborted. */
export const TX_OUTCOMES_TABLE = "_tapedb_tx_outcomes";

export function createTxTables(sql: { exec(sql: string): unknown }): void {
  sql.exec(`CREATE TABLE IF NOT EXISTS "${TX_PREPARED_TABLE}" (id INTEGER PRIMARY KEY CHECK (id = 1), data TEXT NOT NULL)`);
  sql.exec(`CREATE TABLE IF NOT EXISTS "${TX_OUTCOMES_TABLE}" (tx_id TEXT NOT NULL, attempt TEXT NOT NULL, outcome TEXT NOT NULL, result TEXT, at INTEGER NOT NULL, PRIMARY KEY (tx_id, attempt)) WITHOUT ROWID`);
}
