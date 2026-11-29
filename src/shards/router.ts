/**
 * Routes a workspace's requests to its shards (ADR 0002).
 *
 * The router keeps each workspace's directory in the isolate, so routing costs
 * no request. It starts out assuming a workspace has one shard, which is true
 * of every workspace never split, so most workspaces are never looked up. A
 * shard that answers `moved` makes the router drop its copy and read the
 * stored directory, which is how it learns of a split.
 */

import { type ShardDirectory, controlShard, directoryProblems, shardForKey, singleShardDirectory } from "./directory";
import { SHARDS_HEADER, movedEpoch } from "./moved";
import { readStoredDirectory } from "./stored";

export interface LoadOptions {
  /**
   * A shard answered `moved` to a request routed by the cached directory, so
   * the source must read the stored one rather than assume one shard.
   */
  refresh: boolean;
}

/** Where the router gets a workspace's directory when it has none, or a stale one. */
export interface DirectorySource {
  load(workspaceId: string, options: LoadOptions): Promise<ShardDirectory>;
}

/** Every workspace has one shard: the Durable Object named after it. */
export const singleShardSource: DirectorySource = {
  load: async (workspaceId) => singleShardDirectory(workspaceId),
};

/**
 * The Worker's source: one shard without a lookup, until a shard answers
 * `moved`; then the directory stored in R2, or one shard if none is stored.
 */
export function storedDirectorySource(bucket: () => R2Bucket): DirectorySource {
  return {
    load: async (workspaceId, { refresh }) => {
      if (!refresh) return singleShardDirectory(workspaceId);
      return (await readStoredDirectory(bucket(), workspaceId))?.directory ?? singleShardDirectory(workspaceId);
    },
  };
}

export interface ShardRouterOptions {
  /** Directories kept per isolate; the oldest is dropped past this. */
  maxEntries?: number;
}

export class ShardRouter {
  private readonly cache = new Map<string, ShardDirectory>();
  private readonly loading = new Map<string, Promise<ShardDirectory>>();
  /** Workspaces whose cached directory a shard refused, to be read from the source. */
  private readonly stale = new Set<string>();
  private readonly maxEntries: number;

  constructor(private readonly source: DirectorySource = singleShardSource, options: ShardRouterOptions = {}) {
    this.maxEntries = options.maxEntries ?? 10_000;
  }

  async directory(workspaceId: string): Promise<ShardDirectory> {
    const cached = this.cache.get(workspaceId);
    if (cached) return cached;
    let pending = this.loading.get(workspaceId);
    if (!pending) {
      const refresh = this.stale.has(workspaceId);
      pending = this.source.load(workspaceId, { refresh }).then((directory) => {
        const problems = directoryProblems(directory);
        if (directory.workspaceId !== workspaceId) problems.push(`the directory is for ${directory.workspaceId}`);
        if (problems.length > 0) throw new Error(`tapedb: the shard directory for ${workspaceId} is invalid: ${problems.join("; ")}`);
        if (refresh) this.stale.delete(workspaceId);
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

  /** The directory read from the source now, not the cached or assumed one. */
  async fresh(workspaceId: string): Promise<ShardDirectory> {
    // A load already running may assume one shard; let it land first.
    await this.loading.get(workspaceId)?.catch(() => undefined);
    this.cache.delete(workspaceId);
    this.stale.add(workspaceId);
    return this.directory(workspaceId);
  }

  /** Drops a cached directory older than `epoch`, so the next request loads a fresh one. */
  invalidate(workspaceId: string, epoch: number): void {
    const cached = this.cache.get(workspaceId);
    if (cached && cached.epoch > epoch) return;
    this.cache.delete(workspaceId);
    this.stale.add(workspaceId);
    if (this.stale.size > this.maxEntries) this.stale.delete(this.stale.values().next().value as string);
  }

  private remember(directory: ShardDirectory): void {
    this.cache.delete(directory.workspaceId);
    this.cache.set(directory.workspaceId, directory);
    if (this.cache.size > this.maxEntries) this.cache.delete(this.cache.keys().next().value as string);
  }
}

/**
 * A copy of `request` for a shard, stamped with the directory it was routed
 * by: `<shard count>:<epoch>` in the shards header, which the shard fences on
 * and echoes to sockets. The body goes along unread.
 */
export function stampRequest(request: Request, directory: ShardDirectory): Request {
  const headers = new Headers(request.headers);
  headers.set(SHARDS_HEADER, `${directory.ranges.length}:${directory.epoch}`);
  const init: RequestInit & { duplex?: string } = { method: request.method, headers, redirect: request.redirect };
  if (request.body !== null) { init.body = request.body; init.duplex = "half"; }
  return new Request(request.url, init);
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
  send: (shard: string, directory: ShardDirectory) => Promise<Response>,
  options: { key?: string; replayable: boolean }
): Promise<Response> {
  const route = async () => {
    const directory = await router.directory(workspaceId);
    return send(options.key === undefined ? controlShard(directory) : shardForKey(directory, options.key), directory);
  };
  const first = await route();
  const epoch = movedEpoch(first);
  if (epoch === null) return first;
  router.invalidate(workspaceId, epoch);
  if (!options.replayable) return first;
  await first.body?.cancel();
  return route();
}

/**
 * The router the Worker uses: one shard per workspace until a shard says
 * otherwise, then the stored directory. Tests put another source in its place.
 */
let bucket: R2Bucket | undefined;
let current = new ShardRouter(storedDirectorySource(() => {
  if (!bucket) throw new Error("tapedb: the shard router needs the DATA bucket to read a stored directory.");
  return bucket;
}));

export function workerRouter(env?: { DATA?: R2Bucket }): ShardRouter {
  if (env?.DATA) bucket = env.DATA;
  return current;
}

/** Replaces the Worker's directory source; for tests and the split machinery. */
export function useDirectorySource(source: DirectorySource): void {
  current = new ShardRouter(source);
}

/** Puts the Worker's own source back: one shard until refused, then R2. */
export function useStoredDirectorySource(): void {
  current = new ShardRouter(storedDirectorySource(() => {
    if (!bucket) throw new Error("tapedb: the shard router needs the DATA bucket to read a stored directory.");
    return bucket;
  }));
}
