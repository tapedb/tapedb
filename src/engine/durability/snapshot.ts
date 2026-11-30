import { defaultDeploymentConfig, type DeploymentConfig } from "../config";
import { opsHash } from "../tx-hash";
import {
  MANIFEST_VERSION,
  manifestKey,
  workspacePrefix,
  type ManifestChunk,
  type ManifestTable,
} from "../r2-keys";
import { deleteR2Keys, listAllR2 } from "../r2-list";
import { ENGINE_TABLES, namespaceTables } from "../registry";
import { GINDEX_TABLE, UNIQUE_TABLE } from "../tx-unique";
import { readFlushState } from "./flusher";
import { historyAgeLimit, historyRetentionMs, SUPERSEDED_GRACE_MS } from "./retention";
import {
  commitManifest,
  manifestCreatedAt,
  readEngineVersion,
  readReceiptFloor,
  utf8Bytes,
} from "./manifest";
import type { SqlExecutor, SqlValue } from "./sql";
import type {
  HistoryPruneResult,
  SnapshotOptions,
  SnapshotResult,
  SnapshotState,
  SnapshotStatus,
} from "./types";

export const SNAPSHOT_SEQ_THRESHOLD = 1000;
export const DEFAULT_SNAPSHOT_CHUNK_ROWS = 500;
export const DEFAULT_SNAPSHOT_CHUNK_BYTES = 1024 * 1024;
export const DEFAULT_SNAPSHOT_RETENTION = 2;

const SAFE_TABLE = /^[A-Za-z_][A-Za-z0-9_]*$/;

type SqlRow = Record<string, SqlValue>;

interface HighWaterRow extends Record<string, SqlValue> {
  high_water_seq: number;
}

interface SnapshotStateRow extends Record<string, SqlValue> {
  base_seq: number;
  status: string;
  started_at: number | null;
  completed_at: number | null;
  manifest_key: string | null;
}

interface TableChunkAccumulator {
  chunks: ManifestChunk[];
  rows: number;
  bytes: number;
}

function assertPositiveInteger(value: number, label: string): number {
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new Error(`${label} must be a positive integer.`);
  }
  return value;
}

function readSchemaVersion(sql: SqlExecutor): string | undefined {
  const row = sql
    .exec<{ value: string }>(`SELECT value FROM "_engine_meta" WHERE "key" = 'schema_version'`)
    .toArray()[0];
  return row?.value;
}

export function readHighWater(sql: SqlExecutor): number {
  const row = sql
    .exec<HighWaterRow>(`SELECT high_water_seq FROM "_tx_state" WHERE id = 1`)
    .toArray()[0];
  return row?.high_water_seq ?? 0;
}

export function readSnapshotState(sql: SqlExecutor): SnapshotState {
  const row = sql
    .exec<SnapshotStateRow>(
      `SELECT base_seq, status, started_at, completed_at, manifest_key
         FROM "_snapshot_state"
        WHERE id = 1`
    )
    .toArray()[0];

  return {
    baseSeq: row?.base_seq ?? 0,
    status: (row?.status as SnapshotStatus | undefined) ?? "idle",
    startedAt: row?.started_at ?? null,
    completedAt: row?.completed_at ?? null,
    manifestKey: row?.manifest_key ?? null,
  };
}

function ensureSnapshotStateRow(sql: SqlExecutor): void {
  sql.exec(
    `INSERT OR IGNORE INTO "_snapshot_state" (id, base_seq, status)
     VALUES (1, 0, 'idle')`
  );
}

function markSnapshotRunning(sql: SqlExecutor, now: number): void {
  ensureSnapshotStateRow(sql);
  sql.exec(
    `UPDATE "_snapshot_state"
        SET status = 'running', started_at = ?, completed_at = NULL,
            manifest_key = NULL
      WHERE id = 1`,
    now
  );
}

function markSnapshotCompleted(
  sql: SqlExecutor,
  workspaceId: string,
  baseSeq: number,
  now: number
): void {
  sql.exec(`DELETE FROM "_engine_meta" WHERE "key" = 'retention_snapshot_pending'`);
  sql.exec(
    `UPDATE "_snapshot_state"
        SET base_seq = ?, status = 'completed', completed_at = ?, manifest_key = ?
      WHERE id = 1`,
    baseSeq,
    now,
    manifestKey(workspaceId)
  );
}

function markSnapshotFailed(sql: SqlExecutor): void {
  ensureSnapshotStateRow(sql);
  sql.exec(
    `UPDATE "_snapshot_state"
        SET status = 'failed', completed_at = NULL, manifest_key = NULL
      WHERE id = 1`
  );
}

/**
 * True when a snapshot is due: sequence lag, a missing baseline, or changes
 * since a snapshot that has reached half the history retention (so values
 * deleted after it stop living in it; see retention.ts).
 */
export function shouldSnapshot(sql: SqlExecutor, now: number, retentionMs: number = historyRetentionMs()): boolean {
  const due = snapshotDueAt(sql, retentionMs);
  return due !== null && due <= now;
}

/** When the next snapshot is due, or null while none is needed. */
export function snapshotDueAt(sql: SqlExecutor, retentionMs: number = historyRetentionMs()): number | null {
  const highWater = readHighWater(sql);
  if (highWater <= 0) return null;

  const state = readSnapshotState(sql);
  if (sql.exec(`SELECT value FROM "_engine_meta" WHERE "key" = 'retention_snapshot_pending'`).toArray().length) return Number.NEGATIVE_INFINITY;
  if (state.status !== "completed") return Number.NEGATIVE_INFINITY;
  if (highWater - state.baseSeq >= SNAPSHOT_SEQ_THRESHOLD) return Number.NEGATIVE_INFINITY;
  if (highWater > state.baseSeq) return (state.completedAt ?? 0) + historyAgeLimit(retentionMs);
  return null;
}

async function gzipBytes(bytes: Uint8Array): Promise<Uint8Array> {
  // See recovery.ts: lib.dom and workers-types both declare these globals.
  const stream = new Response(bytes as unknown as BodyInit).body;
  if (!stream) {
    throw new Error("Failed to create a compression stream.");
  }
  const compressed = stream.pipeThrough(new CompressionStream("gzip"));
  return new Uint8Array(await new Response(compressed).arrayBuffer());
}

export async function sha256Hex(bytes: Uint8Array): Promise<string> {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    bytes as unknown as BufferSource
  );
  return Array.from(new Uint8Array(digest))
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("");
}

async function snapshotTable(
  bucket: R2Bucket,
  sql: SqlExecutor,
  workspaceId: string,
  baseSeq: number,
  table: string,
  chunkRows: number,
  chunkBytes: number,
  sourceTable: string = table
): Promise<TableChunkAccumulator> {
  if (!SAFE_TABLE.test(table)) {
    throw new Error(`Unsafe table name in registry: ${table}`);
  }

  const prefix = `${workspacePrefix(workspaceId)}/snapshots/${baseSeq}/${table}`;
  const chunks: ManifestChunk[] = [];
  let totalRows = 0;
  let totalBytes = 0;

  let lines: string[] = [];
  let lineBytes = 0;
  let chunkIndex = 0;

  const flushChunk = async (): Promise<void> => {
    if (lines.length === 0) return;

    const key = `${prefix}/${chunkIndex}.ndjson.gz`;
    const raw = new TextEncoder().encode(lines.join(""));
    const compressed = await gzipBytes(raw);
    const written = await bucket.put(key, compressed, {
      httpMetadata: { contentType: "application/gzip" },
    });
    if (!written) {
      throw new Error(`R2 did not acknowledge snapshot chunk ${key}.`);
    }

    chunks.push({
      key,
      rows: lines.length,
      bytes: compressed.byteLength,
      sha256: await sha256Hex(compressed),
    });
    totalRows += lines.length;
    totalBytes += compressed.byteLength;
    chunkIndex += 1;
    lines = [];
    lineBytes = 0;
  };

  let lastId: string | null = null;
  for (;;) {
    const rows: SqlRow[] =
      lastId === null
        ? sql
            .exec<SqlRow>(
              `SELECT * FROM "${sourceTable}" ORDER BY id LIMIT ?`,
              chunkRows
            )
            .toArray()
        : sql
            .exec<SqlRow>(
              `SELECT * FROM "${sourceTable}" WHERE id > ? ORDER BY id LIMIT ?`,
              lastId,
              chunkRows
            )
            .toArray();

    if (rows.length === 0) break;

    for (const row of rows) {
      const line = `${JSON.stringify(row)}\n`;
      const bytes = utf8Bytes(line);

      if (
        lines.length > 0 &&
        (lines.length >= chunkRows || lineBytes + bytes > chunkBytes)
      ) {
        await flushChunk();
      }

      lines.push(line);
      lineBytes += bytes;

      if (lines.length >= chunkRows) {
        await flushChunk();
      }
    }

    lastId = String(rows[rows.length - 1].id);
    if (rows.length < chunkRows) break;
  }

  await flushChunk();

  return { chunks, rows: totalRows, bytes: totalBytes };
}

const LOG_SEGMENT_NAME = /^(\d+)-(\d+)\.ndjson$/;
/** A log entry's ops, kept apart from its segment (`logOpsKey`). */
const LOG_OPS_NAME = /^ops\/(\d+)\.ndjson$/;

/** The last sequence a log object holds: a segment's `toSeq`, or an ops object's seq. */
function logObjectEnd(name: string): number | null {
  const segment = LOG_SEGMENT_NAME.exec(name);
  if (segment) return Number(segment[2]);
  const ops = LOG_OPS_NAME.exec(name);
  return ops ? Number(ops[1]) : null;
}

/** Replay-log retention is independent of permanent transaction receipts. */
export const LOG_RETENTION_SEQ = 2 * SNAPSHOT_SEQ_THRESHOLD;

/** Trim flushed replay rows after their checkpoint; receipts remain intact. */
export function trimLocalLog(
  sql: SqlExecutor,
  baseSeq: number,
  options: { retainLogSequences?: number } = {}
): number {
  const horizon = options.retainLogSequences ?? LOG_RETENTION_SEQ;
  const flushed =
    sql
      .exec<{ last_seq: number }>(`SELECT last_seq FROM "_flush_state" WHERE id = 1`)
      .toArray()[0]?.last_seq ?? 0;
  const cut = Math.min(baseSeq, flushed) - horizon;
  if (cut <= 0) return 0;

  const removable =
    sql
      .exec<{ n: number }>(`SELECT COUNT(*) AS n FROM "_tx_log" WHERE seq <= ?`, cut)
      .toArray()[0]?.n ?? 0;
  if (removable === 0) return 0;

  sql.exec(`DELETE FROM "_tx_log" WHERE seq <= ?`, cut);
  sql.exec(`DELETE FROM "_tx_log_parts" WHERE seq <= ?`, cut);
  // Receipts are independent of the replay log and are never trimmed here.
  return Number(removable);
}

/**
 * Deletes log segments wholly covered by `baseSeq`, keeping those inside the
 * configured replay retention. Transaction receipts live in the snapshot.
 */
export async function pruneCoveredLogSegments(
  bucket: R2Bucket,
  workspaceId: string,
  baseSeq: number,
  options: { retainLogSequences?: number } = {}
): Promise<number> {
  const prefix = `${workspacePrefix(workspaceId)}/log/`;
  const objects = await listAllR2(bucket, prefix);
  const keys: string[] = [];
  const horizon = options.retainLogSequences ?? LOG_RETENTION_SEQ;
  const retainFrom = baseSeq - horizon;

  for (const object of objects) {
    const end = logObjectEnd(object.key.slice(prefix.length));
    if (end === null) continue;
    // A segment that overlaps the horizon stays: its lines below the snapshot
    // base are the only remaining copy of their idempotency keys.
    if (end <= retainFrom) keys.push(object.key);
  }

  await deleteR2Keys(bucket, keys);
  return keys.length;
}

const SNAPSHOT_OBJECT = /^(\d+)\//;

/**
 * Keeps the newest `retention` snapshot prefixes (including the one just
 * written) and deletes older prefix contents.
 */
export async function pruneOldSnapshots(
  bucket: R2Bucket,
  workspaceId: string,
  currentBaseSeq: number,
  retention: number = DEFAULT_SNAPSHOT_RETENTION
): Promise<number> {
  const prefix = `${workspacePrefix(workspaceId)}/snapshots/`;
  const objects = await listAllR2(bucket, prefix);

  const sequences = new Set<number>([currentBaseSeq]);
  const byObject: Array<{ key: string; seq: number | null }> = [];

  for (const object of objects) {
    const match = SNAPSHOT_OBJECT.exec(object.key.slice(prefix.length));
    const seq = match ? Number(match[1]) : null;
    if (seq !== null) sequences.add(seq);
    byObject.push({ key: object.key, seq });
  }

  const keep = new Set(
    [...sequences].sort((a, b) => b - a).slice(0, Math.max(1, retention))
  );
  const keys = byObject
    .filter((entry) => entry.seq !== null && !keep.has(entry.seq))
    .map((entry) => entry.key);

  await deleteR2Keys(bucket, keys);
  return keys.length;
}

async function pruneSafely(
  bucket: R2Bucket,
  workspaceId: string,
  baseSeq: number,
  retention: number,
  retainLogSequences?: number
): Promise<string[]> {
  const warnings: string[] = [];

  try {
    await pruneCoveredLogSegments(bucket, workspaceId, baseSeq, {
      retainLogSequences,
    });
  } catch (cause) {
    warnings.push(
      `log prune failed: ${cause instanceof Error ? cause.message : String(cause)}`
    );
  }

  try {
    await pruneOldSnapshots(bucket, workspaceId, baseSeq, retention);
  } catch (cause) {
    warnings.push(
      `snapshot prune failed: ${cause instanceof Error ? cause.message : String(cause)}`
    );
  }

  return warnings;
}

/**
 * Writes a full chunked snapshot of every entity table and then commits the v2
 * manifest. `_snapshot_state` only becomes `completed` after the manifest PUT
 * succeeds; pruning runs afterwards and never fails the snapshot.
 */
export async function snapshotWorkspace(
  bucket: R2Bucket,
  sql: SqlExecutor,
  workspaceId: string,
  now: number,
  options: SnapshotOptions = {},
  /** The deployment being snapshotted; its audit flag adds `_tx_audit`. */
  config: DeploymentConfig = defaultDeploymentConfig()
): Promise<SnapshotResult> {
  const chunkRows = assertPositiveInteger(
    options.chunkRows ?? DEFAULT_SNAPSHOT_CHUNK_ROWS,
    "chunkRows"
  );
  const chunkBytes = assertPositiveInteger(
    options.chunkBytes ?? DEFAULT_SNAPSHOT_CHUNK_BYTES,
    "chunkBytes"
  );
  const retention = assertPositiveInteger(
    options.retention ?? DEFAULT_SNAPSHOT_RETENTION,
    "retention"
  );

  const baseSeq = readHighWater(sql);
  const receiptFloor = readReceiptFloor(sql);
  const flushState = readFlushState(sql);

  markSnapshotRunning(sql, now);
  const sources = [
    ...namespaceTables(),
    ENGINE_TABLES.files,
    ENGINE_TABLES.txReceipts,
    ...(config.audit ? [ENGINE_TABLES.txAudit] : []),
    // The index of unique values (tx-unique.ts): which values this shard keeps.
    ...(sql.exec(`SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?`, UNIQUE_TABLE).toArray().length > 0 ? [UNIQUE_TABLE] : []),
    ...(sql.exec(`SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?`, GINDEX_TABLE).toArray().length > 0 ? [GINDEX_TABLE] : []),
  ];
  const staged: string[] = [];
  try {
    // No await between reading baseSeq and copying every table: another
    // request cannot change the checkpoint halfway through its R2 upload.
    for (const table of sources) {
      const copy = `_tapedb_snapshot_${table}`;
      if (!SAFE_TABLE.test(table) || sources.includes(copy)) throw new Error("Snapshot staging table conflicts with an application table.");
      sql.exec(`DROP TABLE IF EXISTS "${copy}"`);
      sql.exec(`CREATE TABLE "${copy}" AS SELECT * FROM "${table}"`);
      staged.push(copy);
    }
    const tables: ManifestTable[] = [];
    let totalRows = 0;
    let totalBytes = 0;
    let totalChunks = 0;

    // The file index is part of the workspace's state like any table: without
    // it a restore keeps only files written after the snapshot.
    for (const table of sources) {
      const snapshot = await snapshotTable(
        bucket,
        sql,
        workspaceId,
        baseSeq,
        table,
        chunkRows,
        chunkBytes,
        `_tapedb_snapshot_${table}`
      );
      tables.push({ name: table, chunks: snapshot.chunks });
      totalRows += snapshot.rows;
      totalBytes += snapshot.bytes;
      totalChunks += snapshot.chunks.length;
    }

    const logSeq = Math.max(baseSeq, flushState.lastSeq);

    const { manifest } = await commitManifest(
      bucket,
      workspaceId,
      (current) => ({
        version: MANIFEST_VERSION,
        workspaceId,
        baseSeq,
        logSeq: Math.max(logSeq, current?.logSeq ?? 0),
        createdAt: current?.createdAt ?? manifestCreatedAt(now),
        engineVersion: readEngineVersion(sql),
        schemaVersion: readSchemaVersion(sql),
        receiptFloor,
        tables,
        totalRows,
        totalBytes,
      })
    );

    markSnapshotCompleted(sql, workspaceId, baseSeq, now);
    // The superseded snapshot and the log it covers age out once its grace ends.
    setHistoryPruneAt(sql, now + SUPERSEDED_GRACE_MS);

    const warnings = await pruneSafely(
      bucket,
      workspaceId,
      baseSeq,
      retention,
      options.retainLogSequences
    );

    // The snapshot and its manifest are durable; the local log can shrink to
    // the same window R2 keeps.
    try {
      trimLocalLog(sql, baseSeq, { retainLogSequences: options.retainLogSequences });
    } catch (cause) {
      warnings.push(`trim_local_log_failed: ${cause instanceof Error ? cause.message : String(cause)}`);
    }

    return {
      snapshotted: true,
      baseSeq,
      logSeq: manifest.logSeq,
      manifestKey: manifestKey(workspaceId),
      tables: tables.length,
      chunks: totalChunks,
      rows: totalRows,
      bytes: totalBytes,
      ...(warnings.length === 0 ? {} : { warnings }),
    };
  } catch (cause) {
    markSnapshotFailed(sql);
    return {
      snapshotted: false,
      baseSeq,
      error: cause instanceof Error ? cause.message : String(cause),
    };
  } finally {
    for (const table of staged) sql.exec(`DROP TABLE IF EXISTS "${table}"`);
  }
}

const HISTORY_PRUNE_KEY = "history_prune_at";

function setHistoryPruneAt(sql: SqlExecutor, at: number | null): void {
  sql.exec(
    `INSERT OR REPLACE INTO "_engine_meta" ("key", value) VALUES (?, ?)`,
    HISTORY_PRUNE_KEY,
    at === null ? "" : String(at)
  );
}

/**
 * When history next needs pruning by age, or null when nothing is waiting.
 * A workspace that has never recorded one (new, upgraded or recovered) is
 * due as soon as it has a snapshot to rely on.
 */
export function historyPruneAt(sql: SqlExecutor): number | null {
  const state = readSnapshotState(sql);
  if (state.status !== "completed") return null;
  const row = sql
    .exec<{ value: string }>(`SELECT value FROM "_engine_meta" WHERE "key" = ?`, HISTORY_PRUNE_KEY)
    .toArray()[0];
  if (row === undefined) return Number.NEGATIVE_INFINITY;
  return row.value === "" ? null : Number(row.value);
}

/**
 * Deletes history older than half the retention: superseded snapshots, the
 * log segments the newest snapshot covers, covered local log rows, and stale
 * staging left by a failed snapshot. The newest snapshot and the log after it
 * are what recovery needs, and are never touched here.
 */
export async function pruneHistory(
  bucket: R2Bucket,
  sql: SqlExecutor,
  workspaceId: string,
  now: number,
  retentionMs: number = historyRetentionMs()
): Promise<HistoryPruneResult> {
  const state = readSnapshotState(sql);
  if (state.status !== "completed" || state.completedAt === null) {
    return { objects: 0, localRows: 0, receipts: 0, nextAt: null };
  }
  const age = historyAgeLimit(retentionMs);
  const graceEnds = state.completedAt + SUPERSEDED_GRACE_MS;
  let nextAt: number | null = null;
  const later = (at: number) => {
    nextAt = nextAt === null ? at : Math.min(nextAt, at);
  };
  const keys: string[] = [];
  const uploadedAt = (object: R2Object) => new Date(object.uploaded).getTime();

  const logPrefix = `${workspacePrefix(workspaceId)}/log/`;
  for (const object of await listAllR2(bucket, logPrefix)) {
    const end = logObjectEnd(object.key.slice(logPrefix.length));
    if (end === null || end > state.baseSeq) continue;
    const due = Math.max(uploadedAt(object) + age, graceEnds);
    if (due <= now) keys.push(object.key);
    else later(due);
  }

  const snapshotPrefix = `${workspacePrefix(workspaceId)}/snapshots/`;
  const prefixes = new Map<number, { keys: string[]; uploaded: number }>();
  for (const object of await listAllR2(bucket, snapshotPrefix)) {
    const match = SNAPSHOT_OBJECT.exec(object.key.slice(snapshotPrefix.length));
    if (!match) continue;
    const seq = Number(match[1]);
    if (seq === state.baseSeq) continue;
    const entry = prefixes.get(seq) ?? { keys: [], uploaded: 0 };
    entry.keys.push(object.key);
    entry.uploaded = Math.max(entry.uploaded, uploadedAt(object));
    prefixes.set(seq, entry);
  }
  for (const [seq, entry] of prefixes) {
    // An older snapshot is the fallback for the newest during its grace;
    // staging from a failed newer one is no one's fallback.
    const due = seq < state.baseSeq ? Math.max(entry.uploaded + age, graceEnds) : entry.uploaded + age;
    if (due <= now) keys.push(...entry.keys);
    else later(due);
  }
  await deleteR2Keys(bucket, keys);

  // Covered local rows: flushed to R2 and inside the newest snapshot.
  const flushed = readFlushState(sql).lastSeq;
  const cut = Math.min(state.baseSeq, flushed);
  const localRows =
    sql
      .exec<{ n: number }>(`SELECT COUNT(*) AS n FROM "_tx_log" WHERE seq <= ? AND at <= ?`, cut, now - age)
      .toArray()[0]?.n ?? 0;
  if (localRows > 0) {
    sql.exec(`DELETE FROM "_tx_log" WHERE seq <= ? AND at <= ?`, cut, now - age);
    // The audit's writer identities leave with the rest of the history.
    sql.exec(`DELETE FROM "_tx_audit" WHERE seq <= ? AND at <= ?`, cut, now - age);
    sql.exec(`DELETE FROM "_tx_log_parts" WHERE seq NOT IN (SELECT seq FROM "_tx_log")`);
  }
  const oldest = sql
    .exec<{ at: number | null }>(`SELECT MIN(at) AS at FROM "_tx_log" WHERE seq <= ?`, cut)
    .toArray()[0]?.at;
  if (oldest !== null && oldest !== undefined) later(oldest + age);

  // Keep the random id, sequence and time permanently for deduplication;
  // discard only the hash derived from the operation values.
  const receipts =
    sql
      .exec<{ n: number }>(`SELECT COUNT(*) AS n FROM "_tx_receipts" WHERE ops_hash IS NOT NULL AND at <= ?`, now - age)
      .toArray()[0]?.n ?? 0;
  if (receipts > 0) {
    sql.exec(`UPDATE "_tx_receipts" SET ops_hash = NULL WHERE ops_hash IS NOT NULL AND at <= ?`, now - age);
    // A new sequence gives the scrubbed snapshot a new immutable R2 prefix.
    // Otherwise the newest snapshot of a quiet workspace keeps hashes forever.
    const seq = Math.max(readHighWater(sql), Number(sql.exec<{ seq: number | null }>(`SELECT MAX(seq) AS seq FROM "_tx_log"`).toArray()[0]?.seq ?? 0)) + 1;
    sql.exec(`INSERT INTO "_tx_log" (seq, client_tx_id, ops, ops_hash, user_id, role, at, schema_version) VALUES (?, NULL, '[]', ?, NULL, NULL, ?, ?)`, seq, opsHash([]), now, readSchemaVersion(sql) ?? "unknown");
    sql.exec(`UPDATE "_tx_state" SET high_water_seq = ? WHERE id = 1`, seq);
    sql.exec(`INSERT OR REPLACE INTO "_engine_meta" ("key", value) VALUES ('retention_snapshot_pending', '1')`);
  }
  const oldestReceipt = sql.exec<{ at: number | null }>(`SELECT MIN(at) AS at FROM "_tx_receipts" WHERE ops_hash IS NOT NULL`).toArray()[0]?.at;
  if (oldestReceipt !== null && oldestReceipt !== undefined) later(oldestReceipt + age);

  setHistoryPruneAt(sql, nextAt);
  return { objects: keys.length, localRows: Number(localRows), receipts: Number(receipts), nextAt };
}
