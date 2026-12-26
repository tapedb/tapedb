"use client";

/**
 * The client runtime under `createClient()`.
 *
 * One WebSocket per workspace carries live queries and presence; writes go
 * over HTTP. Queries are subscribed once per unique document, writes are
 * optimistic and durable through an IndexedDB outbox, and reconnects
 * re-authenticate and resubscribe.
 */

import { id, randomUuid } from "./id";
import { MAX_SOCKET_MESSAGE_BYTES } from "../socket-protocol";
import { retryWhileRecovering, type RecoveringRetryOptions } from "./recovering";
import { createStorageClient, type StorageFetch } from "./storage-client";
import { createOutbox, indexedDbAvailable, scopedOutboxName, type Outbox } from "./outbox";
import { applyOptimisticOps, applyQueryDiff, certainMatches } from "./query-cache";
import { QuerySocket, type WebSocketFactory } from "./socket";
import { ClaimRefusedError, asClaimRefused } from "./claim-refused";
import { MOVED_CODE } from "../shards/moved";
import { cloneJson, stableStringify } from "./stable";
import type { SavedReads } from "./saved-reads";
import type {
  DataClient,
  InitConfig,
  OutboxEntry,
  PresencePeer,
  PresenceError,
  PresencePeersOptions,
  PresenceSubscribeOptions,
  QueryDocument,
  QueryEntity,
  QueryError,
  QueryOptions,
  QueryPageInfo,
  QueryResult,
  QueryState,
  SchemaDefinition,
  ServerMessage,
  TopicListener,
  TopicGap,
  TopicSender,
  TransactInput,
  TxOp,
  TxStep,
  VectorSearchRequest,
  WriteRejection,
} from "./types";

const DEFAULT_API_URL = "http://localhost:8787";
const MAX_RETRY_DELAY_MS = 30_000;
const BASE_RETRY_DELAY_MS = 1_000;

/** Consecutive auth failures before reconnecting stops and the error surfaces. */
const MAX_AUTH_ATTEMPTS = 3;

/**
 * A page request is a one-shot subscription that nothing retries, so it must
 * not hang forever when the socket drops mid-flight.
 */
const LOAD_MORE_TIMEOUT_MS = 15_000;

/**
 * `session:error` codes that mean "this token will not work". Transport and
 * internal errors stay retryable; these stop the loop instead of hammering the
 * claim endpoint every 250ms.
 */
const TERMINAL_AUTH_CODES = new Set([
  "unauthenticated",
  "permission_denied",
  "claim_expired",
  "wrong_workspace",
  "invalid_config",
]);

/** One read statement in `db.$queryProfile()`, with SQLite's plan for it. */
export interface ProfiledStatement {
  id: string;
  /** Where it ran: a typed read, a live query, or a named SQL query. */
  sources: Array<"query" | "live" | "sql">;
  /** The SQL as it ran, with placeholders: never a value. */
  sql: string;
  truncated: boolean;
  count: number;
  rowsReturned: number;
  /** Rows SQLite read to answer it, summed; null where the runtime does not count. */
  rowsRead: number | null;
  /** Wall time. On Cloudflare a statement that never waits on I/O reads 0. */
  totalMs: number;
  maxMs: number;
  lastAt: number;
  /** SQLite's plan, or null when it could not be explained. */
  plan: Array<{ id: number; parent: number; detail: string }> | null;
  /** Model tables read whole, without an index. */
  fullScans?: string[];
  indexes?: string[];
  /** Columns the statement compares on a fully scanned table: candidates for `.index()`. */
  indexCandidates?: Array<{ table: string; columns: string[] }>;
}

export interface QueryProfile {
  /** When this object started recording; it starts again after an eviction. */
  since: number;
  /** Statements held (at most 200). */
  recorded: number;
  sort: "rowsRead" | "totalMs" | "count" | "rowsReturned";
  statements: ProfiledStatement[];
}

/** One recorded change to a row (`db.$history`). */
export interface HistoryEntry {
  /** Log sequence of the transaction. */
  seq: number;
  /** Commit time, ms since the epoch. */
  at: number;
  /** The writer's claim subject. */
  sub: string | null;
  /** The writer's workspace role level. */
  role: number | null;
  action: "insert" | "update" | "delete";
}

/**
 * What `GET /metrics` answers for one workspace.
 *
 * Deliberately loose on the inner shapes: the counter and timer names are the
 * engine's, and a client pinned to today's list would refuse to read a
 * workspace that gained one. The parts that a reader must not get wrong are
 * typed — the window the counters cover, and that the quantiles are estimates.
 */
export interface WorkspaceMetricsReport {
  /**
   * The verdict over the rest of the answer: `ok`, `degraded` or `failing`,
   * with one reason per problem. Codes are the engine's (a newer one may
   * appear), so they are typed as strings. Null from a Worker that predates it.
   */
  health: {
    status: "ok" | "degraded" | "failing";
    reasons: Array<{ code: string; status: "degraded" | "failing"; message: string }>;
  } | null;
  metrics: {
    /** When the object serving this workspace started counting, ms since the epoch. */
    since: number;
    uptimeMs: number;
    /**
     * Always true: a Durable Object is evicted when idle and starts again from
     * zero, so `counters` describe one object's lifetime, not the workspace's.
     */
    restartsCounters: true;
    counters: Record<string, number>;
    latency: {
      /** Always true: quantiles are bucket bounds, not samples. */
      estimated: true;
      bucketsMs: number[];
      timers: Record<string, {
        count: number;
        /** Exact. */
        sumMs: number;
        /** Exact. */
        maxMs: number;
        /** Exact; null when nothing was recorded. */
        meanMs: number | null;
        /** The bound of the bucket the rank falls in; null when nothing was recorded. */
        p50Ms: number | null;
        p95Ms: number | null;
        p99Ms: number | null;
        buckets: number[];
      }>;
    };
  };
  /** Read from storage and the socket list when you asked: exact, and survives a restart. */
  gauges: Record<string, unknown>;
  /** Each field above labelled `measured` or `estimated`. */
  measurement: Record<string, string>;
}

/**
 * Delivery bookkeeping for one webhook event. The body is not included: see
 * the engine's webhook-ops.ts for why (it carries row values that were written
 * for the endpoint, not filtered through the caller's read rules).
 */
export interface WebhookDelivery {
  id: string;
  /** Stable across retries: what a consumer deduplicates on. */
  eventId: string;
  endpoint: number;
  url: string;
  seq: number;
  model: string;
  op: string;
  status: "pending" | "delivered" | "dead";
  attempts: number;
  lastStatus: number | null;
  lastError: string | null;
  createdAt: number;
  nextAttemptAt: number;
  deliveredAt: number | null;
  revivedAt: number | null;
}

export interface WebhookEndpointHealth {
  endpoint: number;
  url: string;
  events: string[];
  models: string[] | null;
  /** The deployment no longer configures this endpoint; its events will die. */
  retired: boolean;
  pending: number;
  delivered: number;
  dead: number;
  /** The event this endpoint is waiting on; everything else waits behind it. */
  head: WebhookDelivery | null;
  backingOff: boolean;
  oldestPendingAgeMs: number | null;
}

export interface WebhookReport {
  endpoints: WebhookEndpointHealth[];
  totals: { pending: number; delivered: number; dead: number };
  policy: {
    firstRetryMs: number;
    maxRetryMs: number;
    maxAgeMs: number;
    maxAttempts: number;
    attemptsPerPass: number;
    retryLimit: number;
  };
}

export interface WebhookRetryRequest {
  ids?: string[];
  /** "delivered" is not accepted: an acknowledged event is never re-sent. */
  status?: "pending" | "dead";
  endpoint?: number;
  limit?: number;
}

export interface WebhookRetryOutcome {
  requeued: number;
  ids: string[];
  skipped: Array<{ id: string; reason: "not_found" | "already_delivered" }>;
  /** More matched the filter than the limit allowed; call again to continue. */
  more: boolean;
}

export interface FetchResponseLike {
  body?: ReadableStream<Uint8Array> | null;
  ok: boolean;
  status: number;
  /** Read where present: a view's ETag. */
  headers?: { get(name: string): string | null };
  json(): Promise<unknown>;
}

export type FetchLike = (
  url: string,
  init: {
    method: string;
    headers: Record<string, string>;
    body?: string;
  }
) => Promise<FetchResponseLike>;

export interface ClientDeps {
  fetch?: FetchLike;
  storageFetch?: StorageFetch;
  createWebSocket?: WebSocketFactory;
  outbox?: Outbox;
  /** Keeps the results of live queries on the device; absent means nothing is kept. */
  savedReads?: SavedReads;
  now?: () => number;
  /** Test hook: how requests wait out a restore (`recovering.ts`). */
  recoveringRetry?: RecoveringRetryOptions;
}

/** One row of the workspace's file index. */
export interface StoredFile {
  id: string;
  path: string;
  r2Key: string;
  size: number;
  contentType: string | null;
  /** The uploader's claim subject. */
  uploadedBy: string;
  createdAt: number;
  updatedAt: number;
}

interface ResolvedConfig {
  workspaceId: string;
  apiUrl: string;
  websocketUrl: string;
  getToken: TokenSource | null;
  schema?: SchemaDefinition;
  onWriteRejected?: (rejection: WriteRejection) => void;
}

interface CacheEntry {
  key: string;
  query: QueryDocument;
  state: QueryState;
  seq: number;
  subId: string;
  listeners: Set<() => void>;
  /**
   * Rows loaded per top-level namespace once `loadMore()` has run. The live
   * subscription is widened to this many rows, so a reconnect re-subscribes
   * every loaded page instead of resetting to the first, and diffs reach
   * rows on later pages too.
   */
  window?: Record<string, number>;
  /**
   * Set when the query's result is kept on the device (saved reads): the
   * server's rows without the optimistic writes `state.data` carries, so an
   * unsent or refused write is never saved.
   */
  server?: { data: QueryResult; pageInfo?: QueryPageInfo };
  /** Whether saved reads cover this query. */
  saved: boolean;
  /** The store has been asked for this query. */
  loaded?: true;
}


interface CacheSnapshot {
  key: string;
  seq: number;
  data: QueryResult;
}

type QueryDataMessage = Extract<ServerMessage, { type: "query:data" }>;

/** A one-shot `query:subscribe` awaiting its `query:data` reply. */
interface PageRequest {
  timer: ReturnType<typeof setTimeout>;
  resolve: (message: QueryDataMessage) => void;
  reject: (error: Error) => void;
}

export class ServerError extends Error {
  readonly code: string;
  readonly status: number;

  constructor(code: string, message: string, status = 0) {
    super(message);
    this.name = "ServerError";
    this.code = code;
    this.status = status;
  }
}

function isServerError(error: unknown): error is ServerError {
  return error instanceof ServerError;
}

/**
 * A 5xx, 408 or 429 means the write may well succeed on a later attempt, so the
 * outbox entry has to survive. Only a 4xx lets us conclude the write itself was
 * refused and can be dropped.
 */
function isRetryableServerError(error: ServerError): boolean {
  // `moved`: the rows went to another shard; the next attempt is routed there.
  if (error.status === 408 || error.status === 429 || error.code === "workspace_moving" || error.code === MOVED_CODE) return true;
  return error.status >= 500;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isTxStep(value: unknown): value is TxStep {
  return isRecord(value) && Array.isArray(value.ops) && isRecord(value.op);
}

function isTxOp(value: unknown): value is TxOp {
  return (
    isRecord(value) &&
    typeof value.op === "string" &&
    typeof value.namespace === "string" &&
    // A check that counts rows names none.
    (typeof value.id === "string" || value.op === "check")
  );
}

/**
 * Appends `incoming` rows to `existing`, dropping any row whose `id` was
 * already present.
 *
 * Deduping by id, not by position, is what makes a replayed page harmless: the
 * same cursor answered twice (a retry, a reconnect, a concurrent caller) cannot
 * duplicate rows. Engine rows always carry an id; a row without one is appended
 * as-is rather than silently dropped.
 */
function mergeRows(
  existing: readonly QueryEntity[],
  incoming: readonly QueryEntity[]
): QueryEntity[] {
  const seen = new Set<string>();
  const merged: QueryEntity[] = [];

  for (const row of [...existing, ...incoming]) {
    const rowId = typeof row.id === "string" ? row.id : null;
    if (rowId !== null) {
      if (seen.has(rowId)) continue;
      seen.add(rowId);
    }
    merged.push(row);
  }

  return merged;
}

function normalizeOps(input: TransactInput): TxOp[] {
  const ops: TxOp[] = [];

  const visit = (value: unknown): void => {
    if (Array.isArray(value)) {
      for (const item of value) visit(item);
      return;
    }
    if (isTxStep(value)) {
      for (const op of value.ops) ops.push(op);
      return;
    }
    if (isTxOp(value)) {
      ops.push(value);
      return;
    }
    throw new Error("tapedb: transact() received an invalid operation.");
  };

  for (const item of input) visit(item);
  return ops;
}

function readServerError(
  payload: unknown
): { code: string; message: string } | null {
  if (!isRecord(payload) || !isRecord(payload.error)) return null;
  const { code, message } = payload.error;
  if (typeof code !== "string" || typeof message !== "string") return null;
  return { code, message };
}

function isOkPayload(payload: unknown): boolean {
  return isRecord(payload) && payload.ok === true;
}

function trimTrailingSlash(value: string): string {
  return value.replace(/\/+$/, "");
}

/** Derives the engine websocket URL from the HTTP origin. */
export function deriveWebSocketUrl(
  apiUrl: string,
  workspaceId: string
): string {
  const base = trimTrailingSlash(apiUrl).replace(/^http/, "ws");
  return `${base}/engine/workspaces/${workspaceId}/websocket`;
}

/**
 * Default token provider for development.
 *
 * `tapedb dev` exposes `POST /_tapedb/claim`, which mints an OWNER claim with
 * no session. Production Workers refuse that route, so this fallback fails
 * closed: the error names the missing option instead of silently sending an
 * unauthenticated request.
 */
function createDevTokenProvider(apiUrl: string, workspaceId: string) {
  return async (): Promise<string> => {
    const response = await fetch(`${apiUrl}/_tapedb/claim`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ workspaceId }),
    });
    if (!response.ok) {
      const message =
        `tapedb: no getToken provided and the dev claim route returned ${response.status}. ` +
        `Pass init({ getToken: () => Promise<string> }) for production.`;
      if (response.status === 401 || response.status === 403) throw new ClaimRefusedError(response.status, message);
      throw new Error(message);
    }
    const body = (await response.json()) as { token?: unknown };
    if (typeof body.token !== "string") {
      throw new Error("tapedb: dev claim route returned no token.");
    }
    return body.token;
  };
}

class AuthScopeError extends Error {}

/** A token provider the client reuses: `invalidate()` makes the next call fetch a fresh claim. */
interface TokenSource {
  (): Promise<string>;
  invalidate(): void;
}

/** Seconds before a claim's `exp` at which the client stops reusing it. */
export const TOKEN_REFRESH_MARGIN_SECONDS = 30;

/** A claim's `exp` (seconds since the epoch), or undefined when the token does not carry one. */
function claimExpiry(token: string): number | undefined {
  try {
    const base64 = (token.split(".")[1] ?? "").replace(/-/g, "+").replace(/_/g, "/");
    const bytes = Uint8Array.from(atob(base64.padEnd(Math.ceil(base64.length / 4) * 4, "=")), (char) => char.charCodeAt(0));
    const exp = JSON.parse(new TextDecoder().decode(bytes)).exp;
    return typeof exp === "number" && Number.isFinite(exp) ? exp : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Reuses a claim until shortly before it expires, and lets concurrent callers
 * share one request. Every write and read used to ask `getToken` again, so an
 * app past 30 writes a minute ran into the claim route's per-subject limit and
 * its writes failed. A token without a readable `exp` is not reused.
 */
function cachedToken(getToken: () => Promise<string>): TokenSource {
  // Already a cache (a shard's read client shares its parent's): reuse it, so
  // an invalidate() reaches the one cache every shard reads from.
  if (typeof (getToken as Partial<TokenSource>).invalidate === "function") return getToken as TokenSource;
  let cached: { token: string; exp: number } | undefined;
  let pending: Promise<string> | undefined;
  let generation = 0;
  const source = (async () => {
    if (cached !== undefined && Date.now() / 1000 < cached.exp - TOKEN_REFRESH_MARGIN_SECONDS) return cached.token;
    if (pending === undefined) {
      const started = generation;
      pending = getToken()
        .then((token) => {
          const exp = claimExpiry(token);
          // An invalidate() during the request wins: do not keep what it asked to drop.
          if (started === generation) cached = exp === undefined ? undefined : { token, exp };
          return token;
        })
        // A refusal from the app's getToken becomes a ClaimRefusedError here,
        // so the rest of the client tells it apart from a write the engine refused.
        .catch((error: unknown) => {
          throw asClaimRefused(error);
        })
        .finally(() => {
          pending = undefined;
        });
    }
    return pending;
  }) as TokenSource;
  source.invalidate = () => {
    generation += 1;
    cached = undefined;
  };
  return source;
}

function scopedToken(getToken: () => Promise<string>, userId?: string): () => Promise<string> {
  if (userId === undefined) return getToken;
  return async () => {
    const token = await getToken();
    let subject: unknown;
    try {
      const payload = token.split(".")[1];
      const base64 = payload.replace(/-/g, "+").replace(/_/g, "/");
      const decoded = Uint8Array.from(atob(base64.padEnd(Math.ceil(base64.length / 4) * 4, "=")), char => char.charCodeAt(0));
      subject = JSON.parse(new TextDecoder().decode(decoded)).sub;
    } catch { /* Never assign an unreadable token to the selected user's queue. */ }
    if (subject !== userId) throw new AuthScopeError("tapedb: token subject differs from userId; close this client and create one for the current user.");
    return token;
  };
}

function resolveConfig(config: InitConfig): ResolvedConfig {
  const workspaceId = config.workspaceId ?? "";
  const apiUrl = trimTrailingSlash(config.apiUrl ?? DEFAULT_API_URL);
  const websocketUrl =
    config.websocketUrl ?? deriveWebSocketUrl(apiUrl, workspaceId);

  return {
    workspaceId,
    apiUrl,
    websocketUrl,
    getToken: cachedToken(scopedToken(config.getToken ?? createDevTokenProvider(apiUrl, workspaceId), config.userId)),
    schema: config.schema,
    onWriteRejected: config.onWriteRejected,
  };
}

/** Broadcast sends kept per topic while the socket is down. */
export const TOPIC_QUEUE_MESSAGES = 100;
/** How long a queued broadcast send stays worth sending. */
export const TOPIC_QUEUE_MS = 60_000;

/**
 * Where a client stands on one topic.
 *
 * `unaccountedOwnSends` is what keeps a client's own broadcasts from looking
 * like loss: the room delivers a frame to every socket but the one that sent
 * it, so a sent message occupies a sequence this client will never receive
 * live and every later arrival jumps over it.
 */
interface TopicProgress {
  /** Highest sequence seen, or covered by one of this client's own sends. */
  lastSeq?: number;
  /** The most recent jump, kept until the topic is left. */
  gap: TopicGap | null;
  /** Own sends that no missing sequence has consumed yet. */
  unaccountedOwnSends: number;
}

class DataClientImpl {

  private readonly config: ResolvedConfig;
  private readonly shardListeners = new Set<(shards: { count: number; epoch: number }) => void>();

  /** Called with the workspace's shard count and epoch on every `session:ready` that carries them. */
  onShards(listener: (shards: { count: number; epoch: number }) => void): () => void {
    this.shardListeners.add(listener);
    return () => this.shardListeners.delete(listener);
  }

  /**
   * The token source this client uses, for the read-only clients the model
   * client opens per shard: one claim serves every shard of a workspace, so
   * they share it instead of each asking for their own.
   */
  tokenSource(): (() => Promise<string>) | undefined {
    return this.config.getToken ?? undefined;
  }

  /** The workspace's shard directory, from the Worker's `/shards` route. */
  async shardDirectory(): Promise<{ workspaceId: string; epoch: number; ranges: Array<{ from: number; shard: string }> }> {
    const token = await this.requireToken();
    const response = await this.fetchImpl(`${this.config.apiUrl}/engine/workspaces/${this.config.workspaceId}/shards`, {
      method: "GET",
      headers: { authorization: `Bearer ${token}` },
    });
    const body = (await response.json().catch(() => null)) as { ok?: boolean; workspaceId?: string; epoch?: number; ranges?: Array<{ from: number; shard: string }> } | null;
    if (!response.ok || body?.ok !== true || !Array.isArray(body.ranges) || typeof body.epoch !== "number") {
      throw new Error(`tapedb: could not read the shard directory (HTTP ${response.status}).`);
    }
    return { workspaceId: this.config.workspaceId, epoch: body.epoch, ranges: body.ranges };
  }

  /** The websocket URL this client connects to. */
  socketUrl(): string {
    return this.config.websocketUrl;
  }
  private readonly fetchImpl: FetchLike;
  private readonly createWebSocket: WebSocketFactory | undefined;
  private readonly outbox: Outbox;
  private readonly savedReads: SavedReads | undefined;
  private readonly missingUserScope: boolean;
  private readonly now: () => number;

  private readonly cache = new Map<string, CacheEntry>();
  private readonly subIdToKey = new Map<string, string>();
  private nextSubId = 0;

  /** One-shot page subscriptions, keyed by their ephemeral subscription id. */
  private readonly pages = new Map<string, PageRequest>();
  /** Coalesces concurrent `loadMore()` calls for the same query. */
  private readonly pagesInFlight = new Map<string, Promise<boolean>>();
  private nextPageId = 0;

  private socket: QuerySocket | null = null;
  private retryTimer: ReturnType<typeof setTimeout> | null = null;
  private retryAttempt = 0;
  private authFailures = 0;
  private flushing: Promise<void> | null = null;
  private readonly inFlight = new Set<string>();
  /** Unacked optimistic ops, replayed over server data until they are acked. */
  private readonly pendingOps = new Map<string, readonly TxOp[]>();
  /** Saved reads only: the queue an earlier session left is in `pendingOps`. */
  private pendingRestored: Promise<void> = Promise.resolve();
  /** Writes in `pendingOps` that this session only read from the outbox. */
  private readonly restoredIds = new Set<string>();
  /** Writes settled while the outbox was being read. */
  private settledDuringRestore: Set<string> | null = null;
  private readonly peerCache = new Map<string, PresencePeer[]>();
  private readonly topicListeners = new Map<string, Set<TopicListener>>();
  /**
   * What this client knows of each joined topic's sequence: the highest one it
   * has seen, the last run it jumped over, and how many of its own sends are
   * still unmatched. A rejoin asks for everything after `lastSeq`.
   */
  private readonly topicProgress = new Map<string, TopicProgress>();
  /** Sends made while the socket was down, sent after reconnecting. */
  private readonly topicQueue = new Map<string, Array<{ message: unknown; at: number }>>();
  /** This client's id across connections: replay skips its own messages. */
  private readonly topicOrigin = randomUuid();
  /** Who this socket is, from `session:ready`; undefined until then. */
  private sessionClientId: string | undefined;
  private readonly presenceListeners = new Map<
    string,
    Set<{
      includeSelf: boolean;
      listener: (peers: PresencePeer[]) => void;
      onError?: (error: PresenceError) => void;
    }>
  >();
  private readonly localPresence = new Map<
    string,
    { presence?: unknown; cursor?: unknown; drag?: unknown }
  >();
  private onlineHandler: (() => void) | null = null;
  private closed = false;
  /** Set by disconnect(): no socket and no sends until reconnect(). */
  private offline = false;

  constructor(config: InitConfig, deps: ClientDeps = {}) {
    this.config = resolveConfig(config);
    this.fetchImpl = retryWhileRecovering(deps.fetch ?? ((url, init) => fetch(url, init)), deps.recoveringRetry);
    this.createWebSocket = deps.createWebSocket;
    this.missingUserScope = deps.outbox === undefined && indexedDbAvailable() && !(typeof config.userId === "string" && config.userId.length > 0);
    this.outbox = deps.outbox ?? createOutbox({ dbName: scopedOutboxName(this.config.apiUrl, config.userId) });
    this.now = deps.now ?? (() => Date.now());
    this.savedReads = deps.savedReads;
    if (this.savedReads) this.pendingRestored = this.restorePending();

    if (
      typeof window !== "undefined" &&
      typeof window.addEventListener === "function"
    ) {
      this.onlineHandler = () => {
        // Offline by choice stays offline until reconnect().
        if (this.offline) return;
        this.retryAttempt = 0;
        // Coming back online is the user's chance to recover from an auth stop.
        this.authFailures = 0;
        this.socket?.reconnectNow();
        void this.flushOutbox();
      };
      window.addEventListener("online", this.onlineHandler);
    }

    // Replay whatever the outbox still holds, in every runtime and not only in
    // a browser: a page reload has IndexedDB behind it, and a React Native app
    // that was killed has whatever outbox the app injected. Waiting for a
    // `window` here is what used to make a mobile restart lose its queue.
    queueMicrotask(() => {
      void this.flushOutbox().catch(() => undefined);
    });
  }

  /**
   * Applies ops optimistically, queues them, and sends them. Resolves to
   * "applied" once the engine acknowledged them, or "queued" when the send
   * failed transiently and the outbox will retry. Permanent refusals reject.
   */
  async transact(input: TransactInput): Promise<"applied" | "queued"> {
    const ops = normalizeOps(input);
    if (ops.length === 0) return "applied";
    return (await this.submit(ops)).status;
  }

  /**
   * The write path every write takes: optimistic apply, outbox, send. Returns
   * the engine's result when it answered, so a bulk write can report the rows
   * it matched.
   */
  private async submit(
    ops: TxOp[]
  ): Promise<{ status: "applied" | "queued"; result?: Awaited<ReturnType<DataClientImpl["sendTransaction"]>> }> {

    const problem = this.configProblem();
    if (problem) {
      this.failActiveQueries("invalid_config", problem);
      throw new Error(problem);
    }

    const txId = id();
    const clientTxId = id();
    const outboxEntry: OutboxEntry = {
      clientTxId,
      txId,
      workspaceId: this.config.workspaceId,
      ops: ops.map((op) => cloneJson(op)),
      createdAt: this.now(),
      // Persisted with the entry before the first send. A retry reuses the
      // clientTxId, whose receipt the engine keeps permanently, so it
      // is applied at most once however many attempts it takes; past the
      // legacy receipt boundary the engine refuses it as retry_expired.
      attempts: 1,
    };

    const snapshot = this.snapshot();
    // The snapshot is "before this write" only if no other write was pending when it was taken.
    const startedAlone = this.pendingOps.size === 0;
    this.inFlight.add(clientTxId);

    try {
      await this.outbox.add(outboxEntry);
    } catch (error) {
      this.inFlight.delete(clientTxId);
      throw error;
    }

    this.pendingOps.set(clientTxId, outboxEntry.ops);
    this.applyOptimistic(ops);
    // Lazy-connect so the server push that reconciles this write can land.
    this.ensureSocket();

    try {
      // Disconnected: the write waits in the outbox; reconnect() sends it.
      if (this.offline) return { status: "queued" };
      const result = await this.sendTransaction(outboxEntry);
      await this.outbox.remove(clientTxId);
      this.settle(clientTxId);
      this.retryAttempt = 0;
      this.clearRetryTimer();
      return { status: "applied", result };
    } catch (error) {
      if (error instanceof ClaimRefusedError) {
        // Keep the write queued for when the person can claim again (the next
        // session:ready flushes it), but do not retry on a timer: every retry
        // would ask the claim route again and get the same refusal.
        return { status: "queued" };
      }
      if (error instanceof AuthScopeError || (isServerError(error) && !isRetryableServerError(error))) {
        try {
          await this.outbox.remove(clientTxId);
        } finally {
          this.settle(clientTxId);
          // Roll back at once only when this write was alone from start to
          // refusal. With others in flight, a snapshot can hold one of them,
          // and restoring it would bring back a write already refused.
          if (startedAlone && this.pendingOps.size === 0) this.restore(snapshot);
          // Either way the server's rows, with the writes still pending over
          // them, are the truth: refetch the live queries.
          this.resubscribeAll();
        }
        throw error;
      }
      // Transient (network, 5xx, 408, 429) or a rejected-after-retry write:
      // keep the optimistic state and the outbox entry so a later flush lands it.
      this.scheduleRetry();
      return { status: "queued" };
    } finally {
      this.inFlight.delete(clientTxId);
    }
  }

  /**
   * A bulk write, on the same path as every write: applied to the cached rows
   * it certainly matches, kept in the outbox, sent. The engine resolves the
   * rows when the write reaches it and writes them all in one transaction.
   * Online, `count` is the engine's; queued offline, it is the cached rows
   * changed so far, and `queued` is true.
   */
  async bulk(op: TxOp): Promise<{ count: number; queued?: true }> {
    const problem = this.configProblem();
    if (problem) throw new Error(problem);
    const local = new Set<string>();
    if (op.op === "patchMany" || op.op === "deleteMany") {
      for (const entry of this.cache.values()) {
        if (entry.state.data === null) continue;
        for (const match of certainMatches(entry.state.data, op.namespace, op.where)) local.add(match);
      }
    }
    const { status, result } = await this.submit([op]);
    if (status === "queued") return { count: local.size, queued: true };
    // Live queries refresh through the engine's invalidation; a one-shot read
    // after this call sees the new rows because it goes to the engine.
    return { count: result?.matched?.[0] ?? 0 };
  }

  /**
   * The workspace export, one parsed NDJSON record at a time, read from the
   * response stream as it arrives rather than buffered.
   */
  async erasePerson(subject: string): Promise<void> {
    if (!subject) throw new Error("A subject is required.");
    const token = await this.requireToken();
    const response = await this.fetchImpl(
      `${this.config.apiUrl}/engine/workspaces/${this.config.workspaceId}/subjects/${encodeURIComponent(subject)}`,
      { method: "DELETE", headers: { authorization: `Bearer ${token}` } }
    );
    if (!response.ok) {
      const error = readServerError(await response.json().catch(() => null));
      throw new ServerError(error?.code ?? "http_error", error?.message ?? `Erasure failed with HTTP ${response.status}.`, response.status);
    }
  }

  /**
   * Reads a published view (GET /views/<name>). No claim is sent: the view
   * is what anyone may read. With `etag`, a view that has not changed
   * answers `{ unchanged: true }`.
   */
  async viewOnce(name: string, params?: Record<string, unknown>, etag?: string): Promise<{ rows: Array<Record<string, unknown>>; etag: string | null; every: number | null; unchanged: boolean }> {
    if (!name) throw new Error("A view name is required.");
    const problem = this.configProblem();
    if (problem) throw new Error(problem);
    const search = new URLSearchParams();
    for (const [key, value] of Object.entries(params ?? {})) {
      if (value === undefined || value === null) continue;
      search.set(key, value instanceof Date ? String(value.getTime()) : typeof value === "object" ? JSON.stringify(value) : String(value));
    }
    const response = await this.fetchImpl(`${this.config.apiUrl}/engine/workspaces/${this.config.workspaceId}/views/${encodeURIComponent(name)}${search.size ? `?${search}` : ""}`, {
      method: "GET",
      headers: etag ? { "if-none-match": etag } : {},
    });
    if (response.status === 304) return { rows: [], etag: etag ?? null, every: null, unchanged: true };
    const body = (await response.json().catch(() => null)) as { ok?: boolean; data?: { rows?: Array<Record<string, unknown>> }; view?: { every?: number } } | null;
    if (!response.ok || !body?.ok || !Array.isArray(body.data?.rows)) {
      const error = readServerError(body);
      throw new ServerError(error?.code ?? "http_error", error?.message ?? `View failed with HTTP ${response.status}.`, response.status);
    }
    return { rows: body.data.rows, etag: response.headers?.get("etag") ?? null, every: typeof body.view?.every === "number" ? body.view.every : null, unchanged: false };
  }

  /** Polls a published view once per its interval and calls `listener` when its rows change. */
  watchView(name: string, params: Record<string, unknown> | undefined, listener: (rows: Array<Record<string, unknown>>) => void, options: { onError?: (error: unknown) => void } = {}): () => void {
    let stopped = false;
    let etag: string | undefined;
    let every = 1_000;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const poll = async () => {
      if (stopped) return;
      try {
        const answer = await this.viewOnce(name, params, etag);
        if (answer.every !== null) every = answer.every;
        if (!answer.unchanged && !stopped) {
          etag = answer.etag ?? undefined;
          listener(answer.rows);
        }
      } catch (error) {
        options.onError?.(error);
      }
      if (!stopped) timer = setTimeout(() => void poll(), every);
    };
    void poll();
    return () => {
      stopped = true;
      if (timer !== null) clearTimeout(timer);
    };
  }

  /** Runs a named SQL query from the schema (POST /sql). */
  async sqlQuery(name: string, params?: Record<string, unknown>): Promise<Array<Record<string, unknown>>> {
    if (!name) throw new Error("A query name is required.");
    const problem = this.configProblem();
    if (problem) throw new Error(problem);
    const token = await this.requireToken();
    const response = await this.fetchImpl(`${this.config.apiUrl}/engine/workspaces/${this.config.workspaceId}/sql`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ name, params: params ?? {} }),
    });
    const body = (await response.json().catch(() => null)) as { ok?: boolean; data?: { rows?: Array<Record<string, unknown>> } } | null;
    if (!response.ok || !body?.ok || !Array.isArray(body.data?.rows)) {
      const error = readServerError(body);
      throw new ServerError(error?.code ?? "http_error", error?.message ?? `Query failed with HTTP ${response.status}.`, response.status);
    }
    return body.data.rows;
  }

  async queryProfile(options: { sort?: QueryProfile["sort"]; limit?: number; reset?: boolean } = {}): Promise<QueryProfile | null> {
    const token = await this.requireToken();
    const query = new URLSearchParams();
    if (options.sort) query.set("sort", options.sort);
    if (options.limit !== undefined) query.set("limit", String(options.limit));
    const url = `${this.config.apiUrl}/engine/workspaces/${this.config.workspaceId}/queries${query.size ? `?${query}` : ""}`;
    const response = await this.fetchImpl(url, { method: options.reset ? "DELETE" : "GET", headers: { authorization: `Bearer ${token}` } });
    const body = (await response.json().catch(() => null)) as { ok?: boolean; data?: QueryProfile } | null;
    if (!response.ok || !body?.ok) {
      const error = readServerError(body);
      throw new ServerError(error?.code ?? "http_error", error?.message ?? `Query profile failed with HTTP ${response.status}.`, response.status);
    }
    return options.reset ? null : body.data ?? null;
  }

  async history(model: string, id: string): Promise<HistoryEntry[]> {
    if (!model || !id) throw new Error("A model and a row id are required.");
    const token = await this.requireToken();
    const query = new URLSearchParams({ model, id });
    const response = await this.fetchImpl(
      `${this.config.apiUrl}/engine/workspaces/${this.config.workspaceId}/history?${query}`,
      { method: "GET", headers: { authorization: `Bearer ${token}` } }
    );
    const body = (await response.json().catch(() => null)) as { ok?: boolean; data?: HistoryEntry[] } | null;
    if (!response.ok || !body?.ok || !Array.isArray(body.data)) {
      const error = readServerError(body);
      throw new ServerError(error?.code ?? "http_error", error?.message ?? `History failed with HTTP ${response.status}.`, response.status);
    }
    return body.data;
  }

  async metrics(): Promise<WorkspaceMetricsReport> {
    const token = await this.requireToken();
    const response = await this.fetchImpl(
      `${this.config.apiUrl}/engine/workspaces/${this.config.workspaceId}/metrics`,
      { method: "GET", headers: { authorization: `Bearer ${token}` } }
    );
    const body = (await response.json().catch(() => null)) as ({ ok?: boolean } & Partial<WorkspaceMetricsReport>) | null;
    if (!response.ok || !body?.ok || !body.metrics || !body.gauges) {
      const error = readServerError(body);
      throw new ServerError(error?.code ?? "http_error", error?.message ?? `Metrics failed with HTTP ${response.status}.`, response.status);
    }
    return { health: body.health ?? null, metrics: body.metrics, gauges: body.gauges, measurement: body.measurement ?? {} };
  }

  private async admin<T>(
    path: string,
    init: { method: string; headers?: Record<string, string>; body?: string },
    what: string
  ): Promise<T> {
    const token = await this.requireToken();
    const response = await this.fetchImpl(`${this.config.apiUrl}/engine/workspaces/${this.config.workspaceId}${path}`, {
      ...init,
      headers: { authorization: `Bearer ${token}`, ...(init.headers ?? {}) },
    });
    const body = (await response.json().catch(() => null)) as { ok?: boolean; data?: T } | null;
    if (!response.ok || !body?.ok || body.data === undefined) {
      const error = readServerError(body);
      throw new ServerError(error?.code ?? "http_error", error?.message ?? `${what} failed with HTTP ${response.status}.`, response.status);
    }
    return body.data;
  }

  async webhookReport(): Promise<WebhookReport> {
    return this.admin<WebhookReport>("/webhooks", { method: "GET" }, "Reading webhook health");
  }

  async webhookDeliveries(query: { status?: string; endpoint?: number; before?: number; limit?: number } = {}): Promise<WebhookDelivery[]> {
    const search = new URLSearchParams();
    for (const [key, value] of Object.entries(query)) {
      if (value !== undefined) search.set(key, String(value));
    }
    const suffix = search.size === 0 ? "" : `?${search.toString()}`;
    return this.admin<WebhookDelivery[]>(`/webhooks/deliveries${suffix}`, { method: "GET" }, "Listing webhook deliveries");
  }

  async webhookRetry(request: WebhookRetryRequest): Promise<WebhookRetryOutcome> {
    return this.admin<WebhookRetryOutcome>(
      "/webhooks/retry",
      { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(request) },
      "Retrying webhook deliveries"
    );
  }

  async *exportRecords(): AsyncGenerator<Record<string, unknown>> {
    const problem = this.configProblem();
    if (problem) throw new Error(problem);

    const token = await this.requireToken();
    const response = await this.fetchImpl(
      `${this.config.apiUrl}/engine/workspaces/${this.config.workspaceId}/export`,
      { method: "GET", headers: { authorization: `Bearer ${token}` } }
    );
    const body = (response as { body?: ReadableStream<Uint8Array> | null }).body;
    if (!response.ok || !body) {
      const payload = await response.json().catch(() => null);
      const error = readServerError(payload);
      throw new ServerError(
        error?.code ?? "http_error",
        error?.message ?? `Export failed with HTTP ${response.status}.`,
        response.status
      );
    }

    const reader = body.getReader();
    const decoder = new TextDecoder();
    let buffered = "";
    try {
      for (;;) {
        const { value, done } = await reader.read();
        buffered += done ? decoder.decode() : decoder.decode(value, { stream: true });
        let newline = buffered.indexOf("\n");
        while (newline !== -1) {
          const line = buffered.slice(0, newline);
          buffered = buffered.slice(newline + 1);
          if (line.trim()) yield JSON.parse(line) as Record<string, unknown>;
          newline = buffered.indexOf("\n");
        }
        if (done) break;
      }
      if (buffered.trim()) yield JSON.parse(buffered) as Record<string, unknown>;
    } finally {
      reader.releaseLock();
    }
  }

  /** One-shot read over HTTP: no socket, no cache, no live updates. */
  async queryOnce(
    query: QueryDocument
  ): Promise<{ data: QueryResult; pageInfo: QueryPageInfo }> {
    const problem = this.configProblem();
    if (problem) throw new Error(problem);

    const token = await this.requireToken();
    const response = await this.fetchImpl(
      `${this.config.apiUrl}/engine/workspaces/${this.config.workspaceId}/query`,
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({ query }),
      }
    );
    const payload = (await response.json().catch(() => null)) as {
      ok?: boolean;
      data?: QueryResult;
      pageInfo?: QueryPageInfo;
    } | null;
    if (!response.ok || payload?.ok !== true || payload.data === undefined) {
      const error = readServerError(payload);
      throw new ServerError(
        error?.code ?? "http_error",
        error?.message ?? `Query failed with HTTP ${response.status}.`,
        response.status
      );
    }
    return { data: payload.data, pageInfo: payload.pageInfo ?? {} };
  }

  /**
   * One nearest-neighbour search over HTTP, for the indexed vector field.
   *
   * Neither cached nor subscribed: the engine answers with rows it re-read from
   * SQLite and ranked by the index, so every call is one round trip and the
   * answer is true when it arrives and not after. A row the caller may not read
   * is absent from `rows` and from `scores`; a row the index still holds but
   * SQLite no longer does is absent too.
   */
  async searchOnce(
    request: VectorSearchRequest
  ): Promise<{
    rows: QueryEntity[];
    scores: Record<string, number>;
    truncated: boolean;
    mode: "vector" | "hybrid";
    reranked: boolean;
  }> {
    const problem = this.configProblem();
    if (problem) throw new Error(problem);

    const token = await this.requireToken();
    const response = await this.fetchImpl(
      `${this.config.apiUrl}/engine/workspaces/${this.config.workspaceId}/search`,
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${token}`,
        },
        body: JSON.stringify(request),
      }
    );
    const payload = (await response.json().catch(() => null)) as {
      ok?: boolean;
      data?: Record<string, QueryEntity[]>;
      search?: { scores?: Record<string, number>; truncated?: boolean; mode?: string; reranked?: boolean };
    } | null;
    if (!response.ok || payload?.ok !== true || payload.data === undefined) {
      const error = readServerError(payload);
      throw new ServerError(
        error?.code ?? "http_error",
        error?.message ?? `Search failed with HTTP ${response.status}.`,
        response.status
      );
    }
    return {
      rows: payload.data[request.model] ?? [],
      scores: payload.search?.scores ?? {},
      truncated: payload.search?.truncated === true,
      mode: payload.search?.mode === "hybrid" ? "hybrid" : "vector",
      reranked: payload.search?.reranked === true,
    };
  }

  /**
   * How much of a `t.stock()` quantity is left, added up over every shard.
   * One round trip, not cached: `moving` is what was between shards as the
   * answer was taken, which `left` may be short by.
   */
  async stockOnce(request: { model: string; id: string; field: string }): Promise<{ left: number; moving: number; held: number }> {
    const problem = this.configProblem();
    if (problem) throw new Error(problem);
    const token = await this.requireToken();
    const response = await this.fetchImpl(`${this.config.apiUrl}/engine/workspaces/${this.config.workspaceId}/stock`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
      body: JSON.stringify(request),
    });
    const payload = (await response.json().catch(() => null)) as { ok?: boolean; stock?: { left?: number; moving?: number; held?: number } } | null;
    if (!response.ok || payload?.ok !== true || payload.stock === undefined) {
      const error = readServerError(payload);
      throw new ServerError(error?.code ?? "http_error", error?.message ?? `Reading stock failed with HTTP ${response.status}.`, response.status);
    }
    return { left: payload.stock.left ?? 0, moving: payload.stock.moving ?? 0, held: payload.stock.held ?? 0 };
  }

  /** The workspace's file index. */
  async listFiles(): Promise<StoredFile[]> {
    const token = await this.requireToken();
    const response = await this.fetchImpl(
      `${this.config.apiUrl}/engine/workspaces/${this.config.workspaceId}/files`,
      { method: "GET", headers: { authorization: `Bearer ${token}` } }
    );
    const payload = (await response.json().catch(() => null)) as {
      ok?: boolean;
      data?: StoredFile[];
    } | null;
    if (!response.ok || payload?.ok !== true || !Array.isArray(payload.data)) {
      const error = readServerError(payload);
      throw new ServerError(
        error?.code ?? "http_error",
        error?.message ?? `Listing files failed with HTTP ${response.status}.`,
        response.status
      );
    }
    return payload.data;
  }

  subscribeQuery(query: QueryDocument, listener: () => void): () => void {
    const entry = this.entry(query);
    entry.listeners.add(listener);

    if (entry.listeners.size === 1) {
      this.ensureSocket();
      this.sendSubscribe(entry);
      this.loadSaved(entry);
    }

    return () => {
      entry.listeners.delete(listener);
      if (entry.listeners.size === 0) {
        this.socket?.send({ type: "query:unsubscribe", id: entry.subId });
      }
    };
  }

  getQueryState(query: QueryDocument): QueryState {
    return this.entry(query).state;
  }

  /**
   * Requests the next page for the cached query and appends it.
   *
   * The cursor comes from the engine (`pageInfo[namespace].nextCursor`), never
   * from a client-side offset: keyset pagination stays correct when rows are
   * inserted or deleted between pages. One request covers every top-level
   * namespace that reported a cursor; nested link results ride along with the
   * page instead of being paginated.
   */
  loadMore(query: QueryDocument): Promise<boolean> {
    const problem = this.configProblem();
    if (problem) {
      return Promise.reject(new Error(problem));
    }

    const entry = this.entry(query);
    const inFlight = this.pagesInFlight.get(entry.key);
    // Two callers asking for the same page share one request, so the rows can
    // only be appended once.
    if (inFlight) return inFlight;

    const document = this.nextPageDocument(entry);
    if (!document) return Promise.resolve(false);

    const tracked = this.requestPage(entry, document).finally(() => {
      this.pagesInFlight.delete(entry.key);
    });
    this.pagesInFlight.set(entry.key, tracked);
    return tracked;
  }

  /** This socket's session id from `session:ready`; what peers are matched against. */
  get clientId(): string | undefined {
    return this.sessionClientId;
  }

  publishPresence(target: string, presence: unknown): void {
    const entry = this.localPresence.get(target) ?? {};
    entry.presence = presence;
    this.localPresence.set(target, entry);
    this.ensureSocket();
    this.socket?.send({ type: "presence:set", target, presence });
    // The server rejects cursor/drag until presence exists, so replay them now.
    if (entry.cursor !== undefined) {
      this.socket?.send({ type: "cursor:set", target, cursor: entry.cursor });
    }
    if (entry.drag !== undefined) {
      this.socket?.send({ type: "drag:set", target, drag: entry.drag });
    }
  }

  publishCursor(target: string, cursor: unknown): void {
    const entry = this.localPresence.get(target) ?? {};
    entry.cursor = cursor;
    this.localPresence.set(target, entry);
    this.ensureSocket();
    this.socket?.send({ type: "cursor:set", target, cursor });
  }

  publishDrag(target: string, drag: unknown): void {
    const entry = this.localPresence.get(target) ?? {};
    entry.drag = drag;
    this.localPresence.set(target, entry);
    this.ensureSocket();
    this.socket?.send({ type: "drag:set", target, drag });
  }

  clearDrag(target: string): void {
    const entry = this.localPresence.get(target);
    if (entry) delete entry.drag;
    this.socket?.send({ type: "drag:clear", target });
  }

  clearPresence(target: string): void {
    this.localPresence.delete(target);
    this.socket?.send({ type: "presence:clear", target });
    this.peerCache.delete(target);
    this.notifyPresence(target);
  }

  subscribePresence(
    target: string,
    listener: (peers: PresencePeer[]) => void,
    options: PresenceSubscribeOptions = {}
  ): () => void {
    let listeners = this.presenceListeners.get(target);
    if (!listeners) {
      listeners = new Set();
      this.presenceListeners.set(target, listeners);
    }
    const entry = {
      includeSelf: options.includeSelf !== false,
      listener,
      ...(options.onError === undefined ? {} : { onError: options.onError }),
    };
    listeners.add(entry);
    this.ensureSocket();
    listener(this.peersFor(target, entry.includeSelf));

    return () => {
      listeners?.delete(entry);
      if (listeners?.size === 0) this.presenceListeners.delete(target);
    };
  }

  presencePeers(
    target: string,
    options: PresencePeersOptions = {}
  ): Promise<PresencePeer[]> {
    this.ensureSocket();
    return Promise.resolve(this.peersFor(target, options.includeSelf !== false));
  }

  /**
   * A room's peers as this client should see them.
   *
   * The server sends every socket in the room, the caller included, because a
   * client that predates `session:ready.clientId` has no other way to tell
   * which cursor is its own. The caller's own entry stays in the list and is
   * marked `isSelf: true`, so an app can render "you" without guessing by name
   * and no upgrade silently drops a cursor it used to draw. `includeSelf:
   * false` leaves it out for callers that want only the others.
   */
  private peersFor(target: string, includeSelf: boolean): PresencePeer[] {
    const peers = this.peerCache.get(target) ?? [];
    const self = this.sessionClientId;
    // No id yet (socket still opening) or an old Worker that never sent one:
    // the list is shown as it came, which is what such a Worker always did.
    if (self === undefined) return peers;
    if (!includeSelf) return peers.filter((peer) => peer.clientId !== self);
    return peers.map((peer) =>
      peer.clientId === self ? { ...peer, isSelf: true as const } : peer
    );
  }

  /**
   * Listens on a broadcast topic. The socket joins the topic with the first
   * listener and leaves it with the last, and rejoins after a reconnect.
   */
  subscribeTopic(topic: string, listener: TopicListener): () => void {
    let listeners = this.topicListeners.get(topic);
    if (!listeners) {
      listeners = new Set();
      this.topicListeners.set(topic, listeners);
    }
    listeners.add(listener);
    this.ensureSocket();
    if (listeners.size === 1) this.socket?.send({ type: "topic:join", topic });

    return () => {
      const current = this.topicListeners.get(topic);
      if (!current?.delete(listener) || current.size > 0) return;
      this.topicListeners.delete(topic);
      this.topicProgress.delete(topic);
      this.socket?.send({ type: "topic:leave", topic });
    };
  }

  /** The highest sequence this client has seen on `topic`, if any. */
  topicLastSeq(topic: string): number | undefined {
    return this.topicProgress.get(topic)?.lastSeq;
  }

  /** The last run of sequences this client jumped over on `topic`, if any. */
  topicGap(topic: string): TopicGap | null {
    return this.topicProgress.get(topic)?.gap ?? null;
  }

  private progressFor(topic: string): TopicProgress {
    let progress = this.topicProgress.get(topic);
    if (!progress) {
      progress = { gap: null, unaccountedOwnSends: 0 };
      this.topicProgress.set(topic, progress);
    }
    return progress;
  }

  /**
   * Folds one sequence into the topic's position. False means it had already
   * been seen: a replay can overlap what arrived live, so each sequence is
   * taken once.
   *
   * A jump is reported as a gap unless it can be accounted for by messages
   * this client sent itself — `own` here, or a live send still unmatched. A
   * client that is the only sender on a topic therefore sees no gaps: every
   * sequence it skips is one of its own broadcasts.
   */
  private accountTopicSeq(topic: string, seq: number, own: boolean): boolean {
    const progress = this.progressFor(topic);
    const last = progress.lastSeq;
    if (last !== undefined && seq <= last) return false;
    if (last === undefined) {
      progress.lastSeq = seq;
      return true;
    }
    progress.lastSeq = seq;
    if (own) return true;

    let expected = last + 1;
    while (expected < seq && progress.unaccountedOwnSends > 0) {
      progress.unaccountedOwnSends -= 1;
      expected += 1;
    }
    if (expected < seq) this.reportTopicGap(topic, { topic, expected, received: seq });
    return true;
  }

  private reportTopicGap(topic: string, gap: TopicGap): void {
    this.progressFor(topic).gap = gap;
    for (const listener of [...(this.topicListeners.get(topic) ?? [])]) {
      try {
        listener.gap?.(gap);
      } catch {
        // One listener's error must not keep the gap from the rest.
      }
    }
  }

  /**
   * Records that a `topic:send` frame reached the socket, so its sequence —
   * which this client will never be handed — is not mistaken for a loss.
   * Best effort: a frame the server refuses (an expiring claim) leaves one
   * spare, which at worst hides one later jump on the same connection.
   */
  private noteOwnTopicSend(topic: string): void {
    this.progressFor(topic).unaccountedOwnSends += 1;
  }

  /**
   * Sends to everyone else joined to `topic`. While the socket is down the
   * message waits (up to `TOPIC_QUEUE_MESSAGES` per topic, for
   * `TOPIC_QUEUE_MS`) and goes out after reconnecting: `"queued"`. False
   * only when that queue is full.
   */
  sendTopic(topic: string, message: unknown): boolean | "queued" {
    const encoded = JSON.stringify({ type: "topic:send", topic, message, origin: this.topicOrigin });
    if (encoded.length > MAX_SOCKET_MESSAGE_BYTES || new TextEncoder().encode(encoded).byteLength > MAX_SOCKET_MESSAGE_BYTES) return false;
    // Retain the exact validated JSON value, not a mutable caller object.
    message = JSON.parse(encoded).message;
    this.ensureSocket();
    if (this.socket?.send({ type: "topic:send", topic, message, origin: this.topicOrigin })) {
      this.noteOwnTopicSend(topic);
      return true;
    }
    const queue = (this.topicQueue.get(topic) ?? []).filter((item) => Date.now() - item.at < TOPIC_QUEUE_MS);
    if (queue.length >= TOPIC_QUEUE_MESSAGES) {
      this.topicQueue.set(topic, queue);
      return false;
    }
    queue.push({ message, at: Date.now() });
    this.topicQueue.set(topic, queue);
    return "queued";
  }

  private flushTopicQueue(): void {
    const now = Date.now();
    for (const [topic, queue] of [...this.topicQueue]) {
      const fresh = queue.filter((item) => now - item.at < TOPIC_QUEUE_MS);
      while (fresh.length > 0) {
        if (!this.socket?.send({ type: "topic:send", topic, message: fresh[0].message, origin: this.topicOrigin })) break;
        this.noteOwnTopicSend(topic);
        fresh.shift();
      }
      if (fresh.length > 0) this.topicQueue.set(topic, fresh);
      else this.topicQueue.delete(topic);
    }
  }

  async connect(): Promise<void> {
    const problem = this.configProblem();
    if (problem) {
      this.failActiveQueries("invalid_config", problem);
      throw new Error(problem);
    }

    this.authFailures = 0;
    this.ensureSocket();
    if (!this.socket) {
      throw new Error("tapedb: WebSocket is not available.");
    }
    await this.socket.connect();
  }

  async flushOutbox(): Promise<void> {
    if (this.closed || this.offline) return;
    if (this.configProblem()) return;
    if (this.flushing) return this.flushing;

    this.flushing = this.doFlush().finally(() => {
      this.flushing = null;
    });
    return this.flushing;
  }

  async clearOutbox(): Promise<void> {
    await this.outbox.clear(this.config.workspaceId);
    this.retryAttempt = 0;
    this.clearRetryTimer();
  }

  /**
   * Goes offline on purpose: closes the socket and holds writes in the outbox,
   * applied optimistically, as when the network is gone. Reads keep the rows
   * they had. reconnect() opens a new socket, resubscribes and sends the queue.
   */
  disconnect(): void {
    if (this.closed || this.offline) return;
    this.offline = true;
    this.clearRetryTimer();
    this.socket?.close();
    this.socket = null;
    this.sessionClientId = undefined;
  }

  reconnect(): void {
    if (this.closed || !this.offline) return;
    this.offline = false;
    this.retryAttempt = 0;
    this.authFailures = 0;
    // The new socket's session:ready resubscribes, republishes presence and flushes the outbox.
    this.ensureSocket();
  }

  close(): void {
    this.closed = true;
    this.clearRetryTimer();

    // No reply can arrive once the socket is gone; settle page requests now
    // instead of leaving them to time out.
    for (const id of [...this.pages.keys()]) {
      this.failPage(
        id,
        new Error(
          "tapedb: client closed while waiting for the next page."
        )
      );
    }

    if (
      this.onlineHandler &&
      typeof window !== "undefined" &&
      typeof window.removeEventListener === "function"
    ) {
      window.removeEventListener("online", this.onlineHandler);
      this.onlineHandler = null;
    }

    this.savedReads?.close();
    this.socket?.close();
    this.socket = null;
  }

  /** Signing out: deletes this user's saved reads and saves nothing more. */
  async clearSavedReads(): Promise<void> {
    await this.savedReads?.clear();
  }

  private configProblem(): string | null {
    if (this.missingUserScope) return "tapedb: pass userId (the claim subject) to scope persistent authenticated browser writes.";
    if (!this.config.workspaceId) {
      return "tapedb: missing workspace. Pass createClient({ workspace }).";
    }
    if (!this.config.getToken) {
      return "tapedb: missing getToken. Pass createClient({ getToken: () => Promise<string> }).";
    }
    return null;
  }

  private entry(query: QueryDocument): CacheEntry {
    const key = stableStringify(query);
    const existing = this.cache.get(key);
    if (existing) {
      existing.query = query;
      return existing;
    }

    const subId = `q${(this.nextSubId += 1)}`;
    const created: CacheEntry = {
      key,
      query,
      state: { data: null, isLoading: true, error: null },
      seq: 0,
      subId,
      listeners: new Set(),
      saved: this.savedReads?.covers(query) ?? false,
    };
    this.cache.set(key, created);
    this.subIdToKey.set(subId, key);
    return created;
  }

  private entryBySubId(subId: string): CacheEntry | undefined {
    const key = this.subIdToKey.get(subId);
    return key === undefined ? undefined : this.cache.get(key);
  }

  private sendSubscribe(entry: CacheEntry): void {
    this.socket?.send({
      type: "query:subscribe",
      id: entry.subId,
      query: this.liveDocument(entry),
    });
  }

  /**
   * The query the live subscription actually runs: the caller's query, with
   * each paged namespace's limit widened to the rows already loaded. The cache
   * key stays the caller's query, so `useQuery` callers are unaffected.
   */
  private liveDocument(entry: CacheEntry): QueryDocument {
    if (!entry.window) return entry.query;

    const document: QueryDocument = { ...entry.query };
    for (const [namespace, rows] of Object.entries(entry.window)) {
      const node = entry.query[namespace];
      if (!isRecord(node)) continue;
      const options: QueryOptions = isRecord(node.$) ? node.$ : {};
      // However many rows are loaded: the engine reads a wide window in
      // bounded chunks, so the subscription can cover every loaded page.
      const limit = Math.max(rows, typeof options.limit === "number" ? options.limit : 0);
      document[namespace] = { ...node, $: { ...options, limit } };
    }
    return document;
  }

  private resubscribeAll(): void {
    for (const entry of this.cache.values()) {
      if (entry.listeners.size > 0) this.sendSubscribe(entry);
    }
  }

  /**
   * The request for the next page: every top-level namespace with a cursor,
   * each carrying its own `after` on top of the options the caller already
   * passed. Returns null when nothing is left to fetch.
   */
  private nextPageDocument(entry: CacheEntry): QueryDocument | null {
    // A saved result's cursor belongs to a page the server has not sent yet.
    if (entry.state.data === null || entry.state.stale) return null;

    const document: QueryDocument = {};
    let hasCursor = false;

    for (const namespace of Object.keys(entry.query)) {
      const cursor = entry.state.pageInfo?.[namespace]?.nextCursor;
      if (typeof cursor !== "string" || cursor.length === 0) continue;

      const node = entry.query[namespace];
      const options: QueryOptions =
        isRecord(node) && isRecord(node.$) ? node.$ : {};
      document[namespace] = {
        ...(isRecord(node) ? node : {}),
        $: { ...options, after: cursor },
      };
      hasCursor = true;
    }

    return hasCursor ? document : null;
  }

  /**
   * Sends one page request and waits for its `query:data`.
   *
   * It is a subscription rather than an HTTP call because the paginated rows
   * must come from the same authenticated socket and the same view rules as the
   * first page. The id is ephemeral and unsubscribed as soon as the page lands,
   * so it never joins the live-query cache.
   */
  private async requestPage(
    entry: CacheEntry,
    document: QueryDocument
  ): Promise<boolean> {
    this.ensureSocket();
    const socket = this.socket;
    if (!socket) {
      throw new Error("tapedb: WebSocket is not available.");
    }
    await socket.connect();

    const id = `lm${(this.nextPageId += 1)}`;
    const response = new Promise<QueryDataMessage>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.failPage(
          id,
          new Error(
            "tapedb: loadMore() timed out waiting for the next page."
          )
        );
      }, LOAD_MORE_TIMEOUT_MS);
      this.pages.set(id, { timer, resolve, reject });
    });

    if (!socket.send({ type: "query:subscribe", id, query: document })) {
      this.failPage(
        id,
        new Error("tapedb: loadMore() could not send on the socket.")
      );
    }

    try {
      const message = await response;
      return this.appendPage(entry, message);
    } finally {
      socket.send({ type: "query:unsubscribe", id });
    }
  }

  /** Settles a pending page request with its reply. */
  private resolvePage(id: string, message: QueryDataMessage): boolean {
    const pending = this.pages.get(id);
    if (!pending) return false;
    this.pages.delete(id);
    clearTimeout(pending.timer);
    pending.resolve(message);
    return true;
  }

  /** Settles a pending page request with an error, at most once. */
  private failPage(id: string, error: Error): boolean {
    const pending = this.pages.get(id);
    if (!pending) return false;
    this.pages.delete(id);
    clearTimeout(pending.timer);
    pending.reject(error);
    return true;
  }

  /**
   * Appends a page to the cached result.
   *
   * Rows are deduped by id, so the same page delivered twice (a retried cursor,
   * a server that repeats a boundary row) cannot duplicate entities. `pageInfo`
   * is replaced with the page's own metadata; a namespace the engine no longer
   * caps loses its entry, which is what makes the next `loadMore()` return
   * false.
   */
  private appendPage(entry: CacheEntry, message: QueryDataMessage): boolean {
    if (entry.state.data === null) return false;

    const data: QueryResult = { ...entry.state.data };
    const pageInfo: QueryPageInfo = { ...(entry.state.pageInfo ?? {}) };

    for (const [namespace, rows] of Object.entries(message.data)) {
      if (!Array.isArray(rows)) continue;
      data[namespace] = mergeRows(data[namespace] ?? [], rows as QueryEntity[]);

      const info = message.pageInfo?.[namespace];
      if (info) pageInfo[namespace] = info;
      else delete pageInfo[namespace];
    }

    const next: QueryState = { data, isLoading: false, error: null };
    if (Object.keys(pageInfo).length > 0) next.pageInfo = pageInfo;

    entry.state = next;
    this.notify(entry);

    // Widen the live subscription to everything now loaded. The engine
    // answers with the same rows (plus anything that changed meanwhile), and
    // from then on a reconnect restores this window and diffs cover it.
    const window = { ...(entry.window ?? {}) };
    for (const namespace of Object.keys(message.data)) {
      const rows = data[namespace];
      if (Array.isArray(rows)) window[namespace] = rows.length;
    }
    entry.window = window;
    if (entry.listeners.size > 0) this.sendSubscribe(entry);
    return true;
  }

  private ensureSocket(): void {
    if (this.closed || this.offline) return;

    const problem = this.configProblem();
    if (problem) {
      this.failActiveQueries("invalid_config", problem);
      return;
    }

    if (this.socket) {
      void this.socket.connect().catch(() => undefined);
      return;
    }

    this.socket = new QuerySocket({
      baseUrl: this.config.websocketUrl,
      getToken: this.config.getToken!,
      createWebSocket: this.createWebSocket,
      onSessionReady: () => {
        this.authFailures = 0;
        // A reconnect is a new socket with a new id; the old one is gone.
        this.sessionClientId = undefined;
        this.resubscribeAll();
        this.republishPresence();
        for (const topic of this.topicListeners.keys()) {
          const since = this.topicProgress.get(topic)?.lastSeq;
          this.socket?.send({ type: "topic:join", topic, ...(since !== undefined ? { since } : {}) });
        }
        // After the rejoins, so a listener's own topic is joined first.
        this.flushTopicQueue();
        void this.flushOutbox();
      },
      onClaimRefused: (error) => {
        this.config.getToken?.invalidate();
        const message = error instanceof Error && error.message ? error.message : "The claim was refused; sign in again to resume.";
        this.endSavedAccess(message);
        this.failActiveQueries("unauthenticated", message);
      },
      onMessage: (message) => this.handleServerMessage(message),
    });

    void this.socket.connect().catch(() => {
      // QuerySocket keeps retrying; queries stay loading until the socket opens.
    });
  }

  private republishPresence(): void {
    for (const [target, entry] of this.localPresence) {
      if (entry.presence !== undefined) {
        this.socket?.send({
          type: "presence:set",
          target,
          presence: entry.presence,
        });
      }
      if (entry.cursor !== undefined) {
        this.socket?.send({ type: "cursor:set", target, cursor: entry.cursor });
      }
      if (entry.drag !== undefined) {
        this.socket?.send({ type: "drag:set", target, drag: entry.drag });
      }
    }
  }

  private patchPeer(
    target: string,
    clientId: string,
    patch: Partial<Pick<PresencePeer, "cursor" | "drag">>
  ): void {
    const peers = this.peerCache.get(target);
    if (!peers) return;
    const index = peers.findIndex((peer) => peer.clientId === clientId);
    if (index === -1) return;
    const next = [...peers];
    next[index] = { ...next[index], ...patch };
    this.peerCache.set(target, next);
    this.notifyPresence(target);
  }

  private notifyPresence(target: string): void {
    const listeners = this.presenceListeners.get(target);
    if (!listeners) return;
    for (const entry of [...listeners]) {
      entry.listener(this.peersFor(target, entry.includeSelf));
    }
  }

  /**
   * An `error` frame, routed to the handle whose request it refused.
   *
   * Presence refusals name the room they refused (`target`), so a socket that
   * holds several rooms can tell an app which one said no. A refusal naming a
   * room this client has no handle for is not dropped: it goes to every room
   * handle instead, because a frame nobody can route is the silence this
   * exists to remove. A code this client does not know is ignored outright —
   * one unreadable frame must never take the socket down.
   *
   * Topic refusals arrive as `topic:error` and are routed in the switch; one
   * shaped as `error` with a `topic_` code is routed the same way here so a
   * newer engine has somewhere to land.
   */
  private deliverError(message: { code: string; target?: string; message?: string }): void {
    const target = typeof message.target === "string" ? message.target : null;

    if (message.code.startsWith("topic_")) {
      if (target === null) return;
      for (const listener of [...(this.topicListeners.get(target) ?? [])]) {
        try {
          listener.error?.({ code: message.code, message: message.message ?? message.code });
        } catch {
          // One listener's error must not keep the refusal from the rest.
        }
      }
      return;
    }

    if (!message.code.startsWith("presence_")) return;
    const error: PresenceError = { code: message.code, target };
    const named = target === null ? undefined : this.presenceListeners.get(target);
    const entries =
      named === undefined
        ? [...this.presenceListeners.values()].flatMap((set) => [...set])
        : [...named];
    for (const entry of entries) {
      if (entry.onError === undefined) continue;
      try {
        entry.onError(error);
      } catch {
        // An app's callback must not break the socket's message loop.
      }
    }
  }

  private handleServerMessage(message: ServerMessage): void {
    switch (message.type) {
      case "session:ready": {
        // Who this socket is. Presence already cached may hold the caller's
        // own entry, so every room re-announces with the id in hand.
        this.sessionClientId = typeof message.clientId === "string" ? message.clientId : undefined;
        for (const target of [...this.presenceListeners.keys()]) this.notifyPresence(target);
        // How many shards the workspace has (ADR 0002); the model client reads
        // the directory and opens a socket per shard when there is more than one.
        const shards = message.shards;
        // One shard's answer is not the workspace's, so saved reads skip a
        // workspace that has several.
        if (shards && shards.count > 1) this.savedReads?.forgetWorkspace();
        else this.savedReads?.resume();
        if (shards && Number.isInteger(shards.count) && Number.isInteger(shards.epoch)) {
          for (const listener of [...this.shardListeners]) listener(shards);
        }
        return;
      }
      case "topic:joined": {
        // The topic's head, after any replay this join asked for. Replay
        // covers everything between our position and the head, so a head that
        // is still ahead of us means the replay window dropped those
        // sequences: report them now, because no message will arrive to carry
        // them. A room that restarted from scratch counts from its own
        // number, lower than ours, and that is a rewind, not a gap.
        const progress = this.progressFor(message.topic);
        // A new connection: own sends from the old one are either replayed
        // back to us or accounted for by the head below.
        progress.unaccountedOwnSends = 0;
        const seen = progress.lastSeq;
        progress.lastSeq = message.seq;
        if (seen === undefined || message.seq <= seen) return;
        this.reportTopicGap(message.topic, {
          topic: message.topic,
          expected: seen + 1,
          received: message.seq,
        });
        return;
      }
      case "topic:message": {
        // The socket joins parts; one that reaches here was incomplete.
        if ("part" in message) return;
        // This client's own messages, replayed to it on a later connection.
        const own = message.origin === this.topicOrigin;
        if (message.seq !== undefined) {
          // A replay can overlap what arrived live: each sequence once.
          if (!this.accountTopicSeq(message.topic, message.seq, own)) return;
        }
        if (own) return;
        const from: TopicSender = { clientId: message.from.clientId, userId: message.from.sub };
        for (const listener of [...(this.topicListeners.get(message.topic) ?? [])]) {
          try {
            listener.message(message.message, from);
          } catch {
            // One listener's error must not keep the message from the rest.
          }
        }
        return;
      }
      case "topic:error": {
        const targets =
          message.topic === null
            ? [...this.topicListeners.values()].flatMap((set) => [...set])
            : [...(this.topicListeners.get(message.topic) ?? [])];
        for (const listener of targets) {
          listener.error?.({ code: message.code, message: message.message });
        }
        return;
      }
      case "presence:update": {
        this.peerCache.set(message.target, message.peers);
        this.notifyPresence(message.target);
        return;
      }
      case "error": {
        this.deliverError(message);
        return;
      }
      case "cursor:update": {
        this.patchPeer(message.target, message.clientId, {
          cursor: message.cursor,
        });
        return;
      }
      case "drag:update": {
        this.patchPeer(message.target, message.clientId, {
          drag: message.drag,
        });
        return;
      }
      case "query:data": {
        // A pending loadMore() first: its id is ephemeral and never cached.
        if (this.resolvePage(message.id, message)) return;
        const entry = this.entryBySubId(message.id);
        if (!entry) return;
        entry.seq = message.seq;
        entry.state = {
          // A reconnect re-sends full results; without the overlay the user
          // watches their queued edit revert until the flush lands.
          data: this.overlayPending(message.data),
          isLoading: false,
          error: null,
          ...(message.pageInfo === undefined
            ? {}
            : { pageInfo: message.pageInfo }),
        };
        if (entry.saved) this.keepServerResult(entry, message.data, message.pageInfo);
        this.notify(entry);
        return;
      }
      case "query:diff": {
        const entry = this.entryBySubId(message.id);
        // A diff only applies to a result this socket sent, never to a saved one.
        if (!entry || entry.state.data === null || entry.state.stale) return;
        entry.seq = message.seq;
        // A diff without pageInfo leaves it as it was; dropping it here is
        // what made loadMore() stop after the first live change.
        const pageInfo = message.pageInfo ?? entry.state.pageInfo;
        const shown = entry.state.data;
        const data = applyQueryDiff(shown, message);
        if (entry.server) {
          this.keepServerResult(
            entry,
            entry.server.data === shown ? data : applyQueryDiff(entry.server.data, message),
            message.pageInfo ?? entry.server.pageInfo
          );
        }
        entry.state = {
          data,
          isLoading: false,
          error: null,
          ...(pageInfo === undefined ? {} : { pageInfo }),
        };
        this.notify(entry);
        return;
      }
      case "query:error": {
        if (
          message.id !== null &&
          this.failPage(
            message.id,
            new ServerError(message.code, message.message)
          )
        ) {
          return;
        }
        if (message.id === null) return;
        const entry = this.entryBySubId(message.id);
        if (!entry) return;
        if (entry.saved && message.code === "permission_denied") {
          // The caller may no longer read this: neither may the device.
          this.savedReads?.drop(entry.key);
          this.hideSaved(entry);
        }
        entry.state = {
          ...entry.state,
          isLoading: false,
          error: { code: message.code, message: message.message },
        };
        this.notify(entry);
        return;
      }
      case "session:error": {
        if (TERMINAL_AUTH_CODES.has(message.code)) {
          // The claim was refused: the reconnect asks for a fresh one.
          this.config.getToken?.invalidate();
          this.authFailures += 1;
          if (this.authFailures >= MAX_AUTH_ATTEMPTS) {
            this.socket?.suspend();
            const reason = message.message || "The engine rejected the role claim; sign in again to resume.";
            this.endSavedAccess(reason);
            this.failActiveQueries("unauthenticated", reason);
            return;
          }
        }
        this.socket?.reconnectNow();
        return;
      }
      default:
        return;
    }
  }

  /** Re-applies every unacked optimistic write over freshly received data. */
  private overlayPending(data: QueryResult): QueryResult {
    if (this.pendingOps.size === 0) return data;

    let next = data;
    for (const ops of this.pendingOps.values()) {
      next = applyOptimisticOps(next, ops, this.config.schema);
    }
    return next;
  }

  // ---- Saved reads -----------------------------------------------------------

  /** Shows the saved result, unless the server (or an error) got there first. */
  private loadSaved(entry: CacheEntry): void {
    if (!this.savedReads || !entry.saved || entry.loaded || entry.state.data !== null) return;
    entry.loaded = true;
    // Both at once: the rows are only shown with every unsent write over them.
    void Promise.all([this.savedReads.load(entry.key), this.pendingRestored]).then(([saved]) => {
      if (saved === null || this.closed || entry.server || entry.state.data !== null || entry.state.error !== null) return;
      const { data, pageInfo, savedAt } = saved;
      entry.server = { data, ...(pageInfo === undefined ? {} : { pageInfo }) };
      entry.state = {
        data: this.overlayPending(data),
        isLoading: false,
        error: null,
        ...(pageInfo === undefined ? {} : { pageInfo }),
        stale: true,
        savedAt,
      };
      this.notify(entry);
    });
  }

  private keepServerResult(entry: CacheEntry, data: QueryResult, pageInfo: QueryPageInfo | undefined): void {
    entry.server = { data, ...(pageInfo === undefined ? {} : { pageInfo }) };
    this.savedReads?.save(entry.key, { ...entry.server, savedAt: this.now() });
  }

  private hideSaved(entry: CacheEntry): void {
    if (!entry.state.stale) return;
    delete entry.server;
    entry.state = { data: null, isLoading: entry.state.isLoading, error: entry.state.error };
  }

  /** The claim was refused for good: the saved rows go, on disk and on screen. */
  private endSavedAccess(message: string): void {
    if (!this.savedReads) return;
    this.savedReads.forgetWorkspace();
    for (const entry of this.cache.values()) {
      if (!entry.state.stale) continue;
      this.hideSaved(entry);
      entry.state = { ...entry.state, isLoading: false, error: { code: "unauthenticated", message } };
      this.notify(entry);
    }
  }

  /**
   * Puts the whole queue an earlier session left into `pendingOps`, in replay
   * order. A flush adds one write at a time and stops at the first network
   * failure, which offline left all but the first off the screen.
   */
  private async restorePending(): Promise<void> {
    const settled = new Set<string>();
    this.settledDuringRestore = settled;
    const entries = await this.outbox.list(this.config.workspaceId).catch(() => []);
    this.settledDuringRestore = null;

    // Writes this session made meanwhile are newer: rebuild the map in order.
    const known = new Map(this.pendingOps);
    this.pendingOps.clear();
    let added = false;
    for (const { clientTxId, ops } of entries) {
      const ours = known.get(clientTxId);
      if (ours) {
        this.pendingOps.set(clientTxId, ours);
        known.delete(clientTxId);
      } else if (!settled.has(clientTxId) && !this.inFlight.has(clientTxId)) {
        this.pendingOps.set(clientTxId, ops);
        this.restoredIds.add(clientTxId);
        added = true;
      }
    }
    for (const [clientTxId, ops] of known) this.pendingOps.set(clientTxId, ops);
    if (added) this.rebase();
  }

  /** A write was applied or refused: it is no longer laid over the rows. */
  private settle(clientTxId: string): void {
    this.pendingOps.delete(clientTxId);
    this.restoredIds.delete(clientTxId);
    this.settledDuringRestore?.add(clientTxId);
  }

  /** Lays the pending writes over the server's rows again, and asks for fresh ones. */
  private rebase(): void {
    let shown = false;
    for (const entry of this.cache.values()) {
      if (entry.state.data !== null) shown = true;
      if (!entry.server || entry.state.data === null) continue;
      entry.state = { ...entry.state, data: this.overlayPending(entry.server.data) };
      this.notify(entry);
    }
    if (shown) this.resubscribeAll();
  }

  private notify(entry: CacheEntry): void {
    for (const listener of entry.listeners) listener();
  }

  private failActiveQueries(code: string, message: string): void {
    const error: QueryError = { code, message };
    for (const entry of this.cache.values()) {
      if (entry.listeners.size === 0) continue;
      if (entry.state.error?.message === message) continue;
      entry.state = { ...entry.state, isLoading: false, error };
      this.notify(entry);
    }
  }

  private snapshot(): CacheSnapshot[] {
    const snapshots: CacheSnapshot[] = [];
    for (const entry of this.cache.values()) {
      if (entry.state.data === null) continue;
      snapshots.push({
        key: entry.key,
        seq: entry.seq,
        data: entry.state.data,
      });
    }
    return snapshots;
  }

  private restore(snapshots: CacheSnapshot[]): void {
    for (const snapshot of snapshots) {
      const entry = this.cache.get(snapshot.key);
      if (!entry) continue;
      // A newer server push means the snapshot is stale; keep the push.
      if (entry.seq !== snapshot.seq) continue;
      entry.state = { ...entry.state, data: snapshot.data };
      this.notify(entry);
    }
  }

  private applyOptimistic(ops: readonly TxOp[]): void {
    for (const entry of this.cache.values()) {
      if (entry.state.data === null) continue;
      entry.state = {
        ...entry.state,
        data: applyOptimisticOps(entry.state.data, ops, this.config.schema),
      };
      this.notify(entry);
    }
  }

  private reportRejection(entry: OutboxEntry, error: ServerError): void {
    const listener = this.config.onWriteRejected;
    if (!listener) return;
    try {
      listener({
        clientTxId: entry.clientTxId,
        ops: entry.ops,
        code: error.code,
        message: error.message,
      });
    } catch {
      // A throwing listener must not stall the rest of the queue.
    }
  }

  private async sendTransaction(
    entry: OutboxEntry,
    renewed = false
  ): Promise<{ seq?: number; applied?: number; matched?: Record<number, number>; more?: Record<number, string> } | null> {
    const token = await this.requireToken();
    const response = await this.fetchImpl(
      `${this.config.apiUrl}/engine/workspaces/${this.config.workspaceId}/transact`,
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({
          txId: entry.txId,
          clientTxId: entry.clientTxId,
          // The first attempt's time, on every retry: the engine refuses a
          // retry older than a legacy receipt boundary.
          issuedAt: entry.createdAt,
          ops: entry.ops,
        }),
      }
    );

    let payload: unknown = null;
    try {
      payload = await response.json();
    } catch {
      payload = null;
    }

    if (!response.ok || !isOkPayload(payload)) {
      // A reused claim the engine no longer accepts: ask for a fresh one and send the same transaction once more.
      if (response.status === 401 && !renewed) {
        this.config.getToken?.invalidate();
        return this.sendTransaction(entry, true);
      }
      const serverError = readServerError(payload);
      if (serverError) {
        throw new ServerError(
          serverError.code,
          serverError.message,
          response.status
        );
      }
      throw new ServerError(
        "http_error",
        `Transact failed with HTTP ${response.status}.`,
        response.status
      );
    }

    const result = (payload as { result?: unknown }).result;
    if (!isRecord(result)) return null;
    return result as { seq?: number; applied?: number; matched?: Record<number, number>; more?: Record<number, string> };
  }

  private async requireToken(): Promise<string> {
    if (!this.config.getToken) {
      throw new Error("tapedb: missing getToken.");
    }
    try {
      return await this.config.getToken();
    } catch (error) {
      if (error instanceof ClaimRefusedError) this.endSavedAccess(error.message);
      throw error;
    }
  }

  private async doFlush(): Promise<void> {
    // An earlier session may have landed a write without hearing so. Sending
    // it again brings no diff, and rows that already held it would show it
    // twice (a count, say): ask for the rows as they are now.
    if (await this.sendQueue()) this.resubscribeAll();
  }

  /** Sends the queue in order; true when a write an earlier session left was accepted. */
  private async sendQueue(): Promise<boolean> {
    let landed = false;
    const entries = await this.outbox.list(this.config.workspaceId);

    // Another tab on the same queue sent these: stop laying them over the rows.
    const queued = new Set(entries.map((entry) => entry.clientTxId));
    const sentElsewhere = [...this.restoredIds].filter((txId) => !queued.has(txId) && !this.inFlight.has(txId));
    for (const txId of sentElsewhere) this.settle(txId);
    if (sentElsewhere.length > 0) this.rebase();

    for (const entry of entries) {
      if (this.inFlight.has(entry.clientTxId)) continue;
      this.inFlight.add(entry.clientTxId);

      this.pendingOps.set(entry.clientTxId, entry.ops);

      // Anything already in the outbox may have reached the server. Count the
      // attempt before sending, so the retry is marked even across a crash.
      // An entry from an older client has no count and is treated as a retry.
      const attempt: OutboxEntry = {
        ...entry,
        attempts: (entry.attempts ?? 1) + 1,
      };

      try {
        await this.outbox.add(attempt).catch(() => undefined);
        await this.sendTransaction(attempt);
        await this.outbox.remove(entry.clientTxId);
        landed ||= this.restoredIds.has(entry.clientTxId);
        this.settle(entry.clientTxId);
        this.retryAttempt = 0;
      } catch (error) {
        if (error instanceof AuthScopeError || error instanceof ClaimRefusedError) { this.clearRetryTimer(); return landed; }
        if (isServerError(error) && !isRetryableServerError(error)) {
          await this.outbox.remove(entry.clientTxId).catch(() => undefined);
          this.settle(entry.clientTxId);
          // The optimistic row will not be reconciled by a push; refetch.
          this.resubscribeAll();
          this.reportRejection(entry, error);
          continue;
        }
        // Transient (network, 5xx, 408, 429): keep the entry and back off.
        this.scheduleRetry();
        return landed;
      } finally {
        this.inFlight.delete(entry.clientTxId);
      }
    }

    // The queue is empty; a pending retry timer has nothing left to do.
    this.clearRetryTimer();
    return landed;
  }

  private scheduleRetry(): void {
    if (this.closed || this.offline || this.retryTimer !== null) return;

    const delay = Math.min(
      MAX_RETRY_DELAY_MS,
      BASE_RETRY_DELAY_MS * 2 ** this.retryAttempt
    );
    this.retryAttempt += 1;

    this.retryTimer = setTimeout(() => {
      this.retryTimer = null;
      void this.flushOutbox();
    }, delay);
  }

  private clearRetryTimer(): void {
    if (this.retryTimer === null) return;
    clearTimeout(this.retryTimer);
    this.retryTimer = null;
  }
}

/**
 * Framework-free client. Everything except the hook: usable from a Worker, a
 * Node script, a Svelte store or a test.
 */
/** The runtime facade the model client and the tests drive. */
export type HeadlessDataClient = DataClient;

export function createClientParts(
  config: InitConfig,
  deps: ClientDeps = {}
): { client: HeadlessDataClient; impl: DataClientImpl } {
  const impl = new DataClientImpl(config, deps);
  const resolved = resolveConfig(config);

  const client: HeadlessDataClient = {
    get clientId() {
      return impl.clientId;
    },
    transact: (input) => impl.transact(input),
    get files() {
      return createStorageClient({
        apiUrl: resolved.apiUrl,
        workspaceId: resolved.workspaceId,
        // The resolved provider, not config.getToken: without it uploads were
        // the one part of the client that could not run under `tapedb dev`.
        getToken: () => {
          const provider = resolved.getToken;
          if (!provider) throw new Error("tapedb: storage needs a workspace and an API URL.");
          return provider();
        },
        fetch: deps.storageFetch,
        ...(deps.recoveringRetry ? { recoveringRetry: deps.recoveringRetry } : {}),
      });
    },
    room: (target) => {
      if (!target.trim()) throw new Error("Room target must not be empty.");
      return {
        publishPresence: (presence) => impl.publishPresence(target, presence),
        publishCursor: (cursor) => impl.publishCursor(target, cursor),
        publishDrag: (drag) => impl.publishDrag(target, drag),
        clearDrag: () => impl.clearDrag(target),
        peers: (options) => impl.presencePeers(target, options),
        subscribePresence: (listener, options) =>
          impl.subscribePresence(target, listener, options),
        leave: () => impl.clearPresence(target),
      };
    },
    clearOutbox: () => impl.clearOutbox(),
    flushOutbox: () => impl.flushOutbox(),
    subscribeQuery: (query, listener) => impl.subscribeQuery(query, listener),
    getQueryState: (query) => impl.getQueryState(query),
    loadMore: (query) => impl.loadMore(query),
    publishPresence: (target, presence) =>
      impl.publishPresence(target, presence),
    publishCursor: (target, cursor) => impl.publishCursor(target, cursor),
    publishDrag: (target, drag) => impl.publishDrag(target, drag),
    clearDrag: (target) => impl.clearDrag(target),
    clearPresence: (target) => impl.clearPresence(target),
    presencePeers: (target, options) => impl.presencePeers(target, options),
    subscribePresence: (target, listener, options) =>
      impl.subscribePresence(target, listener, options),
    connect: () => impl.connect(),
    disconnect: () => impl.disconnect(),
    reconnect: () => impl.reconnect(),
    close: () => impl.close(),
  };

  return { client, impl };
}

/** The client alone, for callers that never need the implementation handle. */
export function createHeadlessClient(
  config: InitConfig,
  deps: ClientDeps = {}
): HeadlessDataClient {
  return createClientParts(config, deps).client;
}

export { DataClientImpl };
