/**
 * Routes a workspace's requests to its shards (ADR 0002).
 *
 * The router keeps each workspace's directory in the isolate, so routing costs
 * no request. A shard that answers `moved` makes the router drop its copy and
 * load it again. Until splits exist, every workspace has one shard named after
 * itself, which is what `singleShardSource` returns without a lookup.
 */

import { type ShardDirectory, controlShard, directoryProblems, shardForKey, singleShardDirectory } from "./directory";
import { movedEpoch } from "./moved";

/** Where the router gets a workspace's directory when it has none, or a stale one. */
export interface DirectorySource {
  load(workspaceId: string): Promise<ShardDirectory>;
}

/** Every workspace has one shard: the Durable Object named after it. */
export const singleShardSource: DirectorySource = {
  load: async (workspaceId) => singleShardDirectory(workspaceId),
};

export interface ShardRouterOptions {
  /** Directories kept per isolate; the oldest is dropped past this. */
  maxEntries?: number;
}

export class ShardRouter {
  private readonly cache = new Map<string, ShardDirectory>();
  private readonly loading = new Map<string, Promise<ShardDirectory>>();
  private readonly maxEntries: number;

  constructor(private readonly source: DirectorySource = singleShardSource, options: ShardRouterOptions = {}) {
    this.maxEntries = options.maxEntries ?? 10_000;
  }

  async directory(workspaceId: string): Promise<ShardDirectory> {
    const cached = this.cache.get(workspaceId);
    if (cached) return cached;
    let pending = this.loading.get(workspaceId);
    if (!pending) {
      pending = this.source.load(workspaceId).then((directory) => {
        const problems = directoryProblems(directory);
        if (directory.workspaceId !== workspaceId) problems.push(`the directory is for ${directory.workspaceId}`);
        if (problems.length > 0) throw new Error(`tapedb: the shard directory for ${workspaceId} is invalid: ${problems.join("; ")}`);
        this.remember(directory);
        return directory;
      }).finally(() => this.loading.delete(workspaceId));
      this.loading.set(workspaceId, pending);
    }
    return pending;
  }

  /** The shard for a partition key, or the control shard when there is none. */
  async shardFor(workspaceId: string, key?: string): Promise<string> {
    const directory = await this.directory(workspaceId);
    return key === undefined ? controlShard(directory) : shardForKey(directory, key);
  }

  /** Drops a cached directory older than `epoch`, so the next request loads a fresh one. */
  invalidate(workspaceId: string, epoch: number): void {
    const cached = this.cache.get(workspaceId);
    if (cached && cached.epoch <= epoch) this.cache.delete(workspaceId);
  }

  private remember(directory: ShardDirectory): void {
    this.cache.delete(directory.workspaceId);
    this.cache.set(directory.workspaceId, directory);
    if (this.cache.size > this.maxEntries) this.cache.delete(this.cache.keys().next().value as string);
  }
}

/**
 * Sends a request to the shard that owns it, and once more to the new owner
 * when the first answers `moved`. Only a request that can be sent twice is
 * resent: one without a body. A streamed body is already spent, so its
 * `moved` goes back to the caller, whose client retries it as it does any
 * retryable answer.
 */
export async function sendToShard(
  router: ShardRouter,
  workspaceId: string,
  send: (shard: string) => Promise<Response>,
  options: { key?: string; replayable: boolean }
): Promise<Response> {
  const first = await send(await router.shardFor(workspaceId, options.key));
  const epoch = movedEpoch(first);
  if (epoch === null) return first;
  router.invalidate(workspaceId, epoch);
  if (!options.replayable) return first;
  await first.body?.cancel();
  return send(await router.shardFor(workspaceId, options.key));
}

/**
 * The router the Worker uses. Until splits exist its source answers one shard
 * per workspace without a lookup; tests, and the stored directory once splits
 * ship, put another source in its place.
 */
let current = new ShardRouter();

export function workerRouter(): ShardRouter {
  return current;
}

/** Replaces the Worker's directory source; for tests and the split machinery. */
export function useDirectorySource(source: DirectorySource): void {
  current = new ShardRouter(source);
}
