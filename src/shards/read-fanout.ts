/**
 * One-off reads across shards (ADR 0002, phase 1, step 3a).
 *
 * Shards hold disjoint rows, so a query can go to every shard it might touch
 * and the answers can be combined: rows merge-sorted by the query's order and
 * cut to its limit once, counts added, aggregate groups combined. A query
 * whose top-level `where` pins each model's partition key to one value goes
 * only to that value's shard.
 *
 * Refused until later steps, with a code that says so: paging with `after`
 * (a cursor is one shard's), and an include between models that are not
 * placed together (the related rows may be on another shard).
 */

import { decodeQueryCursor } from "../engine/query-types";
import { type ShardDirectory, bucketKeys, controlShard, shardForKey, shardsOf } from "./directory";

/**
 * Models every shard keeps a whole copy of. Auth profiles are written only by
 * the auth server, which writes each change to every shard, so a row on any
 * shard can link to them; a read of them goes to the control shard alone.
 */
export const REPLICATED_MODELS: ReadonlySet<string> = new Set(["$users"]);

/**
 * Models whose rows are each shard's own: never read across shards or
 * exported as rows. `$stock` holds each shard's pool of a `t.stock()`
 * quantity (no hold, so a split leaves it where it is) and its holds (a
 * split moves those by the hold's id).
 */
export const LOCAL_MODELS: ReadonlySet<string> = new Set(["$stock"]);

export interface ReadModel {
  readonly partitionColumn: string;
  /** `partitionBy(field, { buckets })`: one key's rows are spread over this many shard keys. */
  readonly buckets?: number;
  /** Fields declared `index({ global: true })`: a read pinning one may ask only the shards that hold it. */
  readonly globalIndexes?: readonly string[];
  readonly relations: Readonly<Record<string, { readonly kind: "belongsTo" | "hasMany"; readonly target: string; readonly foreignKey?: string }>>;
}
export type ReadGraph = Readonly<Record<string, ReadModel>>;

/** The codes a read across shards is refused with. */
export type ReadRouteErrorCode = "include_across_shards" | "sql_across_shards" | "replicated_across_shards";

export class ReadRouteError extends Error {
  constructor(readonly code: ReadRouteErrorCode, message: string) {
    super(message);
  }
}

type Node = { $?: Options } & Record<string, unknown>;
interface Options {
  where?: Record<string, unknown>;
  order?: Record<string, "asc" | "desc">;
  limit?: number;
  after?: string;
  rowCursors?: boolean;
  count?: boolean;
  aggregate?: Aggregate;
}
interface Aggregate {
  groupBy?: string[];
  count?: boolean;
  countOf?: string[];
  sum?: string[];
  avg?: string[];
  min?: string[];
  max?: string[];
  order?: Record<string, "asc" | "desc">;
  limit?: number;
}
interface Group {
  key: Record<string, unknown>;
  count?: number;
  countOf?: Record<string, number>;
  sum?: Record<string, number | null>;
  avg?: Record<string, number | null>;
  min?: Record<string, unknown>;
  max?: Record<string, unknown>;
}
interface PageInfo {
  limit: number | null;
  returned: number;
  hasMore: boolean;
  nextCursor?: string;
  cursors?: string[];
  orderDirections?: ("asc" | "desc")[];
  count?: number;
  aggregate?: Group[];
}
export interface ShardAnswer {
  data: Record<string, Record<string, unknown>[]>;
  pageInfo: Record<string, PageInfo>;
}

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

/** The shards a query must ask: the pinned key's shard, or every shard. */
export function shardsForQuery(directory: ShardDirectory, graph: ReadGraph, document: Record<string, Node>): string[] {
  const shards = new Set<string>();
  const names = Object.keys(document);
  if (names.length > 0 && names.every((name) => REPLICATED_MODELS.has(name))) return [controlShard(directory)];
  for (const [namespace, node] of Object.entries(document)) {
    const column = graph[namespace]?.partitionColumn ?? "id";
    const pinned = node.$?.where?.[column];
    if (typeof pinned === "string" || (typeof pinned === "number" && Number.isFinite(pinned))) {
      for (const key of bucketKeys(String(pinned), graph[namespace]?.buckets)) shards.add(shardForKey(directory, key));
    }
    else return shardsOf(directory);
  }
  return shards.size === 0 ? shardsOf(directory) : [...shards];
}

/**
 * Refuses what a merge cannot answer correctly. Two models are placed
 * together when one is partitioned by its relation to the other and the
 * other is placed by its id: then every related row is on the same shard.
 */
export function checkReadAcrossShards(graph: ReadGraph, document: Record<string, Node>): void {
  const names = Object.keys(document);
  const replicated = names.filter((name) => REPLICATED_MODELS.has(name));
  if (replicated.length > 0 && replicated.length < names.length) {
    throw new ReadRouteError("replicated_across_shards", `${replicated.join(", ")} is on every shard, so reading it with ${names.filter((name) => !REPLICATED_MODELS.has(name)).join(", ")} in one query would count it once per shard; read it in a query of its own, or include it from the other model.`);
  }
  const walk = (namespace: string, node: Node, top: boolean) => {
    for (const [label, child] of Object.entries(node)) {
      if (label === "$" || !isRecord(child)) continue;
      const model = graph[namespace];
      const relation = model?.relations[label];
      if (!model || !relation) continue;
      const target = graph[relation.target];
      const together =
        relation.kind === "belongsTo"
          ? REPLICATED_MODELS.has(relation.target) || (model.partitionColumn === relation.foreignKey && target?.partitionColumn === "id")
          : target?.partitionColumn === relation.foreignKey && model.partitionColumn === "id";
      if (!together) {
        throw new ReadRouteError("include_across_shards", `"${namespace}.${label}" includes ${relation.target} rows that may live on other shards. Partition ${relation.kind === "belongsTo" ? namespace : relation.target} by the relation so they live together, or read them separately.`);
      }
      walk(relation.target, child as Node, false);
    }
  };
  for (const [namespace, node] of Object.entries(document)) walk(namespace, node, true);
}

/**
 * The document each shard runs. An average cannot be combined from averages,
 * so each shard also reports the sum and the non-null count it came from; a
 * group limit applies after the groups are combined, so the shards return
 * all their groups.
 */
export function shardDocument(document: Record<string, Node>, options: { cursors?: boolean } = {}): Record<string, Node> {
  const cursors = options.cursors !== false;
  const out: Record<string, Node> = {};
  for (const [namespace, node] of Object.entries(document)) {
    const aggregate = node.$?.aggregate;
    if (!aggregate) {
      // A page out of several shards is ordered, and resumed, by each row's
      // cursor: the values it is ordered by, which mean the same on every shard.
      // A live query's client merges by the rows' fields instead: it changes
      // its cached rows as diffs arrive, and their cursors would go stale.
      out[namespace] = cursors && node.$?.order ? { ...node, $: { ...node.$, rowCursors: true } } : node;
      continue;
    }
    const avg = aggregate.avg ?? [];
    const { limit: _limit, ...rest } = aggregate;
    out[namespace] = {
      ...node,
      $: {
        ...node.$,
        aggregate: {
          ...rest,
          ...(avg.length > 0 ? { sum: union(aggregate.sum, avg), countOf: union(aggregate.countOf, avg) } : {}),
        },
      },
    };
  }
  return out;
}

const union = (a: string[] | undefined, b: string[]) => [...new Set([...(a ?? []), ...b])];

/** Combines the shards' answers to `document` into the one answer a single shard would give. */
export function mergeAnswers(document: Record<string, Node>, answers: ShardAnswer[]): ShardAnswer {
  const data: ShardAnswer["data"] = {};
  const pageInfo: ShardAnswer["pageInfo"] = {};
  for (const [namespace, node] of Object.entries(document)) {
    const options = node.$ ?? {};
    const infos = answers.map((answer) => answer.pageInfo[namespace]).filter((info): info is PageInfo => info !== undefined);
    const limit = typeof options.limit === "number" ? options.limit : null;
    let rows: Record<string, unknown>[];
    let lastCursor: string | undefined;
    const byCursor = options.order !== undefined && answers.every((answer) => {
      const info = answer.pageInfo[namespace];
      return info === undefined || (info.cursors !== undefined && info.cursors.length === (answer.data[namespace] ?? []).length);
    });
    if (byCursor) {
      // By the values the shards ordered by, as they stored them, so a
      // `select` that leaves an ordering field out still merges in order.
      const directions = infos.find((info) => info.orderDirections)?.orderDirections ?? [];
      const keyed = answers.flatMap((answer) => (answer.data[namespace] ?? []).map((row, index) => {
        const cursor = answer.pageInfo[namespace]!.cursors![index]!;
        return { row, cursor, values: decodeQueryCursor(cursor).vals };
      }));
      keyed.sort((a, b) => {
        for (let index = 0; index < a.values.length; index += 1) {
          const result = compareValues(a.values[index], b.values[index]);
          if (result !== 0) return directions[index] === "desc" ? -result : result;
        }
        return compareValues(a.row.id, b.row.id);
      });
      const kept = limit !== null && limit > 0 ? keyed.slice(0, limit) : keyed;
      rows = kept.map((entry) => entry.row);
      lastCursor = kept[kept.length - 1]?.cursor;
    } else {
      rows = answers.flatMap((answer) => answer.data[namespace] ?? []);
      if (options.order) rows = sortRows(rows, options.order);
      if (limit !== null && limit > 0) rows = rows.slice(0, limit);
    }
    const total = answers.reduce((sum, answer) => sum + (answer.data[namespace]?.length ?? 0), 0);
    const cut = rows.length < total;
    data[namespace] = rows;
    const hasMore = cut || infos.some((i) => i.hasMore);
    const info: PageInfo = {
      limit,
      returned: rows.length,
      // A shard with more, or rows cut here: there is more. The next page
      // starts after the last row returned, on every shard.
      hasMore,
      ...(hasMore && lastCursor !== undefined ? { nextCursor: lastCursor } : {}),
    };
    if (options.count) info.count = infos.reduce((total, i) => total + (i.count ?? 0), 0);
    if (options.aggregate) info.aggregate = mergeGroups(options.aggregate, infos.flatMap((i) => i.aggregate ?? []));
    pageInfo[namespace] = info;
  }
  return { data, pageInfo };
}

function mergeGroups(spec: Aggregate, groups: Group[]): Group[] {
  const byKey = new Map<string, { key: Record<string, unknown>; parts: Group[] }>();
  for (const group of groups) {
    const id = JSON.stringify(Object.keys(group.key).sort().map((k) => [k, group.key[k]]));
    const entry = byKey.get(id) ?? { key: group.key, parts: [] };
    entry.parts.push(group);
    byKey.set(id, entry);
  }
  const merged: Group[] = [...byKey.values()].map(({ key, parts }) => {
    const out: Group = { key };
    if (spec.count) out.count = parts.reduce((t, p) => t + (p.count ?? 0), 0);
    const countOf = (field: string) => parts.reduce((t, p) => t + (p.countOf?.[field] ?? 0), 0);
    const sum = (field: string) => {
      const present = parts.map((p) => p.sum?.[field]).filter((v): v is number => typeof v === "number");
      return present.length === 0 ? null : present.reduce((t, v) => t + v, 0);
    };
    if (spec.countOf?.length) out.countOf = Object.fromEntries(spec.countOf.map((f) => [f, countOf(f)]));
    if (spec.sum?.length) out.sum = Object.fromEntries(spec.sum.map((f) => [f, sum(f)]));
    if (spec.avg?.length) {
      out.avg = Object.fromEntries(spec.avg.map((f) => {
        const total = sum(f);
        const n = countOf(f);
        return [f, total === null || n === 0 ? null : total / n];
      }));
    }
    if (spec.min?.length) out.min = Object.fromEntries(spec.min.map((f) => [f, extreme(parts.map((p) => p.min?.[f]), -1)]));
    if (spec.max?.length) out.max = Object.fromEntries(spec.max.map((f) => [f, extreme(parts.map((p) => p.max?.[f]), 1)]));
    return out;
  });
  const keys = spec.groupBy ?? [];
  const order = spec.order ?? Object.fromEntries(keys.map((k) => [k, "asc" as const]));
  const sorted = merged.sort((a, b) => compareBy(a.key, b.key, order));
  return typeof spec.limit === "number" ? sorted.slice(0, spec.limit) : sorted;
}

/** The smallest (sign -1) or largest (sign 1) value; nulls are not values. */
function extreme(values: unknown[], sign: 1 | -1): unknown {
  let best: unknown = null;
  for (const value of values) {
    if (value === null || value === undefined) continue;
    if (best === null || compareValues(value, best) * sign > 0) best = value;
  }
  return best;
}

export function sortRows(rows: Record<string, unknown>[], order: Record<string, "asc" | "desc">): Record<string, unknown>[] {
  return [...rows].sort((a, b) => compareBy(a, b, order) || compareValues(a.id, b.id));
}

export function compareBy(a: Record<string, unknown>, b: Record<string, unknown>, order: Record<string, "asc" | "desc">): number {
  for (const [field, direction] of Object.entries(order)) {
    const result = compareValues(a[field], b[field]);
    if (result !== 0) return direction === "desc" ? -result : result;
  }
  return 0;
}

/** SQLite's order: null first, then numbers (booleans as 0 and 1), then text. */
function compareValues(a: unknown, b: unknown): number {
  const rank = (v: unknown) => (v === null || v === undefined ? 0 : typeof v === "number" || typeof v === "boolean" ? 1 : 2);
  const ra = rank(a);
  const rb = rank(b);
  if (ra !== rb) return ra - rb;
  if (ra === 0) return 0;
  if (ra === 1) return Number(a) - Number(b);
  const sa = String(a);
  const sb = String(b);
  return sa < sb ? -1 : sa > sb ? 1 : 0;
}
