/**
 * Transaction contract shared by the client and the workspace engine.
 *
 * This module is intentionally dependency-free: it describes the wire shape
 * only. Validation, permission checks, SQL compilation and execution live in
 * the engine's transaction pipeline.
 *
 * Op names match the familiar `transact(tx.ns[id].update/merge/link/...)` API.
 * `namespace` and `link` are registry API names (camelCase), never SQL table
 * names. All ids are client-generated strings (UUIDv7).
 */

export type TxOpKind =
  | "insert"
  | "patch"
  | "upsert"
  | "patchMany"
  | "deleteMany"
  | "update"
  | "merge"
  | "adjust"
  | "link"
  | "unlink"
  | "delete"
  /** Reads, and refuses the transaction unless the rows are as it says (tx-check.ts). */
  | "check"
  /** The engine's own, between shards (tx-unique.ts): never sent by a client. */
  | "unique";

export interface TxOpBase {
  op: TxOpKind;
  /** Namespace API name, e.g. "documents" or "boards". */
  namespace: string;
  /** Entity id (UUID string). */
  id: string;
}

/** Creates the row. Fails with `unique_violation` when the id already exists. */
export interface TxInsertOp extends TxOpBase {
  op: "insert";
  values: Record<string, unknown>;
}

/** Writes the supplied attributes. Fails with `not_found` when the row is missing. */
export interface TxPatchOp extends TxOpBase {
  op: "patch";
  values: Record<string, unknown>;
}

/** Upsert: creates the row if missing, otherwise writes the supplied attributes. */
export interface TxUpdateOp extends TxOpBase {
  op: "update";
  values: Record<string, unknown>;
}

/** Same as `update`: an upsert of the supplied attributes. Kept for old clients. */
/**
 * Creates the row from `create` when it is missing, otherwise writes `values`.
 * The engine decides inside the transaction, so the choice cannot race.
 */
export interface TxUpsertOp extends TxOpBase {
  op: "upsert";
  values: Record<string, unknown>;
  create: Record<string, unknown>;
}

export interface TxMergeOp extends TxOpBase {
  op: "merge";
  values: Record<string, unknown>;
}

/** Links the source entity to a target through a registered link. */
export interface TxLinkOp extends TxOpBase {
  op: "link";
  /** Link API name, e.g. "folderDocuments". */
  link: string;
  targetId: string;
}

/** Removes a link created by `link`. */
export interface TxUnlinkOp extends TxOpBase {
  op: "unlink";
  link: string;
  targetId: string;
}

/** Deletes the row; FK rules decide whether dependent rows cascade or null. */
export interface TxDeleteOp extends TxOpBase {
  op: "delete";
}

/**
 * Writes every row matching `where`. The engine resolves the rows inside the
 * transaction and logs what it resolved, so a replay changes the same rows as
 * the original — re-running the filter later could not promise that.
 */
export interface TxPatchManyOp {
  op: "patchMany";
  namespace: string;
  where: Record<string, unknown>;
  values: Record<string, unknown>;
  /** Resume after this id: the `more` cursor of the previous batch. */
  after?: string;
}

/**
 * Adds `by` to a number field of one row, in the transaction, from the value
 * the row holds then: two writers cannot both read 1 and both write 0. With
 * `min` or `max`, a result outside them refuses the whole transaction with
 * `bound_exceeded`, which is how the last seat is sold once.
 */
export interface TxAdjustOp extends TxOpBase {
  op: "adjust";
  field: string;
  by: number;
  min?: number;
  max?: number;
  /**
   * For a `t.stock()` field. With `seconds` (or `until`, ms since the epoch)
   * and a negative `by`, the units are taken and kept as a hold named `id`
   * until it is confirmed, released, or expires; an expired hold gives them
   * back. With `action` and `by: 0`, confirms (the units are gone for good)
   * or releases (they come back) the hold.
   */
  /** `key` places the hold with the rows of that partition key (its section, say); ending it needs the same key. */
  /** `extend` with `seconds` (or `until`) gives a hold that has not ended a new end. */
  hold?: { id: string; key?: string; seconds?: number; until?: number; action?: "confirm" | "release" | "extend" };
}

/** Deletes every row matching `where`. Resolved and logged like `patchMany`. */
export interface TxDeleteManyOp {
  op: "deleteMany";
  namespace: string;
  where: Record<string, unknown>;
  after?: string;
}

/**
 * A condition the transaction runs on: checked against the rows as they are
 * before any write in it, while the shard takes no other write, so nothing
 * changes between the check and the writes. Unmet, the whole transaction is
 * refused with `check_failed` and writes nothing. Not logged: a replay of
 * the log does not check again.
 *
 * With `id`, that row must exist and match `where` (when given). Without,
 * the number of rows matching `where` must be at least `count.min` and at
 * most `count.max`. `where` is a query's `where`, read under the writer's
 * read rules. On a workspace with several shards, a count needs `key`, the
 * partition key that holds every row it counts.
 */
export interface TxCheckOp {
  op: "check";
  namespace: string;
  id?: string;
  where?: Record<string, unknown>;
  count?: { min?: number; max?: number };
  key?: string;
}

export type TxOp =
  | TxCheckOp
  | TxPatchManyOp
  | TxDeleteManyOp
  | TxInsertOp
  | TxPatchOp
  | TxUpsertOp
  | TxUpdateOp
  | TxMergeOp
  | TxAdjustOp
  | TxLinkOp
  | TxUnlinkOp
  | TxDeleteOp;

export interface TxEnvelope {
  /** Server-visible transaction id. */
  txId: string;
  /** Client id used to dedupe retries of the same optimistic write. */
  clientTxId?: string;
  /**
   * When the client first issued the transaction (ms), resent unchanged on
   * every retry. Unknown writes older than a legacy receipt boundary are
   * refused with `retry_expired`; retained receipts have no age limit.
   */
  issuedAt?: number;
  ops: TxOp[];
}

export interface TxResult {
  txId: string;
  /** Rows a bulk op matched, keyed by its index in the envelope. */
  matched?: Record<number, number>;
  /**
   * For a bulk op that matched more rows than one batch holds: the cursor to
   * send back as its `after`, keyed by its index in the envelope.
   */
  more?: Record<number, string>;
  /** `_tx_log.seq` assigned to this transaction. */
  seq: number;
  /** Number of ops that changed a row. */
  applied: number;
  /**
   * Set when this answer came from an earlier transaction's receipt: the
   * `clientTxId` had already been applied, so nothing ran again and `seq` is
   * the original's. Absent on a first application, including one that changed
   * no rows — `applied: 0` alone does not distinguish a replay from a no-op
   * delete.
   */
  deduped?: true;
}

export type TxErrorCode =
  | "invalid_envelope"
  | "invalid_op"
  | "unknown_namespace"
  | "unknown_attribute"
  | "unknown_link"
  | "invalid_value"
  | "not_found"
  | "conflict"
  | "bound_exceeded"
  | "hold_exists"
  | "hold_not_found"
  | "check_failed"
  | "index_elsewhere"
  | "unique_violation"
  | "foreign_key_violation"
  | "permission_denied"
  | "rate_limited"
  | "retry_expired"
  | "storage_error";

/**
 * What a `rate_limited` refusal says about the budget it hit. Written as
 * separate fields, not a nested object, so a client reads the retry time out
 * of the same error envelope as the code.
 */
export interface TxErrorDetail {
  /** The model whose budget ran out, or `"workspace"` for the shared one. */
  model?: string;
  /** Writes allowed per window. */
  limit?: number;
  /** Window length in seconds. */
  windowSeconds?: number;
  /** Milliseconds until the window closes and the same write may be retried. */
  retryAfterMs?: number;
}

/** Plain-object form of a transaction error, suitable for JSON responses. */
export interface TxErrorShape extends TxErrorDetail {
  code: TxErrorCode;
  message: string;
  txId?: string;
  opIndex?: number;
}

export interface TxErrorOptions {
  txId?: string;
  opIndex?: number;
  detail?: TxErrorDetail;
}

export class TxError extends Error {
  readonly code: TxErrorCode;
  readonly txId?: string;
  readonly opIndex?: number;
  /** `rate_limited` only: which budget was hit, and when it reopens. */
  readonly detail?: TxErrorDetail;

  constructor(
    code: TxErrorCode,
    message: string,
    options: TxErrorOptions = {}
  ) {
    super(message);
    this.name = "TxError";
    this.code = code;
    this.txId = options.txId;
    this.opIndex = options.opIndex;
    this.detail = options.detail;
  }

  toJSON(): TxErrorShape {
    const shape: TxErrorShape = {
      code: this.code,
      message: this.message,
    };
    if (this.txId !== undefined) shape.txId = this.txId;
    if (this.opIndex !== undefined) shape.opIndex = this.opIndex;
    if (this.detail?.model !== undefined) shape.model = this.detail.model;
    if (this.detail?.limit !== undefined) shape.limit = this.detail.limit;
    if (this.detail?.windowSeconds !== undefined) shape.windowSeconds = this.detail.windowSeconds;
    if (this.detail?.retryAfterMs !== undefined) shape.retryAfterMs = this.detail.retryAfterMs;
    return shape;
  }
}

/** What a write to a `t.stock()` field could not find on this shard. */
export interface StockNeed {
  namespace: string;
  id: string;
  field: string;
  /** How many more this shard needs for the write; 0 when it holds no pool of the quantity at all. */
  short: number;
}

/**
 * A write to a `t.stock()` field that this shard cannot make alone: its part
 * of the quantity is too small (`bound_exceeded`), or it holds neither the
 * row nor a pool (`not_found`). With one shard that is the answer. With
 * several, the room asks the other shards first (workspace-room.ts).
 */
/**
 * A write reached a row a split has handed to another shard and this one
 * keeps hidden until it deletes it. Applying it here would change a copy
 * about to go; the room answers `moved`, and the Worker routes it again.
 */
export class RowMovedError extends Error {
  constructor(readonly namespace: string, readonly id: string) {
    super(`"${namespace}" row "${id}" moved to another shard.`);
  }
}

export class StockError extends TxError {
  constructor(code: "bound_exceeded" | "not_found", message: string, readonly stock: StockNeed, options: TxErrorOptions = {}) {
    super(code, message, options);
  }
}
