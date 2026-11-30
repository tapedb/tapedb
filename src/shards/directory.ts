/**
 * Which shard owns which rows of a workspace (ADR 0002).
 *
 * A workspace's rows are placed by a 32-bit hash of their partition key, and
 * the directory splits that hash space into ranges, each owned by one shard: a
 * Durable Object with its own SQLite database and transaction log. The epoch
 * goes up on every change, so a cached directory can tell it is stale.
 *
 * Every workspace starts with one shard that owns the whole space and is named
 * after the workspace itself. That shard is the Durable Object the workspace
 * has always had, so a workspace created before shards existed keeps its data
 * where it is. It stays the workspace's control shard after any split.
 */

/** The size of the hash space: keys hash to [0, HASH_SPACE). */
export const HASH_SPACE = 2 ** 32;

export interface ShardRange {
  /** The first hash this range owns; it owns up to the next range's `from`. */
  readonly from: number;
  /** The Durable Object name of the shard that owns it. */
  readonly shard: string;
}

export interface ShardDirectory {
  readonly workspaceId: string;
  /** Goes up on every change to the ranges. */
  readonly epoch: number;
  /** Sorted by `from`; the first starts at 0. */
  readonly ranges: readonly ShardRange[];
}

/** A workspace's directory before any split: one shard, named after the workspace. */
export function singleShardDirectory(workspaceId: string): ShardDirectory {
  return { workspaceId, epoch: 0, ranges: [{ from: 0, shard: workspaceId }] };
}

/** The shard that holds the workspace's directory, erasure keys and reference data. */
export function controlShard(directory: ShardDirectory): string {
  return directory.workspaceId;
}

/**
 * FNV-1a over the key's UTF-8 bytes, then MurmurHash3's 32-bit finaliser:
 * fast, synchronous and stable across runtimes. Ranges split the hash space
 * by its high bits, and FNV-1a alone barely moves them when short keys differ
 * in their last character ("r0" to "r9" all landed in one quarter), so the
 * finaliser spreads every input bit over the whole hash. Placement needs
 * spread, not secrecy; the hash only ever decides which shard a key lives on.
 */
export function hashKey(key: string): number {
  let hash = 0x811c9dc5;
  for (const byte of new TextEncoder().encode(key)) {
    hash ^= byte;
    hash = Math.imul(hash, 0x01000193);
  }
  hash ^= hash >>> 16;
  hash = Math.imul(hash, 0x85ebca6b);
  hash ^= hash >>> 13;
  hash = Math.imul(hash, 0xc2b2ae35);
  hash ^= hash >>> 16;
  return hash >>> 0;
}

/** How many buckets a partition key may spread over. */
export const MAX_BUCKETS = 256;

/**
 * The key a row is placed by. A model with `partitionBy(field, { buckets })`
 * spreads one key's rows over that many keys, picked by the row's id, so one
 * busy key is written on several shards; any other model's key is its own.
 */
export function routingKey(key: string, id: string, buckets?: number): string {
  return buckets !== undefined && buckets > 1 ? `${key}\u001f${hashKey(id) % buckets}` : key;
}

/** Every key one partition key's rows can be placed by. */
export function bucketKeys(key: string, buckets?: number): string[] {
  return buckets !== undefined && buckets > 1 ? Array.from({ length: buckets }, (_, bucket) => `${key}\u001f${bucket}`) : [key];
}

/** The shard that owns `key`. */
export function shardForKey(directory: ShardDirectory, key: string): string {
  return shardForHash(directory, hashKey(key));
}

export function shardForHash(directory: ShardDirectory, hash: number): string {
  const { ranges } = directory;
  let low = 0;
  let high = ranges.length - 1;
  while (low < high) {
    const middle = (low + high + 1) >>> 1;
    if (ranges[middle]!.from <= hash) low = middle;
    else high = middle - 1;
  }
  return ranges[low]!.shard;
}

/** Every shard the directory names, each once, in range order. */
export function shardsOf(directory: ShardDirectory): string[] {
  return [...new Set(directory.ranges.map((range) => range.shard))];
}

/** What is wrong with a directory, or an empty list. */
export function directoryProblems(directory: ShardDirectory): string[] {
  const problems: string[] = [];
  if (typeof directory.workspaceId !== "string" || directory.workspaceId.length === 0) problems.push("workspaceId is empty");
  if (!Number.isInteger(directory.epoch) || directory.epoch < 0) problems.push("epoch is not a whole number from 0");
  const { ranges } = directory;
  if (!Array.isArray(ranges) || ranges.length === 0) return [...problems, "no ranges"];
  if (ranges[0]!.from !== 0) problems.push("the first range does not start at 0");
  ranges.forEach((range, index) => {
    if (!Number.isInteger(range.from) || range.from < 0 || range.from >= HASH_SPACE) problems.push(`range ${index} starts outside the hash space`);
    if (index > 0 && range.from <= ranges[index - 1]!.from) problems.push(`range ${index} does not start after range ${index - 1}`);
    if (typeof range.shard !== "string" || range.shard.length === 0) problems.push(`range ${index} names no shard`);
  });
  return problems;
}
