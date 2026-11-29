/**
 * Live queries across shards (ADR 0002, phase 1, step 3b-2).
 *
 * A Worker cannot hold a subscription open, so the client merges: when the
 * workspace has more than one shard, a live query that may touch several is
 * subscribed on a read-only client per shard, and their answers merge with
 * the same `mergeAnswers` the Worker uses for one-off reads. A query pinned
 * to one key's shard subscribes there alone.
 *
 * The shard clients only read. They share the parent's token cache, because
 * one claim serves every shard of a workspace, and have an in-memory outbox,
 * so no shard client can flush the parent's queued writes.
 */

import { createClientParts, type ClientDeps } from "../client/data-client";
import type { DataClientImpl } from "../client/data-client";
import { MemoryOutbox } from "../client/outbox";
import type { QueryDocument, QueryState } from "../client/types";
import { type ShardDirectory, controlShard } from "../shards/directory";
import { ReadRouteError, checkReadAcrossShards, mergeAnswers, shardDocument, shardsForQuery, type ReadGraph, type ShardAnswer } from "../shards/read-fanout";
import type { ModelInfo } from "./schema";

export interface ShardClientConfig {
  workspaceId: string;
  apiUrl: string;
  schema: unknown;
}

/** Where a live query reads from: the parent client, some shards, or nowhere (refused). */
export type ReadPlan =
  | { kind: "parent" }
  | { kind: "shards"; shards: string[]; document: QueryDocument }
  | { kind: "refused"; code: string; message: string };

export class ShardedReads {
  private directory: ShardDirectory | null = null;
  private epoch = -1;
  private loading: Promise<void> | null = null;
  private readonly clients = new Map<string, DataClientImpl>();
  private readonly listeners = new Set<() => void>();
  private readonly graph: ReadGraph;
  /**
   * The last merged state per query key and the shard states it came from. A
   * component builds a new query object every render; this keeps the merged
   * state the same object while no shard's state changed.
   */
  readonly merges = new Map<string, { parts: QueryState[]; state: QueryState }>();

  constructor(
    private readonly parent: DataClientImpl,
    private readonly config: ShardClientConfig,
    private readonly deps: ClientDeps,
    graph: Record<string, ModelInfo>
  ) {
    this.graph = graph as unknown as ReadGraph;
    parent.onShards((shards) => this.learn(shards));
  }

  /** Runs when the directory changes, so live queries re-attach to the right shards. */
  onChange(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /** Where `document` reads from now. */
  plan(document: QueryDocument): ReadPlan {
    const directory = this.directory;
    if (directory === null || directory.ranges.length === 1) return { kind: "parent" };
    try {
      checkReadAcrossShards(this.graph, document as never);
    } catch (error) {
      if (error instanceof ReadRouteError) return { kind: "refused", code: error.code, message: error.message };
      throw error;
    }
    const shards = shardsForQuery(directory, this.graph, document as never);
    if (shards.length === 1 && shards[0] === controlShard(directory)) return { kind: "parent" };
    return { kind: "shards", shards, document: shardDocument(document as never, { cursors: false }) as QueryDocument };
  }

  /** The read client for one shard, opened on first use. */
  client(shard: string): DataClientImpl {
    let client = this.clients.get(shard);
    if (!client) {
      const url = new URL(this.parent.socketUrl());
      url.searchParams.set("shard", shard);
      client = createClientParts(
        {
          workspaceId: this.config.workspaceId,
          apiUrl: this.config.apiUrl,
          websocketUrl: url.toString(),
          getToken: this.parent.tokenSource(),
          schema: this.config.schema as never,
        },
        { ...this.deps, outbox: new MemoryOutbox() }
      ).impl;
      this.clients.set(shard, client);
    }
    return client;
  }

  /**
   * Rows shown per query once `loadMore()` has run, by query key. Each shard
   * widens its own subscription a page at a time; the first `window` rows of
   * the shards' rows together are the first `window` rows of the workspace.
   */
  private readonly windows = new Map<string, number>();
  private readonly loadingMore = new Map<string, Promise<boolean>>();

  /** Shows the next page of a live query that reads several shards. False when there is none. */
  loadMore(key: string, plan: Extract<ReadPlan, { kind: "shards" }>, original: QueryDocument): Promise<boolean> {
    const running = this.loadingMore.get(key);
    if (running) return running;
    const work = (async () => {
      const state = this.state(plan, original, key);
      const infos = Object.values(state.pageInfo ?? {}) as Array<{ hasMore?: boolean }>;
      if (state.data === null || !infos.some((info) => info.hasMore)) return false;
      const page = pageSize(original);
      if (page === null) return false;
      await Promise.all(plan.shards.map((shard) => this.client(shard).loadMore(plan.document)));
      this.windows.set(key, (this.windows.get(key) ?? page) + page);
      this.merges.delete(key);
      for (const listener of [...this.listeners]) listener();
      return true;
    })().finally(() => this.loadingMore.delete(key));
    this.loadingMore.set(key, work);
    return work;
  }

  /** The merged live state of `plan` across its shards. */
  state(plan: Extract<ReadPlan, { kind: "shards" }>, original: QueryDocument, key?: string): QueryState {
    const window = key === undefined ? undefined : this.windows.get(key);
    if (window !== undefined) original = withLimit(original, window);
    const states = plan.shards.map((shard) => this.client(shard).getQueryState(plan.document));
    const error = states.find((state) => state.error)?.error ?? null;
    const isLoading = states.some((state) => state.isLoading);
    const ready = states.every((state) => state.data !== null && state.data !== undefined);
    if (!ready) return { data: null, isLoading: isLoading || !error, error };
    const merged = mergeAnswers(original as never, states.map((state) => ({ data: state.data, pageInfo: state.pageInfo ?? {} }) as ShardAnswer));
    return { data: merged.data as QueryState["data"], pageInfo: merged.pageInfo as QueryState["pageInfo"], isLoading, error };
  }

  close(): void {
    for (const client of this.clients.values()) client.close();
    this.clients.clear();
    this.listeners.clear();
    this.merges.clear();
  }

  private learn(shards: { count: number; epoch: number }): void {
    if (shards.epoch === this.epoch) return;
    if (shards.count <= 1) {
      this.epoch = shards.epoch;
      if (this.directory !== null) {
        this.directory = null;
        this.closeUnused(new Set());
        this.changed();
      }
      return;
    }
    if (this.loading) return;
    this.loading = this.parent
      .shardDirectory()
      .then((directory) => {
        this.epoch = directory.epoch;
        this.directory = directory;
        this.closeUnused(new Set(directory.ranges.map((range) => range.shard)));
        this.changed();
      })
      .catch(() => {
        // Keep reading through the parent; the next session:ready asks again.
      })
      .finally(() => {
        this.loading = null;
      });
  }

  private closeUnused(keep: Set<string>): void {
    for (const [shard, client] of this.clients) {
      if (keep.has(shard)) continue;
      client.close();
      this.clients.delete(shard);
    }
  }

  private changed(): void {
    this.merges.clear();
    this.windows.clear();
    for (const listener of [...this.listeners]) listener();
  }
}

type Top = Record<string, { $?: { limit?: number } }>;

/** The page size of a paged query: its top-level limit. */
function pageSize(document: QueryDocument): number | null {
  for (const node of Object.values(document as unknown as Top)) {
    if (typeof node?.$?.limit === "number" && node.$.limit > 0) return node.$.limit;
  }
  return null;
}

function withLimit(document: QueryDocument, limit: number): QueryDocument {
  return Object.fromEntries(Object.entries(document as unknown as Top).map(([name, node]) => [name, typeof node?.$?.limit === "number" ? { ...node, $: { ...node.$, limit } } : node])) as unknown as QueryDocument;
}
