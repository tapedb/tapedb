/**
 * Which shard a transaction goes to (ADR 0002, phase 1).
 *
 * Every op names its row's partition key: `key` for a model with
 * `partitionBy`, and the row's id for a model placed by its id. A bulk write
 * whose `where` does not pin the key may touch every shard. A transaction
 * whose ops land on more than one shard is committed on all of them or none
 * (two-phase.ts).
 */

import { type ShardDirectory, bucketKeys, routingKey, shardForKey, shardsOf } from "./directory";

/** The part of the schema graph routing needs: each model's partition column. */
export type Placements = Readonly<Record<string, { readonly partitionColumn: string; readonly buckets?: number; readonly stock?: readonly string[] }>>;

/** The codes the Worker answers a transaction it cannot route with. */
export type RouteErrorCode = "partition_key_missing" | "partition_key_immutable" | "invalid_op";

export class RouteError extends Error {
  constructor(
    readonly code: RouteErrorCode,
    message: string,
    readonly opIndex?: number
  ) {
    super(message);
  }
}

interface WireOp {
  op?: unknown;
  namespace?: unknown;
  id?: unknown;
  field?: unknown;
  key?: unknown;
  values?: unknown;
  create?: unknown;
}

const BULK = new Set(["patchMany", "deleteMany"]);

/**
 * The ops of a transaction by the shard each lands on, in their order. A
 * bulk write that does not pin its key goes to every shard. Throws a
 * RouteError for an op that cannot be placed.
 *
 * A change to a `t.stock()` field is not tied to its row's shard: every
 * shard holds a pool of the quantity. It goes with the rest of the
 * transaction, so buying a seat stays on the buyer's shard, and alone it
 * goes to the shard `spread` hashes to, which a retry names again. A change
 * with a hold goes to the shard of the hold's id: name the hold after the
 * row the transaction writes (the order), and taking and confirming it stay
 * on one shard.
 */
export function partsForOps(directory: ShardDirectory, placements: Placements, ops: readonly unknown[], spread?: string): Map<string, unknown[]> {
  const parts = new Map<string, unknown[]>();
  const add = (shard: string, op: unknown) => {
    const list = parts.get(shard);
    if (list) list.push(op);
    else parts.set(shard, [op]);
  };
  const floating: Array<{ raw: unknown; opIndex: number }> = [];
  ops.forEach((raw, opIndex) => {
    const op = (raw ?? {}) as WireOp;
    if (typeof op.namespace !== "string" || typeof op.op !== "string") throw new RouteError("invalid_op", "Every op needs an op and a namespace.", opIndex);
    if (op.op === "adjust" && typeof op.field === "string" && placements[op.namespace]?.stock?.includes(op.field)) {
      // A hold lives on the shard its key names, or its id when it has no
      // key, so taking it and ending it meet there whatever else either
      // transaction writes. A key puts it with other rows: a hold keyed by
      // its section lives with the section and its seats, and takes them
      // without asking another shard.
      const hold = (op as { hold?: { id?: unknown; key?: unknown } }).hold;
      if (hold !== undefined && typeof hold?.id === "string") add(shardForKey(directory, typeof hold.key === "string" && hold.key.length > 0 ? hold.key : hold.id), raw);
      else floating.push({ raw, opIndex });
      return;
    }
    const column = placements[op.namespace]?.partitionColumn ?? "id";
    const buckets = placements[op.namespace]?.buckets;
    const key = typeof op.key === "string" && op.key.length > 0 ? op.key : undefined;

    // A check reads where its rows are: one row's shard, or the shard of the
    // key that holds every row it counts. A count over the whole workspace
    // would see one shard's rows on each, so it needs a key once there are several.
    if (op.op === "check" && typeof op.id !== "string") {
      const shards = shardsOf(directory);
      const holding = key === undefined ? new Set(shards) : new Set(bucketKeys(key, buckets).map((bucket) => shardForKey(directory, bucket)));
      if (holding.size === 1) add([...holding][0]!, raw);
      else if (key !== undefined) throw new RouteError("invalid_op", `A check cannot count "${op.namespace}" rows of a bucketed key: they are on several shards.`, opIndex);
      else throw new RouteError("invalid_op", `A check that counts "${op.namespace}" rows needs key: the partition key that holds them, on a workspace with several shards.`, opIndex);
      return;
    }

    if (BULK.has(op.op)) {
      if (op.op === "patchMany" && column !== "id" && isRecord(op.values) && column in op.values) {
        throw new RouteError("partition_key_immutable", `"${op.namespace}" is partitioned by ${column}, which cannot change.`, opIndex);
      }
      if (key === undefined) for (const shard of shardsOf(directory)) add(shard, raw);
      else for (const shard of new Set(bucketKeys(key, buckets).map((bucket) => shardForKey(directory, bucket)))) add(shard, raw);
      return;
    }

    if (column === "id") {
      if (typeof op.id !== "string") throw new RouteError("invalid_op", "A single-row op needs an id.", opIndex);
      add(shardForKey(directory, op.id), raw);
      return;
    }
    if (key === undefined) {
      throw new RouteError("partition_key_missing", `"${op.namespace}" is partitioned by ${column}; the write must carry its key. Update @tapedb/tapedb on the client.`, opIndex);
    }
    // Whatever the op writes to the partition column must be the key it is
    // routed by: an insert's or upsert's create sets it, and an update may
    // repeat it but never change it.
    for (const values of [op.values, op.create]) {
      if (isRecord(values) && column in values && String(values[column]) !== key) {
        throw new RouteError("partition_key_immutable", `"${op.namespace}" is partitioned by ${column}: the op is routed by ${key} but writes ${column} = ${String(values[column])}. The key cannot change after a row is created.`, opIndex);
      }
    }
    if (buckets !== undefined && typeof op.id !== "string") throw new RouteError("invalid_op", "A single-row op needs an id.", opIndex);
    add(shardForKey(directory, routingKey(key, String(op.id), buckets)), raw);
  });
  if (floating.length > 0) {
    const shard = parts.size > 0
      ? [...parts.keys()].sort()[0]!
      : shardForKey(directory, spread ?? String((floating[0]!.raw as WireOp).id ?? ""));
    // Back in the order the client gave: an op after the adjust may depend on it.
    const position = new Map<unknown, number>();
    ops.forEach((raw, index) => { if (!position.has(raw)) position.set(raw, index); });
    const list = [...(parts.get(shard) ?? []), ...floating.map((entry) => entry.raw)];
    parts.set(shard, list.sort((a, b) => (position.get(a) ?? 0) - (position.get(b) ?? 0)));
  }
  if (parts.size === 0) parts.set(directory.workspaceId, []);
  return parts;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
