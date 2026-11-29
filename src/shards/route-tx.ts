/**
 * Which shard a transaction goes to (ADR 0002, phase 1).
 *
 * Every op names its row's partition key: `key` for a model with
 * `partitionBy`, and the row's id for a model placed by its id. A bulk write
 * whose `where` does not pin the key may touch every shard. A transaction
 * whose ops land on more than one shard is committed on all of them or none
 * (two-phase.ts).
 */

import { type ShardDirectory, shardForKey, shardsOf } from "./directory";

/** The part of the schema graph routing needs: each model's partition column. */
export type Placements = Readonly<Record<string, { readonly partitionColumn: string }>>;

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
  key?: unknown;
  values?: unknown;
  create?: unknown;
}

const BULK = new Set(["patchMany", "deleteMany"]);

/**
 * The ops of a transaction by the shard each lands on, in their order. A
 * bulk write that does not pin its key goes to every shard. Throws a
 * RouteError for an op that cannot be placed.
 */
export function partsForOps(directory: ShardDirectory, placements: Placements, ops: readonly unknown[]): Map<string, unknown[]> {
  const parts = new Map<string, unknown[]>();
  const add = (shard: string, op: unknown) => {
    const list = parts.get(shard);
    if (list) list.push(op);
    else parts.set(shard, [op]);
  };
  ops.forEach((raw, opIndex) => {
    const op = (raw ?? {}) as WireOp;
    if (typeof op.namespace !== "string" || typeof op.op !== "string") throw new RouteError("invalid_op", "Every op needs an op and a namespace.", opIndex);
    const column = placements[op.namespace]?.partitionColumn ?? "id";
    const key = typeof op.key === "string" && op.key.length > 0 ? op.key : undefined;

    if (BULK.has(op.op)) {
      if (op.op === "patchMany" && column !== "id" && isRecord(op.values) && column in op.values) {
        throw new RouteError("partition_key_immutable", `"${op.namespace}" is partitioned by ${column}, which cannot change.`, opIndex);
      }
      if (key === undefined) for (const shard of shardsOf(directory)) add(shard, raw);
      else add(shardForKey(directory, key), raw);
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
    add(shardForKey(directory, key), raw);
  });
  if (parts.size === 0) parts.set(directory.workspaceId, []);
  return parts;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
