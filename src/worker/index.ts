import { requireDataBucket } from "../types";
/**
 * Worker entry.
 *
 * `defineTapeDB()` installs the deployment schema and returns the Durable
 * Object class plus the fetch handler. The consumer's Worker is then two
 * exports and nothing else:
 *
 *   const tapedb = defineTapeDB({ schema });
 *   export const WorkspaceRoom = tapedb.WorkspaceRoom;
 *   export default tapedb.worker;
 */

import { opsHash } from "../engine/tx-hash";
import { resolveQueries } from "../engine/sql-query";
import { prepareSql } from "../model/queries";
import { role, type RoleName } from "../model/schema";
import { capturedEmails } from "../email/dev";
import { serveAuthPage, type TapeDBAuthPage } from "../auth/page";
import { AuthRoom } from "../auth/room";
import { authIdentity, authManagement, type TapeDBAuthServer } from "../auth/server";
import type { TapeDBStudio } from "../studio";
import { configureRegistry, registryConfigured } from "../engine/registry";
import { configureMigrations } from "../engine/migrations-bundle";
import { configurePermissions } from "../engine/tx-permissions";
import { resolveRealtime, type RealtimeOptions, type TopicOptions } from "../engine/topics";
import { resolveWebhooks, type WebhookOptions } from "../engine/webhooks";
import { resolveVectorize, type VectorizeOptions } from "../engine/vector-index";
import { resolveWriteLimits, type LimitsOptions } from "../engine/rate-limits";
import { fileRulesConfigured, resolveFileRules } from "../engine/file-access";
import { DEFAULT_RELAY_AT, DEFAULT_RELAYS, deploymentConfig, type DeploymentConfig } from "../engine/config";
import { configureRetention, type RetentionOptions } from "../engine/durability/retention";
import { isWorkspaceId, manifestKey, parseShardName } from "../engine/r2-keys";
import { defaultViewCache, viewCacheKey, viewEtag, viewParams, viewResponse, type ViewAnswer, type ViewCache } from "./views";
import { isEngineOnlyEnvelope, WorkspaceRoom, type StockLedger, type WorkspaceRoomOptions } from "../engine/workspace-room";
import { RELAY_TO_HEADER } from "../engine/live-relay";
import { indexValueKey, uniqueOp, type UniqueEntry } from "../engine/tx-unique";
import { sourceEnvironment, readMove } from "../engine/workspace-move";
import { ADMIN_PREFIX, handleAdminRequest, resolveHttpApi, type HttpApiOptions } from "./admin";
import { apiError, discardBody, json } from "../http";
import { transientShardAnswer } from "./transient";
import { handleClaimRequest } from "../claim-route";
import { limiterKey, limiterName, resolveClaimLimits, type ClaimLimits, type LimitDecision } from "../engine/claim-limits";
import { mintClaim, mintDevClaim, signRoleClaim, type ClaimIdentity } from "../mint";
import { EXTENSION_SCHEME, resolveExtensions, type ExtensionContext, type TapeDBExtension } from "./extensions";
import type { TapeDBSchema } from "../schema";
import type { BundledWorkspaceMigration } from "../engine/migrations-bundle";
import type { Env } from "../types";
import { sendToShard, stampRequest, workerRouter } from "../shards/router";
import { colocationProblems, type SplitPlacements } from "../shards/split";
import type { ShardsConfig } from "../engine/config";
import { mergeExports, stockFold, type StockFold } from "../shards/export-merge";
import { RouteError, partsForOps, type Placements } from "../shards/route-tx";
import { runAcrossShards, type TxParticipant } from "../shards/two-phase";
import { readTrustedRoleClaim } from "../engine/trusted-claim";
import { SHARDS_HEADER, movedEpoch, movedResponse } from "../shards/moved";
import { bucketKeys, controlShard, routingKey, shardForKey, shardsOf, type ShardDirectory } from "../shards/directory";
import { ReadRouteError, checkReadAcrossShards, compareBy, mergeAnswers, shardDocument, shardsForQuery, type ReadGraph, type ShardAnswer } from "../shards/read-fanout";
import {
  authenticateEngineRequest,
  ClaimError,
  encodeTrustedRoleClaim,
  extractClaimToken,
  TRUSTED_CLAIM_HEADER,
  verifyRoleClaim,
} from "../verify";
import { WORKSPACE_ROLE_LEVELS } from "../claims";

/**
 * The most one upload request carries: a whole small file in one PUT, or one
 * part of a multipart upload. A file of any size goes up as parts (R2 keeps
 * objects up to 5 TB), so this bounds a request, not a file; it stays well
 * inside the request body size every Workers plan accepts.
 */
export { MAX_UPLOAD_BYTES } from "../engine/storage-routes";

const ENGINE_PREFIX = "/engine/workspaces";

/** One app migration, as `tapedb migrate` bundles it. */
export type AppMigration = BundledWorkspaceMigration;

export interface DefineTapeDBOptions {
  schema: TapeDBSchema;
  /**
   * The app's committed migrations, from `tapedb/migrations.gen.ts`. Omit
   * only before the first `tapedb migrate dev`: the schema's generated SQL
   * is used, which cannot evolve.
   */
  migrations?: readonly AppMigration[];
  /**
   * Identity adapter. Implement `getSubject` and `getRole` to serve
   * `POST /_tapedb/claim`. Without it that route returns 501 and the consumer
   * must supply tokens to the client itself.
   */
  identity?: ClaimIdentity;
  /** Browser bundle generated from the project's tapedb.auth.tsx override. */
  authPage?: TapeDBAuthPage;
  /** Better Auth server, or a factory using this request's bindings. */
  auth?: TapeDBAuthServer | ((env:Env, request:Request)=>TapeDBAuthServer);
  /**
   * Development-only issuer: mints an OWNER claim for any workspace with no
   * session. Always refused when `ENVIRONMENT` is `production`.
   */
  devClaims?: boolean;
  /**
   * The studio, served at /_tapedb/studio: `import { studio } from
   * "@tapedb/tapedb/studio"`. It signs in through POST /_tapedb/claim with
   * the app's own session, so `identity` decides the role, and the access
   * rules apply as in the app. Leave it out and nothing is served there.
   */
  studio?: TapeDBStudio;
  /**
   * Realtime channels: presence rooms and broadcast topics.
   *
   * `authorize` decides whether a caller may join a presence room or a topic,
   * or send to one, and may answer asynchronously; presence is checked before
   * anything is stored. `maxPresenceRooms` (default 4) is how many presence
   * rooms one socket may hold. `replaySeconds` (default 60) is how much of
   * each topic the room keeps for clients that reconnect.
   *
   * @experimental May change in a minor release.
   */
  realtime?: RealtimeOptions;
  /**
   * Broadcast topics. Kept as a deprecated alias: `authorize` applies to
   * topic kinds only, and only when `realtime.authorize` is absent;
   * `replaySeconds` still works on its own.
   *
   * @experimental May change in a minor release.
   * @deprecated Use `realtime`.
   */
  topics?: TopicOptions;
  /**
   * Records who changed each row: the claim's subject and role on every log
   * entry (also in R2), and a per-row history read with `db.$history`.
   * Off by default; the history is pruned with `retention`.
   */
  audit?: boolean;
  /**
   * Lets a workspace's shards split by themselves (ADR 0002). `auto: true`
   * splits a shard when its SQLite reaches 4 GB of the 10 GB a Durable
   * Object holds, or when it has committed 400 writes a second for half a
   * minute, up to 64 shards a workspace; an object sets its own numbers.
   * Off by default, because some reads are refused once a workspace has
   * several shards (named SQL queries, paging with a cursor), and an app
   * that uses them must not find that out from a split it did not ask for.
   * The schema must place its rows: every relation between models that are
   * `partitionBy`-ed together, or `defineTapeDB` throws.
   *
   * @experimental May change in a minor release.
   */
  shards?: { auto?: boolean | { atBytes?: number; atWritesPerSecond?: number; max?: number } };
  /**
   * Live queries at crowd scale. A shard that holds `relayAt` sockets
   * (2,000 by default) sends new ones to one of `relays` relays (16), which
   * share one subscription at the shard among every viewer of the same query
   * with the same role. `relayAt: false` keeps every socket on its shard.
   */
  live?: { relayAt?: number | false; relays?: number };
  /**
   * How long deleted or overwritten values may remain in the workspace's
   * history (R2 log segments, older snapshots, the local replay log).
   * Defaults to 30 days; at least 2.
   */
  retention?: RetentionOptions;
  /**
   * Write budgets, checked in the Durable Object before a row moves.
   *
   *   limits: { writes: {
   *     models: { tasks: { count: 60, windowSeconds: 60 } },
   *     workspace: { count: 600, windowSeconds: 60 },
   *   } }
   *
   * A budget is a fixed window: `count` writes per `windowSeconds`, counted
   * per model (one operation each) and, for `workspace`, across every model.
   * A write past its budget is refused with `rate_limited` (429) carrying the
   * model, the limit, the window and `retryAfterMs`; a write that fails
   * validation, or does not commit, spends nothing. The counters are kept in
   * the workspace's own SQLite, so they survive eviction and restarts.
   *
   * Leave it out and no table is created and no write is checked.
   *
   * @experimental May change in a minor release.
   */
  limits?: LimitsOptions;
  /**
   * Outbound webhooks: one POST per changed row, in the transaction's
   * sequence order, signed with `X-Tapedb-Signature`.
   *
   *   webhooks: [{ url, events: ["create"], models: ["tasks"], secret }]
   *
   * The change is captured inside the write transaction, so a webhook can
   * never fail or slow a commit. Delivery follows the commit, from the
   * durability alarm; it is retried with backoff for up to 24 hours, then
   * dead-lettered and counted on `GET /status`. Personal fields never appear
   * in a payload.
   *
   * @experimental May change in a minor release.
   */
  webhooks?: readonly WebhookOptions[];
  /**
   * Packages that add routes, cron work and change handlers to this
   * deployment, e.g. the CMS:
   *
   *   extensions: [cms({ content })]
   *
   * An extension answers requests TapeDB itself does not, runs on the
   * Worker's cron triggers, and receives change events for the models it
   * names, delivered after the commit like webhooks but called in process.
   * See `TapeDBExtension`.
   */
  extensions?: readonly TapeDBExtension[];
  /**
   * Mirrors one model's vector attribute into a Cloudflare Vectorize index, and
   * answers `search` over it.
   *
   *   vectorize: { index: "VECTORIZE", model: "note", field: "embedding",
   *                filterFields: ["archived"], embed: { binding: "AI" },
   *                keywordFields: ["title"], rerank: { binding: "AI" } }
   *
   * `index` names the binding in `Env`; `model` and `field` say what is
   * indexed, and `filterFields` which scalar attributes are copied into the
   * vector's metadata and may be filtered on (at most ten). The option is
   * validated against the schema when the Worker is defined: a field that is
   * not a `t.vector({ dimensions })` attribute, a filter that is not a flat
   * string, number or boolean, and a personal filter are all refused there.
   *
   * `embed` lets a caller search with words: the deployment embeds the query
   * through that binding, so the question and the corpus go through one model.
   * `keywordFields` mirrors those string attributes into an FTS5 table in the
   * workspace's own SQLite, so a text query also matches an exact term the
   * embedding blurs, and the two ranked lists are fused by rank. `rerank`
   * scores the candidate window against the question and replaces that order.
   * Each of the three needs `embed`, because each is applied to a text query.
   *
   * A write commits its row and its indexing intent in one transaction, so
   * indexing can never fail or slow a commit; the intent is drained from the
   * durability alarm, retried with backoff, and visible on `GET /status`. A
   * vector is not searchable the moment it is written: batch indexing is
   * asynchronous at the provider and was measured 73–103 s behind an accepted
   * upsert, so `pending` is the normal state of a fresh row.
   *
   * Leave it out and no table is created, no binding is read and nothing is
   * written.
   */
  vectorize?: VectorizeOptions;
  /**
   * The admin HTTP API for backends: `POST /v1/query`, `/v1/transact` and
   * `/v1/claim`, in front of the same room routes a client uses.
   *
   *   http: { token: (env) => env.TAPEDB_API_TOKEN }
   *
   * A caller sends `authorization: Bearer <token>` and names who it acts as
   * (`as: { sub, role }`); the access rules are evaluated for that identity,
   * exactly as for a socket holding that claim, and writes spend the
   * `limits.writes` budget. The token must be at least 32 bytes and is
   * compared in constant time.
   *
   * Optional, and off by default: without it these paths answer 404, so an
   * API nobody enabled is not visible.
   *
   * @experimental May change in a minor release.
   */
  http?: HttpApiOptions;
}

export interface TapeDBWorker {
  /** The database room class. Export it from the Worker entry. */
  WorkspaceRoom: typeof WorkspaceRoom;
  AuthRoom: typeof AuthRoom;
  worker: {
    fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response>;
    /** Runs each extension's `scheduled`; wired to the Worker's cron triggers. */
    scheduled(controller: ScheduledController, env: Env, ctx: ExecutionContext): Promise<void>;
  };
}

/**
 * Headers the Worker forwards to a room: the client's, minus every
 * `x-tapedb-*` header. Only the Worker sets those (the verified claim).
 */
function forwardableHeaders(source: HeadersInit | undefined): Headers {
  const headers = new Headers(source);
  for (const name of [...headers.keys()]) {
    if (name.startsWith("x-tapedb-")) headers.delete(name);
  }
  return headers;
}

/** A room URL with exactly this path; never resolved relative to anything. */
function roomUrl(path: string, search = ""): URL {
  const url = new URL("https://room.internal/");
  url.pathname = path;
  url.search = search;
  return url;
}

function roomRequest(request: Request, path: string): Request {
  const init: RequestInit = { method: request.method, headers: forwardableHeaders(request.headers) };
  if (request.method !== "GET" && request.method !== "HEAD") {
    init.body = request.body;
  }
  return new Request(roomUrl(path, new URL(request.url).search), init);
}

/** The workspace's Durable Object, inside TAPEDB_JURISDICTION when set. */
/**
 * One token from a built-in claim limit. A limiter that cannot be reached
 * lets the request through and logs it: a limiter outage should not lock
 * every user out of every workspace.
 */
async function takeClaimToken(
  env: Env,
  limits: Required<ClaimLimits>,
  kind: "ip" | "subject",
  value: string
): Promise<LimitDecision> {
  const limit = limits[kind];
  if (!limit || !env.TAPEDB_CLAIM_SECRET) return { allowed: true, retryAfterSeconds: 0 };
  try {
    const { key, shard } = await limiterKey(env.TAPEDB_CLAIM_SECRET, `${kind}:${value}`);
    const response = await workspaceStub(env, limiterName(shard)).fetch("https://tapedb.limits/limit", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ key, requests: limit.requests, perSeconds: limit.perSeconds }),
    });
    if (!response.ok) throw new Error(`limiter answered ${response.status}`);
    return (await response.json()) as LimitDecision;
  } catch (error) {
    console.warn(JSON.stringify({ event: "claim_limit_unavailable", kind, message: error instanceof Error ? error.message : String(error) }));
    return { allowed: true, retryAfterSeconds: 0 };
  }
}

/**
 * Sends a workspace request to its control shard (ADR 0002), following one
 * `moved`. A workspace never split has one shard, the Durable Object named
 * after it, so this is the object every request reached before shards.
 */
function shardFetch(env: Env, workspaceId: string, request: Request): Promise<Response> {
  return sendToShard(workerRouter(env), workspaceId, (shard, directory) => workspaceStub(env, shard).fetch(stampRequest(request, directory)), {
    replayable: request.body === null,
  });
}

/**
 * Runs `attempt` with the cached directory and, when a shard answers `moved`
 * (the directory changed since it was cached), once more with the stored one.
 * The request body is already read, so sending it again is safe; a write
 * sent twice is applied once, by its transaction id.
 */
async function routeTwice(env: Env, workspaceId: string, attempt: (directory: ShardDirectory) => Promise<Response>): Promise<Response> {
  const router = workerRouter(env);
  const first = await attempt(await router.directory(workspaceId));
  const epoch = movedEpoch(first);
  if (epoch === null) return first;
  router.invalidate(workspaceId, epoch);
  await first.body?.cancel();
  return attempt(await router.directory(workspaceId));
}

function postTo(env: Env, shard: string, request: Request, directory: ShardDirectory, body: string): Promise<Response> {
  const headers = new Headers(request.headers);
  headers.set(SHARDS_HEADER, `${directory.ranges.length}:${directory.epoch}`);
  return workspaceStub(env, shard).fetch(new Request(request.url, { method: "POST", headers, body }));
}

/**
 * A one-off read. With one shard it goes to that shard as it is. With
 * several, the Worker sends it to the shards it may touch and merges their
 * answers into the one a single shard would give (read-fanout.ts).
 */
/** At most this many rows from a global index; more, and the read asks every shard. */
const GLOBAL_INDEX_LOOKUP_LIMIT = 512;

/**
 * The shards a read must ask when each of its models is pinned by its
 * partition key or by a field declared `index({ global: true })`: for the
 * latter, the shard that keeps the value's entries says which rows hold it
 * and so which shards. Null when a model is pinned by neither, or an index
 * answer is too long or from another directory: then every shard is asked.
 */
async function shardsByGlobalIndex(env: Env, directory: ShardDirectory, graph: ReadGraph, document: Record<string, Record<string, unknown>>): Promise<string[] | null> {
  const scalar = (value: unknown): value is string | number => typeof value === "string" || (typeof value === "number" && Number.isFinite(value));
  const shards = new Set<string>();
  for (const [namespace, node] of Object.entries(document)) {
    const model = graph[namespace];
    if (model === undefined) return null;
    const where = ((node.$ as { where?: Record<string, unknown> } | undefined)?.where) ?? {};
    const key = where[model.partitionColumn];
    if (scalar(key)) {
      for (const bucket of bucketKeys(String(key), model.buckets)) shards.add(shardForKey(directory, bucket));
      continue;
    }
    const field = model.globalIndexes?.find((name) => scalar(where[name]));
    if (field === undefined) return null;
    const value = where[field] as string | number;
    const owner = shardForKey(directory, indexValueKey(namespace, field, value));
    const rows = await workspaceStub(env, owner).globalIndexRows({ model: namespace, field, value, limit: GLOBAL_INDEX_LOOKUP_LIMIT, epoch: directory.epoch }).catch(() => null);
    if (rows === null) return null;
    for (const row of rows) shards.add(shardForKey(directory, routingKey(row.rowKey, row.row, model.buckets)));
  }
  return [...shards];
}

async function queryFetch(env: Env, workspaceId: string, request: Request, graph: ReadGraph): Promise<Response> {
  const body = await request.text();
  return routeTwice(env, workspaceId, async (directory) => {
    if (directory.ranges.length === 1) return postTo(env, controlShard(directory), request, directory, body);
    let document: Record<string, Record<string, unknown>>;
    try {
      const parsed = JSON.parse(body) as { query?: unknown };
      if (typeof parsed.query !== "object" || parsed.query === null || Array.isArray(parsed.query)) return apiError(400, "invalid_envelope", 'Query request body requires a "query" object.');
      document = parsed.query as Record<string, Record<string, unknown>>;
      checkReadAcrossShards(graph, document);
    } catch (error) {
      if (error instanceof ReadRouteError) return apiError(409, error.code, error.message);
      return apiError(400, "invalid_envelope", "Request body must be valid JSON.");
    }
    let shards = shardsForQuery(directory, graph, document);
    if (shards.length > 1) {
      const narrowed = await shardsByGlobalIndex(env, directory, graph, document);
      if (narrowed !== null && narrowed.length < shards.length) shards = narrowed.length === 0 ? [controlShard(directory)] : narrowed;
    }
    if (shards.length === 1) return postTo(env, shards[0]!, request, directory, body);
    const payload = JSON.stringify({ query: shardDocument(document) });
    const responses = await Promise.all(shards.map((shard) => postTo(env, shard, request, directory, payload)));
    // A `moved` from any shard means the directory is stale: route again.
    const moved = responses.find((response) => movedEpoch(response) !== null);
    if (moved) {
      await Promise.all(responses.filter((response) => response !== moved).map((response) => response.body?.cancel()));
      return moved;
    }
    const answers: ShardAnswer[] = [];
    for (const response of responses) {
      // A refusal from any shard (a rule, a bad query) is the answer.
      if (!response.ok) return response;
      const answer = (await response.json()) as { ok?: boolean } & ShardAnswer;
      if (answer.ok !== true) return json(answer, 400);
      answers.push(answer);
    }
    return json({ ok: true, ...mergeAnswers(document, answers) });
  });
}

/**
 * A transaction, sent to the shard its rows live on. With one shard it goes
 * to that shard as it is. With several, the Worker reads the ops, finds the
 * one shard they all land on, and refuses a transaction that spans shards,
 * or that would move a row's partition key, before any shard sees it.
 */
async function transactFetch(env: Env, workspaceId: string, request: Request, placements: Placements): Promise<Response> {
  const body = await request.text();
  return routeTwice(env, workspaceId, async (directory) => {
    if (directory.ranges.length === 1) return postTo(env, controlShard(directory), request, directory, body);
    let envelope: { txId?: unknown; clientTxId?: unknown; issuedAt?: unknown; ops?: unknown; index?: unknown };
    try {
      envelope = JSON.parse(body) as typeof envelope;
      if (typeof envelope !== "object" || envelope === null || !Array.isArray(envelope.ops)) return apiError(400, "invalid_body", "A transaction needs an ops array.");
    } catch {
      return apiError(400, "invalid_body", "Request body must be JSON.");
    }
    if (isEngineOnlyEnvelope(envelope)) return apiError(400, "invalid_op", "A unique op, an index list or a hold's expiry is the engine's own; a client cannot send one.");
    const spread = typeof envelope.clientTxId === "string" ? envelope.clientTxId : crypto.randomUUID();

    // Unique values another shard keeps (tx-unique.ts): a shard that meets
    // one refuses with the list, and the write is sent again across shards
    // with an op for each value on the shard that keeps it. A row that
    // changed in between asks for another list; a few rounds settle it.
    let declared: UniqueEntry[] = [];
    for (let round = 0; ; round += 1) {
      let parts: Map<string, unknown[]>;
      try {
        parts = partsForOps(directory, placements, [...(envelope.ops as unknown[]), ...declared.map(uniqueOp)], spread);
      } catch (error) {
        if (!(error instanceof RouteError)) throw error;
        return apiError(400, error.code, error.message);
      }
      let refusal: { status: number; error: { code: string; message: string; index?: unknown } };
      if (parts.size === 1 && declared.length === 0) {
        const answer = await postTo(env, [...parts.keys()][0]!, request, directory, body);
        if (answer.status !== 409) return answer;
        const text = await answer.text();
        const parsed = (() => { try { return JSON.parse(text) as { error?: { code?: string; message?: string; index?: unknown } }; } catch { return null; } })();
        if (parsed?.error?.code !== "index_elsewhere") return new Response(text, { status: answer.status, headers: answer.headers });
        refusal = { status: 409, error: parsed.error as { code: string; message: string; index?: unknown } };
      } else {
        // Rows on several shards: all of them commit, or none (two-phase.ts).
        if (typeof envelope.txId !== "string" || envelope.txId.length === 0) return apiError(400, "invalid_envelope", "Transaction id must be a non-empty string.");
        if (envelope.clientTxId !== undefined && typeof envelope.clientTxId !== "string") return apiError(400, "invalid_envelope", "clientTxId must be a string.");
        const run = await runAcrossShards({
          envelope: { txId: envelope.txId, ...(envelope.clientTxId === undefined ? {} : { clientTxId: envelope.clientTxId as string }), ...(typeof envelope.issuedAt === "number" ? { issuedAt: envelope.issuedAt } : {}), ...(declared.length > 0 ? { index: declared } : {}) },
          parts,
          wholeOpsHash: opsHash(envelope.ops as unknown[]),
          claim: readTrustedRoleClaim(request, workspaceId),
          epoch: directory.epoch,
          stub: (shard) => workspaceStub(env, shard) as unknown as TxParticipant,
        });
        if (run.ok) return json({ ok: true, result: run.result });
        if ("moved" in run) return movedResponse(run.moved);
        if (run.error.code !== "index_elsewhere") {
          const response = json({ ok: false, error: run.error }, run.status);
          if (run.status === 503) response.headers.set("retry-after", "1");
          return response;
        }
        refusal = { status: run.status, error: run.error as { code: string; message: string; index?: unknown } };
      }
      const asked = Array.isArray(refusal.error.index) ? (refusal.error.index as UniqueEntry[]) : [];
      if (round >= 4 || asked.length === 0) {
        return json({ ok: false, error: { code: "conflict", message: "The rows this write changes kept changing while it was checked for unique values; send it again." } }, 409);
      }
      // What each shard said it needs replaces what it said before.
      const from = new Set(asked.map((entry) => entry.from));
      declared = [...declared.filter((entry) => !from.has(entry.from)), ...asked];
    }
  });
}

/**
 * Routes that answer for the shard they reach: an export, the log, metrics
 * and the webhook outbox are each one shard's. With several shards, an
 * answer from the control shard alone would pass for the whole workspace's,
 * so the caller names the shard.
 */
const PER_SHARD_ROUTES: ReadonlySet<string> = new Set(["/import", "/log", "/metrics", "/webhooks", "/webhooks/deliveries", "/webhooks/retry"]);

/** Viewers who miss the cache together, by cache key, wait for one run. */
const viewRuns = new Map<string, Promise<ViewAnswer>>();
let viewCache: ViewCache | null = null;

/** Tests give views a cache of their own; the edge cache otherwise. */
export function useViewCache(cache: ViewCache | null): void {
  viewCache = cache;
  viewRuns.clear();
}

/**
 * A published view (views.ts): the named query run as a guest, at most once
 * per interval for each parameter set, and the edge cache's copy between.
 */
async function publishedViewFetch(env: Env, workspaceId: string, name: string, url: URL, request: Request, queries: DeploymentConfig["queries"]): Promise<Response> {
  const query = Object.hasOwn(queries, name) ? queries[name] : undefined;
  if (query === undefined || query.publishedEveryMs === undefined) return apiError(404, "unknown_view", `There is no published view "${name}".`);
  const parsed = viewParams(query, url.searchParams);
  if ("error" in parsed) return apiError(400, "invalid_view_params", parsed.error);
  const maxAge = Math.max(1, Math.floor(query.publishedEveryMs / 1000));
  const cache = (viewCache ??= defaultViewCache());
  const key = viewCacheKey(url.host, workspaceId, name, parsed.params);
  const hit = await cache.match(key);
  if (hit !== null) return viewResponse(hit, maxAge, request.headers.get("if-none-match"), "hit");
  let run = viewRuns.get(key);
  if (run === undefined) {
    run = (async (): Promise<ViewAnswer> => {
      // Only a workspace that exists: an open route must not create objects.
      if ((await requireDataBucket(env).head(manifestKey(workspaceId))) === null) {
        const body = JSON.stringify({ ok: false, error: { code: "unknown_workspace", message: "No such workspace, or it has not saved anything yet." } });
        const answer = { status: 404, body, etag: "" };
        await cache.put(key, answer, Math.min(maxAge, 5));
        return answer;
      }
      const now = Math.floor(Date.now() / 1000);
      const claim = { sub: "__tapedb_public", workspaceId, role: WORKSPACE_ROLE_LEVELS.GUEST, iat: now, exp: now + 60 };
      const sent = JSON.stringify({ name, params: parsed.params });
      const inner = new Request(roomUrl("/sql"), { method: "POST", headers: { [TRUSTED_CLAIM_HEADER]: encodeTrustedRoleClaim(claim), "content-type": "application/json" }, body: sent });
      const response = await routeTwice(env, workspaceId, (directory) => directory.ranges.length > 1
        ? sqlFetch(env, inner, directory, queries, sent)
        : postTo(env, controlShard(directory), inner, directory, sent));
      const text = await response.text();
      let body = text;
      if (response.ok) {
        const answer = JSON.parse(text) as { data?: { rows?: unknown[] } };
        body = JSON.stringify({ ok: true, data: { rows: answer.data?.rows ?? [] }, view: { name, publishedAt: Date.now(), every: query.publishedEveryMs } });
      }
      const answer = { status: response.status, body, etag: response.ok ? await viewEtag(JSON.stringify(JSON.parse(body).data)) : "" };
      // A refusal is cached briefly, so a bad link cannot keep the shard busy;
      // a failure is not cached at all.
      if (response.status < 500) await cache.put(key, answer, response.ok ? maxAge : Math.min(maxAge, 5));
      return answer;
    })().finally(() => viewRuns.delete(key));
    viewRuns.set(key, run);
  }
  return viewResponse(await run, maxAge, request.headers.get("if-none-match"), "miss");
}

/**
 * A socket for a shard. A shard that holds as many sockets as `live.relayAt`
 * answers with the relay to use instead (live-relay.ts), and the upgrade is
 * sent there: it carries no body, so it can be sent twice.
 */
async function socketFetch(env: Env, shard: string, request: Request, directory: ShardDirectory): Promise<Response> {
  const first = await workspaceStub(env, shard).fetch(stampRequest(request, directory));
  const relay = first.status === 101 ? null : first.headers.get(RELAY_TO_HEADER);
  if (relay === null) return first;
  await first.body?.cancel();
  return workspaceStub(env, relay).fetch(stampRequest(request, directory));
}

/**
 * How much of a `t.stock()` quantity is left: every shard's part, added up.
 * Answered only when the shard that holds the row says the caller may read
 * it. While sales are moving amounts between shards the sum can be short by
 * what is in flight (`moving`); it is exact when they are not.
 */
async function stockFetch(env: Env, request: Request, directory: ShardDirectory, body: string): Promise<Response> {
  const responses = await Promise.all(shardsOf(directory).map((shard) => postTo(env, shard, request, directory, body)));
  const refused = responses.find((response) => !response.ok);
  if (refused) {
    await Promise.all(responses.filter((response) => response !== refused).map((response) => response.body?.cancel()));
    return refused;
  }
  let found = false;
  let left = 0;
  let moving = 0;
  let held = 0;
  for (const response of responses) {
    const answer = (await response.json()) as { stock?: { found?: boolean; left?: number; moving?: number; held?: number } };
    found ||= answer.stock?.found === true;
    left += answer.stock?.left ?? 0;
    moving += answer.stock?.moving ?? 0;
    held += answer.stock?.held ?? 0;
  }
  if (!found) return apiError(404, "not_found", "No such row, or it is not yours to read.");
  return json({ ok: true, stock: { left, moving, held } });
}

/**
 * A vector search across shards. The index is the workspace's, so every
 * shard asks it the same question and answers with the candidates whose rows
 * it holds; each row is on one shard, so together they are the answer one
 * shard would give. Rows are ordered by score and cut to the limit once.
 * With keyword recall and no reranker the score is a rank fused inside each
 * shard, so the merged order is approximate across shards.
 */
async function searchFetch(env: Env, request: Request, directory: ShardDirectory, body: string): Promise<Response> {
  const responses = await Promise.all(shardsOf(directory).map((shard) => postTo(env, shard, request, directory, body)));
  const refused = responses.find((response) => !response.ok);
  if (refused) {
    await Promise.all(responses.filter((response) => response !== refused).map((response) => response.body?.cancel()));
    return refused;
  }
  type Answer = { ok?: boolean; data: Record<string, Array<Record<string, unknown>>>; search?: { mode?: string; scores?: Record<string, number>; truncated?: boolean; reranked?: boolean } };
  const answers = (await Promise.all(responses.map((response) => response.json()))) as Answer[];
  let limit = 10;
  try {
    const asked = (JSON.parse(body) as { limit?: unknown }).limit;
    if (typeof asked === "number" && Number.isInteger(asked) && asked >= 1) limit = asked;
  } catch { /* every shard already refused a malformed body */ }
  const model = Object.keys(answers[0]?.data ?? {})[0] ?? "";
  const scores: Record<string, number> = {};
  for (const answer of answers) Object.assign(scores, answer.search?.scores ?? {});
  const rows = answers.flatMap((answer) => answer.data[model] ?? []).sort((a, b) => (scores[String(b.id)] ?? 0) - (scores[String(a.id)] ?? 0));
  const kept = rows.slice(0, limit);
  const first = answers[0]?.search ?? {};
  return json({
    ok: true,
    data: { [model]: kept },
    search: {
      ...first,
      scores: Object.fromEntries(kept.map((row) => [String(row.id), scores[String(row.id)] ?? 0])),
      truncated: rows.length > limit || answers.some((answer) => answer.search?.truncated === true),
      ...(first.reranked === undefined ? {} : { reranked: answers.every((answer) => answer.search?.reranked === true) }),
    },
  });
}

/** A row's audit history, from whichever shard holds the row (and so its history). */
async function historyFetch(env: Env, request: Request, directory: ShardDirectory): Promise<Response> {
  const responses = await Promise.all(shardsOf(directory).map((shard) => workspaceStub(env, shard).fetch(stampRequest(request, directory))));
  const refused = responses.find((response) => !response.ok);
  if (refused) {
    await Promise.all(responses.filter((response) => response !== refused).map((response) => response.body?.cancel()));
    return refused;
  }
  const entries: Array<{ seq: number; at: number }> = [];
  for (const response of responses) entries.push(...((await response.json()) as { data: Array<{ seq: number; at: number }> }).data);
  return json({ ok: true, data: entries.sort((a, b) => a.seq - b.seq || a.at - b.at) });
}

function resolveLive(options: DefineTapeDBOptions["live"]): { relayAt: number | null; relays: number } {
  const relayAt = options?.relayAt === false ? null : options?.relayAt ?? DEFAULT_RELAY_AT;
  const relays = options?.relays ?? DEFAULT_RELAYS;
  if (relayAt !== null && (!Number.isInteger(relayAt) || relayAt < 0)) throw new Error("live.relayAt is a whole number of sockets (0 sends every socket to a relay), or false.");
  if (!Number.isInteger(relays) || relays < 1 || relays > 1_024) throw new Error("live.relays is a whole number from 1 to 1,024.");
  return { relayAt, relays };
}

/** Each model's placement as a split records it: the column, with its buckets when it has them. */
function splitPlacements(graph: ReadGraph): SplitPlacements {
  return Object.fromEntries([["$gindex", "vkey"], ...Object.entries(graph).map(([model, info]) => [model,
    // A shard's pools of a t.stock() quantity have no hold and stay where they
    // are; a hold moves with its id, which is where the Worker sends it.
    model === "$stock" ? "hold"
      : info.buckets !== undefined ? { column: info.partitionColumn, buckets: info.buckets } : info.partitionColumn])]);
}

const AUTO_SPLIT_DEFAULTS = { atBytes: 4 * 1024 ** 3, atWritesPerSecond: 400, max: 64 } as const;

/** `defineTapeDB({ shards })`, checked against the schema at definition time. */
function resolveShards(options: DefineTapeDBOptions["shards"], graph: ReadGraph, queries: Record<string, unknown> | undefined): ShardsConfig {
  const placements = splitPlacements(graph);
  const problems = colocationProblems(graph);
  if (!options?.auto) return { placements, problems, auto: null };
  const asked = options.auto === true ? {} : options.auto;
  const auto = { ...AUTO_SPLIT_DEFAULTS, ...Object.fromEntries(Object.entries(asked).filter(([, value]) => value !== undefined)) };
  for (const [name, value] of Object.entries(auto)) {
    if (!Number.isFinite(value) || value <= 0) throw new Error(`tapedb: shards.auto.${name} must be a positive number.`);
  }
  if (!Number.isInteger(auto.max) || auto.max < 2) throw new Error("tapedb: shards.auto.max must be a whole number of at least 2.");
  if (problems.length > 0) throw new Error(`tapedb: shards.auto needs a schema whose rows can be placed: ${problems.join("; ")}.`);
  const named = Object.entries(queries ?? {}).filter(([, query]) => (query as { shards?: unknown }).shards === undefined).map(([name]) => name);
  if (named.length > 0) throw new Error(`tapedb: shards.auto needs every named SQL query to say how it runs across shards; ${named.join(", ")} ${named.length === 1 ? "does" : "do"} not. Add shards: { key } or shards: { merge } to sqlQuery().`);
  return { placements, problems, auto };
}

/**
 * A named SQL query over several shards. A statement sees one shard's rows,
 * so the schema says how it is to be run: on the shard that owns one of its
 * parameters (`shards: { key }`), or on every shard with the rows put
 * together (`shards: { merge }`). One that says neither is refused.
 */
async function sqlFetch(env: Env, request: Request, directory: ShardDirectory, queries: DeploymentConfig["queries"], body: string): Promise<Response> {
  let parsed: { name?: unknown; params?: Record<string, unknown> };
  try {
    parsed = JSON.parse(body) as typeof parsed;
  } catch {
    return apiError(400, "invalid_envelope", "Request body must be valid JSON.");
  }
  const name = typeof parsed?.name === "string" ? parsed.name : "";
  const query = Object.hasOwn(queries, name) ? queries[name] : undefined;
  // An unknown query gets the room's own answer.
  if (!query) return postTo(env, controlShard(directory), request, directory, body);
  const across = query.shards;
  if (across === undefined) {
    return apiError(409, "sql_across_shards", `"${name}" reads one shard, and this workspace has several. Say how it runs across them in the schema: sqlQuery({ shards: { key: "<param>" } }) for a query of one partition key, or { merge: { orderBy, limit } } to put every shard's rows together.`);
  }
  if ("key" in across) {
    const value = parsed.params?.[across.key];
    if (typeof value !== "string" && typeof value !== "number") return apiError(400, "invalid_query_params", `"${name}" is routed by its "${across.key}" parameter, which must be a string or a number.`);
    return postTo(env, shardForKey(directory, String(value)), request, directory, body);
  }
  const responses = await Promise.all(shardsOf(directory).map((shard) => postTo(env, shard, request, directory, body)));
  const refused = responses.find((response) => !response.ok);
  if (refused) {
    await Promise.all(responses.filter((response) => response !== refused).map((response) => response.body?.cancel()));
    return refused;
  }
  let rows = (await Promise.all(responses.map((response) => response.json() as Promise<{ data: { rows: Record<string, unknown>[] } }>))).flatMap((answer) => answer.data.rows);
  const order = across.merge.orderBy;
  if (order && Object.keys(order).length > 0) rows = [...rows].sort((a, b) => compareBy(a, b, order));
  if (across.merge.limit !== undefined) rows = rows.slice(0, across.merge.limit);
  return json({ ok: true, data: { rows } });
}

/** One export of every shard, joined into the format of a single shard's (export-merge.ts). */
async function exportFetch(env: Env, request: Request, directory: ShardDirectory, placements: Placements): Promise<Response> {
  const control = controlShard(directory);
  const shards = [control, ...shardsOf(directory).filter((shard) => shard !== control)];
  // The pools first, while they are small to hold: the rows stream after.
  let fold: StockFold = new Map();
  if (Object.values(placements).some((placement) => placement.stock !== undefined)) {
    const ledgers = await Promise.all(shards.map(async (shard) => ({ shard, ledger: await workspaceStub(env, shard).stockLedger() })));
    const parts = ledgers.flatMap(({ ledger }) => ledger.pools);
    // An amount in flight is counted where it is: on the giver until the
    // shard it went to has added it to a pool.
    const flying = new Map<string, StockLedger["flying"]>();
    for (const { ledger } of ledgers) for (const transfer of ledger.flying) flying.set(transfer.to, [...(flying.get(transfer.to) ?? []), transfer]);
    for (const [to, transfers] of flying) {
      const taken = new Set(shards.includes(to) ? await workspaceStub(env, to).stockAccepted(transfers.map((transfer) => transfer.id)) : []);
      parts.push(...transfers.filter((transfer) => !taken.has(transfer.id)));
    }
    fold = stockFold(parts);
  }
  const responses = await Promise.all(shards.map((shard) => workspaceStub(env, shard).fetch(stampRequest(request, directory))));
  const refused = responses.find((response) => !response.ok || response.body === null);
  if (refused) {
    await Promise.all(responses.filter((response) => response !== refused).map((response) => response.body?.cancel()));
    return refused;
  }
  return new Response(mergeExports(responses.map((response) => response.body!), fold), {
    headers: { "content-type": "application/x-ndjson; charset=utf-8", "cache-control": "no-store" },
  });
}

/**
 * Splits a shard (ADR 0002, step 4b): `{ shard?, at? }`, the control shard
 * and the middle of its range by default. The shard runs the split itself;
 * asked again after one stopped part-way, it resumes. The Worker first
 * refuses a schema whose relations could join rows on different shards.
 */
async function splitFetch(env: Env, workspaceId: string, request: Request, graph: ReadGraph): Promise<Response> {
  let body: { shard?: unknown; at?: unknown };
  try {
    const text = await request.text();
    body = text.trim() === "" ? {} : (JSON.parse(text) as typeof body);
    if (typeof body !== "object" || body === null || Array.isArray(body)) throw new Error();
  } catch {
    return apiError(400, "invalid_body", 'Send {"shard"?: <shard name>, "at"?: <hash>} as JSON.');
  }
  const shard = body.shard === undefined ? workspaceId : body.shard;
  if (typeof shard !== "string" || parseShardName(shard)?.workspaceId !== workspaceId) return apiError(400, "invalid_split", '"shard" must be a shard name of this workspace.');
  if (body.at !== undefined && !Number.isInteger(body.at)) return apiError(400, "invalid_split", '"at" must be a whole number in the hash space.');
  const problems = colocationProblems(graph);
  if (problems.length > 0) return apiError(409, "split_unsupported", `This workspace cannot be split yet: ${problems.join("; ")}.`);
  const placements = splitPlacements(graph);
  let result: Awaited<ReturnType<WorkspaceRoom["splitShard"]>>;
  try {
    result = await workspaceStub(env, shard).splitShard({ placements, ...(body.at === undefined ? {} : { at: body.at as number }) });
  } catch (error) {
    // The split keeps its progress in the shard; asking again resumes it.
    const response = apiError(503, "shard_splitting", `The split stopped (${error instanceof Error ? error.message : String(error)}); ask again to resume it.`);
    response.headers.set("retry-after", "2");
    return response;
  }
  if (!result.ok) {
    const status = result.code === "invalid_split" || result.code === "directory_invalid" ? 400 : result.code === "shard_splitting" ? 503 : 409;
    return apiError(status, result.code, result.message);
  }
  await workerRouter(env).fresh(workspaceId);
  return json({ ok: true, shard: result.shard, moved: result.moved, fenceMs: result.fenceMs, ...(result.phases ? { phases: result.phases } : {}), epoch: result.directory.epoch, ranges: result.directory.ranges });
}

function workspaceStub(env: Env, workspaceId: string): DurableObjectStub<WorkspaceRoom> {
  let namespace = env.WORKSPACE;
  if (env.TAPEDB_JURISDICTION) {
    try {
      namespace = env.WORKSPACE.jurisdiction(env.TAPEDB_JURISDICTION as DurableObjectJurisdiction);
    } catch (error) {
      // Plain `wrangler dev`: workerd has no jurisdictions. `tapedb dev` clears the var.
      throw new Error(`TAPEDB_JURISDICTION is "${env.TAPEDB_JURISDICTION}" but this runtime has no jurisdictions (${error instanceof Error ? error.message : String(error)}). Run locally with \`npx tapedb-cli dev\`, which leaves it out.`);
    }
  }
  return namespace.get(namespace.idFromName(workspaceId));
}

/**
 * Calls the Durable Object directly with a trusted claim. Used for the file
 * metadata index, which lives in the workspace's SQLite next to the data, not
 * in R2.
 */
async function callRoom(
  env: Env,
  workspaceId: string,
  path: string,
  init: RequestInit,
  trustedClaim: string
): Promise<Response> {
  const headers = forwardableHeaders(init.headers);
  headers.set(TRUSTED_CLAIM_HEADER, trustedClaim);

  const queryAt = path.indexOf("?");
  const request = new Request(queryAt === -1 ? roomUrl(path) : roomUrl(path.slice(0, queryAt), path.slice(queryAt)), {
    ...init,
    headers,
  });

  return shardFetch(env, workspaceId, request);
}

/**
 * The studio `tapedb dev` started, when this is that local dev run: dev claims
 * on in code and in the environment, not production, and a loopback address,
 * so `/` never redirects anywhere else.
 */
function localStudio(env: Env, devClaims: boolean): string | null {
  if (!devClaims || env.TAPEDB_DEV_CLAIMS !== "true" || env.ENVIRONMENT === "production") return null;
  try {
    const studio = new URL(env.TAPEDB_STUDIO_URL ?? "");
    const loopback = ["127.0.0.1", "localhost", "[::1]"].includes(studio.hostname);
    return studio.protocol === "http:" && loopback ? studio.href : null;
  } catch {
    return null;
  }
}

const WORKSPACES_WAIT_MS = 25_000;
const WORKSPACES_POLL_MS = 500;

/** Where `tapedb dev` notes the workspaces the app opened; never written deployed. */
const LOCAL_WORKSPACES = "dev/workspaces/";

async function noteLocalWorkspace(bucket: R2Bucket, request: { json(): Promise<unknown> }): Promise<void> {
  const body = (await request.json().catch(() => null)) as { workspaceId?: unknown } | null;
  const id = body?.workspaceId;
  if (typeof id === "string" && isWorkspaceId(id)) await bucket.put(`${LOCAL_WORKSPACES}${id}`, "");
}

/**
 * The local workspaces, most recently opened or written first: those the app
 * opened during `tapedb dev`, and those with data in the bucket.
 */
async function localWorkspaces(bucket: R2Bucket): Promise<Array<{ id: string; updatedAt: number | null }>> {
  const seen = new Map<string, number | null>();
  const note = (id: string, at: number | null) => {
    if (!isWorkspaceId(id)) return;
    const known = seen.get(id) ?? null;
    seen.set(id, at === null ? known : Math.max(known ?? 0, at));
  };
  for (const [prefix, delimiter] of [[LOCAL_WORKSPACES, undefined], ["ws/", "/"]] as const) {
    let cursor: string | undefined;
    do {
      const page = await bucket.list({ prefix, ...(delimiter ? { delimiter } : {}), ...(cursor ? { cursor } : {}) });
      for (const object of page.objects) note(object.key.slice(prefix.length), object.uploaded.getTime());
      for (const found of page.delimitedPrefixes ?? []) note(found.slice(prefix.length, -1), null);
      cursor = page.truncated ? page.cursor : undefined;
    } while (cursor && seen.size < 1000);
  }
  const listed = await Promise.all([...seen].map(async ([id, at]) => {
    const manifest = await bucket.head(`ws/${id}/manifest.json`);
    return { id, updatedAt: Math.max(at ?? 0, manifest ? manifest.uploaded.getTime() : 0) || null };
  }));
  return listed.sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0));
}

export function defineTapeDB(options: DefineTapeDBOptions): TapeDBWorker {
  const { schema, devClaims = false, migrations } = options;
  const usesUsers=schema.registry.namespaces.some(namespace=>namespace.apiName==="$users");
  if(usesUsers&&!options.auth)throw new Error("$users requires built-in auth.");
  if(options.auth && options.identity)throw new Error("Use auth or identity, not both.");
  // Validated once, when the Worker is defined.
  const claimLimits = resolveClaimLimits(options.identity?.limits);
  // Each model's partition column, for routing transactions (ADR 0002). A
  // schema from before partitionBy has no graph entry for it: placed by id.
  const graph = (schema as { graph?: Record<string, { partitionColumn?: string; buckets?: number; scalars?: Record<string, { stock?: boolean; globalIndex?: boolean }> }> }).graph ?? {};
  const placements: Placements = {
    // Global index entries are placed by their value's key (tx-unique.ts).
    $gindex: { partitionColumn: "vkey" },
    ...Object.fromEntries(Object.entries(graph).map(([key, info]) => {
      const stock = Object.entries(info.scalars ?? {}).filter(([, scalar]) => scalar.stock).map(([field]) => field);
      return [key, { partitionColumn: info.partitionColumn ?? "id", ...(info.buckets !== undefined ? { buckets: info.buckets } : {}), ...(stock.length > 0 ? { stock } : {}) }];
    })),
  };
  const readGraph = Object.fromEntries(Object.entries(graph).map(([key, info]) => [key, { partitionColumn: info.partitionColumn ?? "id", ...(info.buckets !== undefined ? { buckets: info.buckets } : {}), globalIndexes: Object.entries(info.scalars ?? {}).filter(([, scalar]) => scalar.globalIndex).map(([field]) => field), relations: (info as { relations?: ReadGraph[string]["relations"] }).relations ?? {} }])) as ReadGraph;

  // One schema per Worker instance. Installed at module evaluation, before any
  // request or Durable Object is constructed.
  configureRegistry(schema.registry);
  configureMigrations(
    migrations === undefined ? schema.migrations : [schema.migrations[0], ...migrations]
  );
  configurePermissions(schema.permissions);
  configureRetention(options.retention);

  // This deployment's own settings, built once from its options and handed to
  // every room it constructs. They are values, not module globals: a second
  // deployment in the same process (a test, `@tapedb/tapedb/backend` in Node)
  // cannot change this one's audit flag, file rules, realtime caps, webhooks or
  // log part size. Validated here, so a bad option fails at definition time.
  const extensions = resolveExtensions(options.extensions);
  const config: DeploymentConfig = deploymentConfig({
    audit: options.audit === true,
    files: resolveFileRules(schema.files),
    realtime: resolveRealtime(options.realtime, options.topics),
    // An extension's change handler is one more endpoint in the same outbox,
    // addressed `tapedb-extension:<name>`; the room calls it instead of posting.
    webhooks: resolveWebhooks([
      ...(options.webhooks ?? []),
      ...extensions.list.flatMap((ext) =>
        ext.changes
          ? [{ url: `${EXTENSION_SCHEME}${ext.name}`, events: ext.changes.events ?? ["create", "update", "delete"], ...(ext.changes.models ? { models: ext.changes.models } : {}), secret: "in-process" }]
          : []
      ),
    ]),
    extensionHandlers: extensions.handlers,
    shards: resolveShards(options.shards, readGraph, (schema as { queries?: Record<string, unknown> }).queries),
    live: resolveLive(options.live),
    vectorize: resolveVectorize(options.vectorize),
    queries: resolveQueries(
      (schema as { queries?: Parameters<typeof resolveQueries>[0] }).queries,
      (name) => role(name as RoleName).level,
      prepareSql
    ),
  });
  // Refused here, when the Worker is defined, rather than on the first write.
  // Each room resolves its own copy from these options; nothing is shared.
  resolveWriteLimits(options.limits?.writes);
  // The admin API's token: refused here when it is a string and too short, so
  // a mistyped secret fails at deploy rather than on the first backend call.
  const httpApi = resolveHttpApi(options.http);

  /** What an extension may use: this deployment, in process. */
  const extensionContext = (env: Env, ctx: ExecutionContext): ExtensionContext => ({
    fetch: (request) => worker.fetch(request, env, ctx),
    signClaim: async (workspaceId, as) =>
      (await signRoleClaim(env.TAPEDB_CLAIM_SECRET as string, { sub: as.sub, workspaceId, role: as.role as never, ttlSeconds: as.ttlSeconds ?? 60 })).token,
    verifyClaim: async (token, workspaceId) => {
      const bare = token?.replace(/^Bearer\s+/i, "");
      if (!bare) return null;
      try {
        const claim = await verifyRoleClaim(bare, env, workspaceId);
        return { sub: claim.sub, role: claim.role, workspaceId: claim.workspaceId };
      } catch {
        return null;
      }
    },
  });

  const worker = {
    async scheduled(controller: ScheduledController, env: Env, ctx: ExecutionContext): Promise<void> {
      for (const ext of extensions.list) {
        if (ext.scheduled) await ext.scheduled(controller, env, ctx, extensionContext(env, ctx));
      }
    },
    async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
      try {
        return await worker.handle(request, env, ctx);
      } catch (error) {
        const answer = transientShardAnswer(error);
        if (answer !== null) return answer;
        throw error;
      }
    },
    async handle(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
      if (!registryConfigured()) {
        return apiError(500, "engine_not_configured", "Call defineTapeDB({ schema }) first.");
      }

      const url = new URL(request.url);
      const auth=typeof options.auth==='function'?options.auth(env,request):options.auth;
      const identity=auth?authIdentity(auth,request,env,usesUsers):options.identity;
      if(auth && (url.pathname==='/api/auth' || url.pathname.startsWith('/api/auth/')))return auth.handler(request);
      if(auth && options.authPage){const page=serveAuthPage(request,options.authPage);if(page)return page;}
      if(auth && url.pathname==='/auth' && options.studio)return options.studio.serve(new Request(new URL('/_tapedb/studio/users'+url.search,url),request));
      if(auth && (url.pathname==='/_tapedb/workspaces' || url.pathname==='/_tapedb/auth/members' || url.pathname==='/_tapedb/auth/invites' || url.pathname.startsWith('/_tapedb/auth/invites/')))return authManagement(request,env,auth);

      if(url.pathname==='/_tapedb/dev/emails'){
        if(request.method!=='GET'||env.ENVIRONMENT==='production'||env.TAPEDB_DEV_CLAIMS!=='true'||!['localhost','127.0.0.1','[::1]'].includes(url.hostname))return apiError(404,"no_route","No route.");
        return json({emails:capturedEmails()});
      }
      if (url.pathname === "/status" || url.pathname === "/health") {
        return json({ ok: true, service: "tapedb", ...(auth?{auth:true}:{}) });
      }

      if(auth && options.studio && (url.pathname==='/_tapedb/studio' || url.pathname==='/_tapedb/studio/' || url.pathname==='/_tapedb/studio/users')){
        if(!await auth.api.getSession({headers:request.headers}))return Response.redirect(new URL('/auth?returnTo='+encodeURIComponent(url.pathname+url.search),url).href,302);
      }
      if (url.pathname === "/" && request.method === "GET") {
        const studio = localStudio(env, devClaims);
        if (studio && !auth) return Response.redirect(studio, 302);
        // With the studio on, the Worker's own address opens it.
        if (options.studio) return Response.redirect(new URL("/_tapedb/studio", url).href, 302);
      }

      // The studio's workspace picker, during `tapedb dev` only.
      if (url.pathname === "/_tapedb/workspaces" && request.method === "GET" && localStudio(env, devClaims)) {
        // `?known=<count>`: answer when the list grows past that, or after 25 s, so
        // the studio waits for the first workspace with one request, not a stream.
        if (!env.DATA) return apiError(404, "no_route", "This deployment does not keep a workspace directory.");
        const known = Number(url.searchParams.get("known"));
        let workspaces = await localWorkspaces(env.DATA);
        if (url.searchParams.has("known") && Number.isFinite(known)) {
          for (const deadline = Date.now() + WORKSPACES_WAIT_MS; workspaces.length <= known && Date.now() < deadline; ) {
            await new Promise((resolve) => setTimeout(resolve, WORKSPACES_POLL_MS));
            workspaces = await localWorkspaces(env.DATA);
          }
        }
        return json({ workspaces });
      }

      if (options.studio && (url.pathname === "/_tapedb/studio" || url.pathname.startsWith("/_tapedb/studio/"))) {
        return options.studio.serve(request);
      }

      if (url.pathname === "/_tapedb/claim") {
        const opened = localStudio(env, devClaims) ? request.clone() : null;
        const claimed = await handleClaimRequest(request, {
          env,
          identity,
          devClaims:auth?false:devClaims,
          ...(claimLimits.ip || claimLimits.subject ? { limit: (kind, value) => takeClaimToken(env, claimLimits, kind, value) } : {}),
        });
        // During `tapedb dev`, note the workspace so the studio lists it before its first flush.
        if (opened && claimed.ok && env.DATA) await noteLocalWorkspace(env.DATA, opened);
        return claimed;
      }

      // The admin HTTP API. Off unless `http` is configured: without it these
      // paths fall through to the 404 below, so an API nobody enabled cannot
      // be probed for.
      if (httpApi !== undefined && url.pathname.startsWith(ADMIN_PREFIX)) {
        return handleAdminRequest({
          request,
          env,
          http: httpApi,
          callRoom: (workspaceId, path, body, claim) =>
            callRoom(
              env,
              workspaceId,
              path,
              { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) },
              encodeTrustedRoleClaim(claim)
            ),
        });
      }

      if (!url.pathname.startsWith(`${ENGINE_PREFIX}/`)) {
        // Routes TapeDB does not own go to the extensions, in order.
        for (const ext of extensions.list) {
          if (!ext.fetch) continue;
          const answered = await ext.fetch(request, env, ctx, extensionContext(env, ctx));
          if (answered) return answered;
        }
        await discardBody(request);
        return apiError(404, "no_route", `No route for ${request.method} ${url.pathname}.`);
      }

      const rest = url.pathname.slice(ENGINE_PREFIX.length + 1);
      const slash = rest.indexOf("/");
      const workspaceId = slash === -1 ? rest : rest.slice(0, slash);
      const roomPath = slash === -1 ? "/" : rest.slice(slash);

      if (!isWorkspaceId(workspaceId)) {
        await discardBody(request);
        return apiError(400, "invalid_workspace_id", "Workspace id must be a UUID.");
      }
      // An empty segment ("//") would let one route stand in for another
      // that the Worker keeps internal. No room route has one; a file path
      // may, and is passed to the byte routes as data, never as the path.
      if (!roomPath.startsWith("/files/") && roomPath.includes("//")) {
        await discardBody(request);
        return apiError(404, "no_route", `No route for ${request.method} ${url.pathname}.`);
      }

      // A published view is the one engine route without a claim (views.ts).
      if (roomPath.startsWith("/views/")) {
        await discardBody(request);
        if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: { "access-control-allow-origin": "*", "access-control-allow-methods": "GET, HEAD", "access-control-allow-headers": "if-none-match", "access-control-max-age": "86400" } });
        if (request.method !== "GET" && request.method !== "HEAD") return apiError(405, "method_not_allowed", "Read a view with GET.");
        let name: string;
        try { name = decodeURIComponent(roomPath.slice("/views/".length)); } catch { return apiError(404, "unknown_view", "No such view."); }
        return publishedViewFetch(env, workspaceId, name, url, request, config.queries);
      }

      // Every engine route needs a verified claim before a Durable Object is
      // touched: addressing one by name creates it, runs its migrations and
      // checks R2 for a recovery, so an open route would let anyone create
      // objects for any UUID. The Worker's own /status answers health checks.
      let trustedClaim: string | null = null;
      let role: number = WORKSPACE_ROLE_LEVELS.GUEST;

      {
        try {
          const claim = await authenticateEngineRequest(request, env, workspaceId);
          role = claim.role;
          trustedClaim = encodeTrustedRoleClaim(claim);
          if (roomPath === "/move") {
            if (request.method !== "POST") return apiError(405, "method_not_allowed", "Move a workspace with POST.");
            if (role < WORKSPACE_ROLE_LEVELS.OWNER) return apiError(403, "insufficient_role", "Only an owner can move a workspace.");
            if ((await workerRouter(env).fresh(workspaceId)).ranges.length > 1) {
              await discardBody(request);
              return apiError(409, "move_across_shards", "Moving a workspace to another jurisdiction moves one shard, and this workspace has several; a move of every shard is not built yet.");
            }
            return callRoom(env, workspaceId, "/move/run", { method: "POST", body: request.body, duplex: "half" } as RequestInit, trustedClaim);
          }

          if (roomPath.startsWith("/move/") || roomPath.startsWith("/storage/")) return apiError(404, "not_found", "No public route.");
          if (env.TAPEDB_MOVE_FROM !== undefined && (await readMove(requireDataBucket(env), workspaceId))?.state !== "ready") {
            env = sourceEnvironment(env);
            const state = await readMove(requireDataBucket(env), workspaceId);
            const read = request.method === "GET" || request.method === "HEAD" || roomPath === "/query" || roomPath === "/sql";
            if (state?.state === "frozen" && !read) return apiError(409, "workspace_moving", "Writes resume after the move.");
          }


          // The file index is written only by the byte routes below, which
          // check roles and keep index and bytes in step. A client may list
          // it with the role that reads files, and nothing else.
          if (roomPath === "/files") {
            if (request.method !== "GET") {
              await discardBody(request);
              return apiError(405, "method_not_allowed", "The file index changes only through uploads and deletes under /files/<path>.");
            }
            // With file rules the room lists only what the caller may read.
            if (!fileRulesConfigured(config.files) && role < WORKSPACE_ROLE_LEVELS.MEMBER) {
              return apiError(403, "insufficient_role", "Insufficient role to list files.");
            }
          }

          if (roomPath.startsWith("/files/")) {
            return callRoom(env, workspaceId, `/storage/${roomPath.slice("/files/".length)}${url.search}`, {
              method: request.method,
              headers: request.headers,
              ...(request.method === "GET" || request.method === "HEAD" ? {} : { body: request.body }),
            }, trustedClaim);
          }
        } catch (error) {
          await discardBody(request);
          if (error instanceof ClaimError) {
            const status = error.code === "wrong_workspace" ? 403 : 401;
            return apiError(status, error.code, error.message);
          }
          throw error;
        }
      }

      const forwarded = roomRequest(request, roomPath);
      if (trustedClaim !== null) forwarded.headers.set(TRUSTED_CLAIM_HEADER, trustedClaim);

      // Shards (ADR 0002). Every shard learns the workspace's shard count, and
      // a client that wants one shard (its live query covers several) names it.
      if (roomPath === "/shards/split") {
        if (request.method !== "POST") { await discardBody(request); return apiError(405, "method_not_allowed", "Split a shard with POST."); }
        if (role < WORKSPACE_ROLE_LEVELS.OWNER) { await discardBody(request); return apiError(403, "insufficient_role", "Only an owner can split a shard."); }
        return splitFetch(env, workspaceId, request, readGraph);
      }
      if (roomPath === "/shards") {
        await discardBody(request);
        if (request.method !== "GET") return apiError(405, "method_not_allowed", "Read the shard directory with GET.");
        // The client routes its live queries by this answer alone, so it is
        // read from the source, not from a copy that may assume one shard.
        const fresh = await workerRouter(env).fresh(workspaceId);
        return json({ ok: true, workspaceId, epoch: fresh.epoch, ranges: fresh.ranges });
      }
      const router = workerRouter(env);
      let directory = await router.directory(workspaceId);
      const pinned = url.searchParams.get("shard");
      if (pinned !== null && !shardsOf(directory).includes(pinned)) {
        // This isolate may still assume one shard; read the stored directory before refusing.
        directory = await router.fresh(workspaceId);
        if (!shardsOf(directory).includes(pinned)) {
          await discardBody(request);
          return apiError(400, "unknown_shard", `"${pinned}" is not a shard of this workspace (directory epoch ${directory.epoch}); read /shards again.`);
        }
      }

      let searchBody: string | undefined;
      let sqlBody: string | undefined;
      let stockBody: string | undefined;
      const dispatch = async (routed: ShardDirectory): Promise<Response> => {
        if (roomPath === "/websocket") return socketFetch(env, pinned ?? controlShard(routed), forwarded, routed);
        if (pinned !== null) return workspaceStub(env, pinned).fetch(stampRequest(forwarded, routed));
        if (roomPath === "/transact" && request.method === "POST") return transactFetch(env, workspaceId, forwarded, placements);
        if (roomPath === "/query" && request.method === "POST") return queryFetch(env, workspaceId, forwarded, readGraph);
        if (roomPath === "/search" && request.method === "POST") {
          // Read here, so the search can be sent again after a `moved`, and to every shard.
          searchBody ??= await forwarded.text();
          return routed.ranges.length > 1 ? searchFetch(env, forwarded, routed, searchBody) : postTo(env, controlShard(routed), forwarded, routed, searchBody);
        }
        if (roomPath === "/stock" && request.method === "POST") return stockFetch(env, forwarded, routed, (stockBody ??= await forwarded.text()));
        if (routed.ranges.length > 1) {
          if (roomPath === "/sql" && request.method === "POST") return sqlFetch(env, forwarded, routed, config.queries, (sqlBody ??= await forwarded.text()));
          if (roomPath === "/history" && request.method === "GET") return historyFetch(env, forwarded, routed);
          if (roomPath === "/export" && request.method === "GET") return exportFetch(env, forwarded, routed, placements);
          if (PER_SHARD_ROUTES.has(roomPath) || roomPath.startsWith("/vector/")) {
            await discardBody(request);
            return apiError(409, "shard_required", `${roomPath} answers for one shard, and this workspace has ${shardsOf(routed).length}. Add ?shard=<name> for each shard that GET /shards lists.`);
          }
        }
        return workspaceStub(env, controlShard(routed)).fetch(stampRequest(forwarded, routed));
      };

      // A shard that answers `moved` knows a newer directory than this
      // isolate: read it and decide again, since the newer one may route the
      // request elsewhere or refuse it. Only a request without a body can be
      // sent twice; the client retries the others.
      const first = await dispatch(directory);
      const epoch = movedEpoch(first);
      if (epoch === null) return first;
      router.invalidate(workspaceId, epoch);
      if (forwarded.body !== null && searchBody === undefined && sqlBody === undefined) return first;
      await first.body?.cancel();
      return dispatch(await router.directory(workspaceId));
    },
  };

  /**
   * This deployment's room: the engine's class with this deployment's
   * configuration and limits attached. A module-level variable would let two
   * deployments — or two rooms — in one process share one audit flag, one rule
   * set and one budget, so both travel with the class.
   */
  class ConfiguredWorkspaceRoom extends WorkspaceRoom {
    constructor(context: DurableObjectState, environment: Env, roomOptions: WorkspaceRoomOptions = {}) {
      super(context, environment, {
        ...roomOptions,
        config: roomOptions.config ?? config,
        ...(options.limits === undefined ? {} : { limits: options.limits }),
      });
    }
  }

  return { WorkspaceRoom: ConfiguredWorkspaceRoom, AuthRoom, worker };
}

// The public surface of `@tapedb/tapedb/worker`; see API.md. Everything else in this
// module (trusted-claim plumbing, dev claims, the room class itself) is
// internal: the Durable Object class reaches the Worker as
// `defineTapeDB(...).WorkspaceRoom`.
export { ClaimError, verifyRoleClaim };
export { signRoleClaim } from "../mint";
export type { ClaimIdentity } from "../mint";
export type { ClaimLimit, ClaimLimits } from "../engine/claim-limits";
export type { TopicAction, TopicAuthorizer, TopicOptions } from "../engine/topics";
export type { WebhookEvent, WebhookEventPayload, WebhookOptions } from "../engine/webhooks";
export type { ExtensionChanges, ExtensionContext, TapeDBExtension } from "./extensions";
export type {
  VectorIndex,
  VectorIndexDescription,
  VectorIndexMutation,
  VectorMatch,
  VectorQueryOptions,
  VectorQueryResult,
  VectorRecord,
  VectorizeOptions,
} from "../engine/vector-index";
export type { LimitsOptions, WriteLimit, WriteLimitsOptions } from "../engine/rate-limits";
export type { HttpApiOptions, HttpApiToken } from "./admin";
export type {
  RealtimeAuthorizeContext,
  RealtimeAuthorizer,
  RealtimeKind,
  RealtimeOptions,
} from "../engine/topics";
export { WORKSPACE_ROLE_LEVELS };
export type { Env, TapeDBSchema, BundledWorkspaceMigration };

// A named type for downstream declaration emission; no runtime room export.
export type { WorkspaceRoom as TapeDBRoom };

export { AuthRoom };
export type { TapeDBAuthServer } from "../auth/server";

export type { TapeDBAuthPage } from "../auth/page";
