/**
 * Splitting a shard (ADR 0002, phase 1, step 4b).
 *
 * A split hands the upper part of one shard's hash range to a new shard. The
 * source shard runs it, one step at a time, keeping where it got to in
 * `_tapedb_split` so a split that stopped part-way resumes when it is asked
 * again:
 *
 * 1. `copying`: the shard goes on taking writes. Rows whose partition key
 *    hashes into the moving range, and every write receipt, are copied to
 *    the new shard in batches, while triggers note each row written
 *    meanwhile; those are sent again, as they then are, until few are left.
 *    The new shard is in no directory yet and answers `moved` to requests.
 * 2. `fencing`: writes to the source wait (503, retried by clients) for the
 *    last noted rows and the receipts written since the split began.
 * 3. `published`: the new directory is stored with the next epoch, every
 *    shard reads it, and the source closes its sockets as moved. Until the
 *    moved rows are gone from the source it answers every request 503, so no
 *    read sees a row on both shards.
 * 4. The source deletes the moved rows and the split ends.
 *
 * Every change on either side is a transaction in its shard's log, as raw
 * stored rows (`state:row`, `state:delete`), so recovery from R2 rebuilds it.
 *
 * Personal fields move as the ciphertext they are stored as: their keys are
 * the workspace's, in R2, so the new shard opens them, and erasing a subject
 * reaches every shard (workspace-room.ts). Auth profiles are on every shard,
 * so the new shard gets all of them and the source keeps its own.
 *
 * A moved row is not a change. Webhooks and extensions hear nothing of it,
 * the log's readers skip it (`moved`), and its audit history goes with it.
 * The new shard counts its sequence from above the source's, so a row's
 * `updatedSeq` only ever goes up.
 *
 * The vector index is the workspace's, and a vector's id does not name a
 * shard, so vectors stay where they are: the new shard takes over each moved
 * row's index state, and the source forgets it without deleting the vector.
 *
 * Not yet carried across: files attached to rows, and relations between
 * rows that are not placed together. A workspace that
 * uses any of them is refused.
 */

import { AUDIT_OF_ROW, auditRowKey } from "../engine/audit";
import { appendLogEntry } from "../engine/tx-pipeline";
import { LogWriter } from "../engine/tx-log";
import { opsHash } from "../engine/tx-hash";
import { NAMESPACES, toSnakeCase } from "../engine/registry";
import type { DeploymentConfig } from "../engine/config";
import type { SqlExecutor, SqlRow, SqlValue } from "../engine/tx-sql";
import { parseShardName, shardName } from "../engine/r2-keys";
import { HASH_SPACE, type ShardDirectory, hashKey, routingKey, shardForHash, shardsOf } from "./directory";
import { REPLICATED_MODELS, type ReadGraph } from "./read-fanout";
import { forgetUniqueNotes, GINDEX_NAMESPACE, GINDEX_TABLE, UNIQUE_NAMESPACE, UNIQUE_TABLE } from "../engine/tx-unique";
import { SPLIT_HIDDEN_TABLE } from "../engine/query-compile";

export type SplitErrorCode = "split_unsupported" | "invalid_split" | "split_conflict" | "shard_splitting";

export class SplitError extends Error {
  constructor(readonly code: SplitErrorCode, message: string) {
    super(message);
    this.name = "SplitError";
  }
}

/** Rows read from the source per pass, and sent to the new shard per call. */
export const SPLIT_BATCH_ROWS = 500;

export const SPLIT_TABLE = "_tapedb_split";

/** Each model's partition column, by model name: what the Worker routes by. */
/**
 * Each model's partition column, by model; with `{ column, buckets }` for a
 * model whose key is spread over buckets. A record written before buckets
 * holds only columns.
 */
export type SplitPlacements = Readonly<Record<string, string | { readonly column: string; readonly buckets: number }>>;

/** Where a row of `model` is placed: its column, and buckets if it has them. */
export function placementOf(placements: SplitPlacements, model: string): { column: string; buckets?: number } {
  const placement = placements[model];
  if (placement === undefined) return { column: "id" };
  return typeof placement === "string" ? { column: placement } : { column: placement.column, buckets: placement.buckets };
}

/** The hash a row is placed by, from its key and id. */
export function rowHash(placements: SplitPlacements, model: string, key: string, id: string): number {
  return hashKey(routingKey(key, id, placementOf(placements, model).buckets));
}

export interface SplitRecord {
  /**
   * `copying`: rows are copied while the shard takes writes, and triggers
   * note every row written meanwhile. `fencing`: writes wait while the last
   * of those rows go across. `published`: the directory names the new shard
   * and this shard is telling the others. `dropping`: it serves again, with
   * the rows it gave away hidden from reads, and deletes them a batch at a time.
   */
  readonly state: "copying" | "fencing" | "published" | "dropping" | "scrubbing";
  /**
   * `scrubbing` only: where the scan for rows this shard does not own has
   * got to (a table index and the last id read).
   */
  readonly cursor?: { table: number; after: string };
  /**
   * Names this copy to the new shard, which keeps it in its SQLite and not
   * in its log. A new shard that lost its storage no longer has it, refuses
   * the next batch, and the copy starts again from nothing.
   */
  readonly session?: string;
  /** The source's sequence when the split began; receipts after it are sent again at the fence. */
  readonly startSeq?: number;
  /**
   * True while everything the new shard lacks is noted in the dirty table.
   * False from the moment notes are taken to be sent until they arrived, and
   * before the first full copy: a split resumed with it false copies
   * everything again.
   */
  readonly passed?: boolean;
  /** Each model's partition column, kept so the shard can go on with the split by itself. */
  readonly placements?: SplitPlacements;
  readonly target: string;
  /** The source's range before the split: [from, to). */
  readonly from: number;
  readonly to: number;
  /** The first hash the new shard owns. */
  readonly at: number;
  /** The directory stored at `published`. */
  readonly epoch?: number;
  /**
   * The directory this split stores, kept from before it is stored: a split
   * that stopped between the two finds it, and does not plan another.
   */
  readonly next?: ShardDirectory;
  /**
   * True once `next` is in R2. It is stored before writes are held, while the
   * new shard still answers every request "retry shortly" until this shard
   * releases it at the fence; so the fence holds writes only for the last
   * rows to go across. A record written before 0.6.9 has neither, and stores
   * the directory inside the fence as it did then.
   */
  readonly stored?: boolean;
}


/**
 * Why rows of this schema cannot be split yet: a relation between rows that
 * may land on different shards. A child is placed with its parent only when
 * it is partitioned by that relation and the parent is placed by its id.
 */
export function colocationProblems(graph: ReadGraph): string[] {
  const problems: string[] = [];
  for (const [name, model] of Object.entries(graph)) {
    for (const [label, relation] of Object.entries(model.relations)) {
      if (relation.kind !== "belongsTo") continue;
      if (REPLICATED_MODELS.has(relation.target)) continue;
      const target = graph[relation.target];
      if (model.partitionColumn === relation.foreignKey && target?.partitionColumn === "id") continue;
      problems.push(`${name}.${label} links to ${relation.target} rows that may live on another shard; partition ${name} by ${label} to keep them together`);
    }
  }
  return problems;
}

/** What a split of `shard` at `at` would do: its range, the new shard and the next directory. */
export function planSplit(directory: ShardDirectory, shard: string, at?: number): { from: number; to: number; at: number; target: string; next: ShardDirectory } {
  const index = directory.ranges.findIndex((range) => range.shard === shard);
  if (index < 0) throw new SplitError("invalid_split", `"${shard}" is not a shard of this workspace.`);
  if (directory.ranges.filter((range) => range.shard === shard).length > 1) throw new SplitError("invalid_split", `"${shard}" owns more than one range; split one of them by naming its start with "at".`);
  const from = directory.ranges[index]!.from;
  const to = directory.ranges[index + 1]?.from ?? HASH_SPACE;
  const point = at ?? from + Math.floor((to - from) / 2);
  if (!Number.isInteger(point) || point <= from || point >= to) throw new SplitError("invalid_split", `"at" must be a hash inside ${shard}'s range, above ${from} and below ${to}.`);
  const used = shardsOf(directory).map((name) => parseShardName(name)?.shard ?? 0);
  const target = shardName(directory.workspaceId, Math.max(0, ...used) + 1);
  const ranges = [...directory.ranges];
  ranges.splice(index + 1, 0, { from: point, shard: target });
  return { from, to, at: point, target, next: { workspaceId: directory.workspaceId, epoch: directory.epoch + 1, ranges } };
}

/**
 * Where to split [from, to) so each side gets about half the rows: the
 * median hash of a sample of the rows' partition keys. A key with many rows
 * counts once per row, so a heavy key pulls the point towards itself. Null
 * when the rows share too few keys to divide (one key cannot be split).
 */
export function balancedSplitPoint(sql: SqlExecutor, placements: SplitPlacements, from: number, to: number, perTable = 4_000): number | null {
  const hashes: number[] = [];
  for (const { model, table } of parentFirst(sql)) {
    if (REPLICATED_MODELS.has(model)) continue;
    const column = toSnakeCase(placementOf(placements, model).column);
    for (const row of sql.all<{ id: SqlValue; key: SqlValue }>(`SELECT id, "${column}" AS key FROM "${table}" LIMIT ?`, perTable)) {
      if (row.key === null || row.key === undefined) continue;
      const hash = rowHash(placements, model, String(row.key), String(row.id));
      if (hash >= from && hash < to) hashes.push(hash);
    }
  }
  if (hashes.length < 2) return null;
  hashes.sort((a, b) => a - b);
  const median = hashes[Math.floor(hashes.length / 2)]!;
  // The new shard owns [at, to): `at` must leave something on each side.
  if (median <= hashes[0]! || median <= from) return null;
  return median;
}

export function readSplit(sql: SqlExecutor): SplitRecord | null {
  // Created by the first split only, so a shard that never split has no such table.
  if (!sql.one(`SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?`, SPLIT_TABLE)) return null;
  const row = sql.one<{ data: string }>(`SELECT data FROM "${SPLIT_TABLE}" WHERE id = 1`);
  return row ? (JSON.parse(row.data) as SplitRecord) : null;
}

export function writeSplit(sql: SqlExecutor, record: SplitRecord | null): void {
  sql.exec(`CREATE TABLE IF NOT EXISTS "${SPLIT_TABLE}" (id INTEGER PRIMARY KEY CHECK (id = 1), data TEXT NOT NULL)`);
  if (record === null) sql.exec(`DELETE FROM "${SPLIT_TABLE}"`);
  else sql.exec(`INSERT OR REPLACE INTO "${SPLIT_TABLE}" (id, data) VALUES (1, ?)`, JSON.stringify(record));
}

/**
 * Tables in an order where a parent comes before the rows that reference it,
 * and last the index of unique values (tx-unique.ts), whose rows are placed
 * by their own id and move like any row.
 */
function parentFirst(sql?: SqlExecutor): Array<{ model: string; table: string }> {
  const remaining = Object.entries(NAMESPACES).map(([model, namespace]) => ({ model, table: namespace.table, refs: Object.values(namespace.attributes).map((a) => a.references?.table).filter((t): t is string => !!t && t !== namespace.table) }));
  const done = new Set<string>();
  const order: Array<{ model: string; table: string }> = [];
  while (remaining.length > 0) {
    let ready = remaining.filter((entry) => entry.refs.every((ref) => done.has(ref) || !remaining.some((other) => other.table === ref)));
    if (ready.length === 0) ready = [...remaining];
    for (const entry of ready) {
      order.push({ model: entry.model, table: entry.table });
      done.add(entry.table);
      remaining.splice(remaining.indexOf(entry), 1);
    }
  }
  if (sql !== undefined && hasTable(sql, UNIQUE_TABLE)) order.push({ model: UNIQUE_NAMESPACE, table: UNIQUE_TABLE });
  if (sql !== undefined && hasTable(sql, GINDEX_TABLE)) order.push({ model: GINDEX_NAMESPACE, table: GINDEX_TABLE });
  return order;
}

export const SPLIT_DIRTY_TABLE = "_tapedb_split_dirty";
/** The ids of rows sent to the new shard so far; becomes the hidden table when the split is published. */
export const SPLIT_MOVING_TABLE = "_tapedb_split_moving";

/** Starts the list of moving rows afresh, for a full copy. */
export function resetMoving(sql: SqlExecutor): void {
  sql.exec(`DROP TABLE IF EXISTS "${SPLIT_MOVING_TABLE}"`);
  sql.exec(`CREATE TABLE "${SPLIT_MOVING_TABLE}" (table_name TEXT NOT NULL, id TEXT NOT NULL, PRIMARY KEY (table_name, id)) WITHOUT ROWID`);
}

/** Rows of a model every shard keeps are copied, never given away. */
function replicatedTables(): Set<string> {
  return new Set(Object.entries(NAMESPACES).filter(([model]) => REPLICATED_MODELS.has(model)).map(([, namespace]) => namespace.table));
}

export function noteMoving(sql: SqlExecutor, rows: ReadonlyArray<{ table: string; id: string }>): void {
  const kept = replicatedTables();
  for (const { table, id } of rows) if (!kept.has(table)) sql.exec(`INSERT OR IGNORE INTO "${SPLIT_MOVING_TABLE}" (table_name, id) VALUES (?, ?)`, table, id);
}

/**
 * The moving rows become the hidden rows: from here every top-level read on
 * this shard leaves them out (query-compile.ts), so the shard can serve
 * while it deletes them. A rename, so it costs the same for ten rows or ten
 * million. Run in the transaction that records the split as published.
 */
export function hideMoving(sql: SqlExecutor): void {
  sql.exec(`DROP TABLE "${SPLIT_HIDDEN_TABLE}"`);
  sql.exec(`ALTER TABLE "${SPLIT_MOVING_TABLE}" RENAME TO "${SPLIT_HIDDEN_TABLE}"`);
}

/** The next hidden rows to delete, children's tables before their parents'. */
export function hiddenBatch(sql: SqlExecutor, limit = SPLIT_BATCH_ROWS): Array<{ table: string; id: string }> {
  for (const { table } of parentFirst(sql).reverse()) {
    const ids = sql.all<{ id: string }>(`SELECT id FROM "${SPLIT_HIDDEN_TABLE}" WHERE table_name = ? LIMIT ?`, table, limit);
    if (ids.length > 0) return ids.map(({ id }) => ({ table, id }));
  }
  // A table no longer in the schema: nothing of it is left to delete.
  sql.exec(`DELETE FROM "${SPLIT_HIDDEN_TABLE}"`);
  return [];
}

/** Deletes a batch of hidden rows and takes them off the list, in one logged transaction. */
export function dropHidden(sql: SqlExecutor, config: DeploymentConfig, rows: ReadonlyArray<{ table: string; id: string }>): void {
  sql.transactionSync(() => {
    // dropRows deletes in reverse, for a batch that lists parents first.
    dropRows(sql, config, [...rows].reverse());
    for (const { table, id } of rows) sql.exec(`DELETE FROM "${SPLIT_HIDDEN_TABLE}" WHERE table_name = ? AND id = ?`, table, id);
  });
}

/**
 * Notes every row written while a split copies: triggers on each model's
 * table record the row's id and partition key, and whether it was deleted.
 * The key is kept because a deleted row no longer has one to read.
 */
export function installDirtyCapture(sql: SqlExecutor, placements: SplitPlacements): void {
  sql.exec(`CREATE TABLE IF NOT EXISTS "${SPLIT_DIRTY_TABLE}" (table_name TEXT NOT NULL, id TEXT NOT NULL, key TEXT, deleted INTEGER NOT NULL, PRIMARY KEY (table_name, id)) WITHOUT ROWID`);
  installReceiptCapture(sql);
  const captured = [...Object.entries(NAMESPACES).map(([model, namespace]) => ({ model, table: namespace.table })), ...(hasTable(sql, UNIQUE_TABLE) ? [{ model: UNIQUE_NAMESPACE, table: UNIQUE_TABLE }] : []), ...(hasTable(sql, GINDEX_TABLE) ? [{ model: GINDEX_NAMESPACE, table: GINDEX_TABLE }] : [])];
  for (const { model, table } of captured) {
    const column = toSnakeCase(placementOf(placements, model).column);
    const note = (row: "NEW" | "OLD", deleted: 0 | 1) =>
      `INSERT OR REPLACE INTO "${SPLIT_DIRTY_TABLE}" (table_name, id, key, deleted) VALUES ('${table.replace(/'/g, "''")}', ${row}.id, CAST(${row}."${column}" AS TEXT), ${deleted});`;
    sql.exec(`CREATE TRIGGER IF NOT EXISTS "_tapedb_split_ai_${table}" AFTER INSERT ON "${table}" BEGIN ${note("NEW", 0)} END`);
    sql.exec(`CREATE TRIGGER IF NOT EXISTS "_tapedb_split_au_${table}" AFTER UPDATE ON "${table}" BEGIN ${note("NEW", 0)} END`);
    sql.exec(`CREATE TRIGGER IF NOT EXISTS "_tapedb_split_ad_${table}" AFTER DELETE ON "${table}" BEGIN ${note("OLD", 1)} END`);
  }
}

/** Receipts written while a split copies, noted by a trigger so the fence need not search for them. */
export const SPLIT_RECEIPTS_TABLE = "_tapedb_split_receipts";

function installReceiptCapture(sql: SqlExecutor): void {
  sql.exec(`CREATE TABLE IF NOT EXISTS "${SPLIT_RECEIPTS_TABLE}" (id TEXT PRIMARY KEY NOT NULL) WITHOUT ROWID`);
  sql.exec(`CREATE TRIGGER IF NOT EXISTS "_tapedb_split_ai__tx_receipts" AFTER INSERT ON "_tx_receipts" BEGIN INSERT OR IGNORE INTO "${SPLIT_RECEIPTS_TABLE}" (id) VALUES (NEW.id); END`);
}

/** Takes up to `limit` noted receipts, removing the notes in the same step. */
export function takeReceipts(sql: SqlExecutor, limit = SPLIT_BATCH_ROWS): Array<{ id: string; ops_hash: SqlValue; at: SqlValue }> {
  return sql.transactionSync(() => {
    const noted = sql.all<{ id: string }>(`SELECT id FROM "${SPLIT_RECEIPTS_TABLE}" LIMIT ?`, limit);
    const receipts: Array<{ id: string; ops_hash: SqlValue; at: SqlValue }> = [];
    for (const { id } of noted) {
      sql.exec(`DELETE FROM "${SPLIT_RECEIPTS_TABLE}" WHERE id = ?`, id);
      const receipt = sql.one<{ id: string; ops_hash: SqlValue; at: SqlValue }>(`SELECT id, ops_hash, at FROM "_tx_receipts" WHERE id = ?`, id);
      if (receipt) receipts.push(receipt);
    }
    return receipts;
  });
}

export function removeDirtyCapture(sql: SqlExecutor): void {
  for (const trigger of sql.all<{ name: string }>(`SELECT name FROM sqlite_master WHERE type = 'trigger' AND name GLOB '_tapedb_split_a[iud]_*'`)) {
    sql.exec(`DROP TRIGGER IF EXISTS "${trigger.name}"`);
  }
  sql.exec(`DROP TABLE IF EXISTS "${SPLIT_DIRTY_TABLE}"`);
  sql.exec(`DROP TABLE IF EXISTS "${SPLIT_RECEIPTS_TABLE}"`);
}

/** Rows and receipts noted and not yet sent. */
export function dirtyCount(sql: SqlExecutor): number {
  return (sql.one<{ n: number }>(`SELECT COUNT(*) AS n FROM "${SPLIT_DIRTY_TABLE}"`)?.n ?? 0)
    + (sql.one<{ n: number }>(`SELECT COUNT(*) AS n FROM "${SPLIT_RECEIPTS_TABLE}"`)?.n ?? 0);
}

/**
 * Takes up to `limit` notes: the rows of the moving range written since they
 * were copied, as they are now, and the ids of those deleted. The notes are
 * removed in the same step, so a row written again afterwards is noted again.
 */
export function takeDirty(sql: SqlExecutor, at: number, to: number, limit = SPLIT_BATCH_ROWS, placements: SplitPlacements = {}): { rows: Array<{ table: string; row: SqlRow }>; deletes: Array<{ table: string; id: string }>; taken: number } {
  const replicated = new Set(Object.entries(NAMESPACES).filter(([model]) => REPLICATED_MODELS.has(model)).map(([, namespace]) => namespace.table));
  const modelOf = new Map([...Object.entries(NAMESPACES).map(([model, namespace]) => [namespace.table, model] as const), [UNIQUE_TABLE, UNIQUE_NAMESPACE] as const, [GINDEX_TABLE, GINDEX_NAMESPACE] as const]);
  return sql.transactionSync(() => {
    const notes = sql.all<{ table_name: string; id: string; key: string | null; deleted: number }>(`SELECT table_name, id, key, deleted FROM "${SPLIT_DIRTY_TABLE}" LIMIT ?`, limit);
    const rows: Array<{ table: string; row: SqlRow }> = [];
    const deletes: Array<{ table: string; id: string }> = [];
    for (const note of notes) {
      sql.exec(`DELETE FROM "${SPLIT_DIRTY_TABLE}" WHERE table_name = ? AND id = ?`, note.table_name, note.id);
      if (!replicated.has(note.table_name)) {
        if (note.key === null) continue;
        const hash = rowHash(placements, modelOf.get(note.table_name) ?? "", note.key, note.id);
        if (hash < at || hash >= to) continue;
      }
      const row = note.deleted ? undefined : sql.one(`SELECT * FROM "${note.table_name}" WHERE id = ?`, note.id);
      if (row) rows.push({ table: note.table_name, row });
      else {
        deletes.push({ table: note.table_name, id: note.id });
        sql.exec(`DELETE FROM "${SPLIT_MOVING_TABLE}" WHERE table_name = ? AND id = ?`, note.table_name, note.id);
      }
    }
    // Parents before children, as the full copy sends them.
    const order = new Map(parentFirst(sql).map((entry, index) => [entry.table, index]));
    rows.sort((a, b) => (order.get(a.table) ?? 0) - (order.get(b.table) ?? 0));
    noteMoving(sql, rows.map(({ table, row }) => ({ table, id: String(row.id) })));
    deletes.sort((a, b) => (order.get(b.table) ?? 0) - (order.get(a.table) ?? 0));
    return { rows, deletes, taken: notes.length };
  });
}

export interface MovingBatch {
  readonly rows: Array<{ table: string; row: SqlRow }>;
  /** Where the next batch starts: a table index and the last id read in it, or null when done. */
  readonly next: { table: number; after: string } | null;
}

/**
 * The next batch of rows whose partition key hashes into [at, to), parents
 * first. Reads up to `SPLIT_BATCH_ROWS` rows per call, moving or not. A
 * replicated model (auth profiles) is copied whole and never dropped.
 */
export function movingRows(sql: SqlExecutor, placements: SplitPlacements, at: number, to: number, cursor: { table: number; after: string }, mode: "copy" | "drop" = "copy"): MovingBatch {
  const tables = parentFirst(sql);
  const rows: Array<{ table: string; row: SqlRow }> = [];
  for (let index = cursor.table; index < tables.length; index += 1) {
    const { model, table } = tables[index]!;
    const replicated = REPLICATED_MODELS.has(model);
    if (replicated && mode === "drop") continue;
    const column = toSnakeCase(placementOf(placements, model).column);
    const after = index === cursor.table ? cursor.after : "";
    const read = sql.all(`SELECT * FROM "${table}" WHERE id > ? ORDER BY id LIMIT ?`, after, SPLIT_BATCH_ROWS);
    for (const row of read) {
      if (replicated) { rows.push({ table, row }); continue; }
      const key = row[column];
      if (key === null || key === undefined) continue;
      const hash = rowHash(placements, model, String(key), String(row.id));
      if (hash >= at && hash < to) rows.push({ table, row });
    }
    if (read.length === SPLIT_BATCH_ROWS) return { rows, next: { table: index, after: String(read[read.length - 1]!.id) } };
    if (rows.length >= SPLIT_BATCH_ROWS) return { rows, next: { table: index + 1, after: "" } };
  }
  return { rows, next: null };
}

/** A batch of receipts, by id, after `after`. */
export function receiptBatch(sql: SqlExecutor, after: string): Array<{ id: string; ops_hash: SqlValue; at: SqlValue }> {
  return sql.all<{ id: string; ops_hash: SqlValue; at: SqlValue }>(`SELECT id, ops_hash, at FROM "_tx_receipts" WHERE id > ? ORDER BY id LIMIT ?`, after, SPLIT_BATCH_ROWS);
}

export interface AuditRow extends SqlRow {
  id: string; table_name: string; row_id: string; seq: number; at: number; user_id: string | null; role: number | null; action: string;
}

export interface SplitBatch {
  readonly rows: ReadonlyArray<{ table: string; row: SqlRow }>;
  readonly receipts?: ReadonlyArray<{ id: string; ops_hash: SqlValue; at: SqlValue }>;
  /** The audit history of rows already copied (`defineTapeDB({ audit: true })`). */
  readonly audit?: ReadonlyArray<AuditRow>;
  /**
   * The source's sequence when the split began. The new shard counts from
   * above it, so a moved row's `updatedSeq` never goes backwards and its
   * audit entries, which keep the sequence they were written at, cannot
   * collide with a later write here.
   */
  readonly floor?: number;
  /**
   * What the vector index already holds for rows of this batch (the digest
   * the provider accepted). With it the new shard can match the index's
   * candidates to its rows at once, and does not send an unchanged vector again.
   */
  readonly vectorState?: ReadonlyArray<SqlRow>;
  /** Rows copied earlier that were deleted on the source since. */
  readonly deletes?: ReadonlyArray<{ table: string; id: string }>;
  /** The copy this batch belongs to (SplitRecord.session). */
  readonly session?: string;
  /**
   * With `reset`: the new shard answers every request "retry shortly" until
   * the source releases it (`releaseReceiving`), even once a directory names
   * it. The source stores the directory before its last rows go across.
   */
  readonly hold?: boolean;
  /** The source's last batch: the new shard serves from when it is stored. */
  readonly release?: boolean;
  /**
   * The first batch of a full copy: the new shard empties its model tables
   * first. It is in no directory, so whatever it holds is left from a copy
   * that was abandoned, and rows deleted on the source since would stay.
   */
  readonly reset?: boolean;
}

export const SPLIT_SESSION_TABLE = "_tapedb_split_session";
/** On a new shard: the copy it is still taking, and serves nothing until released. */
export const SPLIT_RECEIVING_TABLE = "_tapedb_split_receiving";

/** True while this new shard takes a copy it must not serve yet (SplitBatch.hold). */
export function splitReceiving(sql: SqlExecutor): boolean {
  return hasTable(sql, SPLIT_RECEIVING_TABLE) && sql.one<{ id: string }>(`SELECT id FROM "${SPLIT_RECEIVING_TABLE}" LIMIT 1`) !== undefined;
}

/** The source took its last rows across: this shard serves from now. */
export function releaseReceiving(sql: SqlExecutor): void {
  if (hasTable(sql, SPLIT_RECEIVING_TABLE)) sql.exec(`DELETE FROM "${SPLIT_RECEIVING_TABLE}"`);
}

/** True when this shard is taking the copy `session`. */
export function inSplitSession(sql: SqlExecutor, session: string | undefined): boolean {
  if (session === undefined) return true;
  if (!hasTable(sql, SPLIT_SESSION_TABLE)) return false;
  return sql.one<{ id: string }>(`SELECT id FROM "${SPLIT_SESSION_TABLE}"`)?.id === session;
}

/**
 * Rows this shard holds that the directory gives to another shard: after a
 * restore from R2 that reached back before a split finished deleting them.
 * Scans from `cursor`, lists what it finds as hidden, and returns where to
 * go on from, or null at the end.
 */
export function hideForeignRows(sql: SqlExecutor, placements: SplitPlacements, directory: ShardDirectory, shard: string, cursor: { table: number; after: string }): { table: number; after: string } | null {
  const tables = parentFirst(sql);
  for (let index = cursor.table; index < tables.length; index += 1) {
    const { model, table } = tables[index]!;
    if (REPLICATED_MODELS.has(model)) continue;
    const column = toSnakeCase(placementOf(placements, model).column);
    const read = sql.all(`SELECT id, "${column}" AS key FROM "${table}" WHERE id > ? ORDER BY id LIMIT ?`, index === cursor.table ? cursor.after : "", SPLIT_BATCH_ROWS);
    for (const row of read) {
      if (row.key === null || row.key === undefined) continue;
      if (shardForHash(directory, rowHash(placements, model, String(row.key), String(row.id))) !== shard) sql.exec(`INSERT OR IGNORE INTO "${SPLIT_HIDDEN_TABLE}" (table_name, id) VALUES (?, ?)`, table, String(row.id));
    }
    if (read.length === SPLIT_BATCH_ROWS) return { table: index, after: String(read[read.length - 1]!.id) };
    if (index + 1 < tables.length) return { table: index + 1, after: "" };
  }
  return null;
}

const hasTable = (sql: SqlExecutor, name: string): boolean => sql.one(`SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?`, name) !== undefined;

/** The vector index's accepted state for these rows, for the new shard. */
export function vectorStateOf(sql: SqlExecutor, rows: ReadonlyArray<{ table: string; id: string }>): SqlRow[] {
  if (!hasTable(sql, "_vector_state")) return [];
  const models = new Map(Object.entries(NAMESPACES).map(([model, namespace]) => [namespace.table, model]));
  return rows.flatMap(({ table, id }) => sql.all(`SELECT model, row_id, digest, mutation_id, updated_at FROM "_vector_state" WHERE model = ? AND row_id = ?`, models.get(table) ?? "", id));
}

/** A moving row is not a change: nothing a write would report is kept for the split's own writes. */
function forgetSplitWrites(sql: SqlExecutor, seq: number): void {
  sql.exec(`DELETE FROM "_tx_audit" WHERE seq = ?`, seq);
  if (sql.one(`SELECT name FROM sqlite_master WHERE type = 'table' AND name = '_webhook_changes'`)) sql.exec(`DELETE FROM "_webhook_changes" WHERE seq = ?`, seq);
}

/**
 * On the new shard: stores copied rows, receipts and audit history as one
 * logged transaction. Rows take this transaction's sequence, so the new
 * shard's subscriptions and history count from its own log; a receipt points
 * at it too, so a retried write is recognised here and answered with a
 * sequence this shard has reached. Copying the same batch again replaces it.
 * Ops carry `moved`, so a reader of the log does not report an insert.
 */
export function acceptRows(sql: SqlExecutor, config: DeploymentConfig, batch: SplitBatch): number {
  const tables = new Set([...Object.values(NAMESPACES).map((namespace) => namespace.table), ...(hasTable(sql, UNIQUE_TABLE) ? [UNIQUE_TABLE] : []), ...(hasTable(sql, GINDEX_TABLE) ? [GINDEX_TABLE] : [])]);
  return sql.transactionSync(() => {
    sql.exec("PRAGMA defer_foreign_keys = ON");
    if (batch.floor !== undefined && batch.floor > 0) {
      sql.exec(`INSERT OR IGNORE INTO "_tx_state" ("id", high_water_seq) VALUES (1, 0)`);
      sql.exec(`UPDATE "_tx_state" SET high_water_seq = MAX(high_water_seq, ?) WHERE "id" = 1`, batch.floor);
    }
    const now = Date.now();
    const seq = appendLogEntry(sql, { clientTxId: null, ops: "[]", opsHash: opsHash([]), at: now }, config);
    const log = new LogWriter(sql, seq, config.logPartBytes);
    log.push({ op: "state:begin" });
    if (batch.reset) {
      for (const { table } of parentFirst(sql).reverse()) {
        log.push({ op: "state:truncate", table, moved: true });
        sql.exec(`DELETE FROM "${table}"`);
      }
      // Nothing those deletes queued may go out: the vectors, and any change
      // to report, belong to rows another shard still holds.
      for (const table of ["_vector_queue", "_vector_state", "_personal_changes"]) if (hasTable(sql, table)) sql.exec(`DELETE FROM "${table}"`);
      sql.exec(`CREATE TABLE IF NOT EXISTS "${SPLIT_SESSION_TABLE}" (id TEXT NOT NULL)`);
      sql.exec(`DELETE FROM "${SPLIT_SESSION_TABLE}"`);
      if (batch.session !== undefined) sql.exec(`INSERT INTO "${SPLIT_SESSION_TABLE}" (id) VALUES (?)`, batch.session);
      sql.exec(`CREATE TABLE IF NOT EXISTS "${SPLIT_RECEIVING_TABLE}" (id TEXT NOT NULL)`);
      sql.exec(`DELETE FROM "${SPLIT_RECEIVING_TABLE}"`);
      if (batch.hold) sql.exec(`INSERT INTO "${SPLIT_RECEIVING_TABLE}" (id) VALUES (?)`, batch.session ?? "");
    }
    const columnsOf = new Map<string, Set<string>>();
    for (const { table, row } of batch.rows) {
      if (!tables.has(table)) throw new SplitError("invalid_split", `"${table}" is not a table of this schema.`);
      let allowed = columnsOf.get(table);
      if (!allowed) {
        allowed = new Set(sql.all<{ name: string }>(`PRAGMA table_info("${table}")`).map((column) => column.name));
        columnsOf.set(table, allowed);
      }
      const stored: SqlRow = { ...row, updated_seq: seq };
      const columns = Object.keys(stored);
      for (const column of columns) if (!allowed.has(column)) throw new SplitError("invalid_split", `"${table}" has no column "${column}"; the shards run different schemas.`);
      log.push({ op: "state:row", table, row: stored, created: true, moved: true });
      sql.exec(`INSERT OR REPLACE INTO "${table}" (${columns.map((c) => `"${c}"`).join(",")}) VALUES (${columns.map(() => "?").join(",")})`, ...columns.map((c) => stored[c]!));
    }
    for (const { table, id } of batch.deletes ?? []) {
      if (!tables.has(table)) throw new SplitError("invalid_split", `"${table}" is not a table of this schema.`);
      log.push({ op: "state:delete", table, id, moved: true });
      sql.exec(`DELETE FROM "${table}" WHERE id = ?`, id);
      // Its history stays with the shard it was deleted on.
      sql.exec(`DELETE FROM "_tx_audit" WHERE ${AUDIT_OF_ROW}`, ...auditRowKey(table, id));
    }
    if (batch.reset || batch.rows.length > 0 || (batch.deletes?.length ?? 0) > 0) {
      // Recovery replays the rows with capture on, so it is told to forget too.
      log.push({ op: "state:audit-clear" });
      forgetSplitWrites(sql, seq);
    }
    if (batch.vectorState?.length && hasTable(sql, "_vector_state")) {
      // Local bookkeeping, like the rest of the index queue: not logged.
      for (const state of batch.vectorState) {
        sql.exec(`INSERT OR REPLACE INTO "_vector_state" (model, row_id, digest, mutation_id, updated_at) VALUES (?, ?, ?, ?, ?)`,
          String(state.model), String(state.row_id), String(state.digest), state.mutation_id ?? null, Number(state.updated_at));
      }
    }
    for (const entry of batch.audit ?? []) {
      log.push({ op: "state:audit", entry });
      storeAuditRow(sql, entry);
    }
    for (const receipt of batch.receipts ?? []) {
      sql.exec(`INSERT OR IGNORE INTO "_tx_receipts" (id, seq, ops_hash, at) VALUES (?, ?, ?, ?)`, receipt.id, seq, receipt.ops_hash, receipt.at);
    }
    log.push({ op: "state:end" });
    log.close();
    forgetCapturedChanges(sql, batch.rows.map(({ table, row }) => ({ table, id: String(row.id) })));
    // The values' own index rows came in the batch.
    forgetUniqueNotes(sql);
    return seq;
  });
}

/** One copied audit entry, as stored; also how recovery replays `state:audit`. */
export function storeAuditRow(sql: { exec(sql: string, ...params: SqlValue[]): unknown }, entry: AuditRow): void {
  sql.exec(
    `INSERT OR REPLACE INTO "_tx_audit" (id, table_name, row_id, seq, at, user_id, role, action) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    String(entry.id), String(entry.table_name), String(entry.row_id), Number(entry.seq), Number(entry.at), entry.user_id ?? null, entry.role ?? null, String(entry.action)
  );
}

/** The audit history of these rows, for the new shard. */
export function auditOf(sql: SqlExecutor, rows: ReadonlyArray<{ table: string; id: string }>): AuditRow[] {
  return rows.flatMap(({ table, id }) => sql.all<AuditRow>(`SELECT id, table_name, row_id, seq, at, user_id, role, action FROM "_tx_audit" WHERE ${AUDIT_OF_ROW} ORDER BY seq`, ...auditRowKey(table, id)));
}

/**
 * A split's own writes are not changes for personal-field capture to log
 * again: its rows are already logged as stored. Only the rows it wrote are
 * forgotten; no other write runs on either shard during a split.
 */
function forgetCapturedChanges(sql: SqlExecutor, rows: ReadonlyArray<{ table: string; id: string }>): void {
  if (!sql.one(`SELECT name FROM sqlite_master WHERE type = 'table' AND name = '_personal_changes'`)) return;
  for (const { table, id } of rows) sql.exec(`DELETE FROM "_personal_changes" WHERE table_name = ? AND id = ?`, table, id);
}

/** On the source, after the directory is published: deletes moved rows as one logged transaction. */
export function dropRows(sql: SqlExecutor, config: DeploymentConfig, rows: ReadonlyArray<{ table: string; id: string }>): number {
  if (rows.length === 0) return 0;
  return sql.transactionSync(() => {
    sql.exec("PRAGMA defer_foreign_keys = ON");
    const seq = appendLogEntry(sql, { clientTxId: null, ops: "[]", opsHash: opsHash([]), at: Date.now() }, config);
    const log = new LogWriter(sql, seq, config.logPartBytes);
    log.push({ op: "state:begin" });
    // Children before parents.
    for (const { table, id } of [...rows].reverse()) {
      log.push({ op: "state:delete", table, id, moved: true });
      sql.exec(`DELETE FROM "${table}" WHERE id = ?`, id);
      // The row's audit history went with it to the new shard.
      sql.exec(`DELETE FROM "_tx_audit" WHERE ${AUDIT_OF_ROW}`, ...auditRowKey(table, id));
    }
    if (sql.one(`SELECT name FROM sqlite_master WHERE type = 'table' AND name = '_webhook_changes'`)) sql.exec(`DELETE FROM "_webhook_changes" WHERE seq = ?`, seq);
    // The vectors of moved rows stay in the index, which is the workspace's:
    // the delete the capture trigger just queued must never be sent, and the
    // new shard now keeps their state and any change still to send.
    const models = new Map(Object.entries(NAMESPACES).map(([model, namespace]) => [namespace.table, model]));
    for (const table of ["_vector_queue", "_vector_state"]) {
      if (!hasTable(sql, table)) continue;
      for (const row of rows) sql.exec(`DELETE FROM "${table}" WHERE model = ? AND row_id = ?`, models.get(row.table) ?? "", row.id);
    }
    log.push({ op: "state:end" });
    log.close();
    forgetCapturedChanges(sql, rows);
    forgetUniqueNotes(sql);
    return seq;
  });
}
