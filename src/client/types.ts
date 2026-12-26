import type { StorageClient } from "./storage-client";

/**
 * Types for the client runtime: engine query documents, wire ops, outbox
 * entries and the runtime facade the model client drives. They mirror the
 * engine's wire contracts without importing the engine, so the client bundle
 * stays free of server code.
 */

// ---- Schema builders -------------------------------------------------------

export type AttributeType =
  | "string"
  | "number"
  | "boolean"
  | "date"
  | "json"
  | "vector"
  | "any";

export interface AttributeDefinition<T = unknown> {
  readonly type: AttributeType;
  readonly isOptional: boolean;
  readonly isIndexed: boolean;
  readonly isUnique: boolean;
  optional(): AttributeDefinition<T>;
  indexed(): AttributeDefinition<T>;
  unique(): AttributeDefinition<T>;
}

export interface EntityDefinition {
  readonly type: "entity";
  readonly attrs: Record<string, AttributeDefinition<unknown>>;
}

export interface LinkSide {
  on: string;
  has: "one" | "many";
  label: string;
}

export interface LinkDefinition {
  forward: LinkSide;
  reverse: LinkSide;
}

export interface SchemaDefinition {
  entities: Record<string, EntityDefinition>;
  links: Record<string, LinkDefinition>;
}

// ---- Engine query documents ------------------------------------------------

export type QueryScalar = string | number | boolean | null;

export interface QueryComparison {
  $ne?: QueryScalar;
  $in?: QueryScalar[];
  $nin?: QueryScalar[];
  $gt?: QueryScalar;
  $gte?: QueryScalar;
  $lt?: QueryScalar;
  $lte?: QueryScalar;
}

export type QueryWhereValue = QueryScalar | QueryComparison;

export interface QueryWhere {
  [attribute: string]: QueryWhereValue | QueryWhere | QueryWhere[] | undefined;
  $or?: QueryWhere[];
  $and?: QueryWhere[];
  $not?: QueryWhere;
}

export interface QueryOptions {
  where?: QueryWhere;
  order?: Record<string, "asc" | "desc">;
  limit?: number;
  /**
   * Opaque cursor from a previous page's `pageInfo[namespace].nextCursor`.
   * The engine requires an explicit `order`, because a cursor is only
   * meaningful against a total order. `db.loadMore()` sends this for you.
   */
  after?: string;
  /** Top level only: report the total matching rows as `pageInfo[ns].count`. */
  count?: boolean;
}

export interface QueryNode {
  $?: QueryOptions;
  [link: string]: unknown;
}

export type QueryDocument = Record<string, QueryNode>;

/** One entity as returned by the engine. Nested links are plain properties. */
export type QueryEntity = Record<string, unknown>;

/** Result payload keyed by the requested top-level namespace names. */
export type QueryResult = Record<string, QueryEntity[]>;

export interface QueryError {
  code: string;
  message: string;
}

/** Truncation metadata the engine reports per namespace. */
export interface PageInfo {
  /** The effective limit, or null when the namespace is uncapped. */
  limit: number | null;
  /** Rows the engine returned after row-level view rules, not rows read. */
  returned: number;
  hasMore: boolean;
  /**
   * Opaque keyset cursor for the next page. Emitted only when `hasMore` is
   * true and the query has an explicit `order`; `db.loadMore()` passes it back
   * as `$: { after }`.
   */
  nextCursor?: string;
  /** Total matching rows, when the query asked for `count`. */
  count?: number;
  /** The groups, when the query asked for `aggregate`. */
  aggregate?: AggregateGroup[];
}

/** One group of an aggregate, as the engine reports it. */
export interface AggregateGroup {
  /** The group's key values; empty without a groupBy. */
  key: Record<string, unknown>;
  count?: number;
  countOf?: Record<string, number>;
  sum?: Record<string, number | null>;
  avg?: Record<string, number | null>;
  min?: Record<string, unknown>;
  max?: Record<string, unknown>;
}

export type QueryPageInfo = Record<string, PageInfo>;

/**
 * A nearest-neighbour search request, as the client sends it.
 *
 * Mirrors the engine's contract without importing it, like the rest of this
 * file. `vector` is the numbers a write takes; `filter` names only the
 * attributes the deployment declared as filter fields, and the engine refuses
 * anything else.
 *
 * @experimental May change in a minor release.
 */
export interface VectorSearchRequest {
  /** The indexed model's API name. */
  model: string;
  /** The query embedding. Alternative to `text`. */
  vector?: number[];
  /** The query in words; the engine embeds it with the deployment's binding. */
  text?: string;
  /** 1 to 50; the engine's ceiling. */
  limit?: number;
  /** Equality on the declared filter fields. */
  filter?: Record<string, string | number | boolean>;
  /** The engine's `where`, applied to the rows the index returned. */
  where?: QueryWhere;
  /** API attribute names, narrowing the rows the way a read's `select` does. */
  select?: string[];
}

/** What a search answers: ranked rows and the score each one was found by. */
export interface VectorSearchResponse {
  /** The indexed model. */
  model: string;
  /** Rows in rank order, shaped like a read with the same `select`. */
  rows: QueryEntity[];
  /** Score per row ID, for the rows in `rows`. */
  scores: Record<string, number>;
  /** True when the index returned as many candidates as it was asked for. */
  truncated: boolean;
}

export interface QueryState {
  data: QueryResult | null;
  isLoading: boolean;
  error: QueryError | null;
  /**
   * Per top-level namespace truncation metadata from the engine. `returned` is
   * the engine's own visible count; do not re-derive it from `data`.
   */
  pageInfo?: QueryPageInfo;
  /** True while `data` comes from the saved reads, not from the server. */
  stale?: true;
  /** With `stale`: when the server sent the saved result, ms since the epoch. */
  savedAt?: number;
}

export interface PresencePeer {
  clientId: string;
  presence: unknown;
  cursor?: unknown;
  drag?: unknown;
  /**
   * Set on the caller's own entry, which `peers()` leaves out unless it is
   * asked for with `{ includeSelf: true }`.
   */
  isSelf?: true;
}

/**
 * Options for reading or subscribing to a presence room's peers.
 *
 * @experimental May change in a minor release.
 */
export interface PresencePeersOptions {
  /**
   * Include the caller's own entry, marked `isSelf: true`. Off by default:
   * a peer list is usually about the others, and the caller knows itself.
   */
  includeSelf?: boolean;
}

/**
 * Why the engine refused something this presence subscription asked for.
 *
 * A refusal changes nothing: the room keeps the peers and the state it had,
 * and the subscription stays open. This is the only way an app learns that
 * what it just published was not accepted.
 *
 * - `presence_denied` — the deployment's `realtime.authorize` said no.
 * - `presence_rooms_exceeded` — this socket already holds `maxPresenceRooms`.
 * - `presence_state_too_large` — the socket's whole presence state would pass
 *   its byte budget (`PRESENCE_STATE_BYTES`, 8 KiB).
 * - `presence_target_unknown` — the socket never joined that room, so a
 *   cursor or drag had nowhere to go.
 *
 * A newer engine may answer a code this client does not know; it arrives here
 * as it was sent rather than being dropped.
 */
export interface PresenceError {
  /** The engine's refusal code, e.g. `presence_denied`. */
  code: string;
  /**
   * The room the refusal is about, or `null` when the engine did not name one
   * (an older Worker that predates `target` on error frames).
   */
  target: string | null;
}

/**
 * Options for `PresenceRoom.subscribe`.
 *
 * @experimental May change in a minor release.
 */
export interface PresenceSubscribeOptions extends PresencePeersOptions {
  /**
   * Called when the engine refuses something this subscription asked for:
   * `presence_denied` when the authorizer refused, `presence_rooms_exceeded`
   * when the socket already holds `maxPresenceRooms` rooms,
   * `presence_state_too_large` when the update would pass the per-socket byte
   * budget, and `presence_target_unknown` for a cursor or drag on a room this
   * socket never joined.
   *
   * A refusal never clears the peer list and never ends the subscription: the
   * room keeps its last state, and this callback is how the app finds out.
   */
  onError?: (error: PresenceError) => void;
}

// ---- Transactions ----------------------------------------------------------

export type TxOpKind =
  | "insert"
  | "patch"
  | "upsert"
  | "patchMany"
  | "deleteMany"
  | "update"
  | "merge"
  | "adjust"
  | "link"
  | "unlink"
  | "delete"
  | "check";

interface TxOpBase {
  op: TxOpKind;
  namespace: string;
  id: string;
  /**
   * The row's partition key, for a model with `partitionBy` (ADR 0002): what
   * the Worker routes the write by. A model placed by its id sends none.
   */
  key?: string;
}

export interface TxUpdateOp extends TxOpBase {
  op: "update";
  values: Record<string, unknown>;
}

export interface TxInsertOp extends TxOpBase {
  op: "insert";
  values: Record<string, unknown>;
}

export interface TxPatchOp extends TxOpBase {
  op: "patch";
  values: Record<string, unknown>;
}

/**
 * Creates the row from `create` when it is missing, otherwise writes `values`.
 * The engine decides inside the transaction, so the choice cannot race.
 */
export interface TxUpsertOp extends TxOpBase {
  op: "upsert";
  values: Record<string, unknown>;
  create: Record<string, unknown>;
}

export interface TxMergeOp extends TxOpBase {
  op: "merge";
  values: Record<string, unknown>;
}

/**
 * Adds `by` to a number field from the value the row holds when the
 * transaction runs. With `min` or `max`, a result outside them refuses the
 * transaction with `bound_exceeded`.
 */
export interface TxAdjustOp extends TxOpBase {
  op: "adjust";
  field: string;
  by: number;
  min?: number;
  max?: number;
  /**
   * For a `t.stock()` field. With `seconds` (or `until`, ms since the epoch)
   * and a negative `by`, the units are taken and kept as a hold named `id`
   * until it is confirmed, released, or expires; an expired hold gives them
   * back. With `action` and `by: 0`, confirms (the units are gone for good)
   * or releases (they come back) the hold.
   */
  /** `key` places the hold with the rows of that partition key (its section, say); ending it needs the same key. */
  /** `extend` with `seconds` (or `until`) gives a hold that has not ended a new end. */
  hold?: { id: string; key?: string; seconds?: number; until?: number; action?: "confirm" | "release" | "extend" };
}

export interface TxLinkOp extends TxOpBase {
  op: "link";
  link: string;
  targetId: string;
}

export interface TxUnlinkOp extends TxOpBase {
  op: "unlink";
  link: string;
  targetId: string;
}

export interface TxDeleteOp extends TxOpBase {
  op: "delete";
}

export interface TxPatchManyOp {
  op: "patchMany";
  namespace: string;
  where: Record<string, unknown>;
  values: Record<string, unknown>;
  /** Resume after this id (engines before one-transaction bulk writes returned a cursor). */
  after?: string;
  /** Set when `where` pins the partition key to one value; without it the write may span shards. */
  key?: string;
}

export interface TxDeleteManyOp {
  op: "deleteMany";
  namespace: string;
  where: Record<string, unknown>;
  after?: string;
  key?: string;
}

/**
 * A condition the transaction runs on, read before its writes while the
 * shard takes no other write: with `id`, that row exists and matches
 * `where`; without, the rows matching `where` number at least `count.min`
 * and at most `count.max`. Unmet, the transaction is refused with
 * `check_failed` and writes nothing.
 */
export interface TxCheckOp {
  op: "check";
  namespace: string;
  id?: string;
  where?: Record<string, unknown>;
  count?: { min?: number; max?: number };
  /** The partition key the rows are under; a count on a workspace with several shards needs it. */
  key?: string;
}

export type TxOp =
  | TxCheckOp
  | TxPatchManyOp
  | TxDeleteManyOp
  | TxInsertOp
  | TxPatchOp
  | TxUpsertOp
  | TxUpdateOp
  | TxMergeOp
  | TxAdjustOp
  | TxLinkOp
  | TxUnlinkOp
  | TxDeleteOp;

/** A group of ops that travels together. */
export interface TxStep {
  readonly ops: readonly TxOp[];
  readonly op: TxOp;
}

export type TransactInput = ReadonlyArray<
  TxStep | TxOp | ReadonlyArray<TxStep | TxOp>
>;


// ---- Outbox ----------------------------------------------------------------

export interface OutboxEntry {
  clientTxId: string;
  txId: string;
  workspaceId: string;
  ops: TxOp[];
  createdAt: number;
  /** Sends started so far, persisted before each send. Absent means unknown. */
  attempts?: number;
}

/** A queued write the server refused for good and the outbox dropped. */
export interface WriteRejection {
  clientTxId: string;
  ops: TxOp[];
  code: string;
  message: string;
}

// ---- Config and public client ---------------------------------------------

export interface InitConfig {
  /** Stable authenticated claim subject; required for default persistent authenticated browser clients. */
  userId?: string;
  /** Workspace UUID. */
  workspaceId?: string;
  /** Engine origin, e.g. http://localhost:8787. */
  apiUrl?: string;
  /** Override the derived `${apiUrl}/engine/workspaces/:id/websocket` URL. */
  websocketUrl?: string;
  /** Returns a short-lived role-claim JWT for every HTTP/WS request. */
  getToken?: () => Promise<string>;
  schema?: SchemaDefinition;
  /**
   * Called when a queued write is refused permanently during a background
   * flush, after the outbox has dropped it.
   */
  onWriteRejected?: (rejection: WriteRejection) => void;
}

/** Ephemeral presence channel on this client's workspace socket. */
export interface DataRoom {
  publishPresence(presence: unknown): void;
  publishCursor(cursor: unknown): void;
  publishDrag(drag: unknown): void;
  clearDrag(): void;
  /** Who else is in the room now; the caller only with `includeSelf`. */
  peers(options?: PresencePeersOptions): Promise<PresencePeer[]>;
  subscribePresence(
    listener: (peers: PresencePeer[]) => void,
    options?: PresenceSubscribeOptions
  ): () => void;
  /** Clears local presence; subscription disposers remain owned by their callers. */
  leave(): void;
}

export interface DataClient {
  /**
   * This socket's session id, as the server assigned it — the `clientId` a
   * peer entry carries. `undefined` until `session:ready`, and against a
   * Worker too old to send one.
   */
  readonly clientId: string | undefined;
  transact(input: TransactInput): Promise<"applied" | "queued">;
  /** Files scoped to the configured workspace and authenticated by its claim. */
  files: StorageClient;
  /** Reuses the workspace socket and its reconnect/replay behavior. */
  room(target: string): DataRoom;

  /** Test/dev helper: empties the pending outbox for this workspace. */
  clearOutbox(): Promise<void>;
  /** Retries pending writes now (also runs on reconnect and `online`). */
  flushOutbox(): Promise<void>;

  /** Subscribes to a query document; the model client's live reads use it. */
  subscribeQuery(query: QueryDocument, listener: () => void): () => void;

  /** Current cached state for a query, without subscribing to it. */
  getQueryState(query: QueryDocument): QueryState;

  /**
   * Requests the next page for the cached query and appends it.
   *
   * Uses `pageInfo[namespace].nextCursor` for each **top-level** namespace that
   * reported one, re-requests with `$: { ...options, after: cursor }`, appends
   * the new rows deduped by `id`, and updates `pageInfo`. Resolves to `false`
   * when there is no cursor left (first page not loaded yet, or exhausted).
   *
   * Nested link results arrive with the page and are not paginated: a cursor is
   * only defined for the top-level namespace's order.
   *
   * After a page lands the live subscription widens to every loaded row, so a
   * reconnect restores the whole window.
   */
  loadMore(query: QueryDocument): Promise<boolean>;

  /** Opens the shared WebSocket (lazy; safe to call repeatedly). */
  connect(): Promise<void>;

  /** Publishes this client's presence for a target (e.g. a diagram id). */
  publishPresence(target: string, presence: unknown): void;

  /** Publishes this client's cursor for a target. */
  publishCursor(target: string, cursor: unknown): void;

  /** Publishes an ephemeral drag preview for a target. */
  publishDrag(target: string, drag: unknown): void;

  /** Clears this client's drag preview for a target. */
  clearDrag(target: string): void;

  /** Removes this client's presence for a target. */
  clearPresence(target: string): void;

  /** Subscribes to the peer snapshot for a target; immediate first call. */
  subscribePresence(
    target: string,
    listener: (peers: PresencePeer[]) => void,
    options?: PresenceSubscribeOptions
  ): () => void;

  /**
   * The peers in a target as they are known now, without subscribing: this
   * socket's own entry is left out unless `includeSelf` is set.
   */
  presencePeers(
    target: string,
    options?: PresencePeersOptions
  ): Promise<PresencePeer[]>;

  /**
   * Goes offline on purpose: closes the socket and keeps writes in the outbox,
   * applied optimistically, until reconnect().
   */
  disconnect(): void;
  /** Ends disconnect(): a new socket resubscribes and sends the queued writes. */
  reconnect(): void;
  /** Stops reconnection timers and closes the socket. */
  close(): void;
}

// ---- WebSocket wire contract ----------------------------------------------

export type ClientMessage =
  | { type: "query:subscribe"; id: string; query: QueryDocument }
  | { type: "query:unsubscribe"; id: string }
  | { type: "presence:set"; target: string; presence: unknown }
  | { type: "presence:clear"; target: string }
  | { type: "cursor:set"; target: string; cursor: unknown }
  | { type: "drag:set"; target: string; drag: unknown }
  | { type: "drag:clear"; target: string }
  | { type: "topic:join"; topic: string; since?: number }
  | { type: "topic:leave"; topic: string }
  | { type: "topic:send"; topic: string; message: unknown; origin?: string }
  | { type: "topic:send"; topic: string; part: { id: string; index: number; last: boolean }; data: string; origin?: string }
  | { type: "part"; id: string; index: number; last: boolean; data: string }
  | { type: "ping"; at?: unknown };

export type ServerMessage =
  | { type: "session:ready"; workspaceId: string; connections: number; clientId?: string; shards?: { count: number; epoch: number } }
  | { type: "session:error"; code: string; message: string }
  | { type: "pong"; at?: unknown; now: number }
  | {
      type: "query:data";
      id: string;
      seq: number;
      data: QueryResult;
      pageInfo?: QueryPageInfo;
    }
  | {
      type: "query:diff";
      id: string;
      seq: number;
      namespace: string;
      added: unknown[];
      updated: unknown[];
      removed: string[];
      /** Every id in the result, in order, when the diff alone would misplace rows. */
      order?: string[];
      pageInfo?: QueryPageInfo;
    }
  | { type: "query:unsubscribed"; id: string }
  | { type: "query:error"; id: string | null; code: string; message: string }
  | { type: "presence:update"; target: string; peers: PresencePeer[] }
  | {
      type: "cursor:update";
      target: string;
      clientId: string;
      cursor: unknown;
    }
  | { type: "drag:update"; target: string; clientId: string; drag: unknown }
  | { type: "topic:message"; topic: string; message: unknown; from: { clientId: string; sub: string }; seq?: number; origin?: string }
  | {
      type: "topic:message";
      topic: string;
      part: { id: string; index: number; last: boolean };
      data: string;
      from: { clientId: string; sub: string };
      seq?: number;
      origin?: string;
    }
  | { type: "topic:joined"; topic: string; seq: number }
  | { type: "topic:error"; topic: string | null; code: string; message: string }
  | {
      type: "error";
      code: string;
      message?: string;
      /**
       * The room or topic the code is about. Presence refusals name the room
       * they refused; an older Worker sends none.
       */
      target?: string;
    };

/**
 * Who sent a broadcast message.
 *
 * @experimental May change in a minor release.
 */
export interface TopicSender {
  /** The sending socket's client id: one per open client. */
  clientId: string;
  /** The claim subject (user id) the sender connected with. */
  userId: string;
}

/**
 * A run of sequences a topic jumped over: `expected` never arrived, and
 * `received` is the one that arrived past it.
 *
 * @experimental May change in a minor release.
 */
export interface TopicGap {
  /** The topic that jumped. */
  topic: string;
  /** The first sequence this client did not see. */
  expected: number;
  /** The sequence that arrived past the missing ones. */
  received: number;
}

export interface TopicListener {
  message: (message: unknown, from: TopicSender) => void;
  error?: (error: QueryError) => void;
  gap?: (gap: TopicGap) => void;
}
