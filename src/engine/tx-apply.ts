/**
 * Applies validated ops to workspace SQLite.
 *
 * Table and column names come only from the registry and are quoted. Every
 * value is parameterised. Each mutation advances `updated_seq` to the current
 * transaction sequence and refreshes `updated_at`; inserts also set
 * `created_at`.
 */

import {
  findNamespace,
  toSnakeCase,
  type NamespaceDefinition,
} from "./registry";
import type { SqlExecutor, SqlValue } from "./tx-sql";
import { RowMovedError, StockError, TxError } from "./tx-types";
import { applyUnique, settleUnique, type UniqueRun } from "./tx-unique";
import { SPLIT_HIDDEN_TABLE } from "./query-compile";
import { WEBHOOK_CHANGES_TABLE } from "./webhooks";
import type { HoldAction } from "./tx-validate";
import {
  isLinkOp,
  requiredColumns,
  type ValidatedLinkOp,
  type ValidatedOp,
  type ValidatedAdjustOp,
  type ValidatedValuesOp,
} from "./tx-validate";

export interface ApplyContext {
  sql: SqlExecutor;
  seq: number;
  now: number;
  txId?: string;
  /**
   * Recovery replay. An op that succeeded once is re-applied against a
   * database that may already hold its effect, so insert behaves as an upsert
   * and a patch of a missing row is a no-op instead of an error.
   */
  replay?: boolean;
  /** Authorize against the row immediately before each mutation. */
  beforeOp?: (op: ValidatedOp) => void;
  /** This write's unique values that other shards keep (tx-unique.ts); absent, every value is this shard's. */
  unique?: UniqueRun;
}

interface ErrorContext {
  txId?: string;
  opIndex?: number;
}

export function applyOps(context: ApplyContext, ops: ValidatedOp[]): number {
  let applied = 0;

  for (const [opIndex, op] of ops.entries()) {
    // A row a split handed away is not here, for a write as for a read.
    if (!context.replay && op.kind !== "unique" && "id" in op && typeof op.id === "string") {
      const namespace = findNamespace(op.namespace);
      if (namespace !== undefined && !namespace.apiName.startsWith("$") && context.sql.one(`SELECT 1 AS found FROM "${SPLIT_HIDDEN_TABLE}" WHERE "table_name" = ? AND "id" = ?`, namespace.table, op.id) !== undefined) {
        throw new RowMovedError(op.namespace, op.id);
      }
    }
    try {
      if (op.kind === "unique") {
        applyUnique(context.sql, context.seq, uniqueEntryOf(op), context.replay === true);
        applied += 1;
        continue;
      }
      // An adjust becomes a patch of the value it comes to, read here, inside
      // the transaction: the row rules then see that value like any update's.
      if (op.kind === "adjust" && findNamespace(op.namespace)?.attributes[op.field]?.stock) {
        applied += applyStock(context, op);
        continue;
      }
      const resolved = op.kind === "adjust" ? resolveAdjust(context, op) : op;
      if (resolved === null) continue;
      context.beforeOp?.(resolved);
      applied += applyOp(context, resolved);
    } catch (error) {
      throw toTxError(error, { txId: context.txId, opIndex });
    }
  }
  // What the rows' triggers noted: claimed or freed here, or left to the shards that own it.
  settleUnique(context.sql, context.seq, context.unique, context.replay === true);

  return applied;
}

/**
 * The patch an adjust amounts to now. Refuses a missing row and a result
 * outside `min`/`max`. A replay of the log skips a missing row, as it does
 * for a patch, and does not judge the bounds again: the write was judged
 * when it was made.
 */
function resolveAdjust(context: ApplyContext, op: ValidatedAdjustOp): ValidatedValuesOp | null {
  const namespace = findNamespace(op.namespace);
  if (!namespace) throw new TxError("unknown_namespace", `Unknown namespace "${op.namespace}".`);
  const row = context.sql.one<{ value: number | null }>(`SELECT ${quoteIdentifier(op.column)} AS "value" FROM ${quoteIdentifier(namespace.table)} WHERE "id" = ?`, op.id);
  if (row === undefined) {
    if (context.replay) return null;
    throw new TxError("not_found", `No "${namespace.apiName}" row with id "${op.id}" to update.`);
  }
  const current = typeof row.value === "number" ? row.value : 0;
  const next = current + op.by;
  if (!context.replay) {
    if (op.min !== undefined && next < op.min) throw new TxError("bound_exceeded", `"${namespace.apiName}.${op.field}" is ${current}; ${op.by} would take it below ${op.min}.`);
    if (op.max !== undefined && next > op.max) throw new TxError("bound_exceeded", `"${namespace.apiName}.${op.field}" is ${current}; +${op.by} would take it above ${op.max}.`);
  }
  return { kind: "patch", namespace: op.namespace, id: op.id, values: { [op.column]: next } };
}

/** The id of a shard's pool of one `t.stock()` quantity, in `$stock`. */
export function stockPoolId(model: string, row: string, field: string): string {
  return `${model}:${row}:${field}`;
}

/**
 * This shard's part of a `t.stock()` quantity: the row's own column when the
 * row is here, and the shard's pool row in `$stock`. A row a split has
 * handed to another shard, and not yet deleted here, is not here.
 */
export function stockHere(sql: SqlExecutor, namespace: NamespaceDefinition, id: string, field: string): { row: number | null; pool: number | null } {
  const column = toSnakeCase(field);
  const row = sql.one<{ value: number | null }>(
    `SELECT ${quoteIdentifier(column)} AS "value" FROM ${quoteIdentifier(namespace.table)} WHERE "id" = ? AND "id" NOT IN (SELECT "id" FROM "${SPLIT_HIDDEN_TABLE}" WHERE "table_name" = ?)`,
    id, namespace.table
  );
  const pools = findNamespace("$stock");
  const pool = pools === undefined ? undefined : sql.one<{ amount: number | null }>(`SELECT "amount" FROM ${quoteIdentifier(pools.table)} WHERE "id" = ? AND "id" NOT IN (SELECT "id" FROM "${SPLIT_HIDDEN_TABLE}" WHERE "table_name" = ?)`, stockPoolId(namespace.apiName, id, field), pools.table);
  return {
    row: row === undefined ? null : typeof row.value === "number" ? row.value : 0,
    pool: pool === undefined ? null : typeof pool.amount === "number" ? pool.amount : 0,
  };
}

/**
 * An adjust of a `t.stock()` field. It changes what this shard holds of the
 * quantity and never takes that below zero: the row's column when the row is
 * here (a pool this shard also holds is folded into it), the pool otherwise.
 * A shard with too little, or with no part at all, throws a StockError; the
 * room borrows from the other shards and runs the write again.
 */
/** The id of a hold's row in `$stock`. */
export function stockHoldId(model: string, row: string, field: string, hold: string): string {
  return `hold:${model}:${row}:${field}:${hold}`;
}

/** A hold's id, from its row's id and the row's model, row and field. */
export function holdIdOf(rowId: string, model: string, row: string, field: string): string {
  return rowId.slice(`hold:${model}:${row}:${field}:`.length);
}

/**
 * Confirms, releases, extends or expires a hold on this shard. Confirmed,
 * its units are gone for good; released or expired, they go back to this
 * shard's part, the row's column when the row is here; extended, it ends
 * later. An expiry, the engine's own, ends only a hold whose time was up
 * when the alarm ran (`at`), so one extended meanwhile stays.
 */
function applyHoldAction(context: ApplyContext, op: ValidatedAdjustOp, action: HoldAction, holdId: string): number {
  const namespace = findNamespace(op.namespace)!;
  const pools = findNamespace("$stock")!;
  const id = stockHoldId(namespace.apiName, op.id, op.field, holdId);
  // A hold a split has handed to another shard, and not yet deleted here, is
  // not here: ending it here as well would give its units back twice.
  const held = context.sql.one<{ amount: number; hold: string | null; until: number | null }>(`SELECT amount, hold, until FROM ${quoteIdentifier(pools.table)} WHERE "id" = ? AND "id" NOT IN (SELECT "id" FROM "${SPLIT_HIDDEN_TABLE}" WHERE "table_name" = ?)`, id, pools.table);
  if (action === "expire") {
    if (held === undefined || held.until === null || Number(held.until) > op.hold!.at!) return 0;
    applyOp(context, { kind: "delete", namespace: "$stock", id });
    returnStock(context, namespace, op, Number(held.amount));
    if (!context.replay) captureHoldExpired(context, namespace, op, holdId, held.hold, Number(held.amount));
    return 1;
  }
  // An end that has passed is an end, whether or not the alarm has run yet:
  // a hold cannot be brought back by extending it.
  const ended = held === undefined || (action === "extend" && held.until !== null && Number(held.until) <= context.now);
  if (ended) {
    if (context.replay) return 0;
    throw new TxError("hold_not_found", `No hold "${holdId}" on "${namespace.apiName}.${op.field}" of "${op.id}" here: it was confirmed, released or expired, or never taken in a transaction that lands where this one does.`);
  }
  if (action === "extend") {
    applyOp(context, { kind: "patch", namespace: "$stock", id, values: { until: op.hold!.until! } });
    return 1;
  }
  applyOp(context, { kind: "delete", namespace: "$stock", id });
  if (action === "release") returnStock(context, namespace, op, Number(held!.amount));
  return 1;
}

/**
 * Records a hold's expiry for webhooks and extensions, in the expiry's own
 * transaction, as the capture triggers record a row's change. Nothing is
 * recorded where no endpoint is configured (no capture table).
 */
function captureHoldExpired(context: ApplyContext, namespace: NamespaceDefinition, op: ValidatedAdjustOp, holdId: string, placed: string | null, amount: number): void {
  if (context.sql.one(`SELECT 1 AS found FROM sqlite_master WHERE type = 'table' AND name = ?`, WEBHOOK_CHANGES_TABLE) === undefined) return;
  const hold = { id: holdId, field: op.field, amount, ...(placed !== null && placed !== holdId ? { key: placed } : {}) };
  context.sql.exec(
    `INSERT INTO "${WEBHOOK_CHANGES_TABLE}" (seq, table_name, row_id, action, before, at) VALUES (?, ?, ?, 'hold_expired', ?, ?)`,
    context.seq, namespace.table, op.id, JSON.stringify(hold), context.now
  );
}

/** Adds units back to this shard's part of a quantity. */
function returnStock(context: ApplyContext, namespace: NamespaceDefinition, op: ValidatedAdjustOp, amount: number): void {
  if (!(amount > 0)) return;
  const here = stockHere(context.sql, namespace, op.id, op.field);
  if (here.row !== null) {
    const patch: ValidatedValuesOp = { kind: "patch", namespace: op.namespace, id: op.id, values: { [op.column]: here.row + amount } };
    context.beforeOp?.(patch);
    applyOp(context, patch);
  } else if (here.pool !== null) {
    applyOp(context, { kind: "patch", namespace: "$stock", id: stockPoolId(namespace.apiName, op.id, op.field), values: { amount: here.pool + amount } });
  } else {
    applyOp(context, { kind: "insert", namespace: "$stock", id: stockPoolId(namespace.apiName, op.id, op.field), values: { model: namespace.apiName, row: op.id, field: op.field, amount } });
  }
}

function applyStock(context: ApplyContext, op: ValidatedAdjustOp): number {
  const namespace = findNamespace(op.namespace)!;
  if (op.hold?.action !== undefined) return applyHoldAction(context, op, op.hold.action, op.hold.id);
  const holdRow = op.hold === undefined ? null : stockHoldId(namespace.apiName, op.id, op.field, op.hold.id);
  const stockTable = findNamespace("$stock")!.table;
  if (holdRow !== null && context.sql.one(`SELECT 1 AS found FROM ${quoteIdentifier(stockTable)} WHERE "id" = ? AND "id" NOT IN (SELECT "id" FROM "${SPLIT_HIDDEN_TABLE}" WHERE "table_name" = ?)`, holdRow, stockTable) !== undefined) {
    if (context.replay) return 0;
    throw new TxError("hold_exists", `There is already a hold "${op.hold!.id}" on "${namespace.apiName}.${op.field}" of "${op.id}".`);
  }
  const here = stockHere(context.sql, namespace, op.id, op.field);
  const need = (short: number): StockError => short > 0
    ? new StockError("bound_exceeded", `"${namespace.apiName}.${op.field}" has ${(here.row ?? 0) + (here.pool ?? 0)} left on this shard; ${-op.by} is more than that.`, { namespace: op.namespace, id: op.id, field: op.field, short })
    : new StockError("not_found", `No "${namespace.apiName}" row with id "${op.id}" to update.`, { namespace: op.namespace, id: op.id, field: op.field, short: 0 });
  if (here.row === null && here.pool === null) {
    if (context.replay) return 0;
    throw need(Math.max(0, -op.by));
  }
  const next = (here.row ?? 0) + (here.pool ?? 0) + op.by;
  if (next < 0 && !context.replay) throw need(-next);
  let applied = 0;
  if (here.row !== null) {
    const patch: ValidatedValuesOp = { kind: "patch", namespace: op.namespace, id: op.id, values: { [op.column]: next } };
    context.beforeOp?.(patch);
    applied += applyOp(context, patch);
  }
  // Written by the engine on the writer's behalf: the model's update rule,
  // a role, was the writer's permission to do this.
  if (here.pool !== null && (here.row === null || here.pool !== 0)) {
    applyOp(context, { kind: "patch", namespace: "$stock", id: stockPoolId(namespace.apiName, op.id, op.field), values: { amount: here.row === null ? next : 0 } });
    if (here.row === null) applied += 1;
  }
  // Held: the units leave this shard's part and wait in the hold's own row
  // until it ends. The `hold` column is what places it: its key when it was
  // given one, its id otherwise. The Worker routes by the same (route-tx.ts),
  // and a split moves the row by it (split.ts).
  if (holdRow !== null) {
    applyOp(context, { kind: "insert", namespace: "$stock", id: holdRow, values: { model: namespace.apiName, row: op.id, field: op.field, amount: -op.by, hold: op.hold!.key ?? op.hold!.id, until: op.hold!.until! } });
  }
  return applied;
}

function uniqueEntryOf(op: Extract<ValidatedOp, { kind: "unique" }>): Parameters<typeof applyUnique>[2] {
  return {
    id: op.id, model: op.model, field: op.field, value: op.value, row: op.row, claim: op.claim,
    ...(op.index === undefined ? {} : { kind: "index" as const, key: op.index.key, rowKey: op.index.rowKey }),
  };
}

function applyOp(context: ApplyContext, op: ValidatedOp): number {
  if (isLinkOp(op)) {
    return applyLink(context, op);
  }
  if (op.kind === "unique") {
    applyUnique(context.sql, context.seq, uniqueEntryOf(op), context.replay === true);
    return 1;
  }

  const namespace = findNamespace(op.namespace);
  if (!namespace) {
    throw new TxError(
      "unknown_namespace",
      `Unknown namespace "${op.namespace}".`
    );
  }

  switch (op.kind) {
    case "insert":
    case "patch":
    case "upsert":
    case "update":
    case "merge":
      return applyValues(context, op, namespace);
    case "adjust":
      throw new TxError("invalid_op", '"adjust" reached the apply step; it should have been resolved to a patch first.');
    case "patchMany":
    case "deleteMany":
      // expandBulkOps replaces these before anything is applied.
      throw new TxError(
        "invalid_op",
        `"${op.kind}" reached the apply step; it should have been resolved to rows first.`
      );
    case "delete": {
      const table = quoteIdentifier(namespace.table);
      const changes = context.sql.exec(
        `DELETE FROM ${table} WHERE "id" = ?`,
        op.id
      );
      return changes > 0 ? 1 : 0;
    }
  }
}

function applyValues(
  context: ApplyContext,
  op: ValidatedValuesOp,
  namespace: NamespaceDefinition
): number {
  const table = quoteIdentifier(namespace.table);
  const existing = context.sql.one(
    `SELECT 1 AS "present" FROM ${table} WHERE "id" = ? LIMIT 1`,
    op.id
  );

  if (existing === undefined) {
    if (op.kind === "patch") {
      if (context.replay) return 0;
      throw new TxError(
        "not_found",
        `No "${namespace.apiName}" row with id "${op.id}" to update.`
      );
    }
    return insertRow(
      context,
      op.kind === "upsert" && op.createValues !== undefined
        ? { ...op, values: op.createValues }
        : op,
      namespace,
      table
    );
  }

  if (op.kind === "insert" && !context.replay) {
    throw new TxError(
      "unique_violation",
      `A "${namespace.apiName}" row with id "${op.id}" already exists.`
    );
  }

  const columns = Object.keys(op.values);
  const assignments = columns.map((column) => `${quoteIdentifier(column)} = ?`);
  assignments.push(`"updated_at" = ?`, `"updated_seq" = ?`);

  const params: SqlValue[] = columns.map((column) => op.values[column]);
  params.push(context.now, context.seq, op.id);

  const changes = context.sql.exec(
    `UPDATE ${table} SET ${assignments.join(", ")} WHERE "id" = ?`,
    ...params
  );

  return changes > 0 ? 1 : 0;
}

function insertRow(
  context: ApplyContext,
  op: ValidatedValuesOp,
  namespace: NamespaceDefinition,
  table: string
): number {
  // A replayed insert was valid when it was written; a field made required
  // since then is filled by its column default instead.
  for (const column of context.replay ? [] : requiredColumns(namespace)) {
    if (!(column in op.values)) {
      throw new TxError(
        "invalid_op",
        `Insert into "${namespace.apiName}" requires attribute "${column}".`
      );
    }
  }

  const valueColumns = Object.keys(op.values);
  const columns = [
    "id",
    ...valueColumns,
    "created_at",
    "updated_at",
    "updated_seq",
  ];
  const placeholders = columns.map(() => "?").join(", ");
  const params: SqlValue[] = [
    op.id,
    ...valueColumns.map((column) => op.values[column]),
    context.now,
    context.now,
    context.seq,
  ];

  context.sql.exec(
    `INSERT INTO ${table} (${columns
      .map(quoteIdentifier)
      .join(", ")}) VALUES (${placeholders})`,
    ...params
  );

  return 1;
}

function applyLink(context: ApplyContext, op: ValidatedLinkOp): number {
  const childNamespace = findNamespace(op.childNamespace);
  if (!childNamespace) {
    throw new TxError(
      "unknown_namespace",
      `Unknown namespace "${op.childNamespace}".`
    );
  }

  const foreignKey = childNamespace.attributes[op.foreignKeyAttribute];
  if (!foreignKey) {
    throw new TxError(
      "unknown_link",
      `Link "${op.link}" has no foreign key attribute on "${op.childNamespace}".`
    );
  }

  if (op.kind === "unlink" && !foreignKey.optional) {
    throw new TxError(
      "foreign_key_violation",
      `Cannot unlink "${op.link}": "${op.childNamespace}.${op.foreignKeyAttribute}" is NOT NULL.`
    );
  }

  const table = quoteIdentifier(childNamespace.table);
  const child = context.sql.one(
    `SELECT 1 AS "present" FROM ${table} WHERE "id" = ? LIMIT 1`,
    op.childId
  );
  if (child === undefined) {
    throw new TxError(
      "not_found",
      `Cannot ${op.kind} "${op.link}": child row "${op.childId}" does not exist.`
    );
  }

  const foreignKeyColumn = quoteIdentifier(
    op.foreignKeyColumn || toSnakeCase(op.foreignKeyAttribute)
  );

  if (op.kind === "unlink") {
    // An unlink is a no-op unless the child currently points at this parent.
    // Nulling unconditionally would detach a child another client has already
    // moved to a different parent.
    const current = context.sql.one(
      `SELECT ${foreignKeyColumn} AS "fk" FROM ${table} WHERE "id" = ?`,
      op.childId
    );
    if (current === undefined) {
      throw new TxError(
        "not_found",
        `Cannot unlink "${op.link}": child row "${op.childId}" does not exist.`
      );
    }
    if (current.fk !== op.parentId) return 0;
  }

  const value: SqlValue = op.kind === "link" ? op.parentId : null;
  const changes = context.sql.exec(
    `UPDATE ${table} SET ${foreignKeyColumn} = ?, "updated_at" = ?, "updated_seq" = ? WHERE "id" = ?`,
    value,
    context.now,
    context.seq,
    op.childId
  );

  if (changes === 0) {
    throw new TxError(
      "not_found",
      `Cannot ${op.kind} "${op.link}": child row "${op.childId}" does not exist.`
    );
  }

  return 1;
}

/** Maps SQLite constraint failures onto the transaction error vocabulary. */
export function toTxError(error: unknown, context: ErrorContext = {}): TxError {
  if (error instanceof TxError) {
    const txId = error.txId ?? context.txId;
    const opIndex = error.opIndex ?? context.opIndex;
    if (error instanceof StockError) {
      return new StockError(error.code as "bound_exceeded" | "not_found", error.message, error.stock, { ...(txId === undefined ? {} : { txId }), ...(opIndex === undefined ? {} : { opIndex }) });
    }
    return new TxError(error.code, error.message, {
      ...(txId === undefined ? {} : { txId }),
      ...(opIndex === undefined ? {} : { opIndex }),
    });
  }

  const message = error instanceof Error ? error.message : String(error);

  if (/UNIQUE constraint failed/i.test(message)) {
    return new TxError("unique_violation", message, context);
  }
  if (/FOREIGN KEY constraint failed/i.test(message)) {
    return new TxError("foreign_key_violation", message, context);
  }
  if (/NOT NULL constraint failed|CHECK constraint failed/i.test(message)) {
    return new TxError("invalid_value", message, context);
  }

  return new TxError("storage_error", message, context);
}

/**
 * Registry identifiers are trusted, but quoting still validates the shape so a
 * future registry mistake cannot inject SQL.
 */
export function quoteIdentifier(identifier: string): string {
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(identifier)) {
    throw new TxError(
      "storage_error",
      `Invalid SQL identifier "${identifier}".`
    );
  }
  return `"${identifier}"`;
}
