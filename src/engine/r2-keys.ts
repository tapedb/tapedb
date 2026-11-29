/**
 * Single source of truth for the `tapedb-data` key layout.
 *
 * Layout:
 *   ws/{workspaceId}/manifest.json
 *   ws/{workspaceId}/log/{fromSeq}-{toSeq}.ndjson
 *   ws/{workspaceId}/snapshots/{seq}.sqlite.gz
 *   ws/{workspaceId}/docs/{docId}/{version}.yjs
 *   ws/{workspaceId}/$files/{path}
 *   ws/{workspaceId}/exports/{exportId}.zip
 *   users/{userId}/avatar/{fileId}.{ext}
 */

const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const SAFE_SEGMENT_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._~-]{0,127}$/;
const EXTENSION_PATTERN = /^[A-Za-z0-9]{1,10}$/;

export const MANIFEST_VERSION = 2 as const;

export interface ManifestChunk {
  /** R2 key relative to the workspace prefix (e.g. `log/1-42.ndjson`). */
  key: string;
  rows: number;
  bytes: number;
  sha256: string;
}

export interface ManifestTable {
  name: string;
  chunks: ManifestChunk[];
}

export interface WorkspaceManifest {
  version: typeof MANIFEST_VERSION;
  workspaceId: string;
  /** Sequence the snapshot/base state covers. */
  baseSeq: number;
  /** Highest sequence included in the manifest. */
  logSeq: number;
  /** ISO 8601 timestamp for when the manifest was written. */
  createdAt: string;
  engineVersion: string;
  /** The app schema the snapshot was taken under; absent before it was recorded. */
  schemaVersion?: string;
  /** Receipts are complete after this epoch time; zero means complete for all time. */
  receiptFloor?: number;
  tables: ManifestTable[];
  totalRows: number;
  totalBytes: number;
}

export function isWorkspaceId(value: string): boolean {
  return UUID_PATTERN.test(value);
}

/**
 * A shard's Durable Object name (ADR 0002): the workspace id for its first
 * shard, the control shard, and `<workspace id>.s<n>` for shard n from 1. A
 * shard is the workspace to claims and rules, and has its own storage: its log
 * and snapshots live under `ws/<workspace id>/s/<n>/`, inside the workspace's
 * prefix (erasing the workspace removes them) and apart from the control
 * shard's own files.
 */
const SHARD_NAME_PATTERN = /^(.+)\.s([1-9][0-9]{0,8})$/;

export function parseShardName(name: string): { workspaceId: string; shard: number } | null {
  if (isWorkspaceId(name)) return { workspaceId: name, shard: 0 };
  const match = SHARD_NAME_PATTERN.exec(name);
  if (!match || !isWorkspaceId(match[1]!)) return null;
  return { workspaceId: match[1]!, shard: Number(match[2]) };
}

export function isShardName(name: string): boolean {
  return parseShardName(name) !== null;
}

/** The Durable Object name of a workspace's shard n; 0 is the workspace id itself. */
export function shardName(workspaceId: string, shard: number): string {
  assertWorkspaceId(workspaceId);
  if (!Number.isInteger(shard) || shard < 0 || shard > 999_999_999) throw new Error("A shard number is a whole number from 0.");
  return shard === 0 ? workspaceId : `${workspaceId}.s${shard}`;
}

export function assertWorkspaceId(value: string): string {
  if (!isWorkspaceId(value)) {
    throw new Error("Workspace id must be a UUID.");
  }
  return value;
}

function assertSafeSegment(value: string, label: string): string {
  if (!SAFE_SEGMENT_PATTERN.test(value)) {
    throw new Error(`${label} must match [A-Za-z0-9][A-Za-z0-9._~-]{0,127}.`);
  }
  return value;
}

function assertNonNegativeInteger(value: number, label: string): number {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new Error(`${label} must be a non-negative integer.`);
  }
  return value;
}

function assertPositiveInteger(value: number, label: string): number {
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new Error(`${label} must be a positive integer.`);
  }
  return value;
}

/** Where a workspace's uploaded files live, in the FILES bucket. */
export function filesPrefix(workspaceId: string): string {
  return `workspaces/${workspaceId}/files/`;
}

/**
 * Where a shard's durable copy lives in DATA. The control shard, named by the
 * workspace id, keeps the prefix every workspace always had.
 */
export function workspacePrefix(storageId: string): string {
  const parsed = parseShardName(storageId);
  if (!parsed) throw new Error("Workspace id must be a UUID.");
  return parsed.shard === 0 ? `ws/${parsed.workspaceId}` : `ws/${parsed.workspaceId}/s/${parsed.shard}`;
}

export function manifestKey(workspaceId: string): string {
  return `${workspacePrefix(workspaceId)}/manifest.json`;
}

/**
 * The ops of one log entry too large for a segment line: one JSON array per
 * line, in part order. Sorts before the segments in `log/`, which a segment
 * name (digits-digits.ndjson) never matches.
 */
export function logOpsKey(workspaceId: string, seq: number): string {
  if (!Number.isSafeInteger(seq) || seq < 1) throw new Error("seq must be a positive integer.");
  return `${workspacePrefix(workspaceId)}/log/ops/${String(seq).padStart(20, "0")}.ndjson`;
}

export function logSegmentKey(
  workspaceId: string,
  fromSeq: number,
  toSeq: number
): string {
  assertNonNegativeInteger(fromSeq, "fromSeq");
  assertNonNegativeInteger(toSeq, "toSeq");
  if (toSeq < fromSeq) {
    throw new Error("toSeq must be greater than or equal to fromSeq.");
  }
  return `${workspacePrefix(workspaceId)}/log/${fromSeq}-${toSeq}.ndjson`;
}

export function snapshotKey(workspaceId: string, seq: number): string {
  assertNonNegativeInteger(seq, "seq");
  return `${workspacePrefix(workspaceId)}/snapshots/${seq}.sqlite.gz`;
}

export function yjsSnapshotKey(
  workspaceId: string,
  documentId: string,
  version: number
): string {
  const doc = assertSafeSegment(documentId, "documentId");
  assertPositiveInteger(version, "version");
  return `${workspacePrefix(workspaceId)}/docs/${doc}/${version}.yjs`;
}

/** Encodes each path segment so `$files/{path}` stays a single R2 key. */
export function encodeFilePath(path: string): string {
  if (path.startsWith("/") || path.includes("\\")) {
    throw new Error("File path must be relative and use forward slashes.");
  }

  const segments = path.split("/");
  if (segments.length === 0) {
    throw new Error("File path is empty.");
  }

  return segments
    .map((segment) => {
      if (segment === "" || segment === "." || segment === "..") {
        throw new Error("File path contains an unsafe segment.");
      }
      return encodeURIComponent(segment);
    })
    .join("/");
}

export function workspaceFileKey(workspaceId: string, path: string): string {
  return `${workspacePrefix(workspaceId)}/$files/${encodeFilePath(path)}`;
}

export function exportKey(workspaceId: string, exportId: string): string {
  return `${workspacePrefix(workspaceId)}/exports/${assertSafeSegment(
    exportId,
    "exportId"
  )}.zip`;
}

export function avatarKey(
  userId: string,
  fileId: string,
  extension: string
): string {
  const user = assertSafeSegment(userId, "userId");
  const file = assertSafeSegment(fileId, "fileId");
  if (!EXTENSION_PATTERN.test(extension)) {
    throw new Error("extension must be 1-10 alphanumeric characters.");
  }
  return `users/${user}/avatar/${file}.${extension}`;
}

const SHA256_PATTERN = /^[0-9a-f]{64}$/i;

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.length > 0;
}

function isNonNegativeInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function isManifestChunk(value: unknown): value is ManifestChunk {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return false;
  }
  const candidate = value as Record<string, unknown>;
  return (
    isNonEmptyString(candidate.key) &&
    isNonNegativeInteger(candidate.rows) &&
    isNonNegativeInteger(candidate.bytes) &&
    typeof candidate.sha256 === "string" &&
    SHA256_PATTERN.test(candidate.sha256)
  );
}

function isManifestTable(value: unknown): value is ManifestTable {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return false;
  }
  const candidate = value as Record<string, unknown>;
  return (
    isNonEmptyString(candidate.name) &&
    Array.isArray(candidate.chunks) &&
    candidate.chunks.every(isManifestChunk)
  );
}

export function isWorkspaceManifest(
  value: unknown
): value is WorkspaceManifest {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return false;
  }
  const candidate = value as Record<string, unknown>;
  if (
    candidate.version !== MANIFEST_VERSION ||
    !isNonEmptyString(candidate.workspaceId) ||
    // A shard's manifest names the shard (`<id>.s<n>`), the control shard's the workspace.
    !isShardName(candidate.workspaceId) ||
    !isNonNegativeInteger(candidate.baseSeq) ||
    !isNonNegativeInteger(candidate.logSeq) ||
    candidate.baseSeq > candidate.logSeq ||
    !isNonEmptyString(candidate.createdAt) ||
    !isNonEmptyString(candidate.engineVersion) ||
    !Array.isArray(candidate.tables) ||
    !candidate.tables.every(isManifestTable) ||
    !isNonNegativeInteger(candidate.totalRows) ||
    !isNonNegativeInteger(candidate.totalBytes) ||
    (candidate.receiptFloor !== undefined && !isNonNegativeInteger(candidate.receiptFloor))
  ) {
    return false;
  }

  const tableNames = candidate.tables.map((table) => table.name);
  return new Set(tableNames).size === tableNames.length;
}

/**
 * Writes the manifest with a conditional PUT.
 *
 * - With an ETag, the write only succeeds if the stored object still matches.
 * - Without one, the write only succeeds if the object does not exist yet.
 *
 * Returns null when the precondition failed, so the caller can re-read and
 * retry instead of overwriting another writer.
 */
export async function putManifest(
  bucket: R2Bucket,
  workspaceId: string,
  manifest: WorkspaceManifest,
  etag?: string
): Promise<R2Object | null> {
  const body = `${JSON.stringify(manifest, null, 2)}\n`;
  return bucket.put(manifestKey(workspaceId), body, {
    onlyIf: etag ? { etagMatches: etag } : { etagDoesNotMatch: "*" },
    httpMetadata: { contentType: "application/json; charset=utf-8" },
  });
}

export async function readManifest(
  bucket: R2Bucket,
  workspaceId: string
): Promise<{ manifest: WorkspaceManifest; etag: string } | null> {
  const object = await bucket.get(manifestKey(workspaceId));
  if (!object) return null;

  const parsed: unknown = await object.json();
  if (!isWorkspaceManifest(parsed)) {
    throw new Error("Stored manifest has an invalid shape.");
  }
  return { manifest: parsed, etag: object.etag };
}
