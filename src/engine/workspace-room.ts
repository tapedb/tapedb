import { requireDataBucket } from "../types";
import { MOVED_CLOSE_CODE, SHARDS_HEADER, movedResponse, parseShardsHeader } from "../shards/moved";
import { HASH_SPACE, shardForKey, shardsOf, singleShardDirectory, type ShardDirectory } from "../shards/directory";
import { PREPARE_TIMEOUT_MS, TX_LOCK_WAIT_MS, TX_PREPARED_TABLE, createTxTables, type TxOutcome, type TxPart, type TxPartResult, type TxVote } from "../shards/two-phase";
import { StoreDirectoryError, readStoredDirectoryWithRetries, storeDirectory, type StoreDirectoryErrorCode } from "../shards/stored";
import { SPLIT_BATCH_ROWS, releaseReceiving, splitReceiving, acceptRows, auditOf, balancedSplitPoint, hideForeignRows, inSplitSession, dropHidden, hiddenBatch, hideMoving, noteMoving, resetMoving, vectorStateOf, dirtyCount, installDirtyCapture, removeDirtyCapture, takeDirty, takeReceipts, dropRows, movingRows, type SplitBatch, planSplit, readSplit, receiptBatch, SplitError, writeSplit, type SplitErrorCode, type SplitPlacements, type SplitRecord } from "../shards/split";
import { analyzeQuery, runQuery, SqlQueryError, type QueryAnalysis, type SqlQueryStorage } from "./sql-query";
import { EXTENSION_SCHEME } from "../worker/extensions";
import { DurableObject } from "cloudflare:workers";

import { opsHash, stableStringify } from "./tx-hash";
import { LogWriter } from "./tx-log";
import { assessHealth, type WorkspaceHealth } from "./health";
import { explain, QueryProfiler, type ProfileSort, type QuerySource } from "./query-profile";
import type { RoleClaim } from "../claims";
import { apiError, discardBody, json } from "../http";
import type { Env } from "../types";
import {
  durabilityTick,
  durableObjectRecoverySqlExecutor,
  readFlushState,
  readSnapshotState,
  recoverWorkspace,
  historyPruneAt,
  snapshotDueAt,
} from "./durability";
import {
  isEngineMigration,
  WORKSPACE_MIGRATIONS,
  type BundledWorkspaceMigration,
} from "./migrations-bundle";
import {
  assertMigrationOrder,
  migrationChecksum,
  applyMigrationWithoutCascades,
  MIGRATIONS_TABLE_SQL,
} from "./migrations";
import { forgetFileEntry, recordFileEntry } from "./file-index";
import { compileQuery, SPLIT_HIDDEN_TABLE, type CompiledQuery } from "./query-compile";
import {
  authorizeQuery,
  executeCompiledQuery,
  executeCompiledQueryWithPageInfo,
  executeQueryWithPageInfo,
  viewAccess,
} from "./query-execute";
import {
  isPlainObject,
  type QueryDocument,
  type QueryPageInfo,
  type QueryResult,
} from "./query-types";
import { filesPrefix, isShardName, isWorkspaceId, manifestKey, parseShardName, workspacePrefix } from "./r2-keys";
import { deleteR2Keys, listAllR2 } from "./r2-list";
import { WORKSPACE_ROLE_LEVELS } from "../claims";
import { ENGINE_TABLES, LINKS, NAMESPACES, type AttributeDefinition } from "./registry";
import {
  DEFAULT_INVALIDATION_DEBOUNCE_MS,
  diffQueryResults,
  queryMatchesTouched,
  queriedNamespaces,
  touchedNamespacesFromEnvelope,
} from "./subscriptions";
import { LiveRelay, parseRelayName, relayName, RELAY_CLIENT_HEADER, RELAY_HEADER, RELAY_TO_HEADER, type UpstreamConnector } from "./live-relay";
import { WorkspaceMetrics, type MetricsSnapshot } from "./metrics";
import {
  listWebhookDeliveries,
  retryWebhooks,
  webhookReport,
  WEBHOOK_LIST_LIMIT,
  WEBHOOK_RETRY_LIMIT,
  type RetryRequest,
} from "./webhook-ops";
import { storageHandler } from "./storage-routes";
import { exportStream } from "./export";
import { importWorkspace, assertEmpty } from "./import-workspace";
import { readMove, readMoveWithRetries, writeMove, sourceEnvironment, jurisdiction, copyWorkspace, type MoveState } from "./workspace-move";
import { flushPending, snapshotWorkspace } from "./durability";
import { describeAccess, viewDependsOnSubject } from "./tx-permissions";
import { readLog } from "./log-read";
import { isTopic, REPLAY_MESSAGES, maxPresenceRooms, realtimeAllowed, topicReplayMs } from "./topics";
import { dropAuditCapture, rowHistory, syncAuditCapture } from "./audit";
import { defaultDeploymentConfig, deploymentConfig, type DeploymentConfig } from "./config";
import {
  WEBHOOK_DELIVERY_DELAY_MS,
  WEBHOOK_PASS_ATTEMPTS,
  deliverWebhooks,
  drainWebhookChanges,
  dropWebhookCapture,
  installWebhookCapture,
  webhookCounts,
  defaultWebhookTransport,
  webhooksConfigured,
  type WebhookTransport,
} from "./webhooks";
import { findNamespace } from "./registry";
import {
  VECTOR_ERASURE_HOOK,
  adoptRestoredVectors,
  advanceVectorRebuild,
  cloudflareVectorIndex,
  drainVectorQueue,
  dropVectorCapture,
  executeVectorSearch,
  installVectorCapture,
  installVectorRebuild,
  isVectorPurgeFenced,
  isVectorizeBinding,
  materialiseVectorIntents,
  readVectorIdentity,
  readVectorRebuild,
  recordVectorIdentity,
  retryVectorWork,
  startVectorRebuild,
  vectorIdsInWorkspace,
  vectorIndexMatches,
  vectorQueueCounts,
  vectorQueueDueAt,
  vectorRowStates,
  visibleRowIds,
  type ConfiguredVectorize,
  type VectorErasureHook,
  type VectorIndex,
  type VectorPurgeStatus,
  type VectorQueueStatus,
  type VectorRebuildState,
  type VectorSearchRequest,
  type VectorSubmissionGate,
} from "./vector-index";
import { handleLimitRequest, isLimiterName } from "./claim-limits";
import { MAX_SOCKET_MESSAGE_BYTES } from "../socket-protocol";
import { SocketLimitError, acceptPart, forgetOtherSockets, forgetSocket, isSpilled, loadAttachment, storeAttachment } from "./socket-state";
import { authorizeFile, describeFileAccess, fileRulesConfigured, readableFiles, type FileInfo } from "./file-access";
import { readTrustedRoleClaim } from "./trusted-claim";
import { migratePersonal } from "./personal-migrate";
import { PersonalRuntime, hasPersonalFields, personalKeyPrefix } from "./personal";
import { installPersonalCapture, runPersonalTransaction } from "./personal-write";
import { appendLogEntry, runTransaction } from "./tx-pipeline";
import { stampHolds, validateEnvelope } from "./tx-validate";
import { backfillUnique, dropUniqueCapture, globalUniqueFields, indexedRows, indexValueKey, installUniqueCapture, type UniqueField } from "./tx-unique";
import {
  countWrites,
  releaseWriteBudget,
  reserveWriteBudget,
  resolveWriteLimits,
  type LimitsOptions,
  type ResolvedWriteLimits,
  type WriteBudget,
} from "./rate-limits";
import { durableObjectSqlExecutor, profiledSqlExecutor, type SqlRow, type SqlValue, type SqlExecutor } from "./tx-sql";
import { RowMovedError, StockError, TxError, type StockNeed, type TxErrorCode, type TxResult } from "./tx-types";
import { holdIdOf, stockHere, stockPoolId } from "./tx-apply";
import { acceptVerifiedSocket } from "./ws-handshake";
import { offeredProtocols, SOCKET_PROTOCOL } from "../socket-protocol";
import {
  claimFromAttachment,
  isPresenceTarget,
  parseSocketAttachment,
  PRESENCE_STATE_BYTES,
  presenceEntry,
  presenceStateBytes,
  presenceTargets,
  type PresencePeer,
  type QueryDiffMessage,
  type SocketAttachment,
  type StoredSubscription,
} from "./ws-types";

type AppliedRow = Record<string, SqlStorageValue> & {
  id: string;
  checksum: string;
};

type IdRow = Record<string, SqlStorageValue> & { id: string };
type NameRow = Record<string, SqlStorageValue> & { name: string };
type CountRow = Record<string, SqlStorageValue> & { total: number };

/** Delay between a write and the first durability pass. */
const DURABILITY_ALARM_DELAY_MS = 30_000;
/** A write wakes the alarm this soon, so its vector intent is drained early. */
const VECTOR_DRAIN_DELAY_MS = 1_000;
/** How long an unfinished vector purge waits before it tries the index again. */
const VECTOR_PURGE_RETRY_MS = 60_000;
/** How long `/status?after=` waits for a new transaction before answering anyway. */
const STATUS_WAIT_MS = 25_000;
/** How long a recovery waits after R2 failed to answer. */
const RECOVERY_R2_RETRY_MS = 5_000;

/** Recovery work a boot may do; Cloudflare resets a boot past 30 s. */
let RECOVERY_BOOT_BUDGET_MS = 15_000;
/** Recovery work per alarm while a large restore continues. */
let RECOVERY_STEP_BUDGET_MS = 10_000;

/** A restore was started and has not finished or failed. */
function recoveryInProgress(sql: SqlStorage): boolean {
  try {
    return (
      sql.exec<{ value: string }>(`SELECT value FROM "_engine_meta" WHERE "key" = 'recovery_status'`).toArray()[0]?.value ===
      "running"
    );
  } catch {
    return false;
  }
}

/** Test hook: recovery budgets (0 = one chunk or segment per step). */
export function setRecoveryBudgetsForTests(boot: number, step: number): void {
  RECOVERY_BOOT_BUDGET_MS = boot;
  RECOVERY_STEP_BUDGET_MS = step;
}

/**
 * One workspace engine, addressed by `idFromName(workspaceId)`.
 *
 * Owns its SQLite schema, applies bundled Atlas migrations on boot, commits
 * transactions, and flushes/snapshots to R2 on a 30-second alarm.
 */
/** Left in an erased workspace's otherwise empty SQLite: when it was erased, nothing else. */
const ERASED_TABLE = "_tapedb_erased";
const ERASING_TABLE = "_tapedb_erasing";

/**
 * What one room is configured with. `defineTapeDB` hands each deployment's
 * own options down through the class it returns, so two deployments (or two
 * rooms) in one process never share a budget.
 */
export interface WorkspaceRoomOptions {
  /**
   * This deployment's configuration: audit, file rules, realtime, webhooks,
   * the log part size and the webhook transport. `defineTapeDB` always passes
   * the one it built; a room constructed without it (a durability test, a
   * standalone engine call) gets the frozen unconfigured default.
   */
  config?: DeploymentConfig;
  /**
   * Tests only: the network this room's webhooks post to, replacing the
   * deployment's. Per room, so one test cannot stub another's delivery.
   */
  webhookTransport?: WebhookTransport;
  /**
   * Tests only: a smaller log part size for this room, so a multi-part entry
   * needs few rows. Per room, so one test cannot resize another's parts.
   */
  logPartBytes?: number;
  /**
   * Tests only: the index this room's queue drains into, replacing the
   * deployment binding. Per room, so a test can drive the drain against a
   * deterministic implementation without a deployed index.
   */
  vectorIndex?: VectorIndex;
  /** How long a prepared part of a transaction across shards waits before asking for the outcome; for tests. */
  prepareTimeoutMs?: number;
  /** How a relay opens its sockets to the shard. Tests replace it; the runtime uses the Durable Object's fetch. */
  relayConnector?: UpstreamConnector;
  /** How long a stock transfer waits to be confirmed before the giver delivers it. Tests shorten it. */
  stockSettleMs?: number;
  /** How long a shard waits between considering an automatic split; for tests. */
  autoSplitCooldownMs?: number;
  /** Per-model and per-workspace write budgets; absent means none are checked. */
  limits?: LimitsOptions;
  /** Clock for budget windows. Tests inject one; a deployment uses the wall clock. */
  clock?: () => number;
}

/** Whether Env carries a Workers AI binding by this name. */
function isAiBinding(env: unknown, name: string): boolean {
  const binding = (env as Record<string, unknown> | null)?.[name] as { run?: unknown } | undefined;
  return binding !== undefined && typeof binding.run === "function";
}

/** The refusal a search gets while this workspace's index is being rebuilt. */
function vectorSearchBusy(): Response {
  return new Response(
    JSON.stringify({
      ok: false,
      error: {
        code: "vector_search_unavailable",
        message: "This workspace's index is being rebuilt; search resumes when it completes.",
        retryAfterSeconds: 30,
      },
    }),
    {
      status: 503,
      headers: { "content-type": "application/json; charset=utf-8", "retry-after": "30" },
    }
  );
}

/**
 * Reads a retry request, refusing anything it cannot act on rather than
 * guessing. Either exact ids or a filter, never both: a caller who sends both
 * means one of them, and acting on the wrong one re-sends events they did not
 * name.
 */
function parseRetryRequest(body: unknown): RetryRequest | string {
  if (body === null || typeof body !== "object" || Array.isArray(body)) {
    return "The body is an object with ids, or a status filter.";
  }
  const value = body as Record<string, unknown>;
  const hasIds = "ids" in value;
  const hasFilter = "status" in value || "endpoint" in value;
  if (hasIds && hasFilter) return "Send ids, or a status and endpoint filter, not both.";

  const request: RetryRequest = {};
  if ("limit" in value) {
    const limit = value.limit;
    if (typeof limit !== "number" || !Number.isInteger(limit) || limit < 1 || limit > WEBHOOK_RETRY_LIMIT) {
      return `limit is from 1 to ${WEBHOOK_RETRY_LIMIT}.`;
    }
    request.limit = limit;
  }

  if (hasIds) {
    const ids = value.ids;
    if (!Array.isArray(ids) || ids.length === 0 || ids.length > WEBHOOK_RETRY_LIMIT) {
      return `ids is from 1 to ${WEBHOOK_RETRY_LIMIT} delivery ids.`;
    }
    if (!ids.every((id) => typeof id === "string" && id.length > 0)) return "Every id is a non-empty string.";
    request.ids = ids as string[];
    return request;
  }

  if ("status" in value) {
    const status = value.status;
    // "delivered" is missing on purpose: a delivered event is never re-sent.
    if (status !== "pending" && status !== "dead") return 'status is "pending" or "dead".';
    request.status = status;
  }
  if ("endpoint" in value) {
    const endpoint = value.endpoint;
    if (typeof endpoint !== "number" || !Number.isInteger(endpoint) || endpoint < 0) {
      return "endpoint is an index into the deployment's webhooks.";
    }
    request.endpoint = endpoint;
  }
  if (request.status === undefined && request.endpoint === undefined) {
    return "Name the deliveries: ids, or a status and endpoint filter.";
  }
  return request;
}

export class WorkspaceRoom extends DurableObject<Env> {
  /**
   * Last emitted result per socket client id and subscription id. This is a
   * cache, not a source of truth: hibernation clears it and the next pass
   * falls back to a full `query:data` payload.
   */
  private readonly subscriptionResults = new Map<
    string,
    Map<string, CachedResult>
  >();

  /** Namespaces touched since the current debounce window opened. */
  private pendingInvalidationNamespaces = new Set<string>();
  /** Status requests waiting for the next transaction (`/status?after=`). */
  private sequenceWaiters = new Set<() => void>();

  private personal?: PersonalRuntime;
  private erased = false;
  private erasurePending = false;
  private erasureRun: Promise<{ historyObjects: number; files: number }> | null = null;
  private readonly activeWork = new Set<Promise<unknown>>();
  private fileWork: Promise<void> = Promise.resolve();

  private serializeFileWork<T>(operation: () => Promise<T>): Promise<T> {
    const next = this.fileWork.then(operation, operation);
    this.fileWork = next.then(() => undefined, () => undefined);
    return next;
  }

  private async trackWork<T>(operation: () => Promise<T>): Promise<T> {
    const work = Promise.resolve().then(operation);
    this.activeWork.add(work);
    try { return await work; }
    finally { this.activeWork.delete(work); }
  }
  private importing = false;
  private moving = false;
  private moveState: MoveState | null = null;
  /**
   * The stored shard directory (ADR 0002), read at boot; null for a
   * workspace never split. Requests routed by an older one are fenced.
   */
  private shardDirectory: ShardDirectory | null = null;
  /** Set when this object is a relay for a shard's live queries (live-relay.ts). */
  private relay: LiveRelay | null = null;
  private readonly relayConnector: UpstreamConnector | null;
  /** Sweeps for more of a t.stock() quantity that are running, by pool id. */
  private readonly stockBorrows = new Map<string, Promise<boolean>>();
  /** Until when a quantity is taken to be gone everywhere, after a sweep found none. */
  private readonly stockEmptyUntil = new Map<string, number>();
  /** Whether this new shard waits to be released by its split's source; read once. */
  private splitReceivingCache: boolean | undefined = undefined;
  private readonly refillsToTell = new Set<string>();
  private refillNotice: Promise<void> | null = null;
  /** The shard that last gave some of a quantity. */
  private readonly stockGivers = new Map<string, string>();
  /** A split this shard is running or left part-way (src/shards/split.ts); null when none. */
  private splitRecord: SplitRecord | null = null;
  private splitting = false;
  /** This shard's part of a transaction across shards, checked and waiting for the outcome. */
  private preparedTx: PreparedTx | null = null;
  private preparedWaiters: Array<() => void> = [];
  /** Ordinary writes in progress; a transaction waits for them before it prepares. */
  private activeWrites = 0;
  /** Transactions this shard is deciding right now, with how many attempts of each are running. */
  private readonly deciding = new Map<string, number>();
  private readonly prepareTimeoutMs: number;
  private readonly stockSettleMs: number;
  /** Committed writes by second, for the write rate an automatic split goes by. */
  private readonly writeSeconds = new Map<number, number>();
  private lastAutoSplitAt = 0;
  private readonly autoSplitCooldownMs: number;
  /** The control shard asked this shard to erase itself (eraseShard). */
  private eraseAsked = false;
  /** Boot stopped on a storage read that failed; the next request boots again. */
  private bootDeferred = false;
  private readonly roomEnv: Env;
  /** Restoring from R2 in budgeted steps; requests wait (503). */
  private recovering = false;
  private limiter = false;
  private misplaced: string | null = null;
  private invalidationTimer: ReturnType<typeof setTimeout> | null = null;
  /** This deployment's configuration; a frozen value, never a module global. */
  private readonly config: DeploymentConfig;
  /**
   * The config writes run with: the deployment's, and which unique values
   * this shard keeps (tx-unique.ts), read from the directory at each write.
   */
  private readonly writeConfig: DeploymentConfig;
  /** This deployment's write budgets, already validated; absent means none. */
  private readonly writeLimits?: ResolvedWriteLimits;
  /** Tests only: the index this room drains into; the deployment binding otherwise. */
  private readonly vectorIndexOverride: VectorIndex | null;
  /** The index resolved for this room, once, so a drain does not re-wrap a binding. */
  private resolvedVectorIndex: { binding: string; index: VectorIndex } | null = null;
  /**
   * What `describe()` said about the live index: cached only for a definite
   * mismatch, which a redeploy or a room restart clears. A `describe()` that
   * threw is retried on the next pass.
   */
  private vectorIndexCheck: { binding: string; ok: boolean } | null = null;
  /** One drain at a time, so two alarm passes cannot submit the same batch. */
  private drainingVectors = false;
  /**
   * Serialises a fence check with the submission it admits. The weaker shape —
   * read the marker, await, submit — was measured emitting an upsert after the
   * fence; the submission is therefore started inside the same step as the
   * check, and the fence write takes the same step.
   */
  private vectorSubmissionChain: Promise<unknown> = Promise.resolve();
  /** This workspace's erasure, built once per deployment and binding. */
  private vectorErasureRun: { key: string; erasure: VectorErasureHook } | null = null;
  /** The clock budget windows are measured against. */
  private readonly clock: () => number;
  /**
   * Counters and latency histograms for this object (metrics.ts). In memory
   * and bounded: a metric that cost a transaction would slow the path it
   * measures. The numbers start again when the object restarts, which
   * `/metrics` says in its own answer.
   */
  private readonly metrics = new WorkspaceMetrics();
  /**
   * Milliseconds spent restoring so far, across the steps of one restore. A
   * restore larger than a boot's budget continues on alarms, so the figure
   * worth reporting is the sum, not the last step.
   */
  private recoveryElapsedMs = 0;

  constructor(ctx: DurableObjectState, env: Env, options: WorkspaceRoomOptions = {}) {
    super(ctx, env);
    this.roomEnv = env.TAPEDB_MOVE_FROM !== undefined &&
      (ctx.id.jurisdiction ?? undefined) === jurisdiction(env.TAPEDB_MOVE_FROM) &&
      jurisdiction(env.TAPEDB_MOVE_FROM) !== jurisdiction(env.TAPEDB_JURISDICTION)
      ? sourceEnvironment(env) : env;
    // Validated once per room: a bad limit fails at construction, not on the
    // first write, and an unconfigured room keeps `undefined` and pays one check.
    this.writeLimits = resolveWriteLimits(options.limits?.writes);
    // Whatever the Worker built travels with this room only. A test that builds
    // a room without one gets the frozen defaults, never another room's.
    const base = options.config ?? defaultDeploymentConfig();
    this.config = options.webhookTransport === undefined && options.logPartBytes === undefined
      ? base
      : deploymentConfig({
          ...base,
          ...(options.webhookTransport === undefined ? {} : { webhookTransport: options.webhookTransport }),
          ...(options.logPartBytes === undefined ? {} : { logPartBytes: options.logPartBytes }),
        });
    const room = this;
    this.writeConfig = {
      ...this.config,
      sqliteOnly: this.roomEnv.TAPEDB_STORAGE === "sqlite",
      unique: {
        get from() { return room.storageId; },
        owns: (id: string) => {
          const directory = room.shardDirectory;
          return directory === null || directory.ranges.length < 2 || shardForKey(directory, id) === room.storageId;
        },
      },
    };
    this.clock = options.clock ?? Date.now;
    this.vectorIndexOverride = options.vectorIndex ?? null;
    this.prepareTimeoutMs = options.prepareTimeoutMs ?? PREPARE_TIMEOUT_MS;
    this.stockSettleMs = options.stockSettleMs ?? STOCK_SETTLE_MS;
    this.relayConnector = options.relayConnector ?? null;
    this.autoSplitCooldownMs = options.autoSplitCooldownMs ?? AUTO_SPLIT_COOLDOWN_MS;
    void ctx.blockConcurrencyWhile(() => this.boot());
  }

  /** Readiness, migrations and recovery before the first request. */
  private async boot(): Promise<void> {
    const ctx = this.ctx;
    const env = this.roomEnv;
    const sqliteOnly = env.TAPEDB_STORAGE === "sqlite";
    // A room reached outside the configured jurisdiction stores nothing.
    const expected = env.TAPEDB_JURISDICTION;
    if (expected && ctx.id.jurisdiction !== expected) {
      this.misplaced = `This workspace's Durable Object is in jurisdiction ${JSON.stringify(ctx.id.jurisdiction ?? null)}, not ${JSON.stringify(expected)}; it serves nothing.`;
      return;
    }

    // A relay (live-relay.ts) holds viewers' sockets and keeps no state.
    const relayOf = parseRelayName(ctx.id.name);
    if (relayOf !== null) {
      this.relay = new LiveRelay({ ctx, shard: relayOf.shard, workspaceId: parseShardName(relayOf.shard)!.workspaceId, connect: this.relayConnector ?? ((shard, headers) => this.connectToShard(shard, headers)) });
      return;
    }

    // A claim-limiter object (see claim-limits.ts) holds buckets only.
    if (isLimiterName(ctx.id.name)) {
      this.limiter = true;
      return;
    }

    if (sqliteOnly && (recoveryInProgress(ctx.storage.sql) ||
      env.DATA || env.FILES || env.TAPEDB_MOVE_FROM !== undefined ||
      (parseShardName(ctx.id.name ?? "")?.shard ?? 0) > 0 ||
      this.config.vectorize !== null || this.config.shards.auto !== null ||
      hasPersonalFields() || webhooksConfigured(this.config.webhooks)
    )) {
      throw new Error("SQLite-only TapeDB requires one shard per workspace and no R2 bindings, move, personal fields, Vectorize, or durable webhooks.");
    }
    const storageModeSql = durableObjectSqlExecutor(ctx.storage);
    const marker = storageModeSql.one(
      'SELECT 1 FROM sqlite_master WHERE type = ? AND name = ?', "table", "_tapedb_sqlite_only"
    );
    if (sqliteOnly && marker === undefined) {
      if (storageModeSql.one(
        'SELECT 1 FROM sqlite_master WHERE type = ? AND name IN (?, ?)', "table", "_migrations", ERASED_TABLE
      )) throw new Error("An existing R2 workspace cannot switch its storage mode in place.");
      storageModeSql.exec('CREATE TABLE "_tapedb_sqlite_only" (marker INTEGER)');
    }
    if (!sqliteOnly && marker !== undefined) {
      throw new Error("An existing SQLite-only workspace cannot switch its storage mode in place.");
    }

    // An interrupted erase is never reopened as an ordinary workspace.
    if (ctx.storage.sql.exec(`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = '${ERASING_TABLE}'`).toArray().length > 0) {
      this.erased = true;
      this.erasurePending = true;
      await ctx.storage.setAlarm(Date.now());
      return;
    }

    // An erased workspace stays erased: no migrations, no recovery, no alarm.
    if (ctx.storage.sql.exec(`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = '${ERASED_TABLE}'`).toArray().length > 0) {
      this.erased = true;
      await this.resumeVectorPurge();
      return;
    }

    // An erasure fence outlives this object's storage, so it is read from R2
    // before the workspace is opened to anything: a room re-created over
    // storage that a rebuild or a moved copy refilled must not publish a
    // vector for a workspace that asked to be gone. `head` is enough here —
    // the marker's contents are needed only when it stands.
    const fence = this.config.vectorize;
    // A room addressed by something that is not a workspace id (a limiter, a
    // move coordinator) has no purge to check, and asking for one would throw.
    if (fence !== null && isShardName(ctx.id.name ?? "")) {
      try {
        if (await isVectorPurgeFenced(requireDataBucket(this.roomEnv), {
          deployment: this.deploymentName(),
          workspace: this.workspaceId,
        })) {
          // The fence stands: finish the erase this object was part of.
          this.erased = true;
          this.erasurePending = true;
          await ctx.storage.setAlarm(Date.now());
          return;
        }
      } catch (error) {
        // R2 did not answer. Serving is unaffected — the drain refuses to
        // submit while it cannot read the fence — and the next boot tries again.
        console.error("workspace_vector_fence_unreadable", { workspaceId: this.workspaceId, error: errorMessage(error) });
      }
    }

    if (!sqliteOnly && isShardName(ctx.id.name ?? "")) {
      try {
        const [move, stored] = await Promise.all([
          readMoveWithRetries(requireDataBucket(env), this.workspaceId),
          readStoredDirectoryWithRetries(requireDataBucket(env), this.workspaceId),
        ]);
        this.moveState = move;
        this.shardDirectory = stored?.directory ?? null;
      } catch (error) {
        // Whether the workspace moved is unknown, so nothing is served:
        // requests answer 503 and the next one boots again.
        console.error("workspace_boot_deferred", { workspaceId: this.workspaceId, error: String(error) });
        this.bootDeferred = true;
        return;
      }
      if (this.moveState?.state === "moved") return;
    }

    // Foreign-key enforcement is per connection and off by default in
    // SQLite. Set it before migrations so every request sees it.
    ctx.storage.sql.exec("PRAGMA foreign_keys = ON");
    dropAuditCapture(durableObjectSqlExecutor(ctx.storage));
    // A migration's own writes (a backfill, a table rebuild) are not events a
    // consumer asked about; capture starts again once the schema is final.
    dropWebhookCapture(durableObjectSqlExecutor(ctx.storage));
    dropVectorCapture(durableObjectSqlExecutor(ctx.storage));
    dropUniqueCapture(durableObjectSqlExecutor(ctx.storage));
    await this.applyMigrations();
    {
      // Unique values have an index row each, placed by the value, so two
      // shards cannot both take one (tx-unique.ts).
      const sql = durableObjectSqlExecutor(ctx.storage);
      installUniqueCapture(sql, this.uniqueFields());
      if (!recoveryInProgress(ctx.storage.sql)) backfillUnique(sql, this.uniqueFields());
      // A shard of a workspace with several knows its directory before it
      // serves a write, whatever the request that wakes it says.
      const parsed = parseShardName(ctx.id.name ?? "");
      const known = Number(sql.one<{ value: string }>(`SELECT value FROM "_engine_meta" WHERE "key" = 'shard_epoch'`)?.value ?? 0);
      if (parsed !== null && (parsed.shard > 0 || known > 0)) await this.reloadShardDirectory().catch((error) => console.error("workspace_directory_boot_read_failed", { workspaceId: this.workspaceId, error: errorMessage(error) }));
    }
    this.splitRecord = readSplit(durableObjectSqlExecutor(ctx.storage));
    // Nobody may ask again for a split this object was running when it stopped.
    if (this.splitRecord !== null) await ctx.storage.setAlarm(Date.now() + 1_000);
    await this.loadPrepared();
    syncAuditCapture(durableObjectSqlExecutor(ctx.storage), this.config.audit);
    if (hasPersonalFields()) {
      this.personal = new PersonalRuntime(env, this.workspaceId);
      installPersonalCapture(durableObjectSqlExecutor(ctx.storage));
    }

    // A wiped DO rebuilds from the R2 manifest before serving traffic. A
    // populated DO returns immediately without touching R2.
    // Recovery gets a budget well inside the 30 s Cloudflare allows a
    // boot; a larger restore continues from alarms (see recoverStep).
    try {
      if (!sqliteOnly && recoveryInProgress(ctx.storage.sql)) {
        // A restore an earlier boot or alarm started continues on alarms,
        // outside the boot's 30 s, so a slow unit cannot reset the object
        // at every boot.
        this.recovering = true;
        await ctx.storage.setAlarm(Date.now());
      } else if (!sqliteOnly) {
        await this.recoverStep(RECOVERY_BOOT_BUDGET_MS);
      }
    } catch (error) {
      // A failed boot would reset the object and fail every request with
      // an exception. The workspace answers 503 instead, and alarms retry.
      console.error("workspace_recovery_failed", { workspaceId: this.workspaceId, error: String(error) });
      this.recovering = true;
      await ctx.storage.setAlarm(Date.now() + DURABILITY_ALARM_DELAY_MS);
    }

    // Sockets that closed while the object was evicted left their stored
    // state behind; hibernated sockets still open keep theirs.
    const live = (ctx.getWebSockets?.() ?? [])
      .map((socket) => (socket.deserializeAttachment() as { clientId?: unknown } | null)?.clientId)
      .filter((clientId): clientId is string => typeof clientId === "string");
    forgetOtherSockets(durableObjectSqlExecutor(ctx.storage), live);
    // Capture is installed only once no restore is in flight: rows a recovery
    // replays are not writes a consumer made, and must not become events.
    // After a restore from R2 too: the tape brings back a part this shard was holding.
    if (!this.recovering && this.preparedTx === null) await this.loadPrepared();
    if (!this.recovering) this.syncWebhookCapture();
    if (!this.recovering) {
      // Before capture is installed, and on every boot rather than only after a
      // restore: bookkeeping that names another workspace's identity is
      // re-derived here, so a copied backup never publishes under an ID it
      // inherited. One `_engine_meta` read unless a marker exists.
      await this.adoptRestoredVectors();
      this.syncVectorCapture();
      await this.scheduleNextDurabilityAlarm(Date.now());
    }
  }

  /** Boots again after a deferred boot; false while it still cannot. */
  private async bootAgain(): Promise<boolean> {
    if (!this.bootDeferred) return true;
    await this.ctx.blockConcurrencyWhile(async () => {
      if (!this.bootDeferred) return;
      this.bootDeferred = false;
      await this.boot();
    });
    return !this.bootDeferred;
  }

  /**
   * One budgeted step of a restore from R2. Progress is committed as it
   * goes; a step that runs out of budget leaves the workspace recovering,
   * answering 503, and continues on an alarm right away.
   */
  private async recoverStep(budgetMs: number): Promise<void> {
    const started = Date.now();
    let last = started;
    let slowest = 0;
    let unit = "start";
    let slowestUnit = unit;
    const recovery = await recoverWorkspace(
      requireDataBucket(this.roomEnv),
      durableObjectRecoverySqlExecutor(this.ctx.storage),
      this.storageId,
      {
        config: this.config,
        // Called between chunks, segments and the parts of a large log
        // entry. A unit as slow as the slowest so far must still fit: a step
        // that runs past Cloudflare's 30 s of CPU resets the object.
        shouldPause: () => Date.now() + slowest >= started + budgetMs,
        onUnit: (next) => {
          const now = Date.now();
          if (now - last > slowest) {
            slowest = now - last;
            slowestUnit = unit;
          }
          unit = next;
          last = now;
        },
      }
    );
    if (Date.now() - last > slowest) {
      slowest = Date.now() - last;
      slowestUnit = unit;
    }
    // Recovery may toggle foreign keys while restoring; make sure the
    // connection is back in enforcing mode before serving writes.
    this.ctx.storage.sql.exec("PRAGMA foreign_keys = ON");
    if (!recovery.recovered && recovery.reason === "unavailable") {
      // R2 did not answer. The progress is kept; try again shortly.
      console.error("workspace_recovery_r2_unavailable", { workspaceId: this.workspaceId, error: recovery.error });
      this.recoveryElapsedMs += Date.now() - started;
      this.metrics.count("recovery.failures");
      this.recovering = true;
      await this.ctx.storage.setAlarm(Date.now() + RECOVERY_R2_RETRY_MS);
      return;
    }
    if (!recovery.recovered && recovery.reason === "paused") {
      console.log("workspace_recovering", { workspaceId: this.workspaceId, stepMs: Date.now() - started, slowestMs: slowest, slowestUnit });
      this.recoveryElapsedMs += Date.now() - started;
      this.recovering = true;
      await this.ctx.storage.setAlarm(Date.now());
      return;
    }
    const wasRecovering = this.recovering;
    this.recovering = false;
    if (this.personal && !await migratePersonal(durableObjectSqlExecutor(this.ctx.storage), this.personal, fn => this.ctx.storage.transaction(fn), Date.now() + Math.min(budgetMs, 4000), this.config)) {
      this.recovering = true;
      await this.ctx.storage.setAlarm(Date.now());
      return;
    }
    if (recovery.recovered && (recovery.rows > 0 || recovery.replayed > 0) && this.splitRecord === null
      && this.shardDirectory !== null && shardsOf(this.shardDirectory).length > 1) {
      // The restore may reach back before a split finished deleting what it
      // gave away, and the split's own record is not on the tape. Whatever
      // the directory gives to other shards is found and deleted before this
      // shard serves again.
      const sql = durableObjectSqlExecutor(this.ctx.storage);
      this.splitRecord = { state: "scrubbing", target: "", from: 0, to: 0, at: 0, placements: this.config.shards.placements };
      writeSplit(sql, this.splitRecord);
      await this.ctx.storage.setAlarm(Date.now());
    }
    if (recovery.recovered && recovery.rows > 0) {
      // A snapshot from before the index existed brings rows without their
      // values' index rows; what another shard keeps, the scrub hides.
      backfillUnique(durableObjectSqlExecutor(this.ctx.storage), this.uniqueFields(), true);
    }
    if (recovery.recovered) {
      // Every step this restore took, including the ones that paused. A
      // workspace that was already populated recovers in one step of
      // near-zero work, which is why this is recorded only when a restore
      // actually ran.
      this.recoveryElapsedMs += Date.now() - started;
      if (recovery.replayed > 0 || recovery.rows > 0 || wasRecovering) {
        this.metrics.count("recovery.runs");
        this.metrics.observe("recovery", this.recoveryElapsedMs);
      }
      this.recoveryElapsedMs = 0;
      console.log("workspace_recovered", {
        workspaceId: this.workspaceId,
        baseSeq: recovery.baseSeq,
        logSeq: recovery.logSeq,
        rows: recovery.rows,
        replayed: recovery.replayed,
        stepMs: Date.now() - started,
        slowestMs: slowest,
        slowestUnit,
      });
    }
    if (wasRecovering) {
      // A part of a transaction across shards this shard was holding when
      // its storage was lost comes back from the tape.
      await this.loadPrepared();
      // Writes are served again: capture any webhook the deployment asked for.
      this.syncWebhookCapture();
      // Before capture is installed: a restore may have brought another
      // workspace's vector bookkeeping with it, or a source that was erased.
      await this.adoptRestoredVectors();
      this.syncVectorCapture();
      await this.scheduleNextDurabilityAlarm(Date.now());
    }
  }

  /**
   * Installs the webhook capture triggers (and their tables) when the
   * deployment configured webhooks. A restore replays rows without a
   * transaction of their own, so this runs only once recovery is finished.
   */
  private syncWebhookCapture(): void {
    if (!webhooksConfigured(this.config.webhooks)) return;
    try {
      installWebhookCapture(durableObjectSqlExecutor(this.ctx.storage), this.config.webhooks);
    } catch (error) {
      // A workspace that cannot install capture still serves reads and writes;
      // the next boot tries again.
      console.error("workspace_webhook_capture_failed", { workspaceId: this.workspaceId, error: errorMessage(error) });
    }
  }

  /**
   * Creates the index queue and its capture triggers when the deployment asked
   * for vector search. Runs once recovery has finished, for the same reason the
   * webhook capture does: rows a restore replays are not writes a consumer made
   * and must not be published as if they were.
   */
  private syncVectorCapture(): void {
    const config = this.config.vectorize;
    if (config === null) return;
    try {
      const sql = durableObjectSqlExecutor(this.ctx.storage);
      installVectorCapture(sql, config);
      installVectorRebuild(sql);
      // Which identity this workspace's queue and state belong to: a later
      // boot reads it back and knows whether the bookkeeping it restored is
      // its own (see `adoptRestoredVectors`).
      if (readVectorIdentity(sql) === null) {
        recordVectorIdentity(sql, { binding: config.binding, workspace: this.workspaceId });
      }
    } catch (error) {
      // Reads and writes keep working; the queue is created at the next boot.
      console.error("workspace_vector_capture_failed", { workspaceId: this.workspaceId, error: errorMessage(error) });
    }
  }

  /** The deployment's own name: the segment that keeps two deployments' purges apart. */
  private deploymentName(): string {
    const name = this.roomEnv.ENVIRONMENT;
    return typeof name === "string" && name.length > 0 ? name : "default";
  }

  /** This workspace's erasure, built once per binding. */
  private vectorErasure(config: ConfiguredVectorize): VectorErasureHook {
    const key = `${this.deploymentName()}\u001f${config.binding}`;
    if (this.vectorErasureRun?.key === key) return this.vectorErasureRun.erasure;
    const erasure = VECTOR_ERASURE_HOOK({
      bucket: requireDataBucket(this.roomEnv),
      deployment: this.deploymentName(),
      workspaceId: this.workspaceId,
      config,
      index: () => this.vectorIndexFor(config),
      now: this.clock,
    });
    this.vectorErasureRun = { key, erasure };
    return erasure;
  }

  /**
   * One serialised vector step. A submission starts inside the step that read
   * the fence, and the fence write takes the same step, so the two can never
   * interleave: whatever began before the marker was written finishes, and
   * whatever begins after it sees it.
   */
  private serializeVectorStep<T>(operation: () => Promise<T>): Promise<T> {
    const next = this.vectorSubmissionChain.then(operation, operation);
    this.vectorSubmissionChain = next.then(() => undefined, () => undefined);
    return next;
  }

  /** The gate the drain submits through: the fence, checked as one step with the submission. */
  private vectorSubmissionGate(config: ConfiguredVectorize): VectorSubmissionGate {
    return {
      submit: <T,>(operation: () => Promise<T>): Promise<T | null> =>
        this.serializeVectorStep(async () => {
          const fenced = await this.vectorErasure(config).isFenced({
            binding: config.binding,
            workspaceId: this.workspaceId,
          });
          return fenced ? null : operation();
        }),
    };
  }

  /**
   * Continues an interrupted vector purge from the ledger, using no room state.
   *
   * This is the coordinator's entry point and also what the alarm does for an
   * erased workspace: the Durable Object and its alarm can both be destroyed,
   * and the erasure still finishes, because everything needed is in R2.
   */
  async resumeVectorPurge(): Promise<VectorPurgeStatus | null> {
    const config = this.config.vectorize;
    if (config === null) return null;
    const erasure = this.vectorErasure(config);
    try {
      const status = await erasure.resume({ binding: config.binding, workspaceId: this.workspaceId });
      if (status === null) return null;
      console.log("workspace_vector_purge", {
        workspaceId: this.workspaceId,
        phase: status.phase,
        ids: status.ids,
        confirmed: status.confirmed,
        pending: status.pending,
        stalled: status.stalled,
      });
      // A stalled purge stops re-arming itself: the ledger says so in
      // `/status`/logs, and an operator resumes it once the cause is fixed.
      if (status.phase !== "complete" && !status.stalled) {
        await this.ctx.storage.setAlarm(Date.now() + VECTOR_PURGE_RETRY_MS);
      }
      return status;
    } catch (error) {
      console.error("workspace_vector_purge_failed", { workspaceId: this.workspaceId, error: errorMessage(error) });
      await this.ctx.storage.setAlarm(Date.now() + VECTOR_PURGE_RETRY_MS);
      return null;
    }
  }

  /**
   * Makes a restored workspace's vector bookkeeping its own, and refuses to
   * publish rows of an erased source.
   *
   * Runs once a restore has finished, before capture is installed. The identity
   * a vector ID is derived from includes the workspace, so an ID can never
   * survive a restore into a different workspace: this makes the *bookkeeping*
   * agree by discarding digests that describe another identity and letting
   * every surviving intent be re-derived here. When the source workspace's
   * marker stands, the restored rows are not published at all.
   */
  private async adoptRestoredVectors(): Promise<void> {
    const config = this.config.vectorize;
    if (config === null) return;
    try {
      const sql = durableObjectSqlExecutor(this.ctx.storage);
      // Read before the rewrite: after `adoptRestoredVectors` the queue is this
      // workspace's, and the source it came from is no longer recorded.
      const identity = readVectorIdentity(sql);
      const foreign = identity !== null && identity.workspace !== this.workspaceId;
      // The reads below happen only when the bookkeeping names another
      // workspace. A workspace that owns its bookkeeping had the fence checked
      // at boot, and pays nothing here.
      const fencedSource = foreign
        ? await isVectorPurgeFenced(requireDataBucket(this.roomEnv), {
            deployment: this.deploymentName(),
            workspace: identity.workspace,
          })
        : false;
      const fencedDestination = foreign
        ? await this.vectorErasure(config).isFenced({
            binding: config.binding,
            workspaceId: this.workspaceId,
          })
        : false;
      const outcome = adoptRestoredVectors(sql, {
        binding: config.binding,
        workspaceId: this.workspaceId,
        fencedSource,
        fencedDestination,
        now: this.clock(),
      });
      if (outcome.adopted || outcome.fenced) {
        console.log("workspace_vector_restored", {
          workspaceId: this.workspaceId,
          source: identity?.workspace ?? null,
          ...outcome,
        });
      }
    } catch (error) {
      console.error("workspace_vector_restore_failed", { workspaceId: this.workspaceId, error: errorMessage(error) });
    }
  }

  /**
   * The erase path's vector work: fence, inventory, delete, verify — and the
   * fence is a precondition, not a step. A purge that could not write its
   * marker throws, so no delete of the log or the workspace happens either:
   * erasure is not attempted without the record that makes it finishable.
   */
  private async beginVectorPurge(): Promise<VectorPurgeStatus | null> {
    const config = this.config.vectorize;
    if (config === null) return null;
    const erasure = this.vectorErasure(config);
    const sql = durableObjectSqlExecutor(this.ctx.storage);
    try {
      const status = await this.serializeVectorStep(() =>
        erasure.erase({
          binding: config.binding,
          workspaceId: this.workspaceId,
          model: config.model,
          // Read from SQLite here, before the wipe below: after it there is no
          // workspace to read IDs from, and the inventory in R2 is the record.
          // Every shard's, since the index is the workspace's. Each shard
          // answers from inside its own serialised vector step, after the
          // fence above stands: a submission it began earlier has finished
          // and is in its answer, and none begins afterwards.
          inventory: async () => {
            const ids = await vectorIdsInWorkspace(sql, { binding: config.binding, workspaceId: this.workspaceId, config });
            for (const shard of await this.otherShards(true)) ids.push(...(await this.shardStub(shard).vectorInventory()));
            return ids;
          },
        })
      );
      console.log("workspace_vector_purge", {
        workspaceId: this.workspaceId,
        phase: status.phase,
        ids: status.ids,
        confirmed: status.confirmed,
        pending: status.pending,
      });
      return status;
    } catch (error) {
      const fenced = await erasure
        .isFenced({ binding: config.binding, workspaceId: this.workspaceId })
        .catch(() => false);
      // No fence, no erase: an unrecorded purge cannot be finished by anyone.
      if (!fenced) throw error;
      console.error("workspace_vector_purge_failed", { workspaceId: this.workspaceId, error: errorMessage(error) });
      return erasure.status({ binding: config.binding, workspaceId: this.workspaceId }).catch(() => null);
    }
  }

  /**
   * Trusted RPC only, from the control shard erasing the workspace: every
   * vector ID this shard could have written, read in one serialised vector
   * step so it cannot miss a submission in flight.
   */
  async vectorInventory(): Promise<string[]> {
    const config = this.config.vectorize;
    if (config === null) return [];
    const sql = durableObjectSqlExecutor(this.ctx.storage);
    return this.serializeVectorStep(() => vectorIdsInWorkspace(sql, { binding: config.binding, workspaceId: this.workspaceId, config }));
  }

  /**
   * The index this room submits to: the deployment's binding, looked up by the
   * name `vectorize.index` gives, or the room's override in a test. A binding
   * that is absent is not an error — the queue keeps the intents and `/status`
   * counts them, so a deployment that forgets the binding loses freshness, not
   * writes.
   */
  /**
   * The embedding function a `text` query goes through. Built from the
   * deployment's binding, so the model that embedded the corpus is the model
   * that embeds the question; a caller cannot substitute another.
   */
  private vectorEmbedder(config: ConfiguredVectorize): (text: string) => Promise<readonly number[]> {
    const embed = config.embed;
    if (embed === null) throw new Error("vectorEmbedder called for a deployment without embed");
    const binding = (this.roomEnv as unknown as Record<string, unknown>)[embed.binding] as
      | { run: (model: string, input: { text: string[] }) => Promise<unknown> }
      | undefined;
    if (binding === undefined) throw new Error(`No AI binding named ${embed.binding}`);
    return async (text: string) => {
      const response = (await binding.run(embed.model, { text: [text] })) as
        | { data?: unknown }
        | undefined;
      const data = response?.data;
      if (!Array.isArray(data) || !Array.isArray(data[0])) {
        throw new Error("The embedding binding answered without vectors.");
      }
      return (data[0] as unknown[]).map((value) => Number(value));
    };
  }

  /**
   * The reranker a text query goes through: the deployment's model scores each
   * candidate passage against the question, and its ranking replaces the fused
   * one. A failure is reported as `reranked: false`, not as an empty answer.
   */
  private vectorReranker(config: ConfiguredVectorize): (query: string, passages: readonly string[]) => Promise<readonly number[]> {
    const rerank = config.rerank;
    if (rerank === null) throw new Error("vectorReranker called for a deployment without rerank");
    const binding = (this.roomEnv as unknown as Record<string, unknown>)[rerank.binding] as
      | { run: (model: string, input: unknown) => Promise<unknown> }
      | undefined;
    if (binding === undefined) throw new Error(`No AI binding named ${rerank.binding}`);
    return async (query: string, passages: readonly string[]) => {
      const response = (await binding.run(rerank.model, {
        query,
        top_k: passages.length,
        contexts: passages.map((text) => ({ text })),
      })) as { response?: Array<{ id?: number; score?: number }> } | undefined;
      const entries = response?.response;
      if (!Array.isArray(entries)) throw new Error("The reranker answered without scores.");
      const scores = new Array<number>(passages.length).fill(0);
      for (const entry of entries) {
        const index = Number(entry?.id);
        if (!Number.isInteger(index) || index < 0 || index >= scores.length) continue;
        scores[index] = Number(entry?.score ?? 0);
      }
      return scores;
    };
  }

  private vectorIndexFor(config: ConfiguredVectorize): VectorIndex | null {
    if (this.vectorIndexOverride !== null) return this.vectorIndexOverride;
    if (this.resolvedVectorIndex?.binding === config.binding) return this.resolvedVectorIndex.index;
    const binding = (this.roomEnv as unknown as Record<string, unknown>)[config.binding];
    if (!isVectorizeBinding(binding)) return null;
    const index = cloudflareVectorIndex(binding, config.binding);
    this.resolvedVectorIndex = { binding: config.binding, index };
    return index;
  }

  /**
   * `describe()` once per room: an index of another shape accepts nothing the
   * schema writes, and a mismatch is cheaper to find here than as a wall of
   * rejected upserts. A mismatch is remembered; a `describe()` that threw is
   * retried on the next pass.
   */
  private async vectorIndexUsable(index: VectorIndex, config: ConfiguredVectorize): Promise<boolean> {
    if (this.vectorIndexCheck?.binding === config.binding) return this.vectorIndexCheck.ok;
    let description: { dimensions?: number; metric?: string };
    try {
      description = await index.describe();
    } catch (error) {
      console.error("workspace_vector_index_unavailable", {
        workspaceId: this.workspaceId,
        binding: config.binding,
        error: errorMessage(error),
      });
      return false;
    }
    const match = vectorIndexMatches(config, description);
    if (!match.ok) {
      console.error("workspace_vector_index_mismatch", {
        workspaceId: this.workspaceId,
        binding: config.binding,
        reason: match.reason,
      });
      this.vectorIndexCheck = { binding: config.binding, ok: false };
      return false;
    }
    this.vectorIndexCheck = { binding: config.binding, ok: true };
    return true;
  }

  /**
   * Turns the intents this write captured into a publishable form, and asks for
   * the alarm that drains them. A failure here cannot change the answer the
   * write gives: the row and its intent are already committed, and the next
   * drain materialises whatever this left behind.
   */
  private async emitVectorIntents(sql: SqlExecutor): Promise<void> {
    const config = this.config.vectorize;
    if (config === null) return;
    try {
      const changed = await materialiseVectorIntents(sql, config, this.workspaceId, Date.now());
      if (changed > 0) await this.scheduleVectorDrain();
    } catch (error) {
      console.error("workspace_vector_emit_failed", { workspaceId: this.workspaceId, error: errorMessage(error) });
    }
  }

  /** Wakes the alarm soon after a write, so its intent is not waiting on the flush. */
  private async scheduleVectorDrain(): Promise<void> {
    await this.scheduleDurabilityAlarm(Date.now() + VECTOR_DRAIN_DELAY_MS);
  }

  /**
   * One drain pass, from the durability alarm: materialise anything a write or
   * an import left captured, then submit the due batches. Nothing here waits
   * for the vectors to become visible — the provider is asynchronous, measured
   * at ~73–103 s behind an accepted upsert, and `pending` is the normal state
   * of a freshly written row.
   */
  private async drainPendingVectors(): Promise<void> {
    const config = this.config.vectorize;
    if (config === null || this.drainingVectors) return;
    const sql = durableObjectSqlExecutor(this.ctx.storage);
    // A rebuild enqueues from the database in bounded batches. Each wake
    // advances it, drains what it produced, and schedules the next pass, so an
    // evicted object resumes from its cursor instead of starting over.
    if (readVectorRebuild(sql) !== null && advanceVectorRebuild(sql, config, Date.now()) !== null) {
      await this.scheduleDurabilityAlarm(Date.now() + VECTOR_DRAIN_DELAY_MS);
    }
    // An import or the auth projection writes without `/transact`; its captures
    // become intents here, exactly as the webhook drain does.
    await materialiseVectorIntents(sql, config, this.workspaceId, Date.now());
    const index = this.vectorIndexFor(config);
    if (index === null) return;
    if (!(await this.vectorIndexUsable(index, config))) return;

    this.drainingVectors = true;
    try {
      const summary = await drainVectorQueue(sql, index, config, this.workspaceId, Date.now(), {
        // Every submission goes through the fence, including one this pass
        // recovered from `_vector_state` after the object was evicted.
        gate: this.vectorSubmissionGate(config),
      });
      // A fenced workspace submits nothing again: the erasure owns what happens
      // next, and re-arming the drain would only re-read the marker.
      if (!summary.fenced && summary.pending > 0 && summary.nextAt !== null) {
        // Either a retry is due (its backoff) or a batch is left over.
        await this.scheduleDurabilityAlarm(Math.max(Date.now() + VECTOR_DRAIN_DELAY_MS, summary.nextAt));
      }
    } finally {
      this.drainingVectors = false;
    }
  }

  /**
   * The `vectorize` block of `/status`: the queue's counts, the fence, and the
   * purge's phase. An R2 read only while a marker or a ledger exists, so a
   * deployment that never erased a workspace pays a `head` per status call and
   * nothing else.
   */
  private async vectorStatus(): Promise<{ vectorize: VectorQueueStatus & { rebuild: VectorRebuildState | null } } | null> {
    const config = this.config.vectorize;
    if (config === null) return null;
    const counts = vectorQueueCounts(durableObjectSqlExecutor(this.ctx.storage));
    try {
      const purge = await this.vectorErasure(config).status({
        binding: config.binding,
        workspaceId: this.workspaceId,
      });
      return {
        vectorize: {
          ...counts,
          fenced: purge?.fenced ?? false,
          purge,
          // A running rebuild is why search answers 503, so it is part of the
          // status an operator reads rather than a hidden cause.
          rebuild: readVectorRebuild(durableObjectSqlExecutor(this.ctx.storage)),
        },
      };
    } catch (error) {
      // A ledger that cannot be read is reported as unfenced rather than
      // failing `/status`: the counts are still true, and the drain refuses to
      // submit on an unreadable fence anyway.
      console.error("workspace_vector_status_failed", { workspaceId: this.workspaceId, error: errorMessage(error) });
      return {
        vectorize: { ...counts, fenced: false, purge: null, rebuild: readVectorRebuild(durableObjectSqlExecutor(this.ctx.storage)) },
      };
    }
  }

  /**
   * The workspace this room is a shard of: what claims, rules and messages
   * name. The control shard is named by it; shard n is `<id>.s<n>` (ADR 0002).
   */
  private get workspaceId(): string {
    const parsed = parseShardName(this.ctx.id.name ?? "");
    if (!parsed) {
      throw new Error("Workspace DO must be addressed by a UUID name.");
    }
    return parsed.workspaceId;
  }

  /**
   * Where this shard's durable copy lives in R2: its Durable Object name. The
   * control shard's is the workspace id, so its log and snapshots stay where
   * they always were; shard n has its own, under the workspace's prefix.
   */
  private get storageId(): string {
    const name = this.ctx.id.name ?? "";
    if (!parseShardName(name)) throw new Error("Workspace DO must be addressed by a UUID name.");
    return name;
  }

  /**
   * Applies pending migrations before the object serves any request. Each
   * migration and its `_migrations` row commit in the same transaction, so a
   * failed boot cannot leave a half-migrated schema, and each runs with
   * foreign keys off and checked before commit (see
   * `applyMigrationWithoutCascades`).
   */
  private async applyMigrations(): Promise<void> {
    assertMigrationOrder();

    const sql = this.ctx.storage.sql;
    sql.exec(MIGRATIONS_TABLE_SQL);

    const applied = new Map<string, string>(
      sql
        .exec<AppliedRow>(`SELECT id, checksum FROM "_migrations"`)
        .toArray()
        .map((row) => [row.id, row.checksum])
    );

    for (const migration of WORKSPACE_MIGRATIONS) {
      const checksum = await migrationChecksum(migration.sql);
      const existing = applied.get(migration.id);

      if (existing !== undefined) {
        if (existing !== checksum) {
          throw new Error(
            `Workspace migration ${migration.id} checksum mismatch; refusing to boot on a divergent schema.`
          );
        }
        continue;
      }

      await this.applyMigration(migration, checksum);
    }
  }

  private async applyMigration(
    migration: BundledWorkspaceMigration,
    checksum: string
  ): Promise<void> {
    const storage = this.ctx.storage;
    const sql = storage.sql;
    await applyMigrationWithoutCascades(
      {
        run: (statements) => void sql.exec(statements),
        all: (query) => sql.exec<Record<string, SqlValue>>(query).toArray(),
        transaction: (fn) => storage.transactionSync(fn),
        settle: async () => {
          // Writes made so far in this event sit in an implicit transaction;
          // syncing them closes it, so the pragma that follows takes effect.
          if (typeof storage.sync === "function") await storage.sync();
          else await new Promise((resolve) => setTimeout(resolve, 0));
        },
      },
      migration,
      () => {
        sql.exec(
          `INSERT INTO "_migrations" (id, checksum, applied_at) VALUES (?, ?, ?)`,
          migration.id,
          checksum,
          Date.now()
        );
        // Log lines record the app schema they were written under, so recovery
        // knows which later changes to read them through.
        if (!isEngineMigration(migration.id)) {
          sql.exec(
            `INSERT OR REPLACE INTO "_engine_meta" ("key", value) VALUES ('schema_version', ?)`,
            migration.id
          );
        }
      }
    );
  }

  async fetch(request: Request): Promise<Response> {
    if (!(await this.bootAgain())) {
      await discardBody(request);
      const response = apiError(503, "workspace_recovering", "The workspace could not read its state from storage. Retry shortly.");
      response.headers.set("retry-after", "1");
      return response;
    }
    if (this.misplaced !== null) {
      await discardBody(request);
      return apiError(500, "jurisdiction_mismatch", this.misplaced);
    }
    if (this.moveState?.state === "moved" && !new URL(request.url).pathname.startsWith("/move/")) {
      await discardBody(request);
      return apiError(308, "workspace_moved", `This workspace moved to ${this.moveState.to}.`);
    }
    if (this.erased) {
      if (this.erasurePending && request.method === "DELETE" && new URL(request.url).pathname === "/") return this.erase(request);
      await discardBody(request);
      return apiError(410, "workspace_erased", "This workspace was erased.");
    }
    if (this.limiter) return handleLimitRequest(request, durableObjectSqlExecutor(this.ctx.storage));
    if (this.relay) return this.relay.fetch(request);
    const fenced = await this.shardFence(request);
    if (fenced) {
      await discardBody(request);
      return fenced;
    }
    if (this.receivingSplit()) {
      // Named in the directory, still taking the split's last rows. Moments; clients retry.
      await discardBody(request);
      const response = apiError(503, "shard_splitting", "This shard is taking the last rows of a split. Retry shortly.");
      response.headers.set("retry-after", "1");
      return response;
    }
    if (this.splitRecord?.state === "published" || this.splitRecord?.state === "scrubbing") {
      // The directory just gave part of this shard's rows to another, and
      // this shard is still telling the other shards. Moments; clients retry.
      await discardBody(request);
      const response = apiError(503, "shard_splitting", "This shard is finishing a split. Retry shortly.");
      response.headers.set("retry-after", "1");
      return response;
    }
    if (this.recovering) {
      // Serving a partly restored workspace would show data as missing that
      // is only not restored yet.
      await discardBody(request);
      const response = apiError(503, "workspace_recovering", "The workspace is being restored from storage. Retry shortly.");
      response.headers.set("retry-after", "2");
      return response;
    }
    try {
      const erase = request.method === "DELETE" && new URL(request.url).pathname === "/";
      return await (erase ? this.route(request) : this.trackWork(() => this.route(request)));
    }
    finally {
      this.personal?.clearPlaintext();
      await discardBody(request);
    }
  }

  /**
   * Answers `moved` to a request this shard must not serve (ADR 0002): one
   * the Worker routed by a directory older than the one this shard read, or
   * any request to a shard the directory does not list. A request routed by
   * a newer directory than this shard's makes it read the stored one first.
   * Requests the Worker did not stamp (calls a room makes to itself) pass.
   */
  private async shardFence(request: Request): Promise<Response | null> {
    const name = this.ctx.id.name ?? "";
    const parsed = parseShardName(name);
    if (!parsed) return null;
    const routed = parseShardsHeader(request.headers.get(SHARDS_HEADER));
    if (routed && routed.epoch > (this.shardDirectory?.epoch ?? 0)) await this.reloadShardDirectory();
    const epoch = this.shardDirectory?.epoch ?? 0;
    if (routed && routed.epoch < epoch) return movedResponse(epoch);
    if (parsed.shard > 0 && !(this.shardDirectory && shardsOf(this.shardDirectory).includes(name))) return movedResponse(epoch);
    return null;
  }

  /** Another shard of this workspace, in this deployment's jurisdiction. */
  private shardStub(name: string): DurableObjectStub<WorkspaceRoom> {
    let ns = this.roomEnv.WORKSPACE;
    if (this.roomEnv.TAPEDB_JURISDICTION) ns = ns.jurisdiction(this.roomEnv.TAPEDB_JURISDICTION as DurableObjectJurisdiction);
    return ns.get(ns.idFromName(name)) as unknown as DurableObjectStub<WorkspaceRoom>;
  }

  /** The unique fields that need a value index: not the column the model is placed by. */
  private uniqueFields(): UniqueField[] {
    const columns: Record<string, string> = {};
    for (const [model, placement] of Object.entries(this.config.shards.placements)) columns[model] = typeof placement === "string" ? placement : placement.column;
    return globalUniqueFields(columns);
  }

  /** A relay's socket to its shard: a WebSocket upgrade through the shard's fetch. */
  private async connectToShard(shard: string, headers: Headers): Promise<import("./live-relay").UpstreamSocket> {
    const response = await this.shardStub(shard).fetch(new Request("https://room.internal/websocket", { headers }));
    const socket = (response as Response & { webSocket?: WebSocket | null }).webSocket;
    if (!socket) throw new Error(`The shard answered a relay's socket with ${response.status}.`);
    socket.accept();
    return socket as unknown as import("./live-relay").UpstreamSocket;
  }

  /** Why this workspace cannot be split yet, or null. */
  private splitUnsupported(sql: SqlExecutor): string | null {
    if (this.roomEnv.TAPEDB_STORAGE === "sqlite") return "sharding requires an R2 archive";
    // Files and their index stay on the control shard, which every file
    // route reaches. A rule that attaches a file to a row reads the row
    // there, and the row may have moved.
    const rules = [this.config.files, ...(this.config.files.paths ?? [])];
    const attached = rules.some((set) => [set.read, set.write, set.delete].some((rule) => rule?.decision === "attachedTo"));
    if (attached && (sql.one<{ n: number }>(`SELECT COUNT(*) AS n FROM "${ENGINE_TABLES.files}"`)?.n ?? 0) > 0) return "its files follow the rules of rows they are attached to";
    return null;
  }

  /**
   * Trusted RPC only: splits this shard's range and gives its upper part to a
   * new shard (src/shards/split.ts). Asked again after it stopped part-way,
   * it resumes. Answers rather than throws, since an RPC error loses its code.
   */
  async splitShard(input: { at?: number; placements?: SplitPlacements } = {}): Promise<
    { ok: true; directory: ShardDirectory; shard: string; moved: number; fenceMs: number; phases?: Record<string, number>; outside?: Record<string, number> } | { ok: false; code: SplitErrorCode | StoreDirectoryErrorCode; message: string }
  > {
    if (!(await this.bootAgain())) return { ok: false, code: "shard_splitting", message: "The shard could not read its state from storage. Retry shortly." };
    if (this.splitting) return { ok: false, code: "split_conflict", message: "A split of this shard is already running." };
    this.splitting = true;
    const sql = durableObjectSqlExecutor(this.ctx.storage);
    try {
      let record = readSplit(sql);
      if (record === null) {
        const unsupported = this.splitUnsupported(sql);
        if (unsupported) return { ok: false, code: "split_unsupported", message: `This workspace cannot be split yet: ${unsupported}.` };
      }
      let stored = await readStoredDirectoryWithRetries(requireDataBucket(this.roomEnv), this.workspaceId);
      const current = stored?.directory ?? singleShardDirectory(this.workspaceId);
      if (record?.state === "scrubbing") {
        // Restored from R2: list the rows the directory gives to other
        // shards, a batch at a time, then delete them like a split's.
        let scrubbing: SplitRecord = record;
        for (let cursor: { table: number; after: string } | null = scrubbing.cursor ?? { table: 0, after: "" }; cursor;) {
          const from: { table: number; after: string } = cursor;
          cursor = sql.transactionSync(() => {
            const next = hideForeignRows(sql, scrubbing.placements ?? this.config.shards.placements, current, this.storageId, from);
            scrubbing = { ...scrubbing, ...(next ? { cursor: next } : {}) };
            writeSplit(sql, scrubbing);
            return next;
          });
          await new Promise((resolve) => setTimeout(resolve, 0));
        }
        record = { ...scrubbing, state: "dropping" };
        writeSplit(sql, record);
        this.splitRecord = record;
      }
      const highWater = () => sql.one<{ seq: number }>(`SELECT high_water_seq AS seq FROM "_tx_state" WHERE "id" = 1`)?.seq ?? 0;
      const save = (next: SplitRecord) => { record = next; writeSplit(sql, next); this.splitRecord = next; };
      if (record === null) {
        if (!input.placements) return { ok: false, code: "invalid_split", message: "A new split needs each model's placement." };
        const plan = planSplit(current, this.storageId, input.at);
        // The triggers and the record in one step: no write falls between them.
        sql.transactionSync(() => {
          installDirtyCapture(sql, input.placements!);
          save({ state: "copying", target: plan.target, from: plan.from, to: plan.to, at: plan.at, startSeq: highWater(), passed: false, placements: input.placements });
        });
      }
      const split = record!;
      const placements = split.placements ?? input.placements ?? {};
      // A scrub has no new shard; nothing below calls this then.
      const target = this.shardStub(split.target || this.storageId);
      let moved = 0;
      let fenceMs = 0;
      // Where the time writes were held went, step by step.
      // Inside the fence, step by step; and the steps that run while writes go on.
      const phases = { quiesceMs: 0, drainMs: 0, storeMs: 0, publishMs: 0 };
      const outside = { storeMs: 0, flushMs: 0, catchUpMs: 0 };
      // Writes are held from the moment the record says "fencing".
      let holdStarted = split.state === "fencing" ? Date.now() : 0;
      // Rows, with what belongs to them, to the new shard. The floor is read
      // per batch: while the shard takes writes its sequence still moves.
      // `release` rides on the last call: the new shard serves as its last rows land.
      const send = async (rows: Array<{ table: string; row: SqlRow }>, deletes: Array<{ table: string; id: string }> = [], extra: { receipts?: ReadonlyArray<{ id: string; ops_hash: SqlValue; at: SqlValue }>; release?: boolean } = {}) => {
        const receipts = extra.receipts ?? [];
        if (rows.length === 0 && deletes.length === 0 && receipts.length === 0 && !extra.release) return;
        const ids = rows.map(({ table, row }) => ({ table, id: String(row.id) }));
        noteMoving(sql, ids);
        // Read before the call: a row written during it is noted and sent again.
        const audit = this.config.audit ? auditOf(sql, ids) : [];
        await target.acceptSplitRows({ source: this.storageId, session: record!.session, floor: highWater(), rows, deletes, vectorState: vectorStateOf(sql, ids), ...(receipts.length > 0 ? { receipts: [...receipts] } : {}), release: extra.release === true && audit.length === 0 });
        for (let at = 0; at < audit.length; at += SPLIT_BATCH_ROWS) await target.acceptSplitRows({ source: this.storageId, session: record!.session, floor: highWater(), rows: [], audit: audit.slice(at, at + SPLIT_BATCH_ROWS), release: extra.release === true && at + SPLIT_BATCH_ROWS >= audit.length });
      };
      const sendReceipts = async (next: (after: string) => Array<{ id: string; ops_hash: SqlValue; at: SqlValue }>) => {
        for (let after = ""; ;) {
          const receipts = next(after);
          if (receipts.length === 0) break;
          await target.acceptSplitRows({ source: this.storageId, session: record!.session, floor: highWater(), rows: [], receipts });
          after = receipts[receipts.length - 1]!.id;
        }
      };
      // Sends what the triggers noted until at most `leave` notes remain.
      const drain = async (leave: number, until = Number.POSITIVE_INFINITY) => {
        for (let rounds = 0; dirtyCount(sql) > leave && rounds < 10_000 && Date.now() < until; rounds += 1) {
          // Not `passed` while notes are taken and not yet arrived: a split
          // cut off here copies everything again when it resumes.
          save({ ...record!, passed: false });
          const taken = takeDirty(sql, split.at, split.to, undefined, record!.placements ?? {});
          const receipts = takeReceipts(sql);
          await send(taken.rows, taken.deletes);
          if (receipts.length > 0) await target.acceptSplitRows({ source: this.storageId, session: record!.session, floor: highWater(), rows: [], receipts });
          save({ ...record!, passed: true });
        }
      };

      if (split.state === "copying" || split.state === "fencing") {
        if (!record!.passed) {
          // The whole range, from the start, into a new shard emptied first.
          resetMoving(sql);
          save({ ...record!, session: crypto.randomUUID() });
          await target.acceptSplitRows({ source: this.storageId, session: record!.session, reset: true, hold: true, floor: highWater(), rows: [] });
          for (let cursor: { table: number; after: string } | null = { table: 0, after: "" }; cursor;) {
            const batch = movingRows(sql, placements, split.at, split.to, cursor);
            await send(batch.rows);
            moved += batch.rows.length;
            cursor = batch.next;
          }
          await sendReceipts((after) => receiptBatch(sql, after));
          save({ ...record!, passed: true });
        }
        if (record!.state === "copying") {
          // Catch up while writes still land, then hold them for the rest.
          await drain(SPLIT_FENCE_AT_ROWS);
          // The bulk of the copy reaches R2 before writes are held.
          await target.flushShardLog();
          // The directory, too, while writes go on: the new shard serves
          // nothing until this shard releases it at the fence, so a client
          // that reads the directory now is told to retry, and nothing is
          // read or written on two shards.
          if (!record!.stored) {
            // Once R2 advertises the destination, clients can reach it before
            // it serves. Arm recovery before that write can outlive this call.
            await this.ensureAlarmBy(Date.now() + 2_000);
            const storing = Date.now();
            let next = record!.next;
            if (next === undefined) {
              const plan = planSplit(current, this.storageId, split.at);
              if (plan.target !== split.target || plan.from !== split.from || plan.to !== split.to) {
                return { ok: false, code: "split_conflict", message: "The shard directory changed while this split copied rows; nothing was published. Ask again to start over." };
              }
              next = plan.next;
              // Kept first: stopped between the two, the split stores this one.
              save({ ...record!, next });
            }
            const inR2 = await readStoredDirectoryWithRetries(requireDataBucket(this.roomEnv), this.workspaceId);
            if (inR2 && inR2.directory.epoch >= next.epoch) {
              // Stored before this shard stopped, or by someone else.
              if (inR2.directory.epoch !== next.epoch || !shardsOf(inR2.directory).includes(split.target)) {
                return { ok: false, code: "split_conflict", message: "The shard directory changed while this split copied rows. Ask again to start over." };
              }
              stored = inR2;
            } else {
              try {
                stored = await storeDirectory(requireDataBucket(this.roomEnv), next, inR2 ?? null);
              } catch (error) {
                if (error instanceof StoreDirectoryError) return { ok: false, code: error.code, message: error.message };
                throw error;
              }
            }
            save({ ...record!, stored: true, epoch: next.epoch });
            outside.storeMs = Date.now() - storing;
          }
          // Shipping the log and storing the directory took moments while
          // writes went on; catch up once more, so the fence has little to send.
          const catching = Date.now();
          await drain(SPLIT_FENCE_LAST_ROWS, catching + SPLIT_CATCH_UP_MS);
          outside.catchUpMs = Date.now() - catching;
          holdStarted = Date.now();
          save({ ...record!, state: "fencing" });
          if (!(await this.quiesceWrites(SPLIT_QUIESCE_MS))) {
            save({ ...record!, state: "copying" });
            return { ok: false, code: "shard_splitting", message: "Writes in progress did not finish in time for the split's last step; ask again to go on." };
          }
        }
        const fencedAt = Date.now();
        phases.quiesceMs = fencedAt - (holdStarted || fencedAt);
        // The last rows, and the release with the last of them.
        for (let rounds = 0; rounds < 10_000; rounds += 1) {
          save({ ...record!, passed: false });
          const taken = takeDirty(sql, split.at, split.to, undefined, record!.placements ?? {});
          const receipts = takeReceipts(sql);
          const last = dirtyCount(sql) === 0;
          await send(taken.rows, taken.deletes, { receipts, release: last });
          save({ ...record!, passed: true });
          if (last) break;
        }
        phases.drainMs = Date.now() - fencedAt;
        // The new shard's log reaches R2 after writes resume, before this
        // shard deletes what it gave away (dropping, below): until then this
        // shard keeps its hidden copy, so nothing waits on R2 here.
        // Everything has gone across: the new shard may serve.
        // The new shard was released with the last rows, above.
        let next = record!.next;
        if (!record!.stored || next === undefined) {
          // A split begun before 0.6.9: it stores the directory here, as it did then.
          const plan = planSplit(current, this.storageId, split.at);
          if (plan.target !== split.target || plan.from !== split.from || plan.to !== split.to) {
            return { ok: false, code: "split_conflict", message: "The shard directory changed while this split copied rows; nothing was published. Ask again to start over." };
          }
          const storing = Date.now();
          try {
            stored = await storeDirectory(requireDataBucket(this.roomEnv), plan.next, stored);
            phases.storeMs = Date.now() - storing;
          } catch (error) {
            if (error instanceof StoreDirectoryError) return { ok: false, code: error.code, message: error.message };
            throw error;
          }
          next = plan.next;
        }
        const published = next;
        sql.transactionSync(() => {
          removeDirtyCapture(sql);
          // From this commit the moved rows are out of this shard's reads.
          hideMoving(sql);
          save({ ...record!, state: "published", epoch: published.epoch });
        });
        // This shard takes the directory it stored, without reading it back.
        this.adoptShardDirectory(published);
      }
      record = record!;
      const publishedAt = Date.now();

      // Published: this shard serves again under the new directory, and its
      // sockets reconnect through it. The other shards learn the directory
      // after that, in parallel: none of them needs it before writes resume,
      // since a shard reloads it when a request routed by a newer one arrives.
      if (record.state !== "published") await this.reloadShardDirectory();
      const directory = this.shardDirectory ?? current;
      if (record.state === "published") {
        save({ ...record, state: "dropping" });
        this.subscriptionResults.clear();
        for (const socket of this.ctx.getWebSockets()) {
          try { socket.close(MOVED_CLOSE_CODE, "This shard split; reconnect."); } catch { /* already closing */ }
        }
        phases.publishMs = Date.now() - publishedAt;
        // From the first write held to here: what a client waited.
        fenceMs = Date.now() - (holdStarted || publishedAt);
        this.metrics.observe("splitFence", fenceMs);
        const others = shardsOf(directory).filter((shard) => shard !== this.storageId);
        await Promise.allSettled(others.map((shard) => this.shardStub(shard).reloadShardDirectory(directory)));
      }

      // The new shard's copy must be in R2, not only in that object's
      // storage, before this shard deletes its own. Only the segment: once it
      // is in R2 the rows are durable, since recovery replays every segment
      // it lists; the manifest catches up at the next flush. Asked again
      // after a split resumed here, it ships whatever is still pending.
      if (split.target && split.target !== this.storageId) {
        const flushing = Date.now();
        let flushed = false;
        for (let attempt = 0; attempt < 4 && !flushed; attempt += 1) {
          if (attempt > 0) await new Promise((resolve) => setTimeout(resolve, 250 * 2 ** attempt));
          flushed = await target.flushShardLog({ segmentsOnly: true }).catch(() => false);
        }
        outside.flushMs = Date.now() - flushing;
        if (!flushed) {
          // Published, so it cannot go back: it goes on from here later.
          void this.ensureAlarmBy(Date.now() + 5_000).catch(() => undefined);
          return { ok: false, code: "shard_splitting", message: "The new shard could not ship its log to R2 yet; the moved rows stay here, hidden, until it has. The split goes on by itself." };
        }
      }

      // Dropping: the rows given away are hidden from every read, and go a
      // batch at a time, each batch a write like any other, with requests
      // served between them.
      let dropped = 0;
      for (;;) {
        if (!(await this.enterWrite())) {
          await new Promise((resolve) => setTimeout(resolve, 50));
          continue;
        }
        let batch: Array<{ table: string; id: string }>;
        try {
          batch = hiddenBatch(sql);
          if (batch.length > 0) dropHidden(sql, this.config, batch);
        } finally {
          this.leaveWrite();
        }
        if (batch.length === 0) break;
        dropped += batch.length;
        await new Promise((resolve) => setTimeout(resolve, 0));
      }
      writeSplit(sql, null);
      this.splitRecord = null;
      this.subscriptionResults.clear();
      this.scheduleInvalidation(Object.keys(NAMESPACES));
      await this.scheduleNextDurabilityAlarm(Date.now());
      return { ok: true, directory, shard: record.target, moved: Math.max(moved, dropped), fenceMs, phases, outside };
    } catch (error) {
      // Writes must not stay held behind a split that stopped. Before the
      // directory is published, nothing has moved: this shard takes writes
      // again (the dirty capture still notes them for the copy) and tries the
      // last step again shortly. Once published, it finishes from the alarm at once.
      this.unholdAfterSplitError(sql);
      if (error instanceof SplitError) return { ok: false, code: error.code, message: error.message };
      throw error;
    } finally {
      this.splitting = false;
    }
  }

  private unholdAfterSplitError(sql: ReturnType<typeof durableObjectSqlExecutor>): void {
    let record: SplitRecord | null = null;
    try { record = readSplit(sql); } catch { record = this.splitRecord; }
    const retry = (ms: number) => void this.ensureAlarmBy(Date.now() + ms).catch(() => undefined);
    if (record?.state === "fencing") {
      try {
        writeSplit(sql, { ...record, state: "copying" });
        this.splitRecord = { ...record, state: "copying" };
      } catch {
        // Storage refused this too: the record is still "fencing" in memory, so
        // writes stay held until the alarm, very soon, goes on with the split.
        this.splitRecord = { ...record, state: "copying" };
      }
      retry(1_000);
    } else if (record !== null && record.state !== "copying") {
      retry(50);
    } else if (record?.next !== undefined) {
      // Its directory is planned or stored: the new shard serves nothing
      // until the split ends, so it goes on soon.
      retry(1_000);
    }
  }

  /**
   * Trusted RPC only, from the shard splitting into this one: stores a batch
   * of its rows or receipts. Refused once this shard is in the directory,
   * since then it owns those rows and serves writes to them.
   */
  async acceptSplitRows(batch: SplitBatch & { source: string }): Promise<number> {
    if (!(await this.bootAgain())) throw new Error("The shard could not read its state from storage.");
    const name = this.storageId;
    if (parseShardName(batch.source)?.workspaceId !== this.workspaceId) throw new Error("Rows can only come from a shard of this workspace.");
    const sql = durableObjectSqlExecutor(this.ctx.storage);
    // Named in the directory, it still takes the last rows while it waits to be released.
    if (this.shardDirectory && shardsOf(this.shardDirectory).includes(name) && !this.receivingSplit()) throw new Error(`${name} is already in the directory; it takes no more copied rows.`);
    // A copy this shard does not know: it lost its storage part-way through, and with it rows already sent.
    if (!batch.reset && !inSplitSession(sql, batch.session)) throw new Error("split_session_lost: the new shard no longer holds this copy; it starts again.");
    const seq = acceptRows(sql, this.config, batch);
    if (batch.reset) this.splitReceivingCache = batch.hold === true;
    // The source's last rows: this shard serves from now, with nothing between.
    if (batch.release) {
      releaseReceiving(sql);
      this.splitReceivingCache = false;
    }
    await this.scheduleNextDurabilityAlarm(Date.now());
    return seq;
  }

  /**
   * Trusted RPC only: the source of the split this new shard takes has sent
   * its last rows, so this shard serves from now. Asked again, it answers the same.
   */
  async releaseSplit(input: { source: string }): Promise<boolean> {
    if (!(await this.bootAgain())) throw new Error("The shard could not read its state from storage.");
    if (parseShardName(input.source)?.workspaceId !== this.workspaceId) throw new Error("Only a shard of this workspace releases it.");
    releaseReceiving(durableObjectSqlExecutor(this.ctx.storage));
    this.splitReceivingCache = false;
    return true;
  }

  /** True while this new shard takes a split's copy and must serve nothing yet. */
  private receivingSplit(): boolean {
    if (this.splitReceivingCache === undefined) {
      try { this.splitReceivingCache = splitReceiving(durableObjectSqlExecutor(this.ctx.storage)); } catch { this.splitReceivingCache = false; }
    }
    return this.splitReceivingCache;
  }

  /**
   * Trusted RPC only: ships this shard's log to R2 now. A split asks it of
   * the new shard before the old one gives its rows up, so they are never
   * only in one object's storage. False when a segment could not be written.
   */
  async flushShardLog(input: { segmentsOnly?: boolean } = {}): Promise<boolean> {
    if (this.roomEnv.TAPEDB_STORAGE === "sqlite") return false;
    if (!(await this.bootAgain())) return false;
    const sql = durableObjectRecoverySqlExecutor(this.ctx.storage);
    // What is in the log now. A shard that serves meanwhile keeps adding to
    // it; waiting for it to run dry would wait for a quiet moment, minutes
    // under load. Only what was there when asked must reach R2.
    const through = sql.exec<{ seq: number | null }>(`SELECT MAX(seq) AS seq FROM "_tx_log"`).toArray()[0]?.seq ?? 0;
    for (let segments = 0; segments < 10_000; segments += 1) {
      const state = readFlushState(sql);
      if (!state.hasPending || state.lastSeq >= through) return true;
      // `segmentsOnly`: durable is enough (a split's last step waits on it);
      // the manifest catches up on this shard's next flush.
      const result = await flushPending(requireDataBucket(this.roomEnv), sql, this.storageId, Date.now(), input.segmentsOnly ? { manifest: false } : {}, this.config);
      if (!result.flushed) return false;
    }
    return false;
  }

  /**
   * Trusted RPC only: reads the stored shard directory again, for the split
   * that just changed it. Returns the epoch this shard now fences on.
   */
  /**
   * Reads the stored directory again, or takes the one a splitting shard just
   * stored and sends along (`known`), which saves this shard an R2 read.
   */
  async reloadShardDirectory(known?: ShardDirectory): Promise<number> {
    if (known !== undefined && known.workspaceId === this.workspaceId) {
      this.adoptShardDirectory(known);
      return this.shardDirectory?.epoch ?? 0;
    }
    if (this.roomEnv.TAPEDB_STORAGE === "sqlite") return 0;
    const stored = await readStoredDirectoryWithRetries(requireDataBucket(this.roomEnv), this.workspaceId);
    if (stored) this.adoptShardDirectory(stored.directory);
    return this.shardDirectory?.epoch ?? 0;
  }

  /** A directory this shard has read or been given: kept if it is newer. */
  private adoptShardDirectory(next: ShardDirectory): void {
    // A stored directory never goes back; an older one is ignored.
    if (next.epoch > (this.shardDirectory?.epoch ?? 0)) {
      this.shardDirectory = next;
      // Remembered, so this shard reads the directory again when it wakes:
      // which unique values it keeps depends on it (tx-unique.ts).
      try {
        durableObjectSqlExecutor(this.ctx.storage).exec(`INSERT OR REPLACE INTO "_engine_meta" ("key", value) VALUES ('shard_epoch', ?)`, String(next.epoch));
      } catch {
        // Before the engine's tables exist; the next reload records it.
      }
      // A split moved rows, and their part of a t.stock() quantity with them:
      // what this shard remembers as gone everywhere may be on the new shard.
      this.stockEmptyUntil.clear();
    }
  }

  /**
   * The workspace's other shards, from the stored directory read now, when
   * this is the control shard; none otherwise. Erasure and auth profiles
   * reach every shard through the control shard.
   */
  private async otherShards(fresh: boolean): Promise<string[]> {
    if (this.roomEnv.TAPEDB_STORAGE === "sqlite" || parseShardName(this.ctx.id.name ?? "")?.shard !== 0) return [];
    // A split tells the control shard as it publishes, so the directory read
    // at boot or since is current; erasure reads it again regardless.
    const directory = fresh ? (await readStoredDirectoryWithRetries(requireDataBucket(this.roomEnv), this.workspaceId))?.directory : this.shardDirectory;
    return directory ? shardsOf(directory).filter((shard) => shard !== this.storageId) : [];
  }

  /**
   * Erases a subject's personal data here, then on every other shard. The
   * subject's key is the workspace's, so deleting it once makes the
   * ciphertext on every shard unreadable; each shard still has to drop the
   * key and plaintext it holds in memory. Fails if any shard does, so the
   * caller asks again.
   */
  private async eraseEverywhere(subject: string): Promise<void> {
    await this.eraseSubjectOnShard(subject);
    for (const shard of await this.otherShards(true)) await this.shardStub(shard).eraseSubjectOnShard(subject);
  }

  /** Trusted RPC only: erases a subject on this shard alone; the control shard calls it on the others. */
  async eraseSubjectOnShard(subject: string): Promise<void> {
    if (!this.personal) return;
    // As a write: a split's last step, or a transaction across shards, must not miss it.
    if (!(await this.enterWrite())) throw new Error("The shard is busy handing rows to a new shard; the erasure is asked again.");
    try {
      await this.ctx.storage.transaction(() => this.personal!.erase(subject));
    } finally {
      this.leaveWrite();
      this.personal.clearPlaintext();
    }
    this.subscriptionResults.clear();
    this.scheduleInvalidation(Object.keys(NAMESPACES));
  }

  /** Trusted RPC only, using the same personal-data erasure as DELETE /subjects/:id. */
  async eraseAuthSubject(user: string): Promise<void> {
    await this.eraseEverywhere(user);
  }

  /**
   * Trusted RPC only: mirror member profiles through the normal taped
   * transaction path, here and on every other shard, since every shard keeps
   * a whole copy of them for rows to link to.
   */
  async syncAuthUsers(profiles: Array<{ id: string; name: string; image: string | null }>): Promise<void> {
    await this.syncAuthUsersOnShard(profiles);
    for (const shard of await this.otherShards(false)) await this.shardStub(shard).syncAuthUsersOnShard(profiles);
  }

  /** Trusted RPC only: mirrors member profiles on this shard alone. */
  async syncAuthUsersOnShard(profiles: Array<{ id: string; name: string; image: string | null }>): Promise<void> {
    if (!findNamespace("$users")) return;
    if (this.erased || this.recovering) throw new Error("Workspace is not available for profile projection.");
    if (!(await this.enterWrite())) throw new Error("A transaction is committing on this shard; the profiles are synced at the next sign-in.");
    let changed = false;
    try {
      // Serialize the read and write with subject erasure. A missing required
      // name on an existing profile means its personal key was erased; stale
      // projection requests must never recreate that key.
      await this.ctx.storage.transaction(async () => {
        const current = await this.readPersonal(sql => {
          const rows = sql.all('SELECT id,name,image FROM "tapedb_users"');
          return sql.decodeRows?.("$users", rows) ?? rows;
        });
        const prior = new Map(current.map(row => [String(row.id), row]));
        const ops = profiles.filter(profile => {
          const row = prior.get(profile.id);
          return !row || row.name !== null && (row.name !== profile.name || row.image !== profile.image);
        }).map(profile => ({
          op: "update" as const, namespace: "$users", id: profile.id,
          values: { name: profile.name, image: profile.image },
        }));
        if (!ops.length) return;
        const now = Math.floor(Date.now() / 1000);
        const claim: RoleClaim = {
          sub: "__tapedb_auth", workspaceId: this.workspaceId,
          role: WORKSPACE_ROLE_LEVELS.DEVELOPER, iat: now, exp: now + 60,
        };
        const sql = durableObjectSqlExecutor(this.ctx.storage);
        for (let index = 0; index < ops.length; index += 100) {
          const envelope = { txId: crypto.randomUUID(), ops: ops.slice(index, index + 100) };
          if (this.personal) await runPersonalTransaction(sql, this.personal, this.workspaceId, claim, envelope, this.writeConfig);
          else runTransaction(sql, this.workspaceId, claim, envelope, this.writeConfig);
        }
        changed = true;
      });
      if (changed) {
        await this.scheduleNextDurabilityAlarm(Date.now());
        this.wakeSequenceWaiters();
        this.scheduleInvalidation(new Set(["$users"]));
      }
    } finally {
      this.leaveWrite();
      this.personal?.clearPlaintext();
    }
  }

  private async route(request: Request): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname.startsWith("/move/")) {
      if (this.roomEnv.TAPEDB_STORAGE === "sqlite") return apiError(409, "storage_mode", "Workspace moves require an R2 archive.");
      return this.moveControl(request, url.pathname);
    }
    if (this.importing) return apiError(409, "workspace_importing", "The import is still being checked.");
    if (url.pathname === "/import") {
      const claim = readTrustedRoleClaim(request, this.workspaceId);
      if (claim.role < WORKSPACE_ROLE_LEVELS.OWNER) return apiError(403, "insufficient_role", "Only an owner can import a workspace.");
      if (request.method !== "POST") return apiError(405, "method_not_allowed", "Import uses POST.");
      this.importing = true;
      // A restore says which workspace its backup was exported from. When that
      // workspace's erasure marker stands, the rows still import — they are the
      // caller's data — but nothing is published for them: a backup may not
      // carry vectors out of a workspace that asked to be gone.
      const vectorize = this.config.vectorize;
      const exportedFrom = request.headers.get("x-tapedb-exported-from");
      const fencedSource = vectorize !== null && exportedFrom !== null && isWorkspaceId(exportedFrom)
        ? await isVectorPurgeFenced(requireDataBucket(this.roomEnv), {
            deployment: this.deploymentName(),
            workspace: exportedFrom,
          }).catch(() => false)
        : false;
      if (fencedSource) dropVectorCapture(durableObjectSqlExecutor(this.ctx.storage));
      try {
        const rows = await importWorkspace(durableObjectSqlExecutor(this.ctx.storage), request, claim, this.workspaceId, this.writeConfig, this.personal);
        // The imported rows' unique values, into the index (tx-unique.ts).
        backfillUnique(durableObjectSqlExecutor(this.ctx.storage), this.uniqueFields(), true);
        await this.scheduleNextDurabilityAlarm(Date.now());
        if (fencedSource) {
          console.log("workspace_vector_restore_withheld", { workspaceId: this.workspaceId, source: exportedFrom });
        }
        return json({ ok: true, imported: { rows }, ...(fencedSource ? { vectorize: "withheld" } : {}) });
      } catch (error) { return apiError(error instanceof TxError && error.code === "conflict" ? 409 : 400, "import_failed", errorMessage(error)); }
      finally {
        this.importing = false;
        if (fencedSource) this.syncVectorCapture();
      }
    }

    if (this.moveState?.state === "frozen" &&
      !(request.method === "GET" || url.pathname === "/query" || url.pathname === "/sql" || url.pathname === "/files/authorize")) {
      return apiError(409, "workspace_moving", "Writes resume after this workspace finishes moving.");
    }
    if (this.splitFenced() &&
      !(request.method === "GET" || url.pathname === "/query" || url.pathname === "/sql" || url.pathname === "/files/authorize")) {
      const response = apiError(503, "shard_splitting", "This shard is handing rows to a new shard; writes resume in a moment. Retry shortly.");
      response.headers.set("retry-after", "2");
      return response;
    }

    if (url.pathname.startsWith("/storage/")) {
      const claim = readTrustedRoleClaim(request, this.workspaceId);
      const handle = storageHandler(async (_env, _workspace, path, init, trustedClaim) => {
        const headers = new Headers(init.headers);
        headers.set("x-tapedb-claims", trustedClaim);
        return this.route(new Request(new URL(path, "https://room.internal"), { ...init, headers }));
      }, this.config.files);
      return this.serializeFileWork(() => {
        if (this.moveState?.state === "frozen" || this.moveState?.state === "moved") return Promise.resolve(apiError(409, "workspace_moving", "File operations resume after the move."));
        return handle(request, this.roomEnv, this.workspaceId, url.pathname.slice("/storage/".length), claim.role, request.headers.get("x-tapedb-claims")!);
      });
    }

    if (url.pathname === "/websocket") {
      if (request.method !== "GET") {
        return apiError(
          405,
          "method_not_allowed",
          `${request.method} is not supported for ${url.pathname}.`
        );
      }
      return this.handleWebSocket(request);
    }

    // DELETE /engine/workspaces/:id: erase everything the workspace holds.
    if (url.pathname === "/" && request.method === "DELETE") {
      return this.erase(request);
    }

    if (url.pathname === "/status" || url.pathname === "/health") {
      if (request.method !== "GET") {
        return apiError(
          405,
          "method_not_allowed",
          `${request.method} is not supported for ${url.pathname}.`
        );
      }
      try {
        readTrustedRoleClaim(request, this.workspaceId);
      } catch (error) {
        if (error instanceof TxError) return apiError(403, error.code, error.message);
        throw error;
      }
      // `?after=<seq>`: answer once the workspace is past that sequence, or after
      // STATUS_WAIT_MS, so a watcher asks once per change instead of on a timer.
      const after = Number(url.searchParams.get("after"));
      if (url.searchParams.has("after") && Number.isFinite(after) && this.highWaterSeq() <= after) {
        await this.waitForSequence(after, STATUS_WAIT_MS);
      }
      return this.status();
    }

    if (url.pathname.startsWith("/subjects/")) {
      if (request.method !== "DELETE") return apiError(405, "method_not_allowed", "Erase a subject with DELETE.");
      const claim = readTrustedRoleClaim(request, this.workspaceId);
      if (claim.role < WORKSPACE_ROLE_LEVELS.OWNER) return apiError(403, "insufficient_role", "Only an owner can erase personal data.");
      if (!this.personal) return apiError(400, "invalid_op", "This schema has no personal fields.");
      let subject: string;
      try { subject = decodeURIComponent(url.pathname.slice("/subjects/".length)); }
      catch { return apiError(400, "invalid_subject", "The subject must be URL encoded."); }
      if (!subject) return apiError(400, "invalid_subject", "A subject is required.");
      await this.eraseEverywhere(subject);
      return json({ ok: true });
    }

    if (url.pathname === "/transact") {
      if (request.method !== "POST") {
        return apiError(
          405,
          "method_not_allowed",
          `${request.method} is not supported for ${url.pathname}.`
        );
      }
      return this.transact(request);
    }

    // Introspection for tooling (the studio, your own scripts). Costs one
    // registry read and needs the same claim as any other engine route.
    if (url.pathname === "/schema") {
      if (request.method !== "GET") {
        return apiError(
          405,
          "method_not_allowed",
          `${request.method} is not supported for ${url.pathname}.`
        );
      }
      return this.schemaDocument(readTrustedRoleClaim(request, this.workspaceId));
    }

    if (url.pathname === "/query") {
      if (request.method !== "POST") {
        return apiError(
          405,
          "method_not_allowed",
          `${request.method} is not supported for ${url.pathname}.`
        );
      }
      return this.query(request);
    }

    // A named SQL query from the schema (sql-query.ts).
    if (url.pathname === "/sql" && this.splitRecord?.state === "dropping") {
      // A named query reads the tables as they are, rows given away included.
      await discardBody(request);
      const response = apiError(503, "shard_splitting", "This shard is deleting rows it gave to a new shard; named queries resume when it is done. Retry shortly.");
      response.headers.set("retry-after", "2");
      return response;
    }
    if (url.pathname === "/sql") {
      if (request.method !== "POST") {
        return apiError(405, "method_not_allowed", `${request.method} is not supported for ${url.pathname}.`);
      }
      return this.namedQuery(request);
    }

    // What this shard holds of a t.stock() quantity (the Worker adds the shards up).
    if (url.pathname === "/stock") {
      if (request.method !== "POST") return apiError(405, "method_not_allowed", `${request.method} is not supported for ${url.pathname}.`);
      return this.stockRead(request);
    }

    if (url.pathname === "/search") {
      if (request.method !== "POST") {
        return apiError(
          405,
          "method_not_allowed",
          `${request.method} is not supported for ${url.pathname}.`
        );
      }
      return this.vectorSearch(request);
    }

    // The operator's surface for one workspace's index (operator.ts). Admin and
    // owner only; an ordinary member is refused, not merely limited.
    if (
      url.pathname === "/vector/retry" ||
      url.pathname === "/vector/rebuild" ||
      url.pathname === "/vector/rows"
    ) {
      if (request.method !== "POST") {
        return apiError(405, "method_not_allowed", `POST is required for ${url.pathname}.`);
      }
      if (url.pathname === "/vector/retry") return this.vectorRetry(request);
      if (url.pathname === "/vector/rebuild") return this.vectorRebuild(request);
      return this.vectorRowQuery(request);
    }

    // The read statements that have cost the most (query-profile.ts). Admins
    // and owners only: SQL text names every model and column, though never a
    // value.
    if (url.pathname === "/queries") {
      if (request.method !== "GET" && request.method !== "DELETE") {
        return apiError(405, "method_not_allowed", `${request.method} is not supported for ${url.pathname}.`);
      }
      let claim: RoleClaim;
      try {
        claim = readTrustedRoleClaim(request, this.workspaceId);
      } catch (error) {
        if (error instanceof TxError) return apiError(statusForQueryError(error.code), error.code, error.message);
        throw error;
      }
      if (claim.role < WORKSPACE_ROLE_LEVELS.ADMIN) {
        return apiError(403, "insufficient_role", "Reading query profiles needs an admin or owner.");
      }
      if (request.method === "DELETE") {
        this.profiler.clear();
        return json({ ok: true });
      }
      return this.queryProfile(url);
    }

    // Who changed one row, and when (audit.ts). Admins and owners only: it
    // names other users.
    if (url.pathname === "/history") {
      if (request.method !== "GET") {
        return apiError(405, "method_not_allowed", `${request.method} is not supported for ${url.pathname}.`);
      }
      let claim: RoleClaim;
      try {
        claim = readTrustedRoleClaim(request, this.workspaceId);
      } catch (error) {
        if (error instanceof TxError) return apiError(statusForQueryError(error.code), error.code, error.message);
        throw error;
      }
      if (claim.role < WORKSPACE_ROLE_LEVELS.ADMIN) {
        return apiError(403, "insufficient_role", "Reading the history needs an admin or owner.");
      }
      if (!this.config.audit) {
        return apiError(409, "audit_disabled", "This deployment does not record an audit; set defineTapeDB({ audit: true }).");
      }
      const model = findNamespace(url.searchParams.get("model") ?? "");
      const id = url.searchParams.get("id");
      if (!model || !id) return apiError(400, "invalid_history", "History needs ?model=<model>&id=<row id>.");
      return json({ ok: true, data: rowHistory(durableObjectSqlExecutor(this.ctx.storage), model.table, id) });
    }

    // Counters, latency and the durable gauges (metrics.ts). Admins and owners
    // only: the numbers describe how hard the workspace is being worked, which
    // is operational information, not a member's business.
    if (url.pathname === "/metrics") {
      if (request.method !== "GET") {
        return apiError(405, "method_not_allowed", `${request.method} is not supported for ${url.pathname}.`);
      }
      let claim: RoleClaim;
      try {
        claim = readTrustedRoleClaim(request, this.workspaceId);
      } catch (error) {
        if (error instanceof TxError) return apiError(statusForQueryError(error.code), error.code, error.message);
        throw error;
      }
      if (claim.role < WORKSPACE_ROLE_LEVELS.ADMIN) {
        return apiError(403, "insufficient_role", "Reading workspace metrics needs an admin or owner.");
      }
      const document = this.metricsDocument();
      return json({ ok: true, health: this.health(document), ...document });
    }

    // The webhook outbox: why a delivery failed, and getting it moving again
    // (webhook-ops.ts). Admins and owners only — a retry sends data to a
    // third party, and the report says which endpoints a deployment talks to.
    if (url.pathname === "/webhooks" || url.pathname === "/webhooks/deliveries" || url.pathname === "/webhooks/retry") {
      const write = url.pathname === "/webhooks/retry";
      if (request.method !== (write ? "POST" : "GET")) {
        return apiError(405, "method_not_allowed", `${request.method} is not supported for ${url.pathname}.`);
      }
      let claim: RoleClaim;
      try {
        claim = readTrustedRoleClaim(request, this.workspaceId);
      } catch (error) {
        if (error instanceof TxError) return apiError(statusForQueryError(error.code), error.code, error.message);
        throw error;
      }
      if (claim.role < WORKSPACE_ROLE_LEVELS.ADMIN) {
        return apiError(403, "insufficient_role", "Inspecting or retrying webhook deliveries needs an admin or owner.");
      }
      if (!webhooksConfigured(this.config.webhooks)) {
        return apiError(400, "webhooks_not_configured", "This deployment does not configure webhooks.");
      }
      const sql = durableObjectSqlExecutor(this.ctx.storage);

      if (url.pathname === "/webhooks") {
        return json({ ok: true, data: webhookReport(sql, this.config.webhooks, Date.now()) });
      }

      if (url.pathname === "/webhooks/deliveries") {
        const status = url.searchParams.get("status");
        const endpoint = url.searchParams.get("endpoint");
        const before = url.searchParams.get("before");
        const limit = url.searchParams.get("limit");
        if (status !== null && status !== "pending" && status !== "delivered" && status !== "dead") {
          return apiError(400, "invalid_webhook_query", 'status is "pending", "delivered" or "dead".');
        }
        if (endpoint !== null && !/^\d+$/.test(endpoint)) {
          return apiError(400, "invalid_webhook_query", "endpoint is an index into the deployment's webhooks.");
        }
        if (before !== null && !/^\d+$/.test(before)) {
          return apiError(400, "invalid_webhook_query", "before is a transaction sequence number.");
        }
        if (limit !== null && (!/^\d+$/.test(limit) || Number(limit) < 1 || Number(limit) > WEBHOOK_LIST_LIMIT)) {
          return apiError(400, "invalid_webhook_query", `limit is from 1 to ${WEBHOOK_LIST_LIMIT}.`);
        }
        return json({
          ok: true,
          data: listWebhookDeliveries(sql, {
            ...(status === null ? {} : { status }),
            ...(endpoint === null ? {} : { endpoint: Number(endpoint) }),
            ...(before === null ? {} : { before: Number(before) }),
            ...(limit === null ? {} : { limit: Number(limit) }),
          }),
        });
      }

      let body: unknown;
      try {
        body = await request.json();
      } catch {
        return apiError(400, "invalid_webhook_retry", "The body must be JSON.");
      }
      const parsed = parseRetryRequest(body);
      if (typeof parsed === "string") return apiError(400, "invalid_webhook_retry", parsed);
      return json({ ok: true, data: retryWebhooks(sql, parsed, Date.now()) });
    }

    // The transaction log, newest first (log-read.ts). Admins and owners only:
    // it names writers, and shows values only for models they may read in full.
    if (url.pathname === "/log") {
      if (request.method !== "GET") {
        return apiError(405, "method_not_allowed", `${request.method} is not supported for ${url.pathname}.`);
      }
      let claim: RoleClaim;
      try {
        claim = readTrustedRoleClaim(request, this.workspaceId);
      } catch (error) {
        if (error instanceof TxError) return apiError(statusForQueryError(error.code), error.code, error.message);
        throw error;
      }
      if (claim.role < WORKSPACE_ROLE_LEVELS.ADMIN) {
        return apiError(403, "insufficient_role", "Reading the transaction log needs an admin or owner.");
      }
      const before = url.searchParams.get("before");
      const limit = Number(url.searchParams.get("limit") ?? 50);
      const modelName = url.searchParams.get("model");
      if (before !== null && !/^\d+$/.test(before)) return apiError(400, "invalid_log_query", "before is a transaction sequence number.");
      if (!Number.isInteger(limit) || limit < 1 || limit > 100) return apiError(400, "invalid_log_query", "limit is from 1 to 100.");
      const model = modelName === null ? null : findNamespace(modelName);
      if (modelName !== null && !model) return apiError(400, "invalid_log_query", `There is no model "${modelName}".`);
      return json({
        ok: true,
        data: readLog(durableObjectSqlExecutor(this.ctx.storage), claim, { before: before === null ? null : Number(before), limit, model: model ? model.apiName : null }),
      });
    }

    // Every row the caller may read, as NDJSON, streamed a chunk at a time.
    if (url.pathname === "/export") {
      if (request.method !== "GET") {
        return apiError(405, "method_not_allowed", `${request.method} is not supported for ${url.pathname}.`);
      }
      let claim: RoleClaim;
      try {
        claim = readTrustedRoleClaim(request, this.workspaceId);
      } catch (error) {
        if (error instanceof TxError) {
          return apiError(statusForQueryError(error.code), error.code, error.message);
        }
        throw error;
      }
      return new Response(
        exportStream(durableObjectSqlExecutor(this.ctx.storage), claim, this.workspaceId, this.personal, this.config.files),
        { headers: { "content-type": "application/x-ndjson; charset=utf-8", "cache-control": "no-store" } }
      );
    }

    // File metadata. Bytes live in R2 and are handled by the Worker; this is
    // the queryable index so a workspace can be asked what it contains.
    if (url.pathname === "/files" || url.pathname === "/files/authorize" || url.pathname === "/files/locate") {
      // Without file rules, the same roles as the byte routes the Worker
      // serves: reading files needs a member, changing them an editor. With
      // rules, the Worker asks /files/authorize before touching bytes, and
      // the list shows only the files the caller may read.
      let claim: RoleClaim;
      try {
        claim = readTrustedRoleClaim(request, this.workspaceId);
      } catch (error) {
        if (error instanceof TxError) return apiError(403, error.code, error.message);
        throw error;
      }
      if (url.pathname === "/files/locate") {
        const body = await request.json() as { path?: string; action?: string };
        const action = body.action === "delete" ? "delete" : "read";
        const sql = durableObjectSqlExecutor(this.ctx.storage);
        const stored = typeof body.path === "string" ? this.storedFile(sql, body.path) : undefined;
        const allowed = stored && (fileRulesConfigured(this.config.files) ? await this.readPersonal(view => authorizeFile(view, claim, this.config.files, action, stored)) : claim.role >= (action === "read" ? WORKSPACE_ROLE_LEVELS.MEMBER : WORKSPACE_ROLE_LEVELS.EDITOR));
        if (!allowed) return apiError(404, "not_found", "No such file.");
        return json(sql.one<{ key: string }>(`SELECT r2_key AS key FROM "_files" WHERE path = ?`, body.path!) ?? {});
      }
      if (url.pathname === "/files/authorize") {
        return request.method === "POST"
          ? this.authorizeFileRequest(request, claim)
          : apiError(405, "method_not_allowed", `${request.method} is not supported for ${url.pathname}.`);
      }
      if (!fileRulesConfigured(this.config.files)) {
        const needed = request.method === "GET" ? WORKSPACE_ROLE_LEVELS.MEMBER : WORKSPACE_ROLE_LEVELS.EDITOR;
        if (claim.role < needed) return apiError(403, "insufficient_role", "Insufficient role for this file operation.");
      }
      if (request.method === "GET") return this.listFiles(claim);
      if (request.method === "POST") return this.recordFile(request, claim);
      if (request.method === "DELETE") return this.forgetFile(request);
      return apiError(
        405,
        "method_not_allowed",
        `${request.method} is not supported for ${url.pathname}.`
      );
    }

    return apiError(
      404,
      "not_found",
      `No engine route for ${request.method} ${url.pathname}`
    );
  }

  private async moveControl(request: Request, path: string): Promise<Response> {
    const claim = readTrustedRoleClaim(request, this.workspaceId);
    if (claim.role < WORKSPACE_ROLE_LEVELS.OWNER) return apiError(403, "insufficient_role", "Only an owner can move a workspace.");
    if (request.method !== "POST") return apiError(405, "method_not_allowed", "Move controls require POST.");
    if (this.importing) return apiError(409, "workspace_importing", "Wait for the import to finish.");
    if (path === "/move/run") {
      if (this.moving) return apiError(409, "workspace_moving", "Another request is already moving this workspace.");
      this.moving = true;
      try {
        const env = this.roomEnv;
        const source = sourceEnvironment(env);
        const to = jurisdiction(env.TAPEDB_JURISDICTION) ?? "none";
        const body = await request.json() as { to?: string };
        if (body.to !== to || (jurisdiction(source.TAPEDB_JURISDICTION) === jurisdiction(env.TAPEDB_JURISDICTION) && !env.WORKSPACE_FROM))
          return apiError(400, "invalid_move", "The destination must match a different configured jurisdiction.");
        const sourceControl = async (action: string) => {
          let ns = source.WORKSPACE;
          if (source.TAPEDB_JURISDICTION) ns = ns.jurisdiction(source.TAPEDB_JURISDICTION as DurableObjectJurisdiction);
          return ns.get(ns.idFromName(this.workspaceId)).fetch(new Request(`https://room.internal/move/${action}`, {
            method: "POST", headers: request.headers, body: JSON.stringify({ to }),
          }));
        };
        let state = await readMove(requireDataBucket(env), this.workspaceId);
        if (state && state.to !== to) return apiError(409, "move_conflict", "Another move is in progress.");
        if (!state) assertEmpty(durableObjectSqlExecutor(this.ctx.storage));
        if (state?.state !== "ready") {
          const frozen = await sourceControl("freeze"); if (!frozen.ok) return frozen;
          if (state?.state !== "copied") {
            await writeMove(requireDataBucket(env), this.workspaceId, { state: "copying", to });
            const files = await sourceControl("files");
            if (!files.ok || !files.body) return files;
            await copyWorkspace(source, env, this.workspaceId, files.body);
            await writeMove(requireDataBucket(env), this.workspaceId, { state: "copied", to });
          }
          await this.recoverStep(RECOVERY_BOOT_BUDGET_MS);
          if (this.recovering) return apiError(503, "workspace_recovering", "Retry to finish the move.");
          await writeMove(requireDataBucket(env), this.workspaceId, { state: "ready", to });
        }
        const finished = await sourceControl("finish"); if (!finished.ok) return finished;
        return json({ ok: true, moved: { workspaceId: this.workspaceId, to } });
      } catch (error) { return apiError(error instanceof TxError ? 409 : 503, "move_incomplete", errorMessage(error)); }
      finally { this.moving = false; }
    }

    if (path === "/move/files") {
      const sql = durableObjectSqlExecutor(this.ctx.storage);
      const keys = (function* () {
        let after = "";
        for (;;) {
          const rows = sql.all<{ path: string; key: string }>(`SELECT path, r2_key AS key FROM "_files" WHERE path > ? ORDER BY path LIMIT 100`, after);
          if (!rows.length) break;
          for (const row of rows) { yield JSON.stringify(row.key) + "\n"; after = row.path; }
        }
      })();
      const encoder = new TextEncoder();
      return new Response(new ReadableStream({ pull(controller) { const next = keys.next(); if (next.done) controller.close(); else controller.enqueue(encoder.encode(next.value)); } }));
    }
    if (path === "/move/prepare") {
      const sql = durableObjectSqlExecutor(this.ctx.storage);
      try { assertEmpty(sql); return json({ ok: true }); }
      catch { return apiError(409, "workspace_not_empty", "The destination must be empty."); }
    }
    if (path === "/move/restore") {
      await this.recoverStep(RECOVERY_BOOT_BUDGET_MS);
      return this.recovering ? apiError(503, "workspace_recovering", "Retry to continue the restore.") : json({ ok: true });
    }
    if (path === "/move/freeze") {
      const body = await request.json() as { to?: string };
      const to = body.to;
      if (!to || !["none", "eu", "fedramp"].includes(to)) return apiError(400, "invalid_move", "Choose none, eu or fedramp.");
      if (this.moveState && this.moveState.to !== to) return apiError(409, "move_conflict", "This workspace is moving to another destination.");
      if (this.moveState?.state === "moved") return json({ ok: true, moved: true });
      this.moveState = { state: "frozen", to };
      await writeMove(requireDataBucket(this.roomEnv), this.workspaceId, this.moveState);
      for (const socket of this.ctx.getWebSockets()) this.closeSocket(socket, 1012, "workspace moving");
      const sql = durableObjectRecoverySqlExecutor(this.ctx.storage);
      for (;;) {
        const result = await flushPending(requireDataBucket(this.roomEnv), sql, this.workspaceId, Date.now(), {}, this.config);
        if (result.error) return apiError(503, "move_flush_failed", result.error);
        if (!result.flushed) break;
      }
      const snapshot = await snapshotWorkspace(requireDataBucket(this.roomEnv), sql, this.workspaceId, Date.now(), {}, this.config);
      return snapshot.snapshotted ? json({ ok: true }) : apiError(503, "move_snapshot_failed", snapshot.error ?? "Snapshot failed.");
    }
    if (path === "/move/finish") {
      const state = this.moveState;
      if (!state) return apiError(409, "move_not_started", "Freeze the source first.");
      this.moveState = { ...state, state: "moved" };
      await writeMove(requireDataBucket(this.roomEnv), this.workspaceId, this.moveState);
      const history = await listAllR2(requireDataBucket(this.roomEnv), `${workspacePrefix(this.workspaceId)}/`);
      await deleteR2Keys(requireDataBucket(this.roomEnv), history.map(object => object.key));
      await deleteR2Keys(requireDataBucket(this.roomEnv), (await listAllR2(requireDataBucket(this.roomEnv), personalKeyPrefix(this.workspaceId))).map(object => object.key));
      if (this.roomEnv.FILES) await deleteR2Keys(this.roomEnv.FILES, (await listAllR2(this.roomEnv.FILES, filesPrefix(this.workspaceId))).map(object => object.key));
      await this.ctx.storage.deleteAlarm();
      await this.ctx.storage.deleteAll();
      return json({ ok: true });
    }
    return apiError(404, "not_found", "Unknown move operation.");
  }

  private readPersonal<T>(fn: (sql: ReturnType<typeof durableObjectSqlExecutor>) => T): Promise<T> {
    const raw = durableObjectSqlExecutor(this.ctx.storage);
    const run = () => fn(this.personal?.sql(raw) ?? raw);
    return this.personal ? this.personal.read(run) : Promise.resolve(run());
  }

  /**
   * Charges one transaction against this deployment's write budgets, or
   * throws `rate_limited` and charges nothing. `null` when no budget is
   * configured, which is the whole cost of the feature then.
   */
  private chargeWriteBudget(sql: SqlExecutor, envelope: unknown): WriteBudget | null {
    const limits = this.writeLimits;
    if (limits === undefined) return null;
    // Validation before counting: a write the engine would refuse never
    // spends budget, and an invalid envelope still answers as it always did.
    const tx = validateEnvelope(envelope);
    if (
      tx.clientTxId !== undefined &&
      sql.one(`SELECT 1 AS found FROM "_tx_receipts" WHERE id = ?`, tx.clientTxId) !== undefined
    ) {
      // A retry of a write already applied is not another write.
      return null;
    }
    return reserveWriteBudget(sql, limits, countWrites(limits, tx.ops.map((op) => op.namespace)), this.clock());
  }

  private async transact(request: Request): Promise<Response> {
    let envelope: unknown;
    try {
      envelope = await request.json();
    } catch {
      return json(
        {
          ok: false,
          error: {
            code: "invalid_envelope",
            message: "Request body must be valid JSON.",
          },
        },
        400
      );
    }
    // Unique values another shard keeps are written only by a transaction
    // the Worker builds across shards, which reaches this shard by RPC.
    if (isEngineOnlyEnvelope(envelope)) {
      return json({ ok: false, error: { code: "invalid_op", message: "A unique op, an index list or a hold's expiry is the engine's own; a client cannot send one." } }, 400);
    }

    try {
      const workspaceId = this.workspaceId;
      const claim = readTrustedRoleClaim(request, workspaceId);
      const sql = durableObjectSqlExecutor(this.ctx.storage);
      let result: TxResult;
      const refills = this.stockRefills(sql, envelope);
      const holdsEnd = stampHolds(envelope);
      for (let attempt = 0; ; attempt += 1) {
        // A transaction across shards is between its check and its commit
        // here: this write waits for it, so that part applies as it was checked.
        if (!(await this.enterWrite())) return txBusy();
        // The wait may have outlasted a split of this shard: this write was
        // routed by the directory before it, and its rows may live elsewhere now.
        const routed = parseShardsHeader(request.headers.get(SHARDS_HEADER));
        if (routed && routed.epoch < (this.shardDirectory?.epoch ?? 0)) {
          this.leaveWrite();
          return movedResponse(this.shardDirectory!.epoch);
        }
        let budget: WriteBudget | null = null;
        // Timed around the write itself, not the request: the webhook drain and
        // the invalidation below are deliberately after the commit, and folding
        // them in would report a latency the writer never waited for.
        const startedAt = Date.now();
        let short: StockError | null = null;
        try {
          // Charged before any row moves, and given back if the write does not
          // commit, so only writes that actually landed spend budget.
          budget = this.chargeWriteBudget(sql, envelope);
          result = this.personal
            ? await this.ctx.storage.transaction(() => runPersonalTransaction(sql, this.personal!, workspaceId, claim, envelope, this.writeConfig))
            : runTransaction(sql, workspaceId, claim, envelope, this.writeConfig);
        } catch (error) {
          if (budget !== null) releaseWriteBudget(sql, budget);
          if (!(error instanceof StockError) || attempt >= STOCK_BORROW_ATTEMPTS) throw error;
          short = error;
        } finally {
          this.leaveWrite();
          this.metrics.observe("transaction", Date.now() - startedAt);
        }
        if (short === null) break;
        // This shard's part of the quantity was too small. The rest may be on
        // the other shards: ask them, outside the write, and run it again.
        if (!(await this.borrowStock(short.stock))) throw short;
      }
      await this.afterWrite(sql, envelope, result!);
      if (refills.length > 0 && !result!.deduped) void this.tellStockRefilled(refills);
      if (holdsEnd !== null && !result!.deduped) await this.ensureAlarmBy(holdsEnd);

      return json({ ok: true, result: result! });
    } catch (error) {
      if (error instanceof RowMovedError) return movedResponse(this.shardDirectory?.epoch ?? 0);
      if (error instanceof TxError) {
        this.metrics.count("transactions.refused");
        // A conflict is counted as well as refused: it means two writers met,
        // which is read differently from a permission or validation refusal.
        if (error.code === "conflict") this.metrics.count("transactions.conflicts");
        const response = json(
          { ok: false, error: error.toJSON() },
          statusForTxError(error.code)
        );
        // The same time the body carries, in the header a retrying client
        // already reads.
        const retryAfterMs = error.detail?.retryAfterMs;
        if (retryAfterMs !== undefined) {
          response.headers.set("retry-after", String(Math.max(1, Math.ceil(retryAfterMs / 1000))));
        }
        return response;
      }
      throw error;
    }
  }

  /** Committed writes a second, over the last half minute this object was awake. */
  private writesPerSecond(now = Date.now()): number {
    const second = Math.floor(now / 1000);
    let total = 0;
    for (const [at, count] of this.writeSeconds) {
      if (at <= second - AUTO_SPLIT_WINDOW_S) this.writeSeconds.delete(at);
      else total += count;
    }
    return total / AUTO_SPLIT_WINDOW_S;
  }

  /**
   * Splits this shard when it has grown past the deployment's size or write
   * rate (`defineTapeDB({ shards: { auto } })`), at the point that halves
   * its rows. Called from the alarm, which every write schedules.
   */
  private async maybeAutoSplit(): Promise<void> {
    const auto = this.config.shards.auto;
    if (auto === null || this.splitRecord !== null || this.splitting || this.erased || this.recovering || this.moveState !== null) return;
    const now = Date.now();
    if (now - this.lastAutoSplitAt < this.autoSplitCooldownMs) return;
    const bytes = this.ctx.storage.sql.databaseSize;
    const rate = this.writesPerSecond(now);
    const reason = bytes >= auto.atBytes ? "size" : rate >= auto.atWritesPerSecond ? "writes" : null;
    if (reason === null) return;
    this.lastAutoSplitAt = now;
    const name = this.storageId;
    const directory = (await readStoredDirectoryWithRetries(requireDataBucket(this.roomEnv), this.workspaceId))?.directory ?? singleShardDirectory(this.workspaceId);
    const mine = directory.ranges.map((range, index) => ({ ...range, to: directory.ranges[index + 1]?.from ?? HASH_SPACE })).filter((range) => range.shard === name);
    if (shardsOf(directory).length >= auto.max || mine.length !== 1) return;
    const sql = durableObjectSqlExecutor(this.ctx.storage);
    if (this.splitUnsupported(sql) !== null) return;
    const at = balancedSplitPoint(sql, this.config.shards.placements, mine[0]!.from, mine[0]!.to);
    if (at === null) {
      // One key holds the rows: more shards would not spread them.
      console.log("workspace_shard_split_skipped", { workspaceId: this.workspaceId, shard: name, reason, why: "rows share one partition key" });
      return;
    }
    console.log("workspace_shard_split", { workspaceId: this.workspaceId, shard: name, reason, bytes, writesPerSecond: Math.round(rate), at });
    const result = await this.splitShard({ placements: this.config.shards.placements, at });
    if (!result.ok) console.error("workspace_auto_split_failed", { workspaceId: this.workspaceId, shard: name, code: result.code, error: result.message });
    else this.writeSeconds.clear();
  }

  /** What follows a committed transaction: metrics, the log's shipping, webhooks, the index and live queries. */
  private async afterWrite(sql: SqlExecutor, envelope: unknown, result: TxResult): Promise<void> {
    if (!result.deduped) await this.dropStockOfDeleted(envelope);
    if (!result.deduped && this.config.shards.auto !== null) {
      const second = Math.floor(Date.now() / 1000);
      this.writeSeconds.set(second, (this.writeSeconds.get(second) ?? 0) + 1);
    }
    const workspaceId = this.workspaceId;
    if (result.deduped) this.metrics.count("transactions.deduped");
    else {
      this.metrics.count("transactions.committed");
      this.metrics.count("transactions.rows", result.applied);
    }
    try {
      await this.scheduleNextDurabilityAlarm(Date.now());
    } catch (error) {
      // The transaction is already durable; do not turn a scheduling failure
      // into a failed acknowledgement. The next write or boot retries it.
      console.error("workspace_durability_schedule_failed", {
        workspaceId,
        error: String(error),
      });
    }

    this.wakeSequenceWaiters();
    // Capture rows are already committed with the write; turning them into
    // outbox events must never change the answer this request gives.
    if (webhooksConfigured(this.config.webhooks)) {
      try {
        if (drainWebhookChanges(sql, workspaceId, this.config.webhooks) > 0) await this.scheduleWebhookDelivery();
      } catch (error) {
        console.error("workspace_webhook_emit_failed", { workspaceId, error: errorMessage(error) });
      }
    }
    // The index intent is committed with the write too. Turning it into a
    // digest is best-effort and never re-runs the write: whatever it leaves
    // behind is materialised by the next drain, from the same rows.
    await this.emitVectorIntents(sql);
    // Replays and no-op deletes changed no rows; do not re-run queries.
    const touched = touchedNamespacesFromEnvelope(envelope);
    if (result.applied > 0 && touched.size > 0) {
      this.scheduleInvalidation(touched);
    }
  }

  // ---- Transactions across shards (src/shards/two-phase.ts) ------------------

  private txTables(sql: SqlExecutor): void {
    createTxTables(sql);
  }

  /**
   * Puts a step of a transaction across shards on the tape, inside the
   * caller's SQLite transaction, so a shard rebuilt from R2 knows what it
   * was holding and what it decided. Not with personal fields: the held
   * part carries their values as the client sent them, and the tape never
   * holds those in the clear. Such a workspace keeps the step in SQLite only.
   */
  private logTxStep(sql: SqlExecutor, op: Record<string, unknown>): void {
    if (this.personal) return;
    const seq = appendLogEntry(sql, { clientTxId: null, ops: "[]", opsHash: opsHash([]), at: Date.now() }, this.config);
    const log = new LogWriter(sql, seq, this.config.logPartBytes);
    log.push(op);
    log.close();
  }

  /** The part this shard holds, read from SQLite: at boot, and after a restore from R2. */
  private async loadPrepared(): Promise<void> {
    const sql = durableObjectSqlExecutor(this.ctx.storage);
    if (!sql.one(`SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?`, TX_PREPARED_TABLE)) return;
    const stored = sql.one<{ data: string }>(`SELECT data FROM "${TX_PREPARED_TABLE}" WHERE id = 1`);
    if (!stored) return;
    // Still waiting for its outcome: the alarm asks the deciding shard.
    this.preparedTx = JSON.parse(stored.data) as PreparedTx;
    await this.ctx.storage.setAlarm(Date.now());
  }

  private releasePrepared(): void {
    this.preparedTx = null;
    const waiters = this.preparedWaiters;
    this.preparedWaiters = [];
    for (const wake of waiters) wake();
  }

  /**
   * Waits until no transaction is prepared here. With `take`, also waits
   * for writes that are running, and then holds the shard for that
   * transaction; the check and the taking are one step, so two callers
   * woken together cannot both get through. A prepared transaction past its
   * timeout is resolved by asking its deciding shard. False when the wait
   * ran out: the caller answers "retry".
   */
  private async waitForPrepared(take?: PreparedTx, maxMs: number = TX_LOCK_WAIT_MS): Promise<boolean> {
    const started = Date.now();
    for (;;) {
      // A split's last step began while this write waited: it is retried.
      if (this.splitFenced()) return false;
      const held = this.preparedTx;
      if (held === null && (take === undefined || this.activeWrites === 0)) {
        if (take !== undefined) this.preparedTx = take;
        return true;
      }
      const overdueIn = held === null ? 250 : held.at + this.prepareTimeoutMs - Date.now();
      if (held !== null && overdueIn <= 0) {
        await this.resolvePrepared().catch((error) => console.error("workspace_tx_resolve_failed", { workspaceId: this.workspaceId, error: errorMessage(error) }));
        if (this.preparedTx === null) continue;
      }
      if (Date.now() - started >= maxMs) return false;
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, Math.max(5, Math.min(250, overdueIn)));
        this.preparedWaiters.push(() => { clearTimeout(timer); resolve(); });
      });
    }
  }

  /**
   * An ordinary write's way in: waits for a prepared transaction, then is
   * counted as running until `leaveWrite`, so a transaction that wants to
   * prepare waits for it in turn. False when the wait ran out.
   */
  private async enterWrite(maxMs: number = TX_LOCK_WAIT_MS): Promise<boolean> {
    const started = Date.now();
    for (;;) {
      if (!(await this.waitForPrepared(undefined, Math.max(0, maxMs - (Date.now() - started))))) return false;
      // The await above gave others a turn; look again before going in.
      if (this.preparedTx === null) {
        this.activeWrites += 1;
        return true;
      }
    }
  }

  /** A split is past the point where this shard takes writes (src/shards/split.ts). */
  private splitFenced(): boolean {
    return this.splitRecord !== null && this.splitRecord.state !== "copying" && this.splitRecord.state !== "dropping";
  }

  /** Waits for writes in progress, and a prepared transaction, to finish. False when they did not in time. */
  private async quiesceWrites(maxMs: number): Promise<boolean> {
    const started = Date.now();
    while (this.activeWrites > 0 || this.preparedTx !== null) {
      if (this.preparedTx !== null && Date.now() - this.preparedTx.at >= this.prepareTimeoutMs) {
        await this.resolvePrepared().catch((error) => console.error("workspace_tx_resolve_failed", { workspaceId: this.workspaceId, error: errorMessage(error) }));
        continue;
      }
      if (Date.now() - started >= maxMs) return false;
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, 25);
        this.preparedWaiters.push(() => { clearTimeout(timer); resolve(); });
      });
    }
    return true;
  }

  private leaveWrite(): void {
    this.activeWrites -= 1;
    if (this.activeWrites === 0 && this.preparedTx === null) {
      const waiters = this.preparedWaiters;
      this.preparedWaiters = [];
      for (const wake of waiters) wake();
    }
  }

  /** Why this shard cannot take part in a transaction right now, or null. */
  private async txUnavailable(epoch: number): Promise<TxVote | null> {
    const refuse = (status: number, code: string, message: string): TxVote => ({ ok: false, status, error: { code, message } });
    if (!(await this.bootAgain()) || this.recovering) return refuse(503, "workspace_recovering", "The shard is reading its state from storage. Retry shortly.");
    if (this.erased) return refuse(410, "workspace_erased", "This workspace was erased.");
    if (this.moveState?.state === "frozen" || this.moveState?.state === "moved") return refuse(409, "workspace_moving", "Writes resume after this workspace finishes moving.");
    // The same fence a forwarded request meets: a part routed by an older directory belongs elsewhere.
    const name = this.ctx.id.name ?? "";
    if (epoch > (this.shardDirectory?.epoch ?? 0)) await this.reloadShardDirectory();
    const current = this.shardDirectory?.epoch ?? 0;
    if (epoch < current) return { ok: false, moved: current };
    if ((parseShardName(name)?.shard ?? 0) > 0 && !(this.shardDirectory && shardsOf(this.shardDirectory).includes(name))) return { ok: false, moved: current };
    if (this.splitFenced()) return refuse(503, "shard_splitting", "This shard is handing rows to a new shard; writes resume in a moment. Retry shortly.");
    if (this.receivingSplit()) return refuse(503, "shard_splitting", "This shard is taking the last rows of a split. Retry shortly.");
    return null;
  }

  private txRefusal(error: unknown): TxVote {
    if (error instanceof RowMovedError) return { ok: false, moved: this.shardDirectory?.epoch ?? 0 };
    if (error instanceof TxError) {
      this.metrics.count("transactions.refused");
      return { ok: false, status: statusForTxError(error.code), error: error.toJSON() as { code: string; message: string } };
    }
    throw error;
  }

  /** Runs an envelope for real; `also` runs in the same SQLite transaction, after it. */
  private async applyEnvelope(claim: RoleClaim, envelope: unknown, also?: (sql: SqlExecutor, result: TxResult) => void): Promise<TxResult> {
    const sql = durableObjectSqlExecutor(this.ctx.storage);
    try {
      if (this.personal) {
        return await this.ctx.storage.transaction(async () => {
          const result = await runPersonalTransaction(sql, this.personal!, this.workspaceId, claim, envelope, this.writeConfig);
          also?.(sql, result);
          return result;
        });
      }
      return sql.transactionSync(() => {
        const result = runTransaction(sql, this.workspaceId, claim, envelope, this.writeConfig);
        also?.(sql, result);
        return result;
      });
    } finally {
      this.personal?.clearPlaintext();
    }
  }

  /** Runs an envelope and rolls it back: every rule, constraint and check it would meet, and no change. */
  private async checkEnvelope(claim: RoleClaim, envelope: unknown): Promise<void> {
    const undo = new Error("rolled back");
    try {
      await this.applyEnvelope(claim, envelope, () => { throw undo; });
    } catch (error) {
      if (error !== undo) throw error;
    }
  }

  /**
   * Trusted RPC only: checks this shard's part of a transaction, stores it,
   * and holds other writes until the outcome arrives.
   */
  async txPrepare(part: TxPart): Promise<TxVote> {
    const unavailable = await this.txUnavailable(part.epoch);
    if (unavailable) return unavailable;
    if (this.preparedTx?.txId === part.txId) {
      const earlier = this.preparedTx;
      if (earlier.attempt === part.attempt) return { ok: true };
      // An earlier attempt of this transaction is held here. Its decider may
      // have committed it with the answer lost on the way, so it is asked
      // before this part is given to the new attempt: a part taken over and
      // then aborted with the new attempt would lose a committed write.
      const outcome = await (earlier.decider === this.storageId ? this.txOutcome(earlier.txId, earlier.attempt) : this.shardStub(earlier.decider).txOutcome(earlier.txId, earlier.attempt)).catch(() => "pending" as const);
      if (outcome === "committed") {
        // Applied now. Nothing is held for the new attempt: its decider finds
        // the transaction committed, and a commit sent here finds it done.
        const committed = await this.txCommit(earlier.txId);
        if (!committed.ok) return committed;
        return { ok: true };
      }
      if (outcome !== "aborted") return { ok: false, status: 503, error: { code: "transaction_pending", message: "An earlier attempt of this transaction is still being decided. Retry shortly." } };
      await this.txAbort(earlier.txId, earlier.attempt);
    }
    const sql = durableObjectSqlExecutor(this.ctx.storage);
    let held: PreparedTx;
    for (let attempt = 0; ; attempt += 1) {
    // Held from the moment the wait ends, so nothing slips in while the part is being checked.
    stampHolds(part.envelope);
    held = { txId: part.txId, attempt: part.attempt, decider: part.decider, envelope: part.envelope, claim: part.claim, at: Date.now(), budget: null };
    // A shard already prepared for this transaction gives up after the
    // prepare timeout, so this one does not wait in line for longer than that.
    if (!(await this.waitForPrepared(held, this.prepareTimeoutMs * 0.6))) return { ok: false, status: 503, error: { code: "transaction_pending", message: "Another transaction is committing on this shard. Retry shortly." } };
    // The wait may have outlasted a split of this shard: a part routed by the
    // directory before it may now hold rows that live elsewhere.
    if ((this.shardDirectory?.epoch ?? 0) > part.epoch) {
      this.releasePrepared();
      return { ok: false, moved: this.shardDirectory!.epoch };
    }
    held.at = Date.now();
    try {
      held.budget = this.chargeWriteBudget(sql, part.envelope);
      await this.checkEnvelope(part.claim, part.envelope);
    } catch (error) {
      if (held.budget !== null) releaseWriteBudget(sql, held.budget);
      this.releasePrepared();
      // Too little of a t.stock() quantity here: borrow, then check again.
      if (error instanceof StockError && attempt < STOCK_BORROW_ATTEMPTS && (await this.borrowStock(error.stock))) continue;
      return this.txRefusal(error);
    }
    break;
    }
    this.storePrepared();
    await this.scheduleNextDurabilityAlarm(Date.now()).catch(() => undefined);
    await this.ensureAlarmBy(held.at + this.prepareTimeoutMs);
    return { ok: true };
  }

  /**
   * This shard's part of a `t.stock()` quantity. The row's own part is only
   * told to a caller who may read the row; `found` says the row is here and
   * readable, which is what lets the Worker answer for the pools of the
   * other shards as well.
   */
  private async stockRead(request: Request): Promise<Response> {
    let body: { model?: unknown; id?: unknown; field?: unknown };
    try { body = (await request.json()) as typeof body; } catch { return apiError(400, "invalid_envelope", "Request body must be valid JSON."); }
    try {
      const claim = readTrustedRoleClaim(request, this.workspaceId);
      const namespace = typeof body.model === "string" ? findNamespace(body.model) : undefined;
      if (namespace === undefined || typeof body.id !== "string" || typeof body.field !== "string" || !namespace.attributes[body.field]?.stock) {
        return apiError(400, "invalid_value", "Send { model, id, field }, where field is a t.stock() field of the model.");
      }
      const raw = durableObjectSqlExecutor(this.ctx.storage);
      const run = () => executeQueryWithPageInfo(this.personal?.sql(raw) ?? raw, claim, { query: { [namespace.apiName]: { $: { where: { id: body.id } } } } });
      const { data } = this.personal ? await this.personal.read(run) : run();
      const found = ((data as Record<string, unknown[]>)[namespace.apiName] ?? []).length > 0;
      const here = stockHere(raw, namespace, body.id, body.field);
      // A row that is here and may not be read by this caller: say nothing of it.
      if (here.row !== null && !found) return json({ ok: true, stock: { found: false, left: 0, moving: 0, held: 0 } });
      const pools = findNamespace("$stock")!;
      const moving = raw.one<{ amount: number | null }>(`SELECT SUM(amount) AS amount FROM "${pools.table}" WHERE model = ? AND "row" = ? AND field = ? AND transfer IS NOT NULL AND "id" NOT IN (SELECT "id" FROM "${SPLIT_HIDDEN_TABLE}" WHERE "table_name" = ?)`, namespace.apiName, body.id, body.field, pools.table)?.amount ?? 0;
      const held = raw.one<{ amount: number | null }>(`SELECT SUM(amount) AS amount FROM "${pools.table}" WHERE model = ? AND "row" = ? AND field = ? AND hold IS NOT NULL AND "id" NOT IN (SELECT "id" FROM "${SPLIT_HIDDEN_TABLE}" WHERE "table_name" = ?)`, namespace.apiName, body.id, body.field, pools.table)?.amount ?? 0;
      return json({ ok: true, stock: { found, left: (here.row ?? 0) + (here.pool ?? 0), moving, held } });
    } catch (error) {
      if (error instanceof TxError) return json({ ok: false, error: error.toJSON() }, statusForQueryError(error.code));
      throw error;
    }
  }

  /**
   * The quantities this write would add to while this shard holds none of
   * them. The other shards may be remembering that there was nothing to
   * borrow; they are told once the write has landed.
   */
  private stockRefills(sql: SqlExecutor, envelope: unknown): string[] {
    const directory = this.shardDirectory;
    if (directory === null || directory.ranges.length < 2) return [];
    const ops = (envelope as { ops?: unknown } | null)?.ops;
    if (!Array.isArray(ops)) return [];
    const keys: string[] = [];
    for (const raw of ops as Array<{ op?: unknown; namespace?: unknown; id?: unknown; field?: unknown; by?: unknown; hold?: { action?: unknown } } | null>) {
      // Units come back by an increment, or by a hold that is released.
      const returns = typeof raw?.by === "number" && (raw.by > 0 || raw.hold?.action === "release" || raw.hold?.action === "expire");
      if (raw?.op !== "adjust" || typeof raw.namespace !== "string" || typeof raw.id !== "string" || typeof raw.field !== "string" || !returns) continue;
      const namespace = findNamespace(raw.namespace);
      if (namespace === undefined || !namespace.attributes[raw.field]?.stock) continue;
      const here = stockHere(sql, namespace, raw.id, raw.field);
      if ((here.row ?? 0) + (here.pool ?? 0) === 0) keys.push(stockPoolId(raw.namespace, raw.id, raw.field));
    }
    return keys;
  }

  /**
   * Tells the other shards that quantities they may have found sold out are
   * here again. Never waited for: the notices of 50 ms are gathered and sent
   * as one call per shard, so a sell-out where holds keep ending does not put
   * a round of calls to every shard on each release.
   */
  private tellStockRefilled(keys: string[]): Promise<void> {
    for (const key of keys) {
      this.stockEmptyUntil.delete(key);
      this.refillsToTell.add(key);
    }
    if (this.refillNotice === null) {
      this.refillNotice = new Promise<void>((resolve) => setTimeout(resolve, REFILL_NOTICE_MS)).then(() => this.sendRefillNotices());
    }
    return Promise.resolve();
  }

  private async sendRefillNotices(): Promise<void> {
    const keys = [...this.refillsToTell];
    this.refillsToTell.clear();
    this.refillNotice = null;
    const directory = this.shardDirectory;
    if (directory === null || keys.length === 0) return;
    await Promise.all(shardsOf(directory).filter((shard) => shard !== this.storageId).map((shard) =>
      this.shardStub(shard).stockRefilled(keys, this.storageId).catch((error) => console.error("workspace_stock_refill_notice_failed", { workspaceId: this.workspaceId, shard: this.storageId, to: shard, error: errorMessage(error) }))));
  }

  /**
   * A row with a `t.stock()` field was deleted here: its parts on the other
   * shards go too, so a quantity does not outlive its row. Only a `delete`
   * of the row itself; a row removed by `deleteMany` or a cascade leaves its
   * pools, which an export leaves out with the row.
   */
  private async dropStockOfDeleted(envelope: unknown): Promise<void> {
    const directory = this.shardDirectory;
    if (directory === null || directory.ranges.length < 2) return;
    const ops = (envelope as { ops?: unknown } | null)?.ops;
    if (!Array.isArray(ops)) return;
    const rows: Array<{ model: string; row: string }> = [];
    for (const raw of ops as Array<{ op?: unknown; namespace?: unknown; id?: unknown } | null>) {
      if (raw?.op !== "delete" || typeof raw.namespace !== "string" || typeof raw.id !== "string") continue;
      const namespace = findNamespace(raw.namespace);
      if (namespace !== undefined && Object.values(namespace.attributes).some((attribute) => attribute.stock)) rows.push({ model: raw.namespace, row: raw.id });
    }
    if (rows.length === 0) return;
    await this.stockDrop(rows);
    await Promise.all(shardsOf(directory).filter((shard) => shard !== this.storageId).map((shard) =>
      this.shardStub(shard).stockDrop(rows).catch((error) => console.error("workspace_stock_drop_failed", { workspaceId: this.workspaceId, shard: this.storageId, to: shard, error: errorMessage(error) }))));
  }

  /** Trusted RPC only: removes this shard's pools of rows that were deleted. */
  async stockDrop(rows: Array<{ model: string; row: string }>): Promise<void> {
    const pools = findNamespace("$stock");
    if (pools === undefined || !(await this.bootAgain()) || this.recovering || this.erased) return;
    const sql = durableObjectSqlExecutor(this.ctx.storage);
    const ids = rows.flatMap(({ model, row }) => sql.all<{ id: string }>(`SELECT id FROM "${pools.table}" WHERE model = ? AND "row" = ? AND transfer IS NULL`, model, row).map((pool) => pool.id));
    for (let index = 0; index < ids.length; index += 100) {
      await this.stockWrite({ txId: crypto.randomUUID(), ops: ids.slice(index, index + 100).map((id) => ({ op: "delete", namespace: "$stock", id })) });
    }
  }

  /** Trusted RPC only: another shard holds some of these quantities again; ask before refusing. */
  async stockRefilled(keys: string[], from?: string): Promise<void> {
    for (const key of keys) {
      this.stockEmptyUntil.delete(key);
      // That shard is asked alone first, so a few seats coming back do not
      // send every shard's next buyer to every other shard.
      if (from !== undefined && from !== this.storageId) this.stockGivers.set(key, from);
    }
  }

  private stockClaim(): RoleClaim {
    const now = Math.floor(Date.now() / 1000);
    return { sub: "__tapedb_stock", workspaceId: this.workspaceId, role: WORKSPACE_ROLE_LEVELS.DEVELOPER, iat: now, exp: now + 60 };
  }

  /** One of the engine's own stock writes, logged and flushed like any other. */
  private async stockWrite(envelope: { txId: string; clientTxId?: string; ops: unknown[] }): Promise<TxResult | null> {
    if (this.splitFenced() || !(await this.enterWrite())) return null;
    let result: TxResult;
    try {
      result = await this.applyEnvelope(this.stockClaim(), envelope);
    } finally {
      this.leaveWrite();
    }
    await this.afterWrite(durableObjectSqlExecutor(this.ctx.storage), envelope, result);
    return result;
  }

  /**
   * Gets more of a `t.stock()` quantity onto this shard from the others, for
   * a write that found too little here. True when the write is worth running
   * again. One sweep at a time for a quantity: the writes that arrive
   * meanwhile wait for it and share what it brings. A sweep that found
   * nothing is remembered briefly, so a sold-out quantity is not asked for
   * on every shard by every late buyer.
   */
  private async borrowStock(need: StockNeed): Promise<boolean> {
    const directory = this.shardDirectory;
    const peers = directory === null ? [] : shardsOf(directory).filter((shard) => shard !== this.storageId);
    if (peers.length === 0) return false;
    const key = stockPoolId(need.namespace, need.id, need.field);
    // An increment needs no units, only a pool here to land in. So neither
    // "gone everywhere" nor a sweep that finds none for a buyer answers it.
    const adding = need.short === 0;
    for (let running = this.stockBorrows.get(key); running; running = this.stockBorrows.get(key)) {
      const found = await running;
      if (found || !adding) return found;
    }
    if (!adding && (this.stockEmptyUntil.get(key) ?? 0) > Date.now()) return false;
    const sweep = (async () => {
      let got = 0;
      let known = false;
      let busy = false;
      // Asks one shard; what it gives is taken in below, one gift at a time.
      const ask = async (shard: string, amount: number): Promise<{ shard: string; gift: StockGift } | null> => {
        try {
          const gift = await this.shardStub(shard).stockGive({ namespace: need.namespace, id: need.id, field: need.field, need: amount, to: this.storageId });
          known ||= gift.known;
          busy ||= gift.busy === true;
          return { shard, gift };
        } catch (error) {
          console.error("workspace_stock_give_failed", { workspaceId: this.workspaceId, shard: this.storageId, from: shard, error: errorMessage(error) });
          busy = true;
          return null;
        }
      };
      // Each gift is added here, then the giver forgets it. One after another:
      // they are writes on this shard, and at once they would queue for it.
      const take = async (answers: Array<{ shard: string; gift: StockGift } | null>): Promise<void> => {
        for (const answer of answers) {
          if (answer === null || answer.gift.amount <= 0 || answer.gift.transferId === undefined) continue;
          const { shard, gift } = answer;
          const accepted = await this.stockAccept({ namespace: need.namespace, id: need.id, field: need.field, amount: gift.amount, transferId: gift.transferId! });
          // Not accepted: the giver still holds it as in flight, and delivers it from its alarm.
          if (!accepted) continue;
          got += gift.amount;
          this.stockGivers.set(key, shard);
          this.metrics.count("stock.borrowed", gift.amount);
          await this.shardStub(shard).stockSettle(gift.transferId!).catch(() => undefined);
        }
      };
      // The shard that gave last time is the likeliest to have more: it is
      // asked first. What a shard gives beyond the need stays here for later
      // sales.
      const last = this.stockGivers.get(key);
      if (last !== undefined && peers.includes(last)) await take([await ask(last, need.short)]);
      // In a different order on each shard, so they do not all ask the same one first.
      const rest = peers.filter((shard) => shard !== last);
      for (let i = rest.length - 1; i > 0; i -= 1) {
        const j = Math.floor(Math.random() * (i + 1));
        [rest[i], rest[j]] = [rest[j]!, rest[i]!];
      }
      // The rest one at a time, stopping once there is enough: asked all at
      // once, every shard gets a call on every sweep, and near a sell-out
      // those calls queue behind the buyers on shards that have nothing.
      if (need.short > 0) {
        for (const shard of rest) {
          if (got >= need.short) break;
          await take([await ask(shard, need.short - got)]);
        }
      } else if (!known) {
        for (const shard of rest) {
          await ask(shard, 0);
          if (known) break;
        }
      }
      // An increment on a shard with no pool yet: the row exists somewhere, so open one.
      if (adding && known) return (await this.stockAccept({ namespace: need.namespace, id: need.id, field: need.field, amount: 0, transferId: `open:${crypto.randomUUID()}` }));
      // Remembered as gone everywhere only when every shard could look.
      if (got === 0 && !busy) {
        this.stockEmptyUntil.set(key, Date.now() + STOCK_EMPTY_MS);
        if (this.stockEmptyUntil.size > 10_000) this.stockEmptyUntil.clear();
      }
      // Less than was asked for is still worth another try: a smaller write waiting on this sweep may fit.
      return got > 0;
    })().finally(() => this.stockBorrows.delete(key));
    this.stockBorrows.set(key, sweep);
    return sweep;
  }

  /**
   * Trusted RPC only: gives another shard part of what this one holds of a
   * `t.stock()` quantity: what it asked for, or half of what is here when
   * that is more, so a shard that sells does not come back for every unit.
   * The amount leaves this shard's part and is kept as a row in flight, in
   * one transaction; `stockSettle` removes that row once the other shard has
   * it, and the alarm delivers it if that never arrives.
   */
  async stockGive(input: { namespace: string; id: string; field: string; need: number; to: string }): Promise<StockGift> {
    if (!(await this.bootAgain()) || this.recovering || this.erased) return { amount: 0, known: false };
    // Still taking a split's copy: its units may be the source's still. Asked again soon.
    if (this.receivingSplit()) return { amount: 0, known: false, busy: true };
    const namespace = findNamespace(input.namespace);
    if (namespace === undefined || !namespace.attributes[input.field]?.stock) return { amount: 0, known: false };
    // Held for a transaction across shards: answer now rather than wait for it.
    if (this.preparedTx !== null) return { amount: 0, known: true, busy: true };
    const sql = durableObjectSqlExecutor(this.ctx.storage);
    const here = stockHere(sql, namespace, input.id, input.field);
    const known = here.row !== null || here.pool !== null;
    const available = (here.row ?? 0) + (here.pool ?? 0);
    const amount = input.need <= 0 ? 0 : Math.min(available, Math.max(input.need, Math.floor(available / 2)));
    if (amount <= 0) return { amount: 0, known };
    const transferId = crypto.randomUUID();
    try {
      const result = await this.stockWrite({
        txId: crypto.randomUUID(), clientTxId: `stock-give:${transferId}`,
        ops: [
          { op: "adjust", namespace: input.namespace, id: input.id, field: input.field, by: -amount },
          { op: "insert", namespace: "$stock", id: transferId, values: { model: input.namespace, row: input.id, field: input.field, amount, transfer: transferId, to: input.to } },
        ],
      });
      if (result === null) return { amount: 0, known, busy: true };
    } catch (error) {
      // Sold in the moment between the look and the write.
      if (error instanceof TxError) return { amount: 0, known };
      throw error;
    }
    await this.ensureAlarmBy(Date.now() + this.stockSettleMs);
    this.metrics.count("stock.given", amount);
    return { amount, transferId, known: true };
  }

  /**
   * Trusted RPC only: adds an amount another shard gave to this shard's
   * pool. Once for a transfer, however often it is delivered.
   */
  async stockAccept(input: { namespace: string; id: string; field: string; amount: number; transferId: string; late?: boolean }): Promise<boolean> {
    if (!(await this.bootAgain()) || this.recovering || this.erased) return false;
    // Not yet: the giver's alarm delivers it again once this shard is released.
    if (this.receivingSplit()) return false;
    const pools = findNamespace("$stock");
    if (pools === undefined) return false;
    const sql = durableObjectSqlExecutor(this.ctx.storage);
    const clientTxId = `stock-accept:${input.transferId}`;
    if (sql.one(`SELECT 1 AS found FROM "_tx_receipts" WHERE id = ?`, clientTxId) !== undefined) return true;
    const pool = stockPoolId(input.namespace, input.id, input.field);
    const exists = sql.one(`SELECT 1 AS found FROM "${pools.table}" WHERE id = ?`, pool) !== undefined;
    if (exists && input.amount === 0) return true;
    this.stockEmptyUntil.delete(pool);
    try {
      const result = await this.stockWrite({
        txId: crypto.randomUUID(), clientTxId,
        ops: [exists
          ? { op: "adjust", namespace: "$stock", id: pool, field: "amount", by: input.amount }
          : { op: "insert", namespace: "$stock", id: pool, values: { model: input.namespace, row: input.id, field: input.field, amount: input.amount } }],
      });
      // Delivered late, by the giver's alarm: while it was in flight the
      // other shards may have found the quantity gone everywhere.
      if (result !== null && input.late === true && input.amount > 0) void this.tellStockRefilled([pool]);
      return result !== null;
    } catch (error) {
      // Two deliveries of one transfer met: the receipt says which won.
      if (error instanceof TxError) return sql.one(`SELECT 1 AS found FROM "_tx_receipts" WHERE id = ?`, clientTxId) !== undefined;
      throw error;
    }
  }

  /** Trusted RPC only: the other shard has the transfer; forget it was in flight. */
  async stockSettle(transferId: string): Promise<void> {
    if (!(await this.bootAgain()) || this.recovering || this.erased) return;
    const pools = findNamespace("$stock");
    if (pools === undefined) return;
    const sql = durableObjectSqlExecutor(this.ctx.storage);
    if (sql.one(`SELECT 1 AS found FROM "${pools.table}" WHERE id = ? AND transfer IS NOT NULL`, transferId) === undefined) return;
    await this.stockWrite({ txId: crypto.randomUUID(), ops: [{ op: "delete", namespace: "$stock", id: transferId }] });
  }

  /**
   * Trusted RPC only: the rows that hold one value of a globally indexed
   * field, from this shard's part of the index. Null when the Worker's
   * directory is not this shard's, when the value's entries are not kept
   * here, or when there are more than `limit`: the read then asks every shard.
   */
  async globalIndexRows(input: { model: string; field: string; value: string | number; limit: number; epoch: number }): Promise<Array<{ row: string; rowKey: string }> | null> {
    if (!(await this.bootAgain()) || this.recovering || this.erased) return null;
    if (input.epoch > (this.shardDirectory?.epoch ?? 0)) await this.reloadShardDirectory().catch(() => undefined);
    const directory = this.shardDirectory;
    if (directory === null || directory.epoch !== input.epoch) return null;
    if (shardForKey(directory, indexValueKey(input.model, input.field, input.value)) !== this.storageId) return null;
    if (this.splitRecord !== null && this.splitRecord.state !== "dropping") return null;
    return indexedRows(durableObjectSqlExecutor(this.ctx.storage), input.model, input.field, input.value, input.limit);
  }

  /** Trusted RPC only: this shard's pools and transfers in flight, for an export of every shard. */
  async stockLedger(): Promise<StockLedger> {
    const pools = findNamespace("$stock");
    if (!(await this.bootAgain()) || pools === undefined || this.erased) return { pools: [], flying: [] };
    const sql = durableObjectSqlExecutor(this.ctx.storage);
    const rows = sql.all<{ id: string; model: string; row: string; field: string; amount: number; transfer: string | null; to: string | null }>(
      `SELECT id, model, "row", field, amount, transfer, "to" FROM "${pools.table}" WHERE amount > 0 AND "id" NOT IN (SELECT "id" FROM "${SPLIT_HIDDEN_TABLE}" WHERE "table_name" = ?)`, pools.table
    );
    return {
      pools: rows.filter((row) => row.transfer === null).map(({ model, row, field, amount }) => ({ model, row, field, amount: Number(amount) })),
      flying: rows.filter((row) => row.transfer !== null && row.to !== null).map(({ id, model, row, field, amount, to }) => ({ id, model, row, field, amount: Number(amount), to: to! })),
    };
  }

  /** Trusted RPC only: which of these transfers this shard has already added to its pool. */
  async stockAccepted(ids: string[]): Promise<string[]> {
    if (!(await this.bootAgain())) return [];
    const sql = durableObjectSqlExecutor(this.ctx.storage);
    return ids.filter((id) => sql.one(`SELECT 1 AS found FROM "_tx_receipts" WHERE id = ?`, `stock-accept:${id}`) !== undefined);
  }

  /**
   * Gives back the units of every hold whose time is up, as the engine's own
   * writes, and sets the alarm for the next one to end.
   */
  private async releaseExpiredHolds(): Promise<void> {
    const pools = findNamespace("$stock");
    if (pools === undefined || this.recovering || this.erased) return;
    const sql = durableObjectSqlExecutor(this.ctx.storage);
    for (let round = 0; round < 20; round += 1) {
      const due = sql.all<{ id: string; model: string; row: string; field: string }>(
        // Not a hold a split has handed to another shard: that shard ends it.
        `SELECT "id", model, "row", field FROM "${pools.table}" WHERE hold IS NOT NULL AND until <= ? AND "id" NOT IN (SELECT "id" FROM "${SPLIT_HIDDEN_TABLE}" WHERE "table_name" = ?) ORDER BY until LIMIT 100`, Date.now(), pools.table
      );
      if (due.length === 0) break;
      // The hold's id is in its row's id; the `hold` column is where it is placed (its key).
      // An expiry, not a release: it ends the hold only if its time is still
      // up when it runs, so a hold extended since this read stays.
      const at = Date.now();
      const release = (hold: (typeof due)[number]) => ({ op: "adjust", namespace: hold.model, id: hold.row, field: hold.field, by: 0, hold: { id: holdIdOf(hold.id, hold.model, hold.row, hold.field), action: "expire", at } });
      // A quantity this brings back from none: the other shards hear of it.
      const refills = this.stockRefills(sql, { ops: due.map(release) });
      try {
        if ((await this.stockWrite({ txId: crypto.randomUUID(), ops: due.map(release) })) === null) break;
      } catch (error) {
        // One hold confirmed in the meantime refuses the batch: release them one by one.
        if (!(error instanceof TxError)) throw error;
        for (const hold of due) await this.stockWrite({ txId: crypto.randomUUID(), ops: [release(hold)] }).catch(() => undefined);
      }
      this.metrics.count("stock.expired", due.length);
      if (refills.length > 0) void this.tellStockRefilled(refills);
      if (due.length < 100) break;
    }
    const next = sql.one<{ until: number | null }>(`SELECT MIN(until) AS until FROM "${pools.table}" WHERE hold IS NOT NULL AND "id" NOT IN (SELECT "id" FROM "${SPLIT_HIDDEN_TABLE}" WHERE "table_name" = ?)`, pools.table)?.until;
    if (typeof next === "number") await this.ensureAlarmBy(Math.max(next, Date.now() + 50));
  }

  /** Delivers transfers a shard asked for and never confirmed, from the alarm. */
  private async settleStock(): Promise<void> {
    const pools = findNamespace("$stock");
    if (pools === undefined || this.recovering || this.erased) return;
    const sql = durableObjectSqlExecutor(this.ctx.storage);
    const waiting = sql.all<{ id: string; model: string; row: string; field: string; amount: number; to: string; created_at: number }>(
      `SELECT id, model, "row", field, amount, "to", created_at FROM "${pools.table}" WHERE transfer IS NOT NULL AND "id" NOT IN (SELECT "id" FROM "${SPLIT_HIDDEN_TABLE}" WHERE "table_name" = ?) ORDER BY id LIMIT 200`, pools.table
    );
    let left = false;
    for (const transfer of waiting) {
      if (Date.now() - Number(transfer.created_at) < this.stockSettleMs) { left = true; continue; }
      try {
        const accepted = await this.shardStub(transfer.to).stockAccept({ namespace: transfer.model, id: transfer.row, field: transfer.field, amount: Number(transfer.amount), transferId: transfer.id, late: true });
        if (accepted) await this.stockSettle(transfer.id);
        else left = true;
      } catch (error) {
        left = true;
        console.error("workspace_stock_settle_failed", { workspaceId: this.workspaceId, shard: this.storageId, to: transfer.to, error: errorMessage(error) });
      }
    }
    if (left || waiting.length === 200) await this.ensureAlarmBy(Date.now() + this.stockSettleMs);
  }

  private storePrepared(): void {
    const sql = durableObjectSqlExecutor(this.ctx.storage);
    this.txTables(sql);
    sql.transactionSync(() => {
      sql.exec(`INSERT OR REPLACE INTO "_tapedb_tx_prepared" (id, data) VALUES (1, ?)`, JSON.stringify(this.preparedTx));
      this.logTxStep(sql, { op: "state:tx-prepare", prepared: this.preparedTx });
    });
  }

  private async ensureAlarmBy(at: number): Promise<void> {
    const current = await this.ctx.storage.getAlarm();
    if (current === null || current > at) await this.ctx.storage.setAlarm(at);
  }

  /**
   * Trusted RPC only: applies this shard's part and records that the
   * transaction committed, in one SQLite transaction. This commit is the
   * transaction's decision.
   */
  async txDecide(part: TxPart): Promise<TxVote> {
    const unavailable = await this.txUnavailable(part.epoch);
    if (unavailable) return unavailable;
    const sql = durableObjectSqlExecutor(this.ctx.storage);
    this.txTables(sql);
    const known = sql.all<{ attempt: string; outcome: string; result: string | null }>(`SELECT attempt, outcome, result FROM "_tapedb_tx_outcomes" WHERE tx_id = ? AND attempt IN ('', ?)`, part.txId, part.attempt);
    // This shard's own entry for the transaction is the decision too: it is
    // what a shard rebuilt from R2 still has.
    const receipt = sql.one<{ seq: number }>(`SELECT seq FROM "_tx_receipts" WHERE id = ?`, part.txId);
    const committed = known.find((row) => row.outcome === "committed") ?? (receipt ? { result: JSON.stringify({ txId: part.envelope.txId, seq: receipt.seq, applied: 0 }) } : undefined);
    if (committed) return { ok: true, result: { ...(JSON.parse(committed.result ?? "{}") as TxPartResult), applied: 0, deduped: true } };
    const aborted = { ok: false, status: 503, error: { code: "transaction_aborted", message: "A shard stopped waiting for this attempt and it was aborted; nothing was written. Send the transaction again." } } as const;
    if (known.some((row) => row.outcome === "aborted")) return aborted;
    // While this runs, a prepared shard that asks hears "pending"; every way
    // out, a refusal, a timeout or a throw included, ends that.
    this.deciding.set(part.txId, (this.deciding.get(part.txId) ?? 0) + 1);
    const refills = this.stockRefills(sql, part.envelope);
    try {
      const vote = await this.decide(sql, part, aborted);
      if (vote.ok && refills.length > 0 && !vote.result?.deduped) void this.tellStockRefilled(refills);
      return vote;
    } finally {
      const left = (this.deciding.get(part.txId) ?? 1) - 1;
      if (left > 0) this.deciding.set(part.txId, left);
      else this.deciding.delete(part.txId);
    }
  }

  private async decide(sql: ReturnType<typeof durableObjectSqlExecutor>, part: TxPart, aborted: TxVote): Promise<TxVote> {
    stampHolds(part.envelope);
    let result: TxResult;
    for (let round = 0; ; round += 1) {
    let budget: WriteBudget | null = null;
    let entered = false;
    let short: StockError | null = null;
    try {
      if (!(await this.enterWrite(this.prepareTimeoutMs * 0.6))) return { ok: false, status: 503, error: { code: "transaction_pending", message: "Another transaction is committing on this shard. Retry shortly." } };
      entered = true;
      // As in txPrepare: a split while this waited moves the part elsewhere.
      if ((this.shardDirectory?.epoch ?? 0) > part.epoch) return { ok: false, moved: this.shardDirectory!.epoch };
      // A prepared shard may have asked for the outcome while this one waited.
      if (sql.one(`SELECT 1 AS found FROM "_tapedb_tx_outcomes" WHERE tx_id = ? AND attempt = ?`, part.txId, part.attempt)) return aborted;
      budget = this.chargeWriteBudget(sql, part.envelope);
      result = await this.applyEnvelope(part.claim, part.envelope, (tx, applied) => {
        tx.exec(`INSERT OR REPLACE INTO "_tapedb_tx_outcomes" (tx_id, attempt, outcome, result, at) VALUES (?, '', 'committed', ?, ?)`,
          part.txId, JSON.stringify({ txId: applied.txId, seq: applied.seq, applied: applied.applied }), Date.now());
      });
    } catch (error) {
      if (budget !== null) releaseWriteBudget(sql, budget);
      if (!(error instanceof StockError) || round >= STOCK_BORROW_ATTEMPTS) {
        if (entered) { this.leaveWrite(); entered = false; }
        return this.txRefusal(error);
      }
      short = error;
    } finally {
      if (entered) this.leaveWrite();
    }
    if (short === null) break;
    // Short of a t.stock() quantity: borrow, outside the write, and decide again.
    if (!(await this.borrowStock(short.stock))) return this.txRefusal(short);
    }
    const holdsEnd = stampHolds(part.envelope);
    if (holdsEnd !== null) await this.ensureAlarmBy(holdsEnd);
    await this.afterWrite(sql, part.envelope, result!);
    return { ok: true, result: { txId: result!.txId, seq: result!.seq, applied: result!.applied, ...(result!.deduped ? { deduped: true } : {}) } };
  }

  /** Trusted RPC only: the transaction committed; applies the part this shard stored. */
  async txCommit(txId: string): Promise<TxVote> {
    const held = this.preparedTx;
    // Nothing held: it was applied already, or never prepared here.
    if (held === null || held.txId !== txId) return { ok: true };
    const sql = durableObjectSqlExecutor(this.ctx.storage);
    const refills = this.stockRefills(sql, held.envelope);
    let result: TxResult;
    try {
      result = await this.applyEnvelope(held.claim, held.envelope, (tx) => tx.exec(`DELETE FROM "_tapedb_tx_prepared"`));
    } catch (error) {
      // The part was checked and nothing was written here since, so this is
      // a fault, not a refusal. The shard is not left locked for it.
      console.error("workspace_tx_commit_failed", { workspaceId: this.workspaceId, txId, error: errorMessage(error) });
      sql.exec(`DELETE FROM "_tapedb_tx_prepared"`);
      if (this.preparedTx?.txId === txId) this.releasePrepared();
      return { ok: false, status: 500, error: { code: "commit_failed", message: `A shard could not apply its part of a committed transaction: ${errorMessage(error)}` } };
    }
    if (this.preparedTx?.txId === txId) this.releasePrepared();
    { const holdsEnd = stampHolds(held.envelope); if (holdsEnd !== null) await this.ensureAlarmBy(holdsEnd); }
    await this.afterWrite(sql, held.envelope, result);
    if (refills.length > 0 && !result.deduped) void this.tellStockRefilled(refills);
    return { ok: true, result: { txId: result.txId, seq: result.seq, applied: result.applied, ...(result.deduped ? { deduped: true } : {}) } };
  }

  /** Trusted RPC only: the attempt was aborted; forgets the part this shard stored for it. */
  async txAbort(txId: string, attempt: string): Promise<void> {
    const held = this.preparedTx;
    if (held === null || held.txId !== txId || held.attempt !== attempt) return;
    const sql = durableObjectSqlExecutor(this.ctx.storage);
    this.txTables(sql);
    sql.transactionSync(() => {
      sql.exec(`DELETE FROM "_tapedb_tx_prepared"`);
      this.logTxStep(sql, { op: "state:tx-abort", txId });
    });
    if (held.budget !== null) releaseWriteBudget(sql, held.budget);
    this.releasePrepared();
    await this.scheduleNextDurabilityAlarm(Date.now()).catch(() => undefined);
  }

  /**
   * Trusted RPC only, asked of the deciding shard by a prepared one that
   * heard nothing. Without an outcome, the attempt is recorded as aborted
   * before this answers, so a decision arriving later is refused.
   */
  async txOutcome(txId: string, attempt: string): Promise<TxOutcome> {
    if (!(await this.bootAgain())) return "pending";
    const sql = durableObjectSqlExecutor(this.ctx.storage);
    this.txTables(sql);
    const known = sql.all<{ outcome: string }>(`SELECT outcome FROM "_tapedb_tx_outcomes" WHERE tx_id = ? AND attempt IN ('', ?)`, txId, attempt);
    if (known.some((row) => row.outcome === "committed") || sql.one(`SELECT 1 AS found FROM "_tx_receipts" WHERE id = ?`, txId)) return "committed";
    if (known.length > 0) return "aborted";
    if (this.deciding.has(txId)) return "pending";
    sql.transactionSync(() => {
      sql.exec(`INSERT OR IGNORE INTO "_tapedb_tx_outcomes" (tx_id, attempt, outcome, result, at) VALUES (?, ?, 'aborted', NULL, ?)`, txId, attempt, Date.now());
      this.logTxStep(sql, { op: "state:tx-aborted", txId, attempt });
    });
    await this.scheduleNextDurabilityAlarm(Date.now()).catch(() => undefined);
    return "aborted";
  }

  /** Asks the deciding shard what became of the transaction prepared here, and acts on it. */
  private async resolvePrepared(): Promise<void> {
    const held = this.preparedTx;
    if (held === null) return;
    const outcome = await this.shardStub(held.decider).txOutcome(held.txId, held.attempt);
    if (outcome === "committed") await this.txCommit(held.txId);
    else if (outcome === "aborted") await this.txAbort(held.txId, held.attempt);
  }

  /**
   * Runs a query document against this workspace. The claim is read from the
   * Worker-forwarded header; `executeQuery` requires `view` on every requested
   * and traversed namespace before touching SQL.
   */
  /** Each named query's plan, read once per room (sql-query.ts). */
  private readonly queryPlans = new Map<string, QueryAnalysis>();
  /** Read statements by cost, for `GET /queries` (query-profile.ts). */
  private readonly profiler = new QueryProfiler();

  /** An executor whose reads are recorded under `source`. */
  private profiledSql(source: QuerySource): SqlExecutor {
    return profiledSqlExecutor(this.ctx.storage, (text, params, ms, returned, read) =>
      this.profiler.record(source, text, params, ms, returned, read));
  }

  private queryStorage(): SqlQueryStorage {
    const storage = this.ctx.storage;
    const profiler = this.profiler;
    return {
      query(text, params) {
        const started = Date.now();
        const cursor = storage.sql.exec(text, ...params);
        const rows = [...cursor.raw()] as SqlValue[][];
        // The engine's own EXPLAIN when it first prepares a query is not a read.
        if (!/^\s*EXPLAIN\b/i.test(text)) {
          const read = (cursor as { rowsRead?: unknown }).rowsRead;
          profiler.record("sql", text, params.length, Date.now() - started, rows.length, typeof read === "number" ? read : null);
        }
        return { columns: cursor.columnNames, rows };
      },
      transactionSync: (fn) => storage.transactionSync(fn),
    };
  }

  private async namedQuery(request: Request): Promise<Response> {
    let body: { name?: unknown; params?: unknown };
    try {
      body = (await request.json()) as typeof body;
    } catch {
      return apiError(400, "invalid_envelope", "Request body must be valid JSON.");
    }
    try {
      const claim = readTrustedRoleClaim(request, this.workspaceId);
      const name = typeof body?.name === "string" ? body.name : "";
      const query = Object.hasOwn(this.config.queries, name) ? this.config.queries[name] : undefined;
      if (!query) return apiError(404, "unknown_query", `There is no query "${name}" in the schema.`);
      const storage = this.queryStorage();
      let analysis = this.queryPlans.get(name);
      if (!analysis) {
        analysis = analyzeQuery(storage, query);
        this.queryPlans.set(name, analysis);
      }
      const startedAt = Date.now();
      try {
        const rows = runQuery(storage, analysis, query, claim, body.params);
        this.metrics.count("sql.served");
        return json({ ok: true, data: { rows } });
      } finally {
        this.metrics.observe("sql", Date.now() - startedAt);
      }
    } catch (error) {
      this.metrics.count("sql.refused");
      if (error instanceof SqlQueryError) return apiError(error.status, error.code, error.message);
      if (error instanceof TxError) return apiError(statusForQueryError(error.code), error.code, error.message);
      return apiError(400, "query_failed", errorMessage(error));
    }
  }

  private async query(request: Request): Promise<Response> {
    let envelope: unknown;
    try {
      envelope = await request.json();
    } catch {
      return json(
        {
          ok: false,
          error: {
            code: "invalid_envelope",
            message: "Request body must be valid JSON.",
          },
        },
        400
      );
    }

    try {
      const workspaceId = this.workspaceId;
      const claim = readTrustedRoleClaim(request, workspaceId);
      const raw = this.profiledSql("query");
      const run = () => executeQueryWithPageInfo(this.personal?.sql(raw) ?? raw, claim, envelope);
      const startedAt = Date.now();
      try {
        const { data, pageInfo } = this.personal ? await this.personal.read(run) : run();
        this.metrics.count("queries.served");
        return json({ ok: true, data, pageInfo });
      } finally {
        // Recorded whether the query answered or was refused: a permission
        // check that scans before it refuses costs the same time either way.
        this.metrics.observe("query", Date.now() - startedAt);
      }
    } catch (error) {
      if (error instanceof TxError) {
        this.metrics.count("queries.refused");
        return json(
          { ok: false, error: error.toJSON() },
          statusForQueryError(error.code)
        );
      }
      throw error;
    }
  }

  /**
   * Nearest-neighbour search over the indexed vector field.
   *
   * The claim is read from the Worker-forwarded header exactly as a read's is,
   * and the answer is built the same way: what comes back is what the caller may
   * see, shipped as `data` keyed by the model. Scores travel beside the rows in
   * `search`, one per returned ID. The room answers with rows or with a refusal;
   * a candidate the caller may not read is not distinguishable from one that
   * does not exist.
   */
  private async vectorSearch(request: Request): Promise<Response> {
    let body: unknown;
    try {
      body = await request.json();
    } catch {
      return json(
        {
          ok: false,
          error: {
            code: "invalid_envelope",
            message: "Request body must be valid JSON.",
          },
        },
        400
      );
    }

    try {
      const claim = readTrustedRoleClaim(request, this.workspaceId);
      const config = this.config.vectorize;
      const raw = durableObjectSqlExecutor(this.ctx.storage);
      const sql = this.personal?.sql(raw) ?? raw;
      // A half-built index would rank on a state the database no longer has.
      if (config !== null && readVectorRebuild(raw) !== null) {
        return vectorSearchBusy();
      }
      // A deployment that configured an embedding binding but has no such
      // binding in Env is a deployment error, not a caller error, and a text
      // query cannot be answered at all.
      // A configured AI binding that Env does not carry is a deployment error:
      // the text query cannot be embedded, and a reranked one cannot be scored.
      for (const [option, bindingName] of [
        ["embed", config?.embed?.binding],
        ["rerank", config?.rerank?.binding],
      ] as const) {
        if (bindingName !== undefined && !isAiBinding(this.roomEnv, bindingName)) {
          return apiError(
            503,
            "vector_search_unavailable",
            `This deployment configures vectorize.${option} with the binding ${JSON.stringify(bindingName)}, but Env has no AI binding by that name.`
          );
        }
      }
      const answer = await executeVectorSearch({
        sql,
        claim,
        config,
        index: config === null ? null : this.vectorIndexFor(config),
        workspaceId: this.workspaceId,
        request: (body ?? {}) as VectorSearchRequest,
        ...(config === null || config.embed === null ? {} : { embed: this.vectorEmbedder(config) }),
        ...(config === null || config.rerank === null ? {} : { rerank: this.vectorReranker(config) }),
        // A read that touches a personal field defers its key fetches; the
        // personal runtime answers by running the read again.
        ...(this.personal === undefined ? {} : { reads: <T,>(fn: () => T) => this.personal!.read(fn) }),
      });
      return json({
        ok: true,
        data: { [answer.model]: answer.rows },
        // `mode` tells a caller what the score means: a cosine from the index,
        // or a fused rank when keyword recall joined the answer.
        search: {
          scores: answer.scores,
          truncated: answer.truncated,
          mode: answer.mode,
          reranked: answer.reranked,
        },
      });
    } catch (error) {
      if (error instanceof TxError) {
        return json({ ok: false, error: error.toJSON() }, statusForQueryError(error.code));
      }
      throw error;
    }
  }

  /**
   * The claim and configuration an operator action needs, or the refusal. An
   * ordinary member is refused before anything else, so the answer cannot tell
   * them whether vector search is even configured.
   */
  private vectorOperator(
    request: Request
  ): { claim: RoleClaim; config: ConfiguredVectorize } | Response {
    try {
      const claim = readTrustedRoleClaim(request, this.workspaceId);
      if (claim.role < WORKSPACE_ROLE_LEVELS.ADMIN) {
        return apiError(403, "insufficient_role", "Vector index operations need an admin or owner.");
      }
      const config = this.config.vectorize;
      if (config === null) {
        return apiError(
          404,
          "vector_search_disabled",
          "This deployment does not configure vector search."
        );
      }
      return { claim, config };
    } catch (error) {
      if (error instanceof TxError) return apiError(statusForQueryError(error.code), error.code, error.message);
      throw error;
    }
  }

  /**
   * Requeues work that stopped retrying, without changing what the provider is
   * expected to hold: the next drain recomputes every row from the database.
   */
  private async vectorRetry(request: Request): Promise<Response> {
    const operator = this.vectorOperator(request);
    if (operator instanceof Response) return operator;
    const sql = durableObjectSqlExecutor(this.ctx.storage);
    const requeued = retryVectorWork(sql, operator.config.model, Date.now());
    await this.scheduleDurabilityAlarm(Date.now() + 1);
    return json({ ok: true, data: { requeued, ...vectorQueueCounts(sql) } });
  }

  /**
   * Starts a rebuild, or answers with the one already running. One workspace,
   * one job: concurrent requests converge on its id (OPS-01).
   */
  private async vectorRebuild(request: Request): Promise<Response> {
    const operator = this.vectorOperator(request);
    if (operator instanceof Response) return operator;
    const sql = durableObjectSqlExecutor(this.ctx.storage);
    const now = Date.now();
    const { state, started } = startVectorRebuild(sql, operator.config, now, crypto.randomUUID());
    // One pass now, so a workspace with nothing to publish completes in the
    // request that asked rather than on a later wake.
    const after = advanceVectorRebuild(sql, operator.config, now);
    await this.scheduleDurabilityAlarm(Date.now() + 1);
    if (after !== null) console.log("workspace_vector_rebuild", { workspaceId: this.workspaceId, jobId: state.jobId, started });
    return json({
      ok: true,
      data: {
        jobId: state.jobId,
        started,
        active: after !== null,
        phase: after?.phase ?? "complete",
        enqueued: after?.enqueued ?? state.enqueued,
      },
    });
  }

  /**
   * The index state of rows the caller may read. A hidden, deleted or
   * out-of-view row is absent, exactly as it is from a read, so the answer
   * cannot be used to discover that a row exists.
   */
  private async vectorRowQuery(request: Request): Promise<Response> {
    const operator = this.vectorOperator(request);
    if (operator instanceof Response) return operator;
    let body: unknown;
    try {
      body = await request.json();
    } catch {
      return apiError(400, "invalid_vector_query", "Request body must be valid JSON.");
    }
    const input = (body ?? {}) as { model?: unknown; ids?: unknown };
    if (input.model !== operator.config.model) {
      return apiError(
        400,
        "invalid_vector_query",
        `This deployment indexes ${operator.config.model}; ${JSON.stringify(input.model)} is not searchable.`
      );
    }
    if (!Array.isArray(input.ids) || input.ids.length === 0 || input.ids.length > 100) {
      return apiError(400, "invalid_vector_query", "ids must be an array of 1 to 100 row ids.");
    }
    const ids: string[] = [];
    for (const id of input.ids) {
      if (typeof id !== "string" || id.length === 0) {
        return apiError(400, "invalid_vector_query", "Every id must be a non-empty string.");
      }
      ids.push(id);
    }

    const raw = durableObjectSqlExecutor(this.ctx.storage);
    const sql = this.personal?.sql(raw) ?? raw;
    try {
      const visible = await visibleRowIds(
        {
          sql,
          claim: operator.claim,
          ...(this.personal === undefined ? {} : { reads: <T,>(fn: () => T) => this.personal!.read(fn) }),
        },
        operator.config.model,
        ids
      );
      const states = await vectorRowStates(sql, operator.config, visible);
      return json({
        ok: true,
        data: {
          model: operator.config.model,
          rows: ids
            .filter((id) => states.has(id))
            .map((id) => ({ id, status: states.get(id)! })),
        },
      });
    } catch (error) {
      if (error instanceof TxError) {
        return apiError(statusForQueryError(error.code), error.code, error.message);
      }
      throw error;
    }
  }

  // ---- WebSocket live queries ---------------------------------------------

  private handleWebSocket(request: Request): Response {
    const fromRelay = request.headers.get(RELAY_HEADER) !== null;
    const relayAt = this.config.live.relayAt;
    // Past the set number of sockets, a new one goes to a relay, which
    // shares one subscription here among the viewers it holds.
    if (!fromRelay && relayAt !== null && this.ctx.getWebSockets().length >= relayAt) {
      this.metrics.count("sockets.relayed");
      const relay = relayName(this.storageId, Math.floor(Math.random() * this.config.live.relays));
      return new Response(null, { status: 307, headers: { [RELAY_TO_HEADER]: relay } });
    }
    const relayClient = fromRelay ? request.headers.get(RELAY_CLIENT_HEADER) : null;
    const accepted = acceptVerifiedSocket<SocketAttachment>({
      ctx: this.ctx,
      request,
      workspaceId: this.workspaceId,
      ...(relayClient !== null && /^[A-Za-z0-9-]{1,64}$/.test(relayClient) ? { clientId: relayClient } : {}),
      buildAttachment: (claim, clientId) => ({
        clientId,
        sub: claim.sub,
        role: claim.role,
        exp: claim.exp,
        subscriptions: [],
      }),
    });
    if (!accepted.accepted) return accepted.response;

    this.metrics.count("sockets.accepted");
    const connections = Math.max(1, this.ctx.getWebSockets().length);
    const shards = parseShardsHeader(request.headers.get(SHARDS_HEADER));
    this.send(accepted.server, {
      type: "session:ready",
      workspaceId: this.workspaceId,
      connections,
      // Who this socket is, so a peer list can leave the caller out.
      clientId: accepted.attachment.clientId,
      // How many shards the workspace has (ADR 0002), as the Worker said: a
      // client reads the directory and opens a socket per shard only when
      // there is more than one.
      ...(shards ? { shards } : {}),
    });

    // A client that offered subprotocols fails the handshake unless one is selected.
    const offered = offeredProtocols(request.headers.get("sec-websocket-protocol"));
    return new Response(null, {
      status: 101,
      webSocket: accepted.client,
      ...(offered.includes(SOCKET_PROTOCOL) ? { headers: { "sec-websocket-protocol": SOCKET_PROTOCOL } } : {}),
    });
  }

  async webSocketMessage(
    ws: WebSocket,
    message: string | ArrayBuffer
  ): Promise<void> {
    if (this.relay) return this.relay.webSocketMessage(ws, message);
    if (!(await this.bootAgain()) || this.recovering || this.misplaced !== null) { this.closeSocket(ws, 1012, "workspace unavailable"); return; }
    if (this.erased) { this.closeSocket(ws, 4410, "workspace erased"); return; }
    try { return await this.trackWork(() => this.handleSocketMessage(ws, message)); }
    catch (error) {
      if (!(error instanceof SocketLimitError)) throw error;
      this.send(ws, { type: "error", code: "message_limit_exceeded", message: error.message });
      this.closeSocket(ws, 1009, "socket memory budget exceeded");
    }
  }

  private async handleSocketMessage(ws: WebSocket, message: string | ArrayBuffer): Promise<void> {
    if (this.moveState?.state === "frozen" || this.moveState?.state === "moved") {
      this.closeSocket(ws, 1012, "workspace moving"); return;
    }
    const attachment = this.readSocket(ws);
    if (attachment === null) {
      this.send(ws, {
        type: "session:error",
        code: "unauthenticated",
        message: "This socket has no verified role claim.",
      });
      this.closeSocket(ws, 1008, "unauthenticated");
      return;
    }

    if (attachment.exp <= Math.floor(Date.now() / 1000)) {
      this.send(ws, {
        type: "session:error",
        code: "claim_expired",
        message: "The role claim for this socket has expired.",
      });
      this.closeSocket(ws, 1008, "claim expired");
      return;
    }

    const text =
      typeof message === "string" ? message : new TextDecoder().decode(message);
    await this.handleText(ws, attachment, text, false);
  }

  /**
   * One whole message. A frame is at most Cloudflare's 32 MiB; a larger
   * message comes as `part` frames, stored until the last (see
   * socket-state.ts), and then runs here like any other.
   */
  private async handleText(ws: WebSocket, attachment: SocketAttachment, text: string, reassembled: boolean): Promise<void> {
    if (text.length > MAX_SOCKET_MESSAGE_BYTES || new TextEncoder().encode(text).byteLength > MAX_SOCKET_MESSAGE_BYTES) throw new SocketLimitError("A complete WebSocket message is at most 4 MiB.");
    let payload: Record<string, unknown>;
    try {
      const parsed: unknown = JSON.parse(text);
      if (!isPlainObject(parsed)) {
        this.send(ws, {
          type: "error",
          code: "invalid_message",
          message: "Message must be a JSON object.",
        });
        return;
      }
      payload = parsed;
    } catch {
      this.send(ws, {
        type: "error",
        code: "invalid_json",
        message: "Message is not valid JSON.",
      });
      return;
    }

    switch (payload.type) {
      case "part": {
        const { id, index, last, data } = payload;
        if (
          reassembled ||
          typeof id !== "string" || id.length === 0 || id.length > 128 ||
          !Number.isInteger(index) || (index as number) < 0 ||
          typeof last !== "boolean" || typeof data !== "string"
        ) {
          this.send(ws, { type: "error", code: "invalid_part", message: "A part is { id, index, last, data }." });
          return;
        }
        const outcome = acceptPart(durableObjectSqlExecutor(this.ctx.storage), attachment.clientId, { id: `message:${id}`, index: index as number, last, data });
        if ("error" in outcome) {
          this.send(ws, { type: "error", code: outcome.error, message: `Message ${id} was dropped: ${outcome.error}.` });
        } else if ("text" in outcome) {
          await this.handleText(ws, attachment, outcome.text, true);
        }
        return;
      }
      case "ping":
        this.handlePing(ws, payload);
        return;
      case "query:subscribe":
        await this.handleSubscribe(ws, attachment, payload);
        return;
      case "query:unsubscribe":
        this.handleUnsubscribe(ws, attachment, payload);
        return;
      case "presence:set":
        await this.handlePresenceSet(ws, attachment, payload);
        return;
      case "presence:clear":
        await this.handlePresenceClear(ws, attachment, payload);
        return;
      case "cursor:set":
        await this.handleCursorSet(ws, attachment, payload);
        return;
      case "drag:set":
        await this.handleDragSet(ws, attachment, payload);
        return;
      case "drag:clear":
        await this.handleDragClear(ws, attachment, payload);
        return;
      case "topic:join":
        await this.handleTopicJoin(ws, attachment, payload);
        return;
      case "topic:leave":
        this.handleTopicLeave(ws, attachment, payload);
        return;
      case "topic:send":
        await this.handleTopicSend(ws, attachment, payload);
        return;
      default:
        this.send(ws, { type: "error", code: "unsupported_message_type" });
    }
  }

  webSocketClose(ws: WebSocket, code: number, reason: string): void {
    if (this.relay) return this.relay.webSocketClose(ws, code, reason);
    if (this.erased) { this.closeSocket(ws, 4410, "workspace erased"); return; }
    this.countSocketClosed(ws);
    this.dropSubscriptionResults(ws);
    this.removePresence(ws);
    this.forgetSocketState(ws);
    // Completes the closing handshake. A client that closes without a status
    // arrives as 1005 (an abnormal drop as 1006); those codes may not be sent,
    // and echoing them threw, so the client never got its close frame and
    // waited out its timeout. Reply 1000 instead.
    this.closeSocket(ws, sendableCloseCode(code), reason);
  }

  webSocketError(ws: WebSocket): void {
    if (this.relay) return this.relay.webSocketError(ws);
    if (this.erased) { this.closeSocket(ws, 4410, "workspace erased"); return; }
    this.countSocketClosed(ws);
    this.dropSubscriptionResults(ws);
    this.removePresence(ws);
    this.forgetSocketState(ws);
    this.closeSocket(ws, 1011, "websocket error");
  }

  /**
   * Counts a socket leaving, and the live queries that leave with it: a client
   * that disconnects without unsubscribing would otherwise leave
   * `subscriptions.opened` permanently ahead of `subscriptions.closed`, and
   * the difference is the figure an operator reads as a leak.
   */
  private countSocketClosed(ws: WebSocket): void {
    this.metrics.count("sockets.closed");
    const open = this.readSocket(ws)?.subscriptions.length ?? 0;
    this.metrics.count("subscriptions.closed", open);
  }

  /** A socket's attachment, with any state stored past its 16 KiB. */
  private readSocket(ws: WebSocket): SocketAttachment | null {
    const raw = ws.deserializeAttachment();
    if (!isSpilled(raw)) return parseSocketAttachment(raw);
    try {
      return parseSocketAttachment(loadAttachment(durableObjectSqlExecutor(this.ctx.storage), raw));
    } catch {
      return null;
    }
  }

  private writeSocket(ws: WebSocket, attachment: SocketAttachment): void {
    const spilled = isSpilled(ws.deserializeAttachment());
    ws.serializeAttachment(storeAttachment(durableObjectSqlExecutor(this.ctx.storage), attachment, spilled));
  }

  private forgetSocketState(ws: WebSocket): void {
    const raw = ws.deserializeAttachment() as { clientId?: unknown } | null;
    if (typeof raw?.clientId !== "string") return;
    try {
      forgetSocket(durableObjectSqlExecutor(this.ctx.storage), raw.clientId);
    } catch {
      // Best effort; the next boot clears state of sockets that are gone.
    }
  }

  private handlePing(ws: WebSocket, payload: Record<string, unknown>): void {
    const pong: { type: "pong"; at?: unknown; now: number } = {
      type: "pong",
      now: Date.now(),
    };
    if ("at" in payload) pong.at = payload.at;
    this.send(ws, pong);
  }

  // ---- Broadcast topics ------------------------------------------------------

  private topicError(ws: WebSocket, topic: unknown, code: string, message: string): void {
    this.send(ws, { type: "topic:error", topic: isTopic(topic) ? topic : null, code, message });
  }

  private async handleTopicJoin(
    ws: WebSocket,
    attachment: SocketAttachment,
    payload: Record<string, unknown>
  ): Promise<void> {
    const topic = payload.topic;
    if (!isTopic(topic)) {
      this.topicError(ws, topic, "invalid_topic", "A topic is 1 to 128 of A-Z a-z 0-9 : _ . -");
      return;
    }
    if (!(await realtimeAllowed(this.config.realtime, claimFromAttachment(attachment, this.workspaceId), "topic", topic, "join"))) {
      this.topicError(ws, topic, "permission_denied", `Not allowed to join topic "${topic}".`);
      return;
    }
    const topics = attachment.topics ?? [];
    if (!topics.includes(topic)) {
      attachment.topics = [...topics, topic];
      this.writeSocket(ws, attachment);
    }
    // What the socket missed while it was away, then where the topic is now.
    const sql = durableObjectSqlExecutor(this.ctx.storage);
    const since = payload.since;
    if (Number.isInteger(since) && (since as number) >= 0 && topicReplayMs(this.config.realtime) > 0) {
      const frames = sql.all<{ frame: string }>(
        `SELECT frame FROM "_topic_buffer" WHERE topic = ? AND seq > ? AND at >= ? ORDER BY seq`,
        topic,
        since as number,
        Date.now() - topicReplayMs(this.config.realtime)
      );
      for (const { frame } of frames) {
        try {
          ws.send(frame);
        } catch {
          return;
        }
      }
    }
    const seq = Number(sql.one<{ seq: number }>(`SELECT seq FROM "_topic_seq" WHERE topic = ?`, topic)?.seq ?? 0);
    this.send(ws, { type: "topic:joined", topic, seq });
  }

  /**
   * The next sequence number of a topic, and the frame kept for replay.
   * Old frames go as new ones arrive, by age and by count.
   */
  private sequenceTopicFrame(topic: string, frame: (seq: number) => string): string {
    const sql = durableObjectSqlExecutor(this.ctx.storage);
    const now = Date.now();
    let text = "";
    sql.transactionSync(() => {
      const seq = Number(sql.one<{ seq: number }>(`SELECT seq FROM "_topic_seq" WHERE topic = ?`, topic)?.seq ?? 0) + 1;
      sql.exec(`INSERT INTO "_topic_seq" (topic, seq) VALUES (?, ?) ON CONFLICT(topic) DO UPDATE SET seq = excluded.seq`, topic, seq);
      text = frame(seq);
      if (topicReplayMs(this.config.realtime) > 0) {
        sql.exec(`INSERT INTO "_topic_buffer" (topic, seq, at, frame) VALUES (?, ?, ?, ?)`, topic, seq, now, text);
        sql.exec(
          `DELETE FROM "_topic_buffer" WHERE topic = ? AND (seq <= ? OR at < ?)`,
          topic,
          seq - REPLAY_MESSAGES,
          now - topicReplayMs(this.config.realtime)
        );
        // Count alone is insufficient when frames are large. Keep replay
        // globally bounded so a reconnect cannot buffer an unbounded result.
        sql.exec(`DELETE FROM "_topic_buffer" WHERE (topic, seq) IN (
          SELECT topic, seq FROM (
            SELECT topic, seq, SUM(length(CAST(frame AS BLOB))) OVER (ORDER BY at DESC, topic, seq DESC) AS bytes
            FROM "_topic_buffer"
          ) WHERE bytes > ?
        )`, 8 * 1024 * 1024);
      }
    });
    return text;
  }

  private handleTopicLeave(
    ws: WebSocket,
    attachment: SocketAttachment,
    payload: Record<string, unknown>
  ): void {
    const topic = payload.topic;
    if (!isTopic(topic)) {
      this.topicError(ws, topic, "invalid_topic", "A topic is 1 to 128 of A-Z a-z 0-9 : _ . -");
      return;
    }
    const topics = attachment.topics ?? [];
    if (topics.includes(topic)) {
      attachment.topics = topics.filter((joined) => joined !== topic);
      this.writeSocket(ws, attachment);
    }
  }

  /**
   * Delivers to every other socket joined to the topic. The sender need not
   * be joined; it never receives its own message.
   *
   * A message too large for one frame comes as parts
   * (`{ topic, part: { id, index, last }, data }`, `data` a slice of the
   * message's JSON). Each part is checked and relayed as it arrives, and the
   * receivers join them: the room never holds a whole message, so a
   * broadcast has no size bound here.
   */
  private async handleTopicSend(
    ws: WebSocket,
    attachment: SocketAttachment,
    payload: Record<string, unknown>
  ): Promise<void> {
    const topic = payload.topic;
    const part = payload.part as { id?: unknown; index?: unknown; last?: unknown } | undefined;
    const isPart =
      part !== undefined &&
      typeof part === "object" &&
      part !== null &&
      typeof part.id === "string" && part.id.length > 0 && part.id.length <= 128 &&
      Number.isInteger(part.index) && (part.index as number) >= 0 &&
      typeof part.last === "boolean" &&
      typeof payload.data === "string";
    if (!isTopic(topic) || (part === undefined ? !("message" in payload) : !isPart)) {
      this.topicError(ws, topic, "invalid_topic_message", "topic:send needs a topic and a message (or a part and its data).");
      return;
    }
    if (!(await realtimeAllowed(this.config.realtime, claimFromAttachment(attachment, this.workspaceId), "topic", topic, "send"))) {
      this.topicError(ws, topic, "permission_denied", `Not allowed to send to topic "${topic}".`);
      return;
    }
    if (isPart) {
      const outcome = acceptPart(durableObjectSqlExecutor(this.ctx.storage), attachment.clientId,
        { id: `topic:${topic}:${part!.id}`, index: part!.index as number, last: part!.last as boolean, data: payload.data as string }, false);
      if ("error" in outcome) {
        this.topicError(ws, topic, outcome.error, "The multipart broadcast exceeded a quota or arrived out of order.");
        return;
      }
    }
    const from = { clientId: attachment.clientId, sub: attachment.sub };
    // A client instance's stable id, so it can skip its own messages when they
    // are replayed to it on a later connection.
    const origin = typeof payload.origin === "string" && payload.origin.length <= 128 ? payload.origin : undefined;
    const delivery = this.sequenceTopicFrame(topic, (seq) =>
      JSON.stringify(
        isPart
          ? { type: "topic:message", topic, seq, part: { id: part!.id, index: part!.index, last: part!.last }, data: payload.data, from, ...(origin ? { origin } : {}) }
          : { type: "topic:message", topic, seq, message: payload.message, from, ...(origin ? { origin } : {}) }
      )
    );
    this.metrics.count("broadcast.messages");
    const now = Math.floor(Date.now() / 1000);
    for (const other of this.ctx.getWebSockets?.() ?? []) {
      if (other === ws) continue;
      const peer = this.readSocket(other);
      // A socket whose claim has run out hears nothing more.
      if (!peer?.topics?.includes(topic) || peer.exp <= now) continue;
      try {
        other.send(delivery);
      } catch {
        // A closing socket is cleaned up by its close handler.
      }
    }
  }

  /**
   * A socket's presence in one target, or a refusal.
   *
   * Three things are decided before anything is stored, in this order: the
   * room cap (a new target past `maxPresenceRooms`), the deployment's
   * authorizer (`realtime.authorize`, `kind: "presence"`), and the byte
   * budget for the socket's whole presence state. A refusal in any of them
   * sends one error and leaves the attachment exactly as it was.
   */
  private async handlePresenceSet(
    ws: WebSocket,
    attachment: SocketAttachment,
    payload: Record<string, unknown>
  ): Promise<void> {
    const target = payload.target;
    if (!isPresenceTarget(target)) {
      this.send(ws, { type: "error", code: "invalid_target" });
      return;
    }
    if (!("presence" in payload)) {
      this.send(ws, { type: "error", code: "invalid_presence" });
      return;
    }

    const joined = presenceEntry(attachment, target) !== undefined;
    if (!joined && presenceTargets(attachment).length >= maxPresenceRooms(this.config.realtime)) {
      this.send(ws, { type: "error", code: "presence_rooms_exceeded", target });
      return;
    }
    if (!(await this.authorizePresence(ws, attachment, target, joined ? "send" : "join"))) return;

    // The authorizer may have awaited; decide on the state as it is now.
    const current = this.readSocket(ws) ?? attachment;
    const existing = presenceEntry(current, target);
    if (existing === undefined && presenceTargets(current).length >= maxPresenceRooms(this.config.realtime)) {
      this.send(ws, { type: "error", code: "presence_rooms_exceeded", target });
      return;
    }

    const next = {
      ...(existing ?? {}),
      presence: payload.presence,
    };
    const rooms = { ...(current.presence ?? {}), [target]: next };
    if (presenceStateBytes(rooms) > PRESENCE_STATE_BYTES) {
      this.send(ws, { type: "error", code: "presence_state_too_large", target });
      return;
    }

    current.presence = rooms;
    this.writeSocket(ws, current);
    this.broadcastPresence(target);
  }

  /**
   * Checks the authorizer for one presence message. Answers `presence_denied`
   * itself and returns false when the caller may not.
   */
  private async authorizePresence(
    ws: WebSocket,
    attachment: SocketAttachment,
    target: string,
    action: "join" | "send"
  ): Promise<boolean> {
    const allowed = await realtimeAllowed(
      this.config.realtime,
      claimFromAttachment(attachment, this.workspaceId),
      "presence",
      target,
      action
    );
    if (allowed) return true;
    this.send(ws, { type: "error", code: "presence_denied", target });
    return false;
  }

  private async handlePresenceClear(
    ws: WebSocket,
    attachment: SocketAttachment,
    payload: Record<string, unknown>
  ): Promise<void> {
    const target = payload.target;
    if (!isPresenceTarget(target)) {
      this.send(ws, { type: "error", code: "invalid_target" });
      return;
    }
    if (presenceEntry(attachment, target) === undefined) return;
    if (!(await this.authorizePresence(ws, attachment, target, "send"))) return;

    const current = this.readSocket(ws) ?? attachment;
    if (current.presence === undefined) return;
    const rooms = { ...current.presence };
    delete rooms[target];
    if (Object.keys(rooms).length === 0) delete current.presence;
    else current.presence = rooms;
    this.writeSocket(ws, current);
    this.broadcastPresence(target, current.clientId);
  }

  private async handleCursorSet(
    ws: WebSocket,
    attachment: SocketAttachment,
    payload: Record<string, unknown>
  ): Promise<void> {
    await this.setPresenceValue(ws, attachment, payload, "cursor", { type: "cursor:update" });
  }

  private async handleDragSet(
    ws: WebSocket,
    attachment: SocketAttachment,
    payload: Record<string, unknown>
  ): Promise<void> {
    await this.setPresenceValue(ws, attachment, payload, "drag", { type: "drag:update" });
  }

  /**
   * `cursor:set` and `drag:set`: an already-joined target takes the new value
   * and the room hears it. A target this socket never joined is
   * `presence_target_unknown` rather than a write to no room at all.
   */
  private async setPresenceValue(
    ws: WebSocket,
    attachment: SocketAttachment,
    payload: Record<string, unknown>,
    field: "cursor" | "drag",
    message: { type: "cursor:update" | "drag:update" }
  ): Promise<void> {
    const target = payload.target;
    if (!isPresenceTarget(target) || !(field in payload)) {
      if (field === "cursor") this.send(ws, { type: "error", code: "invalid_cursor" });
      else this.send(ws, { type: "error", code: "invalid_drag" });
      return;
    }
    if (presenceEntry(attachment, target) === undefined) {
      this.send(ws, { type: "error", code: "presence_target_unknown", target });
      return;
    }
    if (!(await this.authorizePresence(ws, attachment, target, "send"))) return;

    const current = this.readSocket(ws) ?? attachment;
    const entry = presenceEntry(current, target);
    if (entry === undefined || current.presence === undefined) {
      this.send(ws, { type: "error", code: "presence_target_unknown", target });
      return;
    }
    const next = { ...entry, [field]: payload[field] };
    const rooms = { ...current.presence, [target]: next };
    if (presenceStateBytes(rooms) > PRESENCE_STATE_BYTES) {
      this.send(ws, { type: "error", code: "presence_state_too_large", target });
      return;
    }

    current.presence = rooms;
    this.writeSocket(ws, current);
    this.broadcastToTarget(
      target,
      {
        ...message,
        target,
        clientId: current.clientId,
        [field]: payload[field],
      },
      current.clientId
    );
  }

  private async handleDragClear(
    ws: WebSocket,
    attachment: SocketAttachment,
    payload: Record<string, unknown>
  ): Promise<void> {
    const target = payload.target;
    if (!isPresenceTarget(target)) {
      this.send(ws, { type: "error", code: "invalid_target" });
      return;
    }
    if (presenceEntry(attachment, target) === undefined) return;
    if (!(await this.authorizePresence(ws, attachment, target, "send"))) return;

    const current = this.readSocket(ws) ?? attachment;
    const entry = presenceEntry(current, target);
    if (entry === undefined || current.presence === undefined) return;
    const { drag: _drag, ...rest } = entry;
    current.presence = { ...current.presence, [target]: rest };
    this.writeSocket(ws, current);
    this.broadcastToTarget(
      target,
      {
        type: "drag:update",
        target,
        clientId: current.clientId,
        drag: null,
      },
      current.clientId
    );
  }

  private broadcastPresence(target: string, excludeClientId?: string): void {
    // Counted here rather than in each handler: set, clear, cursor, drag and a
    // socket leaving all converge on this one publish, so one count per
    // accepted change cannot drift from what peers were actually told.
    this.metrics.count("presence.updates");
    const peers = this.presencePeers(target, excludeClientId);
    for (const { ws, attachment } of this.socketsForTarget(target)) {
      if (excludeClientId && attachment.clientId === excludeClientId) continue;
      this.send(ws, { type: "presence:update", target, peers });
    }
  }

  private broadcastToTarget(
    target: string,
    message: unknown,
    excludeClientId?: string
  ): void {
    for (const { ws, attachment } of this.socketsForTarget(target)) {
      if (excludeClientId && attachment.clientId === excludeClientId) continue;
      this.send(ws, message);
    }
  }

  /**
   * Everyone in a target, this socket included: a peer entry is a snapshot of
   * the room, and the client drops its own entry from `peers()` unless asked
   * for it. Leaving it out here would leave an old client — which has no
   * `clientId` to compare against — unable to draw its own cursor.
   */
  private presencePeers(
    target: string,
    excludeClientId?: string
  ): PresencePeer[] {
    const peers: PresencePeer[] = [];
    for (const { attachment } of this.socketsForTarget(target)) {
      if (excludeClientId && attachment.clientId === excludeClientId) continue;
      const entry = presenceEntry(attachment, target);
      if (!entry) continue;
      const peer: PresencePeer = {
        clientId: attachment.clientId,
        presence: entry.presence ?? null,
      };
      if (entry.cursor !== undefined) peer.cursor = entry.cursor;
      if (entry.drag !== undefined) peer.drag = entry.drag;
      peers.push(peer);
    }
    return peers.sort((left, right) =>
      left.clientId.localeCompare(right.clientId)
    );
  }

  private socketsForTarget(
    target: string
  ): Array<{ ws: WebSocket; attachment: SocketAttachment }> {
    const sockets: Array<{ ws: WebSocket; attachment: SocketAttachment }> = [];
    for (const ws of this.ctx.getWebSockets?.() ?? []) {
      const attachment = this.readSocket(ws);
      if (attachment && presenceEntry(attachment, target) !== undefined) {
        sockets.push({ ws, attachment });
      }
    }
    return sockets;
  }

  /** Tells every room this socket was in that it has gone. */
  private removePresence(ws: WebSocket): void {
    const attachment = this.readSocket(ws);
    if (!attachment?.presence) return;
    for (const target of presenceTargets(attachment)) {
      this.broadcastPresence(target, attachment.clientId);
    }
  }

  private async handleSubscribe(
    ws: WebSocket,
    attachment: SocketAttachment,
    payload: Record<string, unknown>
  ): Promise<void> {
    const id = payload.id;
    if (typeof id !== "string" || id.length === 0 || id.length > 128) {
      this.send(ws, {
        type: "query:error",
        id: typeof id === "string" ? id : null,
        code: "invalid_subscription_id",
        message:
          "Subscription id must be a non-empty string up to 128 characters.",
      });
      return;
    }

    const query = payload.query;
    if (!isPlainObject(query)) {
      this.send(ws, {
        type: "query:error",
        id,
        code: "invalid_query",
        message: "query must be a plain object keyed by namespace.",
      });
      return;
    }

    let data: QueryResult;
    let pageInfo: QueryPageInfo;
    try {
      const socketClaim = claimFromAttachment(attachment, this.workspaceId);
      const compiled = compileQuery(query, viewAccess(socketClaim));
      authorizeQuery(socketClaim, compiled);
      const raw = this.profiledSql("live");
      const run = () => executeCompiledQueryWithPageInfo(this.personal?.sql(raw) ?? raw, compiled, socketClaim);
      ({ data, pageInfo } = this.personal ? await this.personal.read(run) : run());
    } catch (error) {
      const txError = error instanceof TxError ? error : null;
      this.send(ws, {
        type: "query:error",
        id,
        code: txError?.code ?? "internal_error",
        message: txError?.message ?? errorMessage(error),
      });
      return;
    }

    const subscription = upsertSubscription(
      attachment,
      id,
      query as QueryDocument
    );
    // seq 1 means this id is new on this socket; a higher seq is the same
    // subscription re-pointed at a different query, which opens nothing.
    if (subscription.seq === 1) this.metrics.count("subscriptions.opened");
    this.writeSocket(ws, attachment);
    this.resultsFor(attachment.clientId).set(id, { data, pageInfo });
    this.send(ws, {
      type: "query:data",
      id,
      seq: subscription.seq,
      data,
      pageInfo,
    });
  }

  private handleUnsubscribe(
    ws: WebSocket,
    attachment: SocketAttachment,
    payload: Record<string, unknown>
  ): void {
    const id = payload.id;
    if (typeof id !== "string" || id.length === 0) {
      this.send(ws, {
        type: "query:error",
        id: typeof id === "string" ? id : null,
        code: "invalid_subscription_id",
        message: "Subscription id must be a non-empty string.",
      });
      return;
    }

    const remaining = attachment.subscriptions.filter(
      (subscription) => subscription.id !== id
    );
    if (remaining.length !== attachment.subscriptions.length) {
      this.metrics.count("subscriptions.closed", attachment.subscriptions.length - remaining.length);
      attachment.subscriptions = remaining;
      this.writeSocket(ws, attachment);
    }
    this.resultsFor(attachment.clientId).delete(id);
    this.send(ws, { type: "query:unsubscribed", id });
  }

  /**
   * Erases the workspace: its R2 history (manifest first, so nothing can
   * recover from what is left), its uploaded files, then its Durable Object
   * storage and alarm. Owners only. Each step is idempotent, so a failed
   * erase is retried by calling it again. A tombstone stays behind so the
   * workspace answers 410 from then on: a reconnecting client's outbox cannot
   * quietly recreate it under the same id.
   */
  private async erase(request: Request): Promise<Response> {
    let claim: RoleClaim;
    try {
      claim = readTrustedRoleClaim(request, this.workspaceId);
    } catch (error) {
      if (error instanceof TxError) return apiError(403, error.code, error.message);
      throw error;
    }
    if (claim.role < WORKSPACE_ROLE_LEVELS.OWNER) {
      return apiError(403, "insufficient_role", "Only an owner can erase a workspace.");
    }

    try {
      const erased = await this.eraseNow();
      return json({ ok: true, erased });
    } catch (error) {
      // Keep the durable intent and refuse new work until cleanup succeeds.
      await this.ctx.storage.setAlarm(Date.now() + DURABILITY_ALARM_DELAY_MS);
      console.error("workspace_erase_failed", { workspaceId: this.workspaceId, error: String(error) });
      return apiError(500, "erase_failed", `Erasing did not finish (${errorMessage(error)}); call it again.`);
    }
  }

  /** Stops serving, then erases; a failure leaves the intent standing for the next call or alarm. */
  private eraseNow(): Promise<{ historyObjects: number; files: number }> {
    this.erased = true;
    this.erasurePending = true;
    if (this.invalidationTimer !== null) clearTimeout(this.invalidationTimer);
    this.invalidationTimer = null;
    this.pendingInvalidationNamespaces.clear();
    for (const ws of this.ctx.getWebSockets()) this.closeSocket(ws, 4410, "workspace erased");
    return this.finishErase();
  }

  /**
   * Trusted RPC only, from the control shard erasing the workspace: erases
   * this shard's rows and its own log and snapshots. Asked again, it answers
   * once the erase is finished.
   */
  async eraseShard(): Promise<void> {
    if (!(await this.bootAgain())) throw new Error("The shard could not read its state from storage.");
    if (this.erased && !this.erasurePending) return;
    this.eraseAsked = true;
    try {
      await this.eraseNow();
    } catch (error) {
      await this.ctx.storage.setAlarm(Date.now() + DURABILITY_ALARM_DELAY_MS);
      throw error;
    }
  }

  private async finishErase(): Promise<{ historyObjects: number; files: number }> {
    if (this.erasureRun) return this.erasureRun;
    this.erasureRun = this.eraseStorage();
    try { return await this.erasureRun; }
    finally { this.erasureRun = null; }
  }

  private async eraseStorage(): Promise<{ historyObjects: number; files: number }> {
    // Drain writes, snapshots and flushes that started before the erase gate.
    // No external deletion starts until this local intent is durably stored.
    await Promise.allSettled([...this.activeWork]);
    const sql = this.ctx.storage.sql;
    // A shard that found the workspace's vector fence at boot must not wipe
    // itself before the control shard has taken its vector IDs: they are
    // read from this SQLite. It waits until the control shard asks, or until
    // the purge's ledger, written after the inventory, exists.
    const vectors = this.config.vectorize;
    if (vectors !== null && parseShardName(this.ctx.id.name ?? "")?.shard !== 0 && !this.eraseAsked
      && sql.exec(`SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?`, ERASING_TABLE).toArray().length === 0
      && (await this.vectorErasure(vectors).status({ binding: vectors.binding, workspaceId: this.workspaceId }))?.phase === "inventory") {
      throw new Error("Waiting for the control shard to take this shard's vector inventory.");
    }
    sql.exec(`CREATE TABLE IF NOT EXISTS "${ERASING_TABLE}" (at INTEGER NOT NULL)`);
    sql.exec(`INSERT INTO "${ERASING_TABLE}" (at) SELECT ? WHERE NOT EXISTS (SELECT 1 FROM "${ERASING_TABLE}")`, Date.now());
    await this.ctx.storage.sync?.();

    // The vector fence stands before the first delete — of the index or of the
    // log. It is written through the same serialised step a submission takes,
    // so a batch already in flight finishes and nothing starts after it. A
    // purge that cannot write its marker throws, and the erase stops here
    // rather than deleting data it could not finish erasing from the index.
    // Only the control shard erases what is the workspace's rather than a
    // shard's: the vector index, personal keys, files and the directory.
    const control = parseShardName(this.ctx.id.name ?? "")?.shard === 0;
    const vectorPurge = control ? await this.beginVectorPurge() : null;

    const workspaceId = this.workspaceId;
    if (control) {
      // Every other shard first, while the directory that names them is
      // still stored: each wipes its rows and its own objects. If one fails
      // the erase stops here and is asked again; this shard's deletes, which
      // take the directory with them, come only after all of them finished.
      for (const shard of await this.otherShards(true)) await this.shardStub(shard).eraseShard();
    }
    const storageId = this.storageId;
    let history: string[] = [];
    if (this.roomEnv.TAPEDB_STORAGE !== "sqlite") {
      const bucket = requireDataBucket(this.roomEnv);
      await bucket.delete(manifestKey(storageId));
      history = (await listAllR2(bucket, `${workspacePrefix(storageId)}/`)).map(object => object.key);
      await deleteR2Keys(bucket, history);
      if (control) await deleteR2Keys(bucket, (await listAllR2(bucket, personalKeyPrefix(workspaceId))).map(object => object.key));
    }
    const files = control && this.roomEnv.FILES ? (await listAllR2(this.roomEnv.FILES, filesPrefix(workspaceId))).map(object => object.key) : [];
    if (control && this.roomEnv.FILES) await deleteR2Keys(this.roomEnv.FILES, files);
    await this.ctx.storage.deleteAlarm();
    // Clear application/engine tables and install the tombstone in ONE SQLite
    // transaction. deleteAll followed by CREATE leaves a crash window.
    this.ctx.storage.transactionSync(() => {
        // Defer checks until all referencing tables are removed by this
        // atomic transaction; retain Cloudflare-owned internal tables.
        sql.exec("PRAGMA defer_foreign_keys = ON");
        for (const { name } of sql.exec<{ name: string }>(`SELECT name FROM sqlite_master WHERE type = 'trigger'`).toArray()) sql.exec(`DROP TRIGGER IF EXISTS "${name.replaceAll('"', '""')}"`);
        const tables = sql.exec<{ name: string }>(`SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name NOT GLOB '_cf_*' AND name <> '_tapedb_sqlite_only'`).toArray();
        // An FTS5 table owns shadow tables (`<name>_data`, `_idx`, `_content`,
        // `_docsize`, `_config`) that refuse a direct DELETE, so the virtual
        // table is dropped instead and its shadows go with it. The wipe below
        // skips them: the erasure of a workspace with keyword recall would
        // otherwise fail with "may not be modified: SQLITE_ERROR".
        const virtualTables = sql
          .exec<{ name: string }>(`SELECT name FROM sqlite_master WHERE type = 'table' AND sql LIKE 'CREATE VIRTUAL TABLE%'`)
          .toArray()
          .map((row) => row.name);
        const shadows = new Set<string>();
        for (const virtual of virtualTables) {
          for (const { name } of tables) if (name.startsWith(`${virtual}_`)) shadows.add(name);
        }
        const wipe = tables.filter(({ name }) => !shadows.has(name));
        // Empty rows while all referenced tables still exist. Otherwise DROP
        // can run cascade actions against a table already removed above it.
        for (const { name } of wipe) sql.exec(`DELETE FROM "${name.replaceAll('"', '""')}"`);
        const children = new Map<string, string[]>();
        for (const { name } of tables) {
          for (const fk of sql.exec<{ table: string }>(`PRAGMA foreign_key_list("${name.replaceAll('"', '""')}")`).toArray()) {
            if (fk.table !== name) children.set(fk.table, [...(children.get(fk.table) ?? []), name]);
          }
        }
        const visited = new Set<string>();
        const drop = (name: string): void => {
          if (visited.has(name)) return;
          visited.add(name);
          for (const child of children.get(name) ?? []) drop(child);
          sql.exec(`DROP TABLE IF EXISTS "${name.replaceAll('"', '""')}"`);
        };
        for (const { name } of wipe) drop(name);
        sql.exec(`CREATE TABLE "${ERASED_TABLE}" (at INTEGER NOT NULL)`);
        sql.exec(`INSERT INTO "${ERASED_TABLE}" (at) VALUES (?)`, Date.now());
    });
    await this.ctx.storage.sync?.();
    this.erasurePending = false;
    this.personal?.clearPlaintext();
    this.subscriptionResults.clear();
    // This object's storage is now a tombstone; the ledger is not. Keep an alarm
    // so an unfinished purge continues from R2 — the room it lived in is gone.
    if (vectorPurge !== null && vectorPurge.phase !== "complete") {
      await this.ctx.storage.setAlarm(Date.now() + VECTOR_PURGE_RETRY_MS);
    }
    const historyObjects = this.roomEnv.TAPEDB_STORAGE === "sqlite" ? 0 : history.length + 1;
    console.log("workspace_erased", {
      workspaceId,
      objects: historyObjects,
      files: files.length,
      ...(vectorPurge === null
        ? {}
        : { vectorPurge: { phase: vectorPurge.phase, ids: vectorPurge.ids, confirmed: vectorPurge.confirmed } }),
    });
    return { historyObjects, files: files.length };
  }

  private send(ws: WebSocket, message: unknown): void {
    try {
      ws.send(JSON.stringify(message));
    } catch {
      // A socket that is already closing is cleaned up by its close handler.
    }
  }

  private closeSocket(ws: WebSocket, code: number, reason: string): void {
    try {
      ws.close(code, reason);
    } catch {
      // Already closed.
    }
  }

  private resultsFor(clientId: string): Map<string, CachedResult> {
    let results = this.subscriptionResults.get(clientId);
    if (!results) {
      results = new Map<string, CachedResult>();
      this.subscriptionResults.set(clientId, results);
    }
    return results;
  }

  private dropSubscriptionResults(ws: WebSocket): void {
    const attachment = this.readSocket(ws);
    if (attachment) this.subscriptionResults.delete(attachment.clientId);
  }

  // ---- Invalidation --------------------------------------------------------

  /** The workspace's transaction sequence: the last one committed. */
  private highWaterSeq(): number {
    const row = this.ctx.storage.sql.exec<{ seq: number | null }>(`SELECT high_water_seq AS seq FROM "_tx_state" WHERE "id" = 1`).toArray()[0];
    return row?.seq ?? 0;
  }

  /** Resolves when the sequence passes `after`, or after `ms`. */
  private waitForSequence(after: number, ms: number): Promise<void> {
    return new Promise((resolve) => {
      const check = () => {
        if (this.highWaterSeq() <= after) return;
        done();
      };
      const done = () => {
        clearTimeout(timer);
        this.sequenceWaiters.delete(check);
        resolve();
      };
      const timer = setTimeout(done, ms);
      this.sequenceWaiters.add(check);
    });
  }

  private wakeSequenceWaiters(): void {
    for (const check of [...this.sequenceWaiters]) check();
  }

  private scheduleInvalidation(namespaces: Iterable<string>): void {
    this.wakeSequenceWaiters();
    if (this.erased) return;
    for (const namespace of namespaces) {
      this.pendingInvalidationNamespaces.add(namespace);
    }
    if (this.pendingInvalidationNamespaces.size === 0) return;
    if (this.invalidationTimer !== null) return;

    this.invalidationTimer = setTimeout(() => {
      this.invalidationTimer = null;
      const touched = this.pendingInvalidationNamespaces;
      this.pendingInvalidationNamespaces = new Set();
      const work = this.trackWork(() => this.flushInvalidations(touched)).catch(error => console.error("workspace_invalidation_failed", error));
      this.ctx.waitUntil?.(work);
    }, DEFAULT_INVALIDATION_DEBOUNCE_MS);
  }

  /**
   * Re-runs every live query a write touched and pushes what changed.
   *
   * Timed as one pass, which is what "subscription update latency" means from
   * the engine's side: the time from a committed write to the last socket
   * having its update queued. It does not include the trip to the client.
   */
  private async flushInvalidations(touched: ReadonlySet<string>): Promise<void> {
    const startedAt = Date.now();
    try {
      await this.flushInvalidationsInner(touched);
    } finally {
      this.metrics.observe("subscriptionUpdate", Date.now() - startedAt);
    }
  }

  private async flushInvalidationsInner(touched: ReadonlySet<string>): Promise<void> {
    if (this.erased) return;
    // `getWebSockets` is part of the Durable Object runtime. Guard the call so
    // non-WebSocket harnesses (and older test doubles) do not crash a deferred
    // invalidation pass.
    const sockets = this.ctx.getWebSockets?.() ?? [];
    if (sockets.length === 0) return;

    const sql = this.profiledSql("live");
    const now = Math.floor(Date.now() / 1000);
    const runs = new Map<string, SubscriptionRun>();

    for (const ws of sockets) {
      const attachment = this.readSocket(ws);
      if (attachment === null) continue;

      if (attachment.exp <= now) {
        this.send(ws, {
          type: "session:error",
          code: "claim_expired",
          message: "The role claim for this socket has expired.",
        });
        this.removePresence(ws);
        this.closeSocket(ws, 1008, "claim expired");
        this.subscriptionResults.delete(attachment.clientId);
        continue;
      }

      const results = this.resultsFor(attachment.clientId);
      let attachmentChanged = false;

      for (const subscription of attachment.subscriptions) {
        const claim = claimFromAttachment(attachment, this.workspaceId);
        let compiled: CompiledQuery;
        try {
          compiled = compileQuery(subscription.query, viewAccess(claim));
        } catch {
          // A subscription stored by an older deployment may no longer
          // compile; leave it registered so the client can resubscribe.
          continue;
        }
        if (!queryMatchesTouched(compiled, touched)) continue;

        // Read rules see the caller's role and, for row rules, their subject.
        // Subscriptions with the same query and the same role (and subject,
        // when a row rule is involved) get the same answer, so it runs once
        // per flush and is shared.
        const bySubject = queriedNamespaces(compiled).some(viewDependsOnSubject);
        const key = `${bySubject ? attachment.sub : ""}\u0000${attachment.role}\u0000${stableStringify(subscription.query)}`;
        let run = runs.get(key);
        if (run === undefined) {
          run = await this.runSubscription(sql, compiled, claim);
          runs.set(key, run);
        }
        if (run.kind === "error") {
          this.send(ws, {
            type: "query:error",
            id: subscription.id,
            code: run.code,
            message: run.message,
          });
          results.delete(subscription.id);
          continue;
        }
        const { data, pageInfo } = run;

        const previous = results.get(subscription.id);
        results.set(subscription.id, { data, pageInfo });

        if (previous === undefined) {
          subscription.seq += 1;
          this.metrics.count("subscriptions.updates");
          this.send(ws, {
            type: "query:data",
            id: subscription.id,
            seq: subscription.seq,
            data,
            pageInfo,
          });
          attachmentChanged = true;
          continue;
        }

        const diffs = diffQueryResults(previous.data, data);
        if (diffs === null) {
          subscription.seq += 1;
          this.metrics.count("subscriptions.updates");
          this.send(ws, {
            type: "query:data",
            id: subscription.id,
            seq: subscription.seq,
            data,
            pageInfo,
          });
          attachmentChanged = true;
          continue;
        }

        // Page metadata moves without row changes too: a row inserted past
        // the window flips hasMore and moves nextCursor. It rides the first
        // diff, or an empty one when no row in the window changed.
        const pageInfoChanged =
          stableStringify(previous.pageInfo) !== stableStringify(pageInfo);
        if (diffs.length === 0 && !pageInfoChanged) continue;
        if (diffs.length === 0) {
          diffs.push({
            namespace: Object.keys(data)[0] ?? "",
            added: [],
            updated: [],
            removed: [],
          });
        }

        subscription.seq += 1;
        // One update, however many diff frames carry it: an operator counting
        // updates is asking how often clients were woken, not how many frames
        // the wire took.
        this.metrics.count("subscriptions.updates");
        for (const [index, diff] of diffs.entries()) {
          const message: QueryDiffMessage = {
            type: "query:diff",
            id: subscription.id,
            seq: subscription.seq,
            namespace: diff.namespace,
            added: diff.added,
            updated: diff.updated,
            removed: diff.removed,
            ...(diff.order ? { order: diff.order } : {}),
            ...(index === 0 && pageInfoChanged ? { pageInfo } : {}),
          };
          this.send(ws, message);
        }
        attachmentChanged = true;
      }

      if (attachmentChanged) this.writeSocket(ws, attachment);
    }
  }

  /** One subscription's re-run for this flush: its result, or why it failed. */
  private async runSubscription(
    sql: ReturnType<typeof durableObjectSqlExecutor>,
    compiled: CompiledQuery,
    claim: RoleClaim
  ): Promise<SubscriptionRun> {
    try {
      const run = () => executeCompiledQueryWithPageInfo(this.personal?.sql(sql) ?? sql, compiled, claim);
      const result = this.personal ? await this.personal.read(run) : run();
      this.personal?.clearPlaintext();
      return { kind: "result", ...result };
    } catch (error) {
      const txError = error instanceof TxError ? error : null;
      return {
        kind: "error",
        code: txError?.code ?? "internal_error",
        message: txError?.message ?? errorMessage(error),
      };
    }
  }

  /**
   * Runs the durability pass (flush then snapshot) and schedules the next
   * pass only while there is work left. The 30s delay lets transactions
   * accumulate into fewer, larger log segments.
   */
  async alarm(): Promise<void> {
    if (!(await this.bootAgain())) return;
    if (this.relay) return;
    if (this.erasurePending) {
      try { await this.finishErase(); }
      catch (error) {
        console.error("workspace_erase_failed", { workspaceId: this.workspaceId, error: String(error) });
        await this.ctx.storage.setAlarm(Date.now() + DURABILITY_ALARM_DELAY_MS);
      }
      return;
    }
    if (this.erased) {
      // A tombstone still owns its vector purge: the erasure outlives the data.
      await this.resumeVectorPurge();
      return;
    }
    // A split that was cut off goes on by itself: left alone it would hold this shard's writes.
    if (this.splitRecord !== null && !this.erased && !this.recovering) {
      if (!this.splitting) {
        const resumed = await this.splitShard().catch((error) => ({ ok: false as const, code: "error", message: errorMessage(error) }));
        if (!resumed.ok) console.error("workspace_split_resume_failed", { workspaceId: this.workspaceId, shard: this.storageId, code: resumed.code, error: resumed.message });
      }
      // An alarm may run while the call that started the split is still alive.
      // Keep another one scheduled until the split has actually finished.
      if (this.splitRecord !== null) await this.ensureAlarmBy(Date.now() + 2_000);
    }
    if (this.preparedTx !== null && Date.now() - this.preparedTx.at >= this.prepareTimeoutMs) {
      await this.resolvePrepared().catch((error) => console.error("workspace_tx_resolve_failed", { workspaceId: this.workspaceId, error: errorMessage(error) }));
    }
    await this.trackWork(() => this.runAlarm());
    await this.settleStock().catch((error) => console.error("workspace_stock_settle_failed", { workspaceId: this.workspaceId, shard: this.storageId, error: errorMessage(error) }));
    await this.releaseExpiredHolds().catch((error) => console.error("workspace_stock_hold_release_failed", { workspaceId: this.workspaceId, shard: this.storageId, error: errorMessage(error) }));
    await this.maybeAutoSplit().catch((error) => console.error("workspace_auto_split_failed", { workspaceId: this.workspaceId, shard: this.storageId, error: errorMessage(error) }));
    // Whatever the alarm scheduled next, a part still prepared is asked about in time.
    if (this.preparedTx !== null) await this.ensureAlarmBy(Math.max(Date.now() + 50, this.preparedTx.at + this.prepareTimeoutMs));
  }

  private async runAlarm(): Promise<void> {
    if (this.limiter || this.roomEnv.TAPEDB_STORAGE === "sqlite") return;
    if (this.erased || this.misplaced !== null) return;
    if (this.recovering) {
      try {
        await this.recoverStep(RECOVERY_STEP_BUDGET_MS);
      } catch (error) {
        console.error("workspace_recovery_failed", { workspaceId: this.workspaceId, error: String(error) });
        await this.ctx.storage.setAlarm(Date.now() + DURABILITY_ALARM_DELAY_MS);
      }
      return;
    }
    const workspaceId = this.workspaceId;

    try {
      const startedAt = Date.now();
      const tick = await durabilityTick(
        requireDataBucket(this.roomEnv),
        this.ctx.storage.sql,
        this.storageId,
        Date.now(),
        { config: this.config }
      );
      // The pass, not one segment: a tick drains several, and what an operator
      // wants to know is how long the object spent getting the log to R2.
      if (tick.flushed || tick.flushError) this.metrics.observe("flush", Date.now() - startedAt);
      if (tick.flushed) this.metrics.count("durability.flushes");
      if (tick.flushError) this.metrics.count("durability.flushFailures");
      if (tick.snapshot) {
        this.metrics.count(tick.snapshot.snapshotted ? "durability.snapshots" : "durability.snapshotFailures");
      }
      // A failed flush is retried with backoff; say so, or nobody knows the
      // log is not reaching R2.
      if (tick.flushError) console.error("workspace_flush_failed", { workspaceId, error: tick.flushError });
    } catch (error) {
      // A tick that threw reached neither branch above, so count the failure
      // here or a crashing flusher looks idle rather than broken.
      this.metrics.count("durability.flushFailures");
      console.error("workspace_durability_tick_failed", {
        workspaceId,
        error: String(error),
      });
      await this.scheduleDurabilityAlarm(
        Date.now() + DURABILITY_ALARM_DELAY_MS
      );
      return;
    }

    // Deliver after the flush: an event is only sent for a transaction that has
    // reached R2, so losing this object cannot leave a consumer holding a write
    // that no longer exists.
    if (webhooksConfigured(this.config.webhooks)) {
      try {
        await this.deliverPendingWebhooks();
      } catch (error) {
        console.error("workspace_webhook_delivery_failed", { workspaceId, error: errorMessage(error) });
      }
    }

    // The index is a cache: it is drained after the log has reached R2 for the
    // same reason, and an index that is down costs a retry, never a write.
    if (this.config.vectorize !== null) {
      try {
        await this.drainPendingVectors();
      } catch (error) {
        console.error("workspace_vector_drain_failed", { workspaceId, error: errorMessage(error) });
      }
    }

    // Re-read the clock: a chunked snapshot can take long enough that the
    // timestamp captured before the tick is already in the past.
    await this.scheduleNextDurabilityAlarm(Date.now());
  }

  /** Wakes the alarm soon after a write, so its events are delivered promptly. */
  private async scheduleWebhookDelivery(): Promise<void> {
    await this.scheduleDurabilityAlarm(Date.now() + WEBHOOK_DELIVERY_DELAY_MS);
  }

  /**
   * One delivery pass, from the durability alarm: turn any capture row a write
   * path left behind into events, then post what is due. A consumer's answer
   * only ever changes the outbox, never a transaction.
   */
  private async deliverPendingWebhooks(): Promise<void> {
    const sql = durableObjectSqlExecutor(this.ctx.storage);
    // An import or the auth projection writes without `/transact`; the same
    // triggers captured it, and it becomes an event here.
    drainWebhookChanges(sql, this.workspaceId, this.config.webhooks);
    const summary = await deliverWebhooks(sql, {
      now: Date.now(),
      hooks: this.config.webhooks,
      send: (request) => (request.url.startsWith(EXTENSION_SCHEME) ? this.deliverToExtension(request) : (this.config.webhookTransport ?? defaultWebhookTransport)(request)),
      limit: WEBHOOK_PASS_ATTEMPTS,
    });
    if (summary.pending > 0 && summary.nextAt !== null) {
      // Either a retry is due (its backoff) or a failed head blocked the rest.
      await this.scheduleDurabilityAlarm(Math.max(Date.now() + 1_000, summary.nextAt));
    }
  }

  /**
   * An extension's change event, handed to its function in this object rather
   * than posted: a return is a delivery, a throw a retry with backoff.
   */
  private async deliverToExtension(request: { url: string; body: string }): Promise<{ ok: boolean; status?: number; error?: string }> {
    const handle = this.config.extensionHandlers.get(request.url.slice(EXTENSION_SCHEME.length));
    if (!handle) return { ok: false, error: `no extension named ${request.url.slice(EXTENSION_SCHEME.length)}` };
    try {
      await handle(JSON.parse(request.body), this.env);
      return { ok: true, status: 200 };
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : String(error) };
    }
  }

  /**
   * Schedules an alarm for the next due durability pass. An existing alarm is
   * never pushed later: a write must not delay a flush that is already due.
   */
  private async scheduleNextDurabilityAlarm(now: number): Promise<void> {
    if (this.roomEnv.TAPEDB_STORAGE === "sqlite") return;
    const sql = this.ctx.storage.sql;
    const flushState = readFlushState(sql);

    let nextAt: number | null = null;
    if (flushState.hasPending) {
      nextAt = Math.max(
        now + DURABILITY_ALARM_DELAY_MS,
        flushState.nextAttemptAt ?? 0
      );
    }

    const later = (at: number) => {
      nextAt = nextAt === null ? at : Math.min(nextAt, at);
    };
    // Snapshots and age-based pruning keep history inside the retention,
    // so they are scheduled even when nothing else is pending.
    const snapshotAt = snapshotDueAt(sql);
    if (snapshotAt !== null) later(Math.max(snapshotAt, now + DURABILITY_ALARM_DELAY_MS));
    const pruneAt = historyPruneAt(sql);
    if (pruneAt !== null) later(Math.max(pruneAt, now + DURABILITY_ALARM_DELAY_MS));
    // Index intents are retried on their own schedule: a backoff of an hour
    // must not be polled every 30 s, and a queued batch must not wait for the
    // next flush to be sent.
    if (this.config.vectorize !== null) {
      const vectorAt = vectorQueueDueAt(durableObjectSqlExecutor(this.ctx.storage));
      if (vectorAt !== null) later(Math.max(vectorAt, now + VECTOR_DRAIN_DELAY_MS));
    }

    if (nextAt !== null) {
      await this.scheduleDurabilityAlarm(nextAt);
    }
  }

  private async scheduleDurabilityAlarm(at: number): Promise<void> {
    const existing = await this.ctx.storage.getAlarm();
    if (existing === null || at < existing) {
      await this.ctx.storage.setAlarm(at);
    }
  }

  /**
   * File metadata rows. Bytes live in R2 and never enter the transaction log;
   * this table is the queryable index over them.
   */
  private async listFiles(claim: RoleClaim): Promise<Response> {
    const sql = durableObjectSqlExecutor(this.ctx.storage);
    const rows = sql.all<Record<string, SqlValue>>(
      `SELECT "id", "path", "r2_key" AS "r2Key", "size",
              "content_type" AS "contentType", "uploaded_by" AS "uploadedBy",
              "created_at" AS "createdAt", "updated_at" AS "updatedAt"
         FROM "${ENGINE_TABLES.files}"
        ORDER BY "path"`
    ) as unknown as Array<FileInfo & Record<string, SqlValue>>;
    return json({ ok: true, data: fileRulesConfigured(this.config.files) ? await this.readPersonal(view => readableFiles(view, claim, rows, this.config.files)) : rows });
  }

  /** The stored file at `path`, as file rules see it. */
  private storedFile(sql: ReturnType<typeof durableObjectSqlExecutor>, path: string): FileInfo | undefined {
    return sql.one<FileInfo & Record<string, SqlValue>>(
      `SELECT "path", "size", "content_type" AS "contentType", "uploaded_by" AS "uploadedBy"
         FROM "${ENGINE_TABLES.files}" WHERE "path" = ?`,
      path
    );
  }

  /**
   * Decides one file operation for the Worker, before it touches bytes:
   * `{ path, action, size?, contentType? }`. A read of a file the caller may
   * not see answers 404, like a file that does not exist, so a rule does not
   * reveal what it hides.
   */
  private async authorizeFileRequest(request: Request, claim: RoleClaim): Promise<Response> {
    const body = (await request.json().catch(() => null)) as Record<string, unknown> | null;
    const path = body?.path;
    const action = body?.action;
    if (typeof path !== "string" || path.length === 0) return apiError(400, "invalid_path", "path is required.");
    if (action !== "read" && action !== "write" && action !== "delete") {
      return apiError(400, "invalid_action", "action must be read, write or delete.");
    }
    const sql = durableObjectSqlExecutor(this.ctx.storage);
    const stored = this.storedFile(sql, path);
    if (action === "write") {
      const incoming: FileInfo = {
        path,
        size: typeof body?.size === "number" ? body.size : null,
        contentType: typeof body?.contentType === "string" ? body.contentType : null,
        uploadedBy: claim.sub,
      };
      return await this.readPersonal(view => authorizeFile(view, claim, this.config.files, "write", incoming, stored))
        ? json({ ok: true })
        : apiError(403, "file_access_denied", "The file rules do not allow this write.");
    }
    if (stored === undefined || !await this.readPersonal(view => authorizeFile(view, claim, this.config.files, action, stored))) {
      return stored === undefined || action === "read" || !await this.readPersonal(view => authorizeFile(view, claim, this.config.files, "read", stored))
        ? apiError(404, "not_found", "No such file.")
        : apiError(403, "file_access_denied", "The file rules do not allow this delete.");
    }
    return json({ ok: true });
  }

  private async recordFile(request: Request, claim: RoleClaim): Promise<Response> {
    let body: unknown;
    try {
      body = await request.json();
    } catch {
      return apiError(400, "invalid_body", "Request body must be a JSON object.");
    }

    const record = (body ?? {}) as Record<string, unknown>;
    const path = record.path;
    const key = record.key;
    const size = record.size;
    const contentType = record.contentType;

    if (typeof path !== "string" || path.length === 0) {
      return apiError(400, "invalid_path", "path is required.");
    }
    // Bytes are stored under the file's own path in this workspace's prefix.
    // An index entry pointing anywhere else would serve, and later delete, an
    // object this workspace does not own.
    const own = `${filesPrefix(this.workspaceId)}${path}`;
    if (typeof key !== "string" || (key !== own && !key.startsWith(`${own}/.tapedb/`))) {
      return apiError(400, "invalid_key", "key must be the stored object of this path in this workspace.");
    }
    if (typeof size !== "number" || !Number.isFinite(size) || size < 0) {
      return apiError(400, "invalid_size", "size must be a non-negative number.");
    }

    // Logged, not written in place: a row outside the log is lost by a restore
    // from R2 (see file-index.ts).
    const sql = durableObjectSqlExecutor(this.ctx.storage);
    const commit = (view: SqlExecutor) => {
      const existing = this.storedFile(view, path);
      const incoming = { path, size, contentType: typeof contentType === "string" ? contentType : null, uploadedBy: claim.sub };
      if (!authorizeFile(view, claim, this.config.files, "write", incoming, existing)) return { denied: true as const };
      const previousKey = view.one<{ key: string }>(`SELECT r2_key AS key FROM "_files" WHERE path = ?`, path)?.key;
      recordFileEntry(sql, { ...incoming, key }, this.config);
      return { denied: false as const, previousKey };
    };
    const decision = this.personal
      ? await this.ctx.storage.transaction(() => this.readPersonal(commit))
      : sql.transactionSync(() => commit(sql));
    if (decision.denied) return apiError(403, "file_access_denied", "The file rules do not allow the completed upload.");
    const previousKey = decision.previousKey;
    await this.scheduleFileFlush();

    return json({ ok: true, data: { path, size }, previousKey }, 201);
  }

  private async forgetFile(request: Request): Promise<Response> {
    let body: unknown;
    try {
      body = await request.json();
    } catch {
      return apiError(400, "invalid_body", "Request body must be a JSON object.");
    }

    const path = ((body ?? {}) as Record<string, unknown>).path;
    if (typeof path !== "string" || path.length === 0) {
      return apiError(400, "invalid_path", "path is required.");
    }

    const removed = forgetFileEntry(
      durableObjectSqlExecutor(this.ctx.storage),
      path,
      this.config
    );
    if (removed > 0) await this.scheduleFileFlush();
    return json({ ok: true, removed });
  }

  /** File-index entries are log rows, so they ship to R2 like any write. */
  private async scheduleFileFlush(): Promise<void> {
    try {
      await this.scheduleNextDurabilityAlarm(Date.now());
    } catch (error) {
      // The entry is committed locally; the next write or boot reschedules.
      console.error("workspace_durability_schedule_failed", {
        workspaceId: this.workspaceId,
        error: errorMessage(error),
      });
    }
  }

  /** Registry snapshot for tooling: API names, attribute types and links. */
  private schemaDocument(claim: RoleClaim): Response {
    const namespaces = Object.values(NAMESPACES).map((namespace) => ({
      apiName: namespace.apiName,
      // Who may do what, with filter rules evaluated for this caller.
      access: describeAccess(claim, namespace.apiName),
      table: namespace.table,
      attributes: Object.fromEntries(
        Object.entries(namespace.attributes).map(([name, definition]) => [
          name,
          {
            type: definition.type,
            optional: definition.optional === true,
            indexed: definition.indexed === true,
            unique: definition.unique === true,
            // As written in the schema: booleans and dates in their API form.
            default: apiDefault(definition),
            // A personal field: stored apart, erasable per person, never filtered on.
            personal: definition.personal ? { required: definition.personal.required } : null,
          },
        ])
      ),
    }));

    return json({
      ok: true,
      data: {
        // Who the document was built for: filters in `access` are theirs.
        caller: { sub: claim.sub, role: claim.role },
        files: describeFileAccess(this.config.files),
        namespaces,
        links: Object.values(LINKS).map((link) => ({
          apiName: link.apiName,
          kind: link.kind,
          forward: link.forward,
          reverse: link.reverse,
          foreignKey: {
            namespace: link.foreignKey.namespace,
            attribute: link.foreignKey.attribute,
            // What deleting the row it points at does to this one: CASCADE, SET NULL or RESTRICT.
            onDelete: NAMESPACES[link.foreignKey.namespace]?.attributes[link.foreignKey.attribute]?.references?.onDelete ?? "SET NULL",
          },
        })),
      },
    });
  }

  /**
   * `GET /status`. Reported after the queue's own counts so an operator can
   * tell pending from fenced from dead-lettered, and read a stuck erasure's
   * phase without listing R2.
   */
  /**
   * What `/metrics` answers.
   *
   * Three parts, kept apart because they are trustworthy in different ways:
   *
   * - `counters` and `latency` come from this object's memory and describe its
   *   lifetime only (`restartsCounters`). Quantiles are bucket estimates.
   * - `gauges` are read here, now, from SQLite and the socket list. They are
   *   exact and survive a restart, because they are state rather than history.
   * - `measurement` says which is which, so a dashboard does not present an
   *   estimate as a reading.
   *
   * Everything is a count, a size or a duration. No row values, no claims, no
   * subjects and no personal fields pass through here: `storageBytes` is the
   * size of the database, not a description of what is in it.
   */
  private metricsDocument(): {
    metrics: MetricsSnapshot;
    gauges: Record<string, unknown>;
    measurement: Record<string, string>;
  } {
    const sql = this.ctx.storage.sql;
    const sockets = this.ctx.getWebSockets?.() ?? [];
    let subscriptions = 0;
    let presenceTargetCount = 0;
    let topicCount = 0;
    for (const socket of sockets) {
      const attachment = this.readSocket(socket);
      if (attachment === null) continue;
      subscriptions += attachment.subscriptions.length;
      presenceTargetCount += presenceTargets(attachment).length;
      topicCount += attachment.topics?.length ?? 0;
    }

    const flush = readFlushState(sql);
    const snapshot = readSnapshotState(sql);
    const now = Date.now();
    const highWater = this.highWaterSeq();
    const txLog = sql.exec<CountRow>(`SELECT COUNT(*) AS total FROM "_tx_log"`).one().total;
    const oldestPendingAt = sql
      .exec<{ at: number | null }>(`SELECT MIN(at) AS at FROM "_tx_log" WHERE seq > ?`, flush.lastSeq)
      .toArray()[0]?.at ?? null;

    return {
      metrics: this.metrics.snapshot(),
      gauges: {
        // Live, from the socket list: what is connected right now.
        sockets: sockets.length,
        subscriptions,
        presenceTargets: presenceTargetCount,
        topics: topicCount,
        // Bytes SQLite reports for this object's database, including the
        // engine's own tables and any free pages it has not returned.
        storageBytes: sql.databaseSize,
        txLogRows: txLog,
        durability: {
          seq: highWater,
          flushedSeq: flush.lastSeq,
          // How far the log is ahead of R2. Non-zero is normal between
          // alarms; growing without falling back is the thing to watch.
          pendingSeq: Math.max(0, highWater - flush.lastSeq),
          hasPending: flush.hasPending,
          lastFlushAt: flush.lastFlushAt,
          lastFlushAgeMs: flush.lastFlushAt === null ? null : Math.max(0, now - flush.lastFlushAt),
          flushAttempts: flush.attempts,
          nextAttemptAt: flush.nextAttemptAt,
          lastFlushError: flush.lastError,
          // Commit time of the oldest write R2 does not have yet; null when
          // everything is flushed.
          oldestPendingAt,
          snapshotSeq: snapshot.baseSeq,
          snapshotStatus: snapshot.status,
          snapshotAgeMs: snapshot.completedAt === null ? null : Math.max(0, now - snapshot.completedAt),
          snapshotCompletedAt: snapshot.completedAt,
          // Half the retention after the last snapshot; null with nothing new.
          snapshotDueAt: snapshotDueAt(sql),
        },
        // In progress now, not a count of past restores; `metrics.counters`
        // carries those.
        recovering: this.recovering,
        ...(webhooksConfigured(this.config.webhooks)
          ? { webhooks: webhookCounts(durableObjectSqlExecutor(this.ctx.storage)) }
          : {}),
      },
      measurement: {
        counters: "measured, since this object started; reset by eviction",
        "latency.sumMs": "measured",
        "latency.maxMs": "measured",
        "latency.meanMs": "measured",
        "latency.p50Ms": "estimated from buckets",
        "latency.p95Ms": "estimated from buckets",
        "latency.p99Ms": "estimated from buckets",
        gauges: "measured, read at request time",
        "gauges.storageBytes": "measured; includes engine tables and free pages",
      },
    };
  }

  /** The verdict over a metrics document (health.ts): every input is in the document. */
  private health(document: ReturnType<WorkspaceRoom["metricsDocument"]>): WorkspaceHealth {
    const gauges = document.gauges as {
      recovering: boolean;
      webhooks?: { dead: number };
      durability: {
        flushedSeq: number;
        pendingSeq: number;
        oldestPendingAt: number | null;
        flushAttempts: number;
        lastFlushError: string | null;
        snapshotDueAt: number | null;
        snapshotCompletedAt: number | null;
      };
    };
    const { metrics } = document;
    return assessHealth({
      now: Date.now(),
      recovering: gauges.recovering,
      recoveryFailures: metrics.counters["recovery.failures"],
      durability: gauges.durability,
      webhooksDead: gauges.webhooks?.dead ?? null,
      transaction: metrics.latency.timers.transaction,
      subscriptionUpdate: metrics.latency.timers.subscriptionUpdate,
    });
  }

  /** `GET /queries`: the top statements, each explained by SQLite's planner. */
  private queryProfile(url: URL): Response {
    const sortParam = url.searchParams.get("sort") ?? "rowsRead";
    const sorts: readonly ProfileSort[] = ["rowsRead", "totalMs", "count", "rowsReturned"];
    if (!(sorts as readonly string[]).includes(sortParam)) {
      return apiError(400, "invalid_profile_query", `sort is one of ${sorts.join(", ")}.`);
    }
    const limit = Number(url.searchParams.get("limit") ?? 20);
    if (!Number.isInteger(limit) || limit < 1 || limit > 100) {
      return apiError(400, "invalid_profile_query", "limit is from 1 to 100.");
    }
    // Model tables only: a scan of an engine table is not the app's to index.
    const tables = new Map<string, string>(Object.values(NAMESPACES).map((namespace) => [namespace.table, namespace.apiName]));
    const run = (text: string, params: SqlValue[]) => this.ctx.storage.sql.exec<SqlRow>(text, ...params).toArray();
    const statements = this.profiler.top(sortParam as ProfileSort, limit).map(({ fullSql, params, ...stats }) => ({
      ...stats,
      ...(fullSql === null ? { plan: null } : explain(run, fullSql, params, tables) ?? { plan: null }),
    }));
    return json({
      ok: true,
      data: {
        since: this.profiler.since,
        recorded: this.profiler.size,
        sort: sortParam,
        statements,
      },
    });
  }

  private async status(): Promise<Response> {
    const sql = this.ctx.storage.sql;
    const migrations = sql
      .exec<IdRow>(`SELECT id FROM "_migrations" ORDER BY id`)
      .toArray()
      .map((row) => row.id);
    const tables = sql
      .exec<NameRow>(
        `SELECT name FROM sqlite_master
          WHERE type = 'table' AND name NOT LIKE 'sqlite_%'
          ORDER BY name`
      )
      .toArray()
      .map((row) => row.name);
    const txLog = sql
      .exec<CountRow>(`SELECT COUNT(*) AS total FROM "_tx_log"`)
      .one().total;
    const files = sql
      .exec<CountRow>(`SELECT COUNT(*) AS total FROM "${ENGINE_TABLES.files}"`)
      .one().total;

    // How far the log has reached R2: everything at or below `flushedSeq`
    // survives losing this object's storage.
    const flush = readFlushState(sql);
    const seq = sql.exec<{ seq: number | null }>(`SELECT high_water_seq AS seq FROM "_tx_state" WHERE "id" = 1`).toArray()[0]?.seq ?? 0;

    return json({
      ok: true,
      workspaceId: this.workspaceId,
      schemaVersion: migrations.at(-1) ?? null,
      migrations,
      tables,
      counts: { txLog, files },
      durability: {
        seq,
        flushedSeq: flush.lastSeq,
        snapshotSeq: readSnapshotState(sql).baseSeq,
        lastFlushError: flush.lastError,
      },
      // What the webhook outbox holds, when this deployment delivers them: a
      // dead-lettered event is visible here without reading the table.
      ...(webhooksConfigured(this.config.webhooks) ? { webhooks: webhookCounts(durableObjectSqlExecutor(this.ctx.storage)) } : {}),
      // Index intents pending, failing, dead-lettered and accepted, plus the
      // fence and the purge's phase. `pending` is a normal state: the provider
      // accepts asynchronously and its visibility lags acceptance by a minute
      // or more, so this is a queue depth, not a confirmation that anything is
      // searchable yet.
      ...(await this.vectorStatus() ?? {}),
    });
  }
}

type SubscriptionRun =
  | { kind: "error"; code: string; message: string }
  | { kind: "result"; data: QueryResult; pageInfo: QueryPageInfo };

/** Close codes the runtime refuses to send (reserved for local use). */
const RESERVED_CLOSE_CODES = new Set([1004, 1005, 1006, 1015]);

function sendableCloseCode(code: number): number {
  return RESERVED_CLOSE_CODES.has(code) || code < 1000 || code > 4999 ? 1000 : code;
}

/**
 * Registers or replaces a subscription. A resubscribe keeps the per-socket
 * sequence climbing, so a client that reconnects cannot mistake a new result
 * for a replay.
 */
function upsertSubscription(
  attachment: SocketAttachment,
  id: string,
  query: QueryDocument
): StoredSubscription {
  const existing = attachment.subscriptions.find(
    (subscription) => subscription.id === id
  );
  if (existing) {
    existing.query = query;
    existing.seq += 1;
    return existing;
  }

  const created: StoredSubscription = { id, seq: 1, query };
  attachment.subscriptions.push(created);
  return created;
}

/** A subscription's last result, kept to diff the next one against. */
interface CachedResult {
  data: QueryResult;
  pageInfo: QueryPageInfo;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** The window the write rate for an automatic split is measured over. */
const AUTO_SPLIT_WINDOW_S = 30;
/** How often one write goes back to the other shards for more of a t.stock() quantity. */
const STOCK_BORROW_ATTEMPTS = 3;
/** How long a quantity that no shard had any of is taken to be gone, before asking again. */
/**
 * How long a shard remembers that a quantity has none left on any shard.
 * Every way units come back (an increment, a hold released or run out, on
 * one shard or in a transaction across shards) tells the other shards, which
 * forget it at once, and so does a transfer delivered late; this bounds only
 * a notice that was lost.
 */
const STOCK_EMPTY_MS = 30_000;
/** How long seat-returned notices are gathered before one call per shard carries them. */
const REFILL_NOTICE_MS = 50;
/** How long a transfer waits for the shard that asked to confirm it, before this shard delivers it. */
const STOCK_SETTLE_MS = 5_000;

/** What `stockGive` answers: how much it gave, and whether this shard holds any part of the quantity. */
/** What `stockLedger` answers: this shard's pools, and the amounts it gave that the other shard has not confirmed. */
export interface StockLedger {
  pools: Array<{ model: string; row: string; field: string; amount: number }>;
  flying: Array<{ id: string; model: string; row: string; field: string; amount: number; to: string }>;
}

export interface StockGift {
  amount: number;
  transferId?: string;
  known: boolean;
  /** The giver could not look just now (a transaction held it): not the same as having none. */
  busy?: boolean;
}
/** A shard that just considered splitting waits this long before it considers it again. */
const AUTO_SPLIT_COOLDOWN_MS = 30_000;

/** A split holds writes once this few rows written during the copy are still to send. */
const SPLIT_FENCE_AT_ROWS = 200;
/** The catch-up just before the fence goes down to this many noted rows, */
const SPLIT_FENCE_LAST_ROWS = 20;
/** for at most this long. */
const SPLIT_CATCH_UP_MS = 2_000;
/** How long a split waits for writes in progress before its last step. */
const SPLIT_QUIESCE_MS = 5_000;

interface PreparedTx {
  txId: string;
  attempt: string;
  decider: string;
  envelope: TxPart["envelope"];
  claim: RoleClaim;
  at: number;
  budget: WriteBudget | null;
}

function txBusy(): Response {
  const response = apiError(503, "transaction_pending", "A transaction across shards is committing on this shard. Retry shortly.");
  response.headers.set("retry-after", "1");
  return response;
}

/** An envelope carrying what only the engine writes between shards (tx-unique.ts). */
export function isEngineOnlyEnvelope(envelope: unknown): boolean {
  if (typeof envelope !== "object" || envelope === null) return false;
  const { index, ops, wholeOpsHash } = envelope as { index?: unknown; ops?: unknown; wholeOpsHash?: unknown };
  return index !== undefined || wholeOpsHash !== undefined || (Array.isArray(ops) && ops.some((op) => {
    const raw = op as { op?: unknown; hold?: { action?: unknown } } | null;
    // An expiry ends a hold whatever the hold's writer meant: only the alarm sends one.
    return raw?.op === "unique" || raw?.hold?.action === "expire";
  }));
}

function statusForTxError(code: TxErrorCode): number {
  switch (code) {
    case "permission_denied":
      return 403;
    case "conflict":
    case "not_found":
    case "unique_violation":
    case "foreign_key_violation":
    case "bound_exceeded":
    case "hold_exists":
    case "hold_not_found":
    case "check_failed":
    case "index_elsewhere":
      return 409;
    case "retry_expired":
      return 410;
    case "rate_limited":
      return 429;
    case "storage_error":
      return 500;
    default:
      return 400;
  }
}

/** Read errors: permission 403, storage 500, every invalid query 400. */
function statusForQueryError(code: TxErrorCode): number {
  switch (code) {
    case "permission_denied":
      return 403;
    case "storage_error":
      return 500;
    default:
      return 400;
  }
}

/** A field's default in its API form (booleans as booleans), or null for none. */
function apiDefault(definition: AttributeDefinition): unknown {
  const stored = definition.personal ? definition.personal.defaultValue : definition.default;
  if (stored === undefined || stored === null) return null;
  return definition.type === "boolean" && typeof stored === "number" ? stored === 1 : stored;
}

