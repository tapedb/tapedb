/**
 * The stored shard directory (ADR 0002, phase 1, step 4a-2).
 *
 * A workspace that was never split has no stored directory: it has one shard,
 * the Durable Object named after it, and nothing is read to learn that. A
 * split writes `ws/<id>/shards.json`, and each write must carry a higher epoch
 * than the one it replaces and lands only if nobody wrote in between.
 *
 * Every shard reads the directory when it boots and fences on its epoch: a
 * request routed by an older directory is answered `moved`, and the Worker
 * reads the stored directory again. So the Worker can start out assuming one
 * shard per workspace, without a lookup, and still never land a request on a
 * shard that no longer owns it.
 */

import { parseShardName, workspacePrefix } from "../engine/r2-keys";
import { type ShardDirectory, directoryProblems, shardsOf } from "./directory";

export function directoryKey(workspaceId: string): string {
  return `${workspacePrefix(workspaceId)}/shards.json`;
}

/** What is wrong with a directory to store, beyond `directoryProblems`. */
export function storedDirectoryProblems(directory: ShardDirectory): string[] {
  const problems = directoryProblems(directory);
  if (problems.length > 0) return problems;
  const shards = shardsOf(directory);
  for (const shard of shards) {
    if (parseShardName(shard)?.workspaceId !== directory.workspaceId) problems.push(`"${shard}" is not a shard name of this workspace`);
  }
  if (!shards.includes(directory.workspaceId)) problems.push("the control shard owns no range");
  return problems;
}

export interface StoredDirectory {
  directory: ShardDirectory;
  etag: string;
}

/** The stored directory, or null for a workspace that was never split. */
export async function readStoredDirectory(bucket: R2Bucket, workspaceId: string): Promise<StoredDirectory | null> {
  const object = await bucket.get(directoryKey(workspaceId));
  if (!object) return null;
  const directory = await object.json<ShardDirectory>();
  const problems = storedDirectoryProblems(directory);
  if (directory.workspaceId !== workspaceId) problems.push(`the directory is for ${directory.workspaceId}`);
  if (problems.length > 0) throw new Error(`tapedb: the stored shard directory for ${workspaceId} is invalid: ${problems.join("; ")}`);
  return { directory, etag: object.etag };
}

/** `readStoredDirectory` with two more tries, for a read that fails in passing. */
export async function readStoredDirectoryWithRetries(bucket: R2Bucket, workspaceId: string): Promise<StoredDirectory | null> {
  for (let attempt = 0; ; attempt += 1) {
    try {
      return await readStoredDirectory(bucket, workspaceId);
    } catch (error) {
      if (attempt >= 2 || (error instanceof Error && error.message.includes("is invalid"))) throw error;
      await new Promise((resolve) => setTimeout(resolve, 100 * 4 ** attempt));
    }
  }
}

export type StoreDirectoryErrorCode = "directory_invalid" | "directory_conflict";

export class StoreDirectoryError extends Error {
  constructor(readonly code: StoreDirectoryErrorCode, message: string) {
    super(message);
    this.name = "StoreDirectoryError";
  }
}

/**
 * Stores a new directory in place of `previous` (null when none is stored).
 * Refuses one whose epoch is not above the previous one's, and one written
 * after somebody else changed the stored copy.
 */
export async function storeDirectory(bucket: R2Bucket, directory: ShardDirectory, previous: StoredDirectory | null): Promise<StoredDirectory> {
  const problems = storedDirectoryProblems(directory);
  if (problems.length > 0) throw new StoreDirectoryError("directory_invalid", `The shard directory is invalid: ${problems.join("; ")}.`);
  const floor = previous?.directory.epoch ?? 0;
  if (directory.epoch <= floor) throw new StoreDirectoryError("directory_invalid", `A new directory needs an epoch above ${floor}.`);
  const written = await bucket.put(directoryKey(directory.workspaceId), `${JSON.stringify(directory)}\n`, {
    onlyIf: previous ? { etagMatches: previous.etag } : { etagDoesNotMatch: "*" },
    httpMetadata: { contentType: "application/json; charset=utf-8" },
  });
  if (!written) throw new StoreDirectoryError("directory_conflict", "The shard directory changed while this one was written; read it again.");
  return { directory, etag: written.etag };
}
