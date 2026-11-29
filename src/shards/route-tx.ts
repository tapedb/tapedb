/**
 * Which shard a transaction goes to (ADR 0002, phase 1).
 *
 * Every op names its row's partition key: `key` for a model with
 * `partitionBy`, and the row's id for a model placed by its id. A bulk write
 * whose `where` does not pin the key may touch every shard. A transaction
 * whose ops land on more than one shard needs the multi-shard commit of phase
 * 2, so until then it is refused with `cross_shard_transaction`, never split.
 */

import { type ShardDirectory, shardForKey, shardsOf } from "./directory";

/** The part of the schema graph routing needs: each model's partition column. */
export type Placements = Readonly<Record<string, { readonly partitionColumn: string }>>;

/** The codes the Worker answers a transaction it cannot route with. */
export type RouteErrorCode = "cross_shard_transaction" | "partition_key_missing" | "partition_key_immutable" | "invalid_op";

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

/** The one shard every op of `ops` lands on, or a RouteError saying why there is none. */
export function shardForOps(directory: ShardDirectory, placements: Placements, ops: readonly unknown[]): string {
  const shards = new Set<string>();
  ops.forEach((raw, opIndex) => {
    const op = (raw ?? {}) as WireOp;
    if (typeof op.namespace !== "string" || typeof op.op !== "string") throw new RouteError("invalid_op", "Every op needs an op and a namespace.", opIndex);
    const column = placements[op.namespace]?.partitionColumn ?? "id";
    const key = typeof op.key === "string" && op.key.length > 0 ? op.key : undefined;

    if (BULK.has(op.op)) {
      if (key === undefined) for (const shard of shardsOf(directory)) shards.add(shard);
      else shards.add(shardForKey(directory, key));
      if (op.op === "patchMany" && column !== "id" && isRecord(op.values) && column in op.values) {
        throw new RouteError("partition_key_immutable", `"${op.namespace}" is partitioned by ${column}, which cannot change.`, opIndex);
      }
      return;
    }

    if (column === "id") {
      if (typeof op.id !== "string") throw new RouteError("invalid_op", "A single-row op needs an id.", opIndex);
      shards.add(shardForKey(directory, op.id));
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
    shards.add(shardForKey(directory, key));
  });

  if (shards.size === 0) return directory.workspaceId;
  if (shards.size > 1) {
    throw new RouteError(
      "cross_shard_transaction",
      `This transaction writes rows on ${shards.size} shards. Until multi-shard transactions ship, keep one transaction's rows on one shard (partitionBy places related rows together), or write them in separate transactions.`
    );
  }
  return [...shards][0]!;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
