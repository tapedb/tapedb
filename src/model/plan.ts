/**
 * What each model method sends: the engine query document and how its answer
 * becomes the method's result, or the transaction ops. Pure, so the client
 * and the studio's query editor run the same translation.
 */

import { id as newId } from "../client/id";
import type { AggregateGroup, QueryDocument, QueryPageInfo, QueryResult, TxOp } from "../client/types";
import type { ModelInfo, RelationInfo } from "./schema";
import { shapeFor, toEngineNode, toEngineWhere, type NodeArgs } from "./where";

/** Columns every row carries: readable and groupable, never writable. */
const SYSTEM_FIELDS = new Set(["createdAt", "updatedAt", "updatedSeq"]);

// ---- Writes ----------------------------------------------------------------

function inputValue(model: ModelInfo, field: string, value: unknown): unknown {
  return model.scalars[field]?.kind === "date" && value instanceof Date ? value.getTime() : value;
}

/** Splits write data into column values and the link ops for hasMany relations. */
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}


interface SplitResult {
  values: Record<string, unknown>;
  /** Rows this one points at: inserted before it, so its key resolves. */
  before: TxOp[];
  /** Rows that point at this one, and link ops: applied after it exists. */
  after: TxOp[];
}

/**
 * Takes `{ increment }` and `{ decrement }` out of an update's data: each is
 * an `adjust` op, applied by the engine to the value the row then holds
 * rather than to the one this client last read. `min` and `max` refuse the
 * write when the result would pass them.
 */
/** A hold's length: seconds, or "90s", "5m", "1h"; 1 second to a day. */
function holdSeconds(value: unknown, label: string): number {
  let seconds: number;
  if (typeof value === "number") seconds = value;
  else if (typeof value === "string" && /^\d+\s*(s|m|h)$/.test(value.trim())) {
    const match = /^(\d+)\s*(s|m|h)$/.exec(value.trim())!;
    seconds = Number(match[1]) * ({ s: 1, m: 60, h: 3_600 } as const)[match[2] as "s" | "m" | "h"];
  } else throw new Error(`${label}: seconds, or a string such as "90s", "5m" or "1h".`);
  if (!Number.isInteger(seconds) || seconds < 1 || seconds > 86_400) throw new Error(`${label}: a whole number of seconds from 1 to 86,400.`);
  return seconds;
}

function splitAdjusts(model: ModelInfo, rowId: string, data: Record<string, unknown>): { data: Record<string, unknown>; adjusts: TxOp[] } {
  const rest: Record<string, unknown> = {};
  const adjusts: TxOp[] = [];
  for (const [key, value] of Object.entries(data)) {
    const counted = model.scalars[key]?.kind === "number" && typeof value === "object" && value !== null && !Array.isArray(value)
      ? (value as { increment?: unknown; decrement?: unknown; min?: unknown; max?: unknown; hold?: unknown; confirm?: unknown; release?: unknown; extend?: unknown; for?: unknown; key?: unknown })
      : null;
    if (counted !== null && counted.extend !== undefined) {
      if (!model.scalars[key]?.stock) throw new Error(`"${model.key}.update": ${key} is not a stock field: only a t.stock() field has holds.`);
      if (Object.keys(counted).some((name) => name !== "extend" && name !== "for" && name !== "key")) throw new Error(`"${model.key}.update": ${key}.extend takes the hold's id, for, and the hold's key if it has one.`);
      if (typeof counted.extend !== "string" || counted.extend.length === 0) throw new Error(`"${model.key}.update": ${key}.extend is the hold's id.`);
      if (counted.key !== undefined && (typeof counted.key !== "string" || counted.key.length === 0)) throw new Error(`"${model.key}.update": ${key}.key is the key the hold was placed with.`);
      const seconds = Math.round(holdSeconds(counted.for, `"${model.key}.update": ${key}.for`));
      adjusts.push({ op: "adjust", namespace: model.key, id: rowId, field: key, by: 0, hold: { id: counted.extend, ...(counted.key === undefined ? {} : { key: counted.key as string }), action: "extend", seconds } });
      continue;
    }
    if (counted !== null && (counted.confirm !== undefined || counted.release !== undefined)) {
      if (!model.scalars[key]?.stock) throw new Error(`"${model.key}.update": ${key} is not a stock field: only a t.stock() field has holds.`);
      const action = counted.confirm !== undefined ? "confirm" : "release";
      const hold = counted.confirm ?? counted.release;
      if ((counted.confirm !== undefined && counted.release !== undefined) || Object.keys(counted).some((name) => name !== action && name !== "key")) throw new Error(`"${model.key}.update": ${key}.${action} stands alone, with the hold's key if it has one.`);
      if (typeof hold !== "string" || hold.length === 0) throw new Error(`"${model.key}.update": ${key}.${action} is the hold's id.`);
      if (counted.key !== undefined && (typeof counted.key !== "string" || counted.key.length === 0)) throw new Error(`"${model.key}.update": ${key}.key is the key the hold was placed with.`);
      adjusts.push({ op: "adjust", namespace: model.key, id: rowId, field: key, by: 0, hold: { id: hold, ...(counted.key === undefined ? {} : { key: counted.key as string }), action } });
      continue;
    }
    if (counted === null || (counted.increment === undefined && counted.decrement === undefined)) {
      if (model.scalars[key]?.stock) throw new Error(`"${model.key}.update": ${key} is a stock field. Change it with { increment: n } or { decrement: n }; it cannot be set.`);
      rest[key] = value;
      continue;
    }
    if (model.scalars[key]?.stock && (counted.min !== undefined || counted.max !== undefined)) throw new Error(`"${model.key}.update": ${key} is a stock field: it stops at zero and takes no other bound.`);
    const amount = counted.increment ?? counted.decrement;
    if (counted.increment !== undefined && counted.decrement !== undefined) throw new Error(`"${model.key}.update": ${key} takes increment or decrement, not both.`);
    if (typeof amount !== "number" || !Number.isFinite(amount) || amount === 0) throw new Error(`"${model.key}.update": ${key}.${counted.increment !== undefined ? "increment" : "decrement"} must be a number other than 0.`);
    for (const bound of ["min", "max"] as const) {
      if (counted[bound] !== undefined && (typeof counted[bound] !== "number" || !Number.isFinite(counted[bound] as number))) throw new Error(`"${model.key}.update": ${key}.${bound} must be a number.`);
    }
    let hold: { id: string; key?: string; seconds: number } | undefined;
    if (counted.hold !== undefined) {
      const asked = counted.hold as { id?: unknown; for?: unknown; key?: unknown } | null;
      if (!model.scalars[key]?.stock || counted.decrement === undefined) throw new Error(`"${model.key}.update": ${key}.hold goes with a decrement of a t.stock() field.`);
      if (asked === null || typeof asked !== "object" || typeof asked.id !== "string" || asked.id.length === 0) throw new Error(`"${model.key}.update": ${key}.hold is { id, for }.`);
      if (asked.key !== undefined && (typeof asked.key !== "string" || asked.key.length === 0)) throw new Error(`"${model.key}.update": ${key}.hold.key is a partition key to place the hold with.`);
      hold = { id: asked.id, ...(asked.key === undefined ? {} : { key: asked.key as string }), seconds: Math.round(holdSeconds(asked.for, `"${model.key}.update": ${key}.hold.for`)) };
    }
    adjusts.push({
      op: "adjust", namespace: model.key, id: rowId, field: key,
      ...(hold === undefined ? {} : { hold }),
      by: counted.increment !== undefined ? amount : -amount,
      ...(counted.min === undefined ? {} : { min: counted.min as number }),
      ...(counted.max === undefined ? {} : { max: counted.max as number }),
    });
  }
  return { data: rest, adjusts };
}

function splitData(
  graph: Record<string, ModelInfo>,
  model: ModelInfo,
  rowId: string,
  data: Record<string, unknown>,
  allowLinks: boolean
): SplitResult {
  const values: Record<string, unknown> = {};
  const before: TxOp[] = [];
  const after: TxOp[] = [];

  /** Expands a nested `create` into its own insert, recursively. */
  const nested = (relation: RelationInfo, input: Record<string, unknown>): string => {
    const target = graph[relation.target];
    const id = typeof input.id === "string" ? input.id : newId();
    const child = splitData(graph, target, id, input, true);
    const childValues = withDefaults(target, child.values);

    before.push(...child.before);
    before.push({ op: "insert", namespace: target.key, id, values: childValues });
    after.push(...child.after);
    return id;
  };

  for (const [key, value] of Object.entries(data)) {
    if (value === undefined || key === "id") continue;
    if (key in model.scalars) {
      values[key] = inputValue(model, key, value);
      continue;
    }
    if (model.filterable.has(key)) {
      // A foreign key written directly, e.g. columnId.
      values[key] = value;
      continue;
    }
    const relation = model.relations[key];
    if (!relation) {
      throw new Error(`"${model.key}" has no field "${key}".`);
    }
    if (relation.kind === "belongsTo") {
      const create = (value as { create?: unknown } | null)?.create;
      if (value === null || (value as { disconnect?: unknown }).disconnect === true) {
        values[relation.foreignKey!] = null;
      } else if (typeof (value as { connect?: unknown }).connect === "string") {
        values[relation.foreignKey!] = (value as { connect: string }).connect;
      } else if (isRecord(create)) {
        if (!allowLinks) {
          throw new Error(`"${model.key}.${key}": upsert cannot create related rows.`);
        }
        // The parent is inserted first, so this row's key points at a row
        // that exists by the time it is written.
        values[relation.foreignKey!] = nested(relation, create as Record<string, unknown>);
      } else {
        throw new Error(
          `"${model.key}.${key}" takes { connect: id }, { create: {...} }, { disconnect: true } or null.`
        );
      }
      continue;
    }
    if (!allowLinks) {
      throw new Error(`"${model.key}.${key}": connect children with create or update, not upsert.`);
    }
    const {
      connect = [],
      disconnect = [],
      create = [],
    } = value as { connect?: string[]; disconnect?: string[]; create?: Record<string, unknown>[] };
    for (const child of Array.isArray(create) ? create : [create]) {
      if (!isRecord(child)) {
        throw new Error(`"${model.key}.${key}.create" takes a row, or an array of rows.`);
      }
      // Children carry this row's key, so they are written after it exists.
      const childOps: TxOp[] = [];
      const target = graph[relation.target];
      const id = typeof child.id === "string" ? child.id : newId();
      const split = splitData(graph, target, id, child, true);
      const childValues = withDefaults(target, split.values);
      childValues[relation.foreignKey!] = rowId;
      childOps.push(...split.before, { op: "insert", namespace: target.key, id, values: childValues }, ...split.after);
      after.push(...childOps);
    }
    for (const targetId of connect) {
      after.push({ op: "link", namespace: model.key, id: rowId, link: relation.link, targetId });
    }
    for (const targetId of disconnect) {
      after.push({ op: "unlink", namespace: model.key, id: rowId, link: relation.link, targetId });
    }
  }

  return { values, before, after };
}

function withDefaults(model: ModelInfo, values: Record<string, unknown>): Record<string, unknown> {
  const filled = { ...values };
  for (const [field, scalar] of Object.entries(model.scalars)) {
    if (!(field in filled) && scalar.hasDefault) {
      filled[field] = inputValue(model, field, scalar.defaultValue);
    }
  }
  return filled;
}

function requireId(model: ModelInfo, where: { id?: unknown } | undefined): string {
  if (typeof where?.id !== "string" || where.id.length === 0) {
    throw new Error(`"${model.key}" writes address one row: pass where: { id }.`);
  }
  return where.id;
}

// ---- Placement (ADR 0002) ---------------------------------------------------

/**
 * The partition key a write carries, so the Worker can send it to the shard
 * that holds the row. A model placed by its id needs none: the id is its key.
 * A model with `partitionBy` must say its key in every single-row write,
 * because the Worker cannot find the row's shard from the id alone.
 */
function partitionKey(model: ModelInfo, source: Args | undefined, action: string): string | undefined {
  const column = model.partitionColumn;
  if (column === "id") return undefined;
  const value = source?.[column];
  if (typeof value === "string" && value.length > 0) return value;
  if (typeof value === "number" && Number.isFinite(value)) return String(value);
  throw new Error(`"${model.key}" is partitioned by ${column}: ${action} needs ${column} in ${action === "create" ? "data" : "where"}, so the write goes to the shard that holds the row.`);
}

/** A partitioned model's key cannot change: the row would sit on the wrong shard. */
function refusePartitionChange(model: ModelInfo, data: Args | undefined, key: string | undefined): void {
  const column = model.partitionColumn;
  if (column === "id" || data === undefined) return;
  const relation = Object.entries(model.relations).find(([, r]) => r.kind === "belongsTo" && r.foreignKey === column)?.[0];
  const given = column in data ? data[column] : relation !== undefined && relation in data ? data[relation] : undefined;
  if (given === undefined) return;
  if ((typeof given === "string" || typeof given === "number") && String(given) === key) return;
  throw new Error(`"${model.key}" is partitioned by ${column}, which cannot change after a row is created; create a new row instead.`);
}

/** Sets `key` on the ops a single-row write makes for `model`'s row, and on child inserts placed by a field. */
function placed(graph: Record<string, ModelInfo>, model: ModelInfo, rowId: string, key: string | undefined, ops: TxOp[]): TxOp[] {
  return ops.map((op) => {
    if (op.op === "patchMany" || op.op === "deleteMany") return op;
    if (op.namespace === model.key && op.id === rowId) return key === undefined ? op : { ...op, key };
    const target = graph[op.namespace];
    if (op.op === "insert" && target && target.partitionColumn !== "id") {
      return { ...op, key: partitionKey(target, op.values as Args, "create") };
    }
    return op;
  });
}

/**
 * What an update or a delete asks of its row beyond its id (and partition
 * key): `where: { id, status: "held" }` writes only a row still held. Sent
 * as a check in the same transaction; none when the where names only the row.
 */
function rowCheck(graph: Record<string, ModelInfo>, model: ModelInfo, rowId: string, where: Args | undefined): TxOp[] {
  const rest = Object.fromEntries(Object.entries(where ?? {}).filter(([name]) => name !== "id" && name !== model.partitionColumn));
  if (Object.keys(rest).length === 0) return [];
  return [{ op: "check", namespace: model.key, id: rowId, where: toEngineWhere(model, rest as never, graph) as Args }];
}

/** A bulk write's key when its where pins the partition column to one value; otherwise it spans shards. */
function bulkKey(model: ModelInfo, where: Args | undefined): string | undefined {
  const column = model.partitionColumn;
  const value = column === "id" ? undefined : where?.[column];
  return typeof value === "string" || (typeof value === "number" && Number.isFinite(value)) ? String(value) : undefined;
}

// ---- Aggregates ------------------------------------------------------------

function requireGroupKey(model: ModelInfo, field: unknown): string {
  if (typeof field !== "string" || !(SYSTEM_FIELDS.has(field) || model.filterable.has(field))) {
    throw new Error(`"${model.key}" cannot be grouped by "${String(field)}".`);
  }
  return field;
}

/** Fields named by one measure, checked against the model. */
function measureFields(
  model: ModelInfo,
  measure: string,
  value: unknown,
  accepts: (field: string) => boolean
): string[] {
  if (value === undefined) return [];
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error(`"${model.key}.${measure}" takes an object of fields.`);
  }
  const fields: string[] = [];
  for (const [field, on] of Object.entries(value)) {
    if (on === undefined || on === false) continue;
    if (!accepts(field)) {
      throw new Error(`"${model.key}.${measure}" cannot measure "${field}".`);
    }
    fields.push(field);
  }
  return fields;
}

/**
 * Translates `_count` / `_sum` / `_avg` / `_min` / `_max` into the engine's
 * aggregate, and back from one engine group into the public shape.
 */
function aggregateMeasures(model: ModelInfo, args: Record<string, unknown>) {
  const kind = (field: string) => model.scalars[field]?.kind;
  const isRowField = (field: string) =>
    field === "id" || field === "createdAt" || field === "updatedAt" || field in model.scalars || model.filterable.has(field);
  const isNumber = (field: string) => kind(field) === "number";
  const isOrdered = (field: string) =>
    isRowField(field) && kind(field) !== "boolean" && kind(field) !== "json";

  const countArg = args._count;
  const countAll = countArg === true || (typeof countArg === "object" && countArg !== null && (countArg as { _all?: unknown })._all === true);
  const countOf =
    countArg === true || countArg === undefined || countArg === false
      ? []
      : measureFields(
          model,
          "_count",
          Object.fromEntries(Object.entries(countArg as object).filter(([field]) => field !== "_all")),
          isRowField
        );
  const sum = measureFields(model, "_sum", args._sum, isNumber);
  const avg = measureFields(model, "_avg", args._avg, isNumber);
  const min = measureFields(model, "_min", args._min, isOrdered);
  const max = measureFields(model, "_max", args._max, isOrdered);

  const engine: Record<string, unknown> = {};
  if (countAll) engine.count = true;
  if (countOf.length > 0) engine.countOf = countOf;
  if (sum.length > 0) engine.sum = sum;
  if (avg.length > 0) engine.avg = avg;
  if (min.length > 0) engine.min = min;
  if (max.length > 0) engine.max = max;

  const output = (group: AggregateGroup): Record<string, unknown> => {
    const out: Record<string, unknown> = {};
    if (countArg === true) {
      out._count = group.count ?? 0;
    } else if (typeof countArg === "object" && countArg !== null) {
      const counts: Record<string, number> = {};
      if (countAll) counts._all = group.count ?? 0;
      for (const field of countOf) counts[field] = group.countOf?.[field] ?? 0;
      out._count = counts;
    }
    if (args._sum !== undefined) out._sum = pick(sum, group.sum);
    if (args._avg !== undefined) out._avg = pick(avg, group.avg);
    if (args._min !== undefined) out._min = pick(min, group.min);
    if (args._max !== undefined) out._max = pick(max, group.max);
    return out;
  };
  return { engine, output };
}

function pick(fields: string[], values: Record<string, unknown> | undefined): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const field of fields) out[field] = values?.[field] ?? null;
  return out;
}


// ---- Plans -----------------------------------------------------------------

export type Project = (data: QueryResult, pageInfo: QueryPageInfo) => unknown;

export type Plan =
  /** A read: send `document`, then `project` the answer. `key` names the kind of query. */
  | { kind: "read"; key: "many" | "first" | "page" | "count" | "aggregate" | "groupBy"; document: QueryDocument; project: Project }
  /** A write of one row: `ops` in one transaction; `id` is the row's. */
  | { kind: "write"; ops: TxOp[]; id: string }
  /** updateMany / deleteMany: one op matching rows by a filter. */
  | { kind: "bulk"; op: TxOp };

export const READ_METHODS = ["findMany", "findFirst", "findUnique", "findPage", "count", "aggregate", "groupBy"] as const;
export const WRITE_METHODS = ["create", "update", "upsert", "delete", "updateMany", "deleteMany", "check"] as const;

type Args = Record<string, unknown>;

/** The plan for `db.<model>.<method>(args)`. Throws on arguments the method rejects. */
export function plan(graph: Record<string, ModelInfo>, model: ModelInfo, method: string, input: unknown): Plan {
  const args = (input ?? {}) as Args;
  const document = (node: NodeArgs, extra: Args = {}): QueryDocument => ({
    [model.key]: toEngineNode(graph, model, node, extra) as QueryDocument[string],
  });
  const reader = (node: NodeArgs) => {
    const shape = shapeFor(graph, model, node);
    return (data: QueryResult) => {
      const list = (data[model.key] ?? []) as Record<string, unknown>[];
      return shape === null ? list : list.map(shape);
    };
  };

  switch (method) {
    case "findMany": {
      const rows = reader(args as NodeArgs);
      return { kind: "read", key: "many", document: document(args as NodeArgs), project: (data) => rows(data) };
    }
    case "findFirst": {
      const rows = reader(args as NodeArgs);
      return { kind: "read", key: "first", document: document({ ...(args as NodeArgs), take: 1 }), project: (data) => rows(data)[0] ?? null };
    }
    case "findUnique": {
      const rows = reader(args as NodeArgs);
      return {
        kind: "read",
        key: "first",
        document: document({
          where: { id: requireId(model, args.where as { id?: unknown }) },
          include: args.include as Args | undefined,
          select: args.select as Args | undefined,
          take: 1,
        }),
        project: (data) => rows(data)[0] ?? null,
      };
    }
    case "findPage": {
      const { after, ...rest } = args as NodeArgs & { after?: string | null };
      const rows = reader(rest);
      return {
        kind: "read",
        key: "page",
        document: document({ ...rest, orderBy: rest.orderBy ?? { id: "asc" }, take: rest.take ?? 50, ...(after ? { after } : {}) }),
        project: (data, pageInfo) => ({
          rows: rows(data),
          hasMore: pageInfo[model.key]?.hasMore ?? false,
          cursor: pageInfo[model.key]?.nextCursor ?? null,
        }),
      };
    }
    case "count":
      return {
        kind: "read",
        key: "count",
        document: document({ where: args.where }, { count: true, limit: 0 }),
        project: (_data, pageInfo) => pageInfo[model.key]?.count ?? 0,
      };
    case "aggregate": {
      const measures = aggregateMeasures(model, args);
      return {
        kind: "read",
        key: "aggregate",
        document: document({ where: args.where }, { limit: 0, aggregate: measures.engine }),
        project: (_data, pageInfo) => {
          const group = pageInfo[model.key]?.aggregate?.[0];
          return group === undefined ? null : measures.output(group);
        },
      };
    }
    case "groupBy": {
      const measures = aggregateMeasures(model, args);
      const by = args.by;
      if (!Array.isArray(by) || by.length === 0) {
        throw new Error(`"${model.key}.groupBy" needs a non-empty "by" array.`);
      }
      for (const field of by) requireGroupKey(model, field);
      const order: Record<string, "asc" | "desc"> = {};
      for (const [field, direction] of Object.entries((args.orderBy ?? {}) as Args)) {
        if (!by.includes(field)) {
          throw new Error(`"${model.key}.groupBy" can only order by a "by" field; "${field}" is not one.`);
        }
        if (direction !== "asc" && direction !== "desc") {
          throw new Error(`Order for "${model.key}.${field}" must be "asc" or "desc".`);
        }
        order[field] = direction;
      }
      const engine = {
        ...measures.engine,
        groupBy: by as string[],
        ...(Object.keys(order).length > 0 ? { order } : {}),
        ...(args.take !== undefined ? { limit: args.take } : {}),
      };
      return {
        kind: "read",
        key: "groupBy",
        document: document({ where: args.where }, { limit: 0, aggregate: engine }),
        project: (_data, pageInfo) =>
          (pageInfo[model.key]?.aggregate ?? []).map((group) => ({ ...group.key, ...measures.output(group) })),
      };
    }
    case "create": {
      const data = (args.data ?? {}) as Args;
      const rowId = typeof data.id === "string" ? data.id : newId();
      const { values, before, after } = splitData(graph, model, rowId, data, true);
      const key = partitionKey(model, values, "create");
      return {
        kind: "write",
        ops: placed(graph, model, rowId, key, [...before, { op: "insert", namespace: model.key, id: rowId, values: withDefaults(model, values) }, ...after]),
        id: rowId,
      };
    }
    case "update": {
      const rowId = requireId(model, args.where as { id?: unknown });
      const key = partitionKey(model, args.where as Args, "update");
      refusePartitionChange(model, args.data as Args, key);
      const { data, adjusts } = splitAdjusts(model, rowId, (args.data ?? {}) as Args);
      const { values, before, after } = splitData(graph, model, rowId, data, true);
      // A patch only when something is set: an update that only counts is its adjust ops.
      const patch: TxOp[] = Object.keys(values).length > 0 || adjusts.length === 0 ? [{ op: "patch", namespace: model.key, id: rowId, values }] : [];
      return { kind: "write", ops: placed(graph, model, rowId, key, [...rowCheck(graph, model, rowId, args.where as Args), ...before, ...patch, ...adjusts, ...after]), id: rowId };
    }
    case "upsert": {
      const rowId = requireId(model, args.where as { id?: unknown });
      const key = partitionKey(model, args.where as Args, "upsert");
      refusePartitionChange(model, args.update as Args, key);
      const created = splitData(graph, model, rowId, (args.create ?? {}) as Args, false);
      if (key !== undefined && partitionKey(model, created.values, "create") !== key) {
        throw new Error(`"${model.key}.upsert": create.${model.partitionColumn} must match where.${model.partitionColumn}.`);
      }
      const updated = splitData(graph, model, rowId, (args.update ?? {}) as Args, false);
      return {
        kind: "write",
        ops: placed(graph, model, rowId, key, [{ op: "upsert", namespace: model.key, id: rowId, values: updated.values, create: withDefaults(model, created.values) }]),
        id: rowId,
      };
    }
    case "delete": {
      const rowId = requireId(model, args.where as { id?: unknown });
      const key = partitionKey(model, args.where as Args, "delete");
      return { kind: "write", ops: placed(graph, model, rowId, key, [...rowCheck(graph, model, rowId, args.where as Args), { op: "delete", namespace: model.key, id: rowId }]), id: rowId };
    }
    case "check": {
      // One row, by its id: it exists and matches the rest of where.
      const where = (args.where ?? {}) as Args;
      const count = args.count as { min?: unknown; max?: unknown } | undefined;
      if (typeof where.id === "string" && count === undefined) {
        const key = partitionKey(model, where, "check");
        const rest = Object.fromEntries(Object.entries(where).filter(([name]) => name !== "id"));
        const op: TxOp = { op: "check", namespace: model.key, id: where.id, ...(Object.keys(rest).length === 0 ? {} : { where: toEngineWhere(model, rest as never, graph) as Args }) };
        return { kind: "write", ops: placed(graph, model, where.id, key, [op]), id: where.id };
      }
      // Rows matching where, counted: count: { min?, max? }.
      if (count === null || typeof count !== "object" || (count.min === undefined && count.max === undefined)) {
        throw new Error(`"${model.key}.check" names one row (where: { id, ... }) or counts rows: pass count: { min?, max? }.`);
      }
      for (const bound of ["min", "max"] as const) {
        const value = count[bound];
        if (value !== undefined && (typeof value !== "number" || !Number.isInteger(value) || value < 0)) throw new Error(`"${model.key}.check": count.${bound} is a whole number of rows.`);
      }
      const key = bulkKey(model, where);
      return {
        kind: "write",
        ops: [{ op: "check", namespace: model.key, where: toEngineWhere(model, where as never, graph) as Args, count: { ...(count.min === undefined ? {} : { min: count.min as number }), ...(count.max === undefined ? {} : { max: count.max as number }) }, ...(key === undefined ? {} : { key }) }],
        id: "",
      };
    }
    case "updateMany": {
      const { values, after } = splitData(graph, model, "", (args.data ?? {}) as Args, false);
      if (after.length > 0) {
        throw new Error(`"${model.key}.updateMany" cannot connect or disconnect relations.`);
      }
      refusePartitionChange(model, args.data as Args, undefined);
      const key = bulkKey(model, args.where as Args);
      return {
        kind: "bulk",
        op: { op: "patchMany", namespace: model.key, where: toEngineWhere(model, args.where as never, graph) as Args, values, ...(key === undefined ? {} : { key }) },
      };
    }
    case "deleteMany":
      return {
        kind: "bulk",
        op: { op: "deleteMany", namespace: model.key, where: toEngineWhere(model, args.where as never, graph) as Args, ...(bulkKey(model, args.where as Args) === undefined ? {} : { key: bulkKey(model, args.where as Args) }) },
      };
    default:
      throw new Error(`"${model.key}" has no method "${method}".`);
  }
}
