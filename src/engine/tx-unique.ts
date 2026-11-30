/**
 * Uniqueness across shards (ADR 0002, phase 5).
 *
 * A shard's SQLite UNIQUE index sees its own rows only, so with several
 * shards two of them could each take the same email. Every value a unique
 * field holds therefore also has a row in `_tapedb_unique`, with an id made
 * from the model, the field and the value, and that row is placed by its id
 * like any other: one shard owns each value, whichever shard the row with
 * the value is on.
 *
 * Triggers note each value a write's rows take and let go of in
 * `_tapedb_unique_pending`, inside the write's own SQLite transaction, so
 * inserts, updates, deletes, bulk writes and cascades are all seen. At the
 * end of the write the shard settles them: a value it owns is claimed or
 * freed in the same transaction (a value someone else holds refuses the
 * write with `unique_violation`). A value another shard owns cannot be
 * written from here, so the write is refused with `index_elsewhere`, which
 * lists those values; the Worker sends the write again as a transaction
 * across shards with a `unique` op for each value on the shard that owns it,
 * and the same list as `index` on the envelope. Run again, the shard checks
 * that its write still needs exactly that list (a row changed in between
 * needs another), and the shards commit together or not at all.
 *
 * A field that is the model's partition column needs none of this: rows
 * with the same value are on the same shard.
 */

import { NAMESPACES, toSnakeCase } from "./registry";
import { quoteIdentifier } from "./tx-apply";
import { fnv1a64 } from "./tx-hash";
import { TxError, type TxErrorShape } from "./tx-types";
import type { SqlExecutor } from "./tx-sql";

export const UNIQUE_TABLE = "_tapedb_unique";
/** Global index entries: one per row and value, placed by the value (`vkey`). */
export const GINDEX_TABLE = "_tapedb_gindex";
/** The namespace global index ops are routed under: placed by `vkey`, passed as the op's key. */
export const GINDEX_NAMESPACE = "$gindex";
export const UNIQUE_PENDING_TABLE = "_tapedb_unique_pending";
/** The namespace `unique` ops are routed under: placed by id, like a model's rows. */
export const UNIQUE_NAMESPACE = "$unique";

export interface UniqueField {
  model: string;
  field: string;
  table: string;
  column: string;
  /** "unique" for `.unique()`, "index" for `index({ global: true })`. */
  kind: "unique" | "index";
  /** For an index: the column the model is placed by, kept with each entry. */
  keyColumn: string;
}

/** Where a value is claimed or let go of, and by which shard's write. */
export interface UniqueEntry {
  /** The value's row id in `_tapedb_unique`. */
  id: string;
  model: string;
  field: string;
  value: string | number;
  row: string;
  claim: boolean;
  /** The shard whose write produced it. */
  from: string;
  /** A global index entry rather than a unique value. */
  kind?: "index";
  /** For an index entry: the value's placement key, and the row's own. */
  key?: string;
  rowKey?: string;
}

/** What a shard needs to settle values: who it is and which values it owns. */
export interface UniqueScope {
  from: string;
  owns(id: string): boolean;
}

/** One write's settling: the values it must leave to other shards, and those the envelope says are handled. */
export interface UniqueRun {
  scope: UniqueScope | undefined;
  declared: ReadonlySet<string> | null;
  produced: UniqueEntry[];
}

export function uniqueId(model: string, field: string, value: string | number): string {
  const text = `${model}\u0000${field}\u0000${typeof value}\u0000${String(value)}`;
  return `u:${fnv1a64(text)}${fnv1a64(`${text}\u0001`)}`;
}

export function entryKey(entry: Pick<UniqueEntry, "id" | "row" | "claim" | "from" | "kind">): string {
  return `${entry.kind ?? "unique"}\u0000${entry.claim ? "claim" : "free"}\u0000${entry.id}\u0000${entry.row}\u0000${entry.from}`;
}

/** Where all entries for one value of a globally indexed field are kept. */
export function indexValueKey(model: string, field: string, value: string | number): string {
  const text = `${model}\u0000${field}\u0000${typeof value}\u0000${String(value)}`;
  return `g:${fnv1a64(text)}${fnv1a64(`${text}\u0002`)}`;
}

/** One row's entry for its value. */
export function indexEntryId(model: string, field: string, value: string | number, row: string): string {
  const text = `${model}\u0000${field}\u0000${typeof value}\u0000${String(value)}\u0000${row}`;
  return `e:${fnv1a64(text)}${fnv1a64(`${text}\u0003`)}`;
}

/**
 * The unique fields that need a value index: not `$` models (the engine's
 * own, or `$users`, which is copied to every shard), not personal fields, and
 * not the column a model is placed by.
 */
export function globalUniqueFields(partitionColumns: Readonly<Record<string, string>>): UniqueField[] {
  const fields: UniqueField[] = [];
  for (const [model, namespace] of Object.entries(NAMESPACES)) {
    if (model.startsWith("$")) continue;
    const partition = partitionColumns[model] ?? "id";
    for (const [field, attribute] of Object.entries(namespace.attributes)) {
      if ((!attribute.unique && !attribute.globalIndex) || attribute.personal !== undefined) continue;
      if (attribute.type !== "string" && attribute.type !== "number") continue;
      const column = toSnakeCase(field);
      if (column === toSnakeCase(partition) || field === partition) continue;
      const base = { model, field, table: namespace.table, column, keyColumn: toSnakeCase(partition) };
      if (attribute.unique) fields.push({ ...base, kind: "unique" });
      if (attribute.globalIndex) fields.push({ ...base, kind: "index" });
    }
  }
  return fields;
}

const hasTables = new WeakMap<object, boolean>();
function ready(sql: SqlExecutor): boolean {
  let known = hasTables.get(sql);
  if (known === undefined) {
    known = sql.one(`SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?`, UNIQUE_PENDING_TABLE) !== undefined;
    hasTables.set(sql, known);
  }
  return known;
}

/**
 * Puts the triggers that note values in place, for these fields, and drops
 * any for fields that are no longer unique. Run on every boot, after the
 * schema's migrations.
 */
export function installUniqueCapture(sql: SqlExecutor, fields: readonly UniqueField[]): void {
  if (!ready(sql)) return;
  for (const { name } of sql.all<{ name: string }>(`SELECT name FROM sqlite_master WHERE type = 'trigger' AND name LIKE '_tapedb_uq_%'`)) {
    sql.exec(`DROP TRIGGER IF EXISTS ${quoteIdentifier(name)}`);
  }
  fields.forEach((field, index) => {
    const table = quoteIdentifier(field.table);
    const column = quoteIdentifier(field.column);
    const key = quoteIdentifier(field.keyColumn);
    const literal = (text: string) => `'${text.replace(/'/g, "''")}'`;
    const note = (row: "NEW" | "OLD", claim: 0 | 1) =>
      `INSERT INTO "${UNIQUE_PENDING_TABLE}" (model, field, value, row_id, claim, kind, row_key) SELECT ${literal(field.model)}, ${literal(field.field)}, ${row}.${column}, ${row}."id", ${claim}, ${literal(field.kind)}, CAST(${row}.${key} AS TEXT) WHERE ${row}.${column} IS NOT NULL;`;
    sql.exec(`CREATE TRIGGER IF NOT EXISTS "_tapedb_uq_${index}_i" AFTER INSERT ON ${table} WHEN NEW.${column} IS NOT NULL BEGIN ${note("NEW", 1)} END`);
    sql.exec(`CREATE TRIGGER IF NOT EXISTS "_tapedb_uq_${index}_u" AFTER UPDATE OF ${column} ON ${table} WHEN OLD.${column} IS NOT NEW.${column} BEGIN ${note("OLD", 0)} ${note("NEW", 1)} END`);
    sql.exec(`CREATE TRIGGER IF NOT EXISTS "_tapedb_uq_${index}_d" AFTER DELETE ON ${table} WHEN OLD.${column} IS NOT NULL BEGIN ${note("OLD", 0)} END`);
  });
}

/**
 * Fills the value index from the rows already here, once per field: for a
 * workspace that had unique fields before the index existed. Done while it
 * is still one shard, every value is this shard's.
 */
export function backfillUnique(sql: SqlExecutor, fields: readonly UniqueField[], force = false): number {
  if (!ready(sql)) return 0;
  let added = 0;
  for (const field of fields) {
    const flag = `${field.kind === "index" ? "gindex" : "unique"}_backfilled:${field.model}.${field.field}`;
    if (!force && sql.one(`SELECT 1 AS found FROM "_engine_meta" WHERE "key" = ?`, flag) !== undefined) continue;
    let after = "";
    for (;;) {
      const rows = sql.all<{ id: string; value: string | number; key: string | number | null }>(
        `SELECT "id", ${quoteIdentifier(field.column)} AS value, ${quoteIdentifier(field.keyColumn)} AS key FROM ${quoteIdentifier(field.table)} WHERE ${quoteIdentifier(field.column)} IS NOT NULL AND "id" > ? ORDER BY "id" LIMIT 1000`, after
      );
      for (const row of rows) {
        if (field.kind === "index") {
          sql.exec(`INSERT OR IGNORE INTO "${GINDEX_TABLE}" (id, vkey, row_id, row_key, model, field, value) VALUES (?, ?, ?, ?, ?, ?, ?)`, indexEntryId(field.model, field.field, row.value, row.id), indexValueKey(field.model, field.field, row.value), row.id, String(row.key ?? row.id), field.model, field.field, row.value);
        } else {
          sql.exec(`INSERT OR IGNORE INTO "${UNIQUE_TABLE}" (id, row_id, model, field, value) VALUES (?, ?, ?, ?, ?)`, uniqueId(field.model, field.field, row.value), row.id, field.model, field.field, row.value);
        }
        added += 1;
      }
      if (rows.length < 1000) break;
      after = rows.at(-1)!.id;
    }
    sql.exec(`INSERT OR REPLACE INTO "_engine_meta" ("key", value) VALUES (?, ?)`, flag, String(Date.now()));
  }
  return added;
}

/** Drops the triggers, so a schema migration can change the columns they read. */
export function dropUniqueCapture(sql: SqlExecutor): void {
  for (const { name } of sql.all<{ name: string }>(`SELECT name FROM sqlite_master WHERE type = 'trigger' AND name LIKE '_tapedb_uq_%'`)) {
    sql.exec(`DROP TRIGGER IF EXISTS ${quoteIdentifier(name)}`);
  }
}

/**
 * Forgets what was noted. Every write starts with this, so notes left by a
 * restore or a split's copy (whose values' rows came with it) are never
 * taken for the write's own.
 */
export function forgetUniqueNotes(sql: SqlExecutor): void {
  if (ready(sql)) sql.exec(`DELETE FROM "${UNIQUE_PENDING_TABLE}"`);
}

/**
 * Claims and frees what the write's rows noted so far: the values this
 * shard owns here, the rest into `run.produced`. Called after each step of
 * a write, inside its transaction.
 */
export function settleUnique(sql: SqlExecutor, seq: number, run: UniqueRun | undefined, replay: boolean): void {
  if (!ready(sql)) return;
  const notes = sql.all<{ model: string; field: string; value: string | number; row_id: string; claim: number; kind: string; row_key: string | null }>(
    `SELECT model, field, value, row_id, claim, kind, row_key FROM "${UNIQUE_PENDING_TABLE}" ORDER BY n`
  );
  if (notes.length === 0) return;
  sql.exec(`DELETE FROM "${UNIQUE_PENDING_TABLE}"`);
  for (const note of notes) {
    const index = note.kind === "index";
    const id = index ? indexEntryId(note.model, note.field, note.value, note.row_id) : uniqueId(note.model, note.field, note.value);
    const placedBy = index ? indexValueKey(note.model, note.field, note.value) : id;
    const entry: Omit<UniqueEntry, "from"> = {
      id, model: note.model, field: note.field, value: note.value, row: note.row_id, claim: note.claim === 1,
      ...(index ? { kind: "index" as const, key: placedBy, rowKey: note.row_key ?? note.row_id } : {}),
    };
    const scope = run?.scope;
    if (scope !== undefined && !scope.owns(placedBy)) {
      if (!replay) run!.produced.push({ ...entry, from: scope.from });
      continue;
    }
    applyUnique(sql, seq, entry, replay);
  }
}

/** Claims or frees one value here. A value another row holds refuses the write. */
export function applyUnique(sql: SqlExecutor, seq: number, entry: Omit<UniqueEntry, "from">, replay: boolean): void {
  if (entry.kind === "index") {
    if (entry.claim) sql.exec(`INSERT OR REPLACE INTO "${GINDEX_TABLE}" (id, vkey, row_id, row_key, model, field, value, updated_seq) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`, entry.id, entry.key!, entry.row, entry.rowKey ?? entry.row, entry.model, entry.field, entry.value, seq);
    else sql.exec(`DELETE FROM "${GINDEX_TABLE}" WHERE id = ?`, entry.id);
    return;
  }
  if (!entry.claim) {
    sql.exec(`DELETE FROM "${UNIQUE_TABLE}" WHERE id = ? AND row_id = ?`, entry.id, entry.row);
    return;
  }
  const held = sql.one<{ row_id: string }>(`SELECT row_id FROM "${UNIQUE_TABLE}" WHERE id = ?`, entry.id);
  if (held !== undefined && held.row_id !== entry.row) {
    if (replay) return;
    throw new TxError("unique_violation", `"${entry.model}.${entry.field}" must be unique: ${JSON.stringify(entry.value)} is already taken by another row.`, { detail: { model: entry.model } });
  }
  sql.exec(`INSERT OR REPLACE INTO "${UNIQUE_TABLE}" (id, row_id, model, field, value, updated_seq) VALUES (?, ?, ?, ?, ?, ?)`, entry.id, entry.row, entry.model, entry.field, entry.value, seq);
}

/**
 * The end of a write's settling: what it left to other shards must be what
 * its envelope says other shards are handling. Anything else is refused,
 * with the list the write needs, for the Worker to send again.
 */
export function finishUnique(run: UniqueRun | undefined): void {
  if (run?.scope === undefined) return;
  const mine = [...(run.declared ?? [])].filter((key) => key.endsWith(`\u0000${run.scope!.from}`));
  const produced = run.produced.map(entryKey);
  const same = mine.length === produced.length && produced.every((key) => run.declared?.has(key));
  if (same) return;
  throw new IndexElsewhereError(run.produced);
}

export class IndexElsewhereError extends TxError {
  constructor(readonly entries: UniqueEntry[]) {
    super("index_elsewhere", `This write takes or frees ${entries.length} unique value${entries.length === 1 ? "" : "s"} that another shard keeps; it runs again across shards.`);
  }
  override toJSON(): TxErrorShape {
    return { ...super.toJSON(), index: this.entries } as TxErrorShape;
  }
}

/** The `index` of an envelope, checked: the values other shards handle for this write. */
export function declaredIndex(value: unknown): ReadonlySet<string> | null {
  if (!Array.isArray(value)) return null;
  const keys = new Set<string>();
  for (const entry of value as Array<Partial<UniqueEntry> | null>) {
    if (entry === null || typeof entry !== "object" || typeof entry.id !== "string" || typeof entry.row !== "string" || typeof entry.from !== "string" || typeof entry.claim !== "boolean") continue;
    if (entry.kind !== undefined && entry.kind !== "index") continue;
    keys.add(entryKey(entry as UniqueEntry));
  }
  return keys;
}

/** The op that claims or frees a value on the shard that owns it. */
export function uniqueOp(entry: UniqueEntry): Record<string, unknown> {
  if (entry.kind === "index") {
    return { op: "unique", kind: "index", namespace: GINDEX_NAMESPACE, id: entry.id, key: entry.key, rowKey: entry.rowKey, claim: entry.claim, row: entry.row, model: entry.model, field: entry.field, value: entry.value };
  }
  return { op: "unique", namespace: UNIQUE_NAMESPACE, id: entry.id, claim: entry.claim, row: entry.row, model: entry.model, field: entry.field, value: entry.value };
}

/**
 * The rows that hold one value of a globally indexed field, as this shard's
 * part of the index has them: each row's id and its placement key. More
 * than `limit` answers null, for the caller to ask every shard instead.
 */
export function indexedRows(sql: SqlExecutor, model: string, field: string, value: string | number, limit: number): Array<{ row: string; rowKey: string }> | null {
  const rows = sql.all<{ row_id: string; row_key: string }>(
    `SELECT row_id, row_key FROM "${GINDEX_TABLE}" WHERE vkey = ? AND model = ? AND field = ? AND value = ? AND id NOT IN (SELECT id FROM "_tapedb_split_hidden" WHERE table_name = '${GINDEX_TABLE}') LIMIT ?`,
    indexValueKey(model, field, value), model, field, value, limit + 1
  );
  if (rows.length > limit) return null;
  return rows.map((row) => ({ row: row.row_id, rowKey: row.row_key }));
}
