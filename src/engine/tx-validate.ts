/**
 * Transaction validation.
 *
 * Validation happens before any mutation so a bad op cannot leave a partial
 * row behind. It normalises wire values into SQLite bindings:
 *
 * - `date` (epoch ms number or ISO-8601 string) -> epoch ms number
 * - `boolean` -> 1/0
 * - `json` / `any` -> JSON text
 * - `createdAt` / `updatedAt` are accepted but ignored; the engine owns them
 * - `id` and `updatedSeq` / `updated_seq` are reserved and rejected
 */

import {
  findNamespace,
  LINKS,
  toSnakeCase,
  type AttributeDefinition,
  type LinkDefinition,
  type NamespaceDefinition,
} from "./registry";
import type { SqlValue } from "./tx-sql";
import { TxError, type TxOpKind } from "./tx-types";
import { canonicalVectorValue } from "../model/vector";

const ID_PATTERN = /^[A-Za-z0-9_:|.-]{1,128}$/;
const ISO_DATE_PATTERN =
  /^\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,9})?)?(?:Z|[+-]\d{2}:?\d{2})?)?$/;

const RESERVED_ATTRIBUTES = new Set(["id", "updatedSeq", "updated_seq"]);
const ENGINE_MANAGED_ATTRIBUTES = new Set(["createdAt", "updatedAt"]);
const OP_KINDS = new Set<TxOpKind>([
  "insert",
  "patch",
  "upsert",
  "patchMany",
  "deleteMany",
  "update",
  "merge",
  "adjust",
  "unique",
  "check",
  "link",
  "unlink",
  "delete",
]);

export interface ValidatedValuesOp {
  kind: "insert" | "patch" | "upsert" | "update" | "merge";
  namespace: string;
  id: string;
  /** Values keyed by SQLite column name. */
  values: Record<string, SqlValue>;
  /** `upsert` only: the values for the row when it does not exist yet. */
  createValues?: Record<string, SqlValue>;
}

/** A bulk write, before the engine resolves which rows it touches. */
export interface ValidatedBulkOp {
  kind: "patchMany" | "deleteMany";
  namespace: string;
  /** Client-shaped query filter; compiled when the rows are resolved. */
  where: Record<string, unknown>;
  /** `patchMany` only: values keyed by SQLite column name. */
  values?: Record<string, SqlValue>;
  /** Resume after this id. */
  after?: string;
}

export interface ValidatedDeleteOp {
  kind: "delete";
  namespace: string;
  id: string;
}

export interface ValidatedLinkOp {
  kind: "link" | "unlink";
  namespace: string;
  id: string;
  link: string;
  targetId: string;
  /** Namespace that owns the foreign key. */
  childNamespace: string;
  /** Row whose foreign key is written. */
  childId: string;
  /** Row the foreign key points at. */
  parentId: string;
  foreignKeyAttribute: string;
  foreignKeyColumn: string;
}

/** `adjust`: resolved to a patch of the new value when it is applied (tx-apply.ts). */
export interface ValidatedAdjustOp {
  kind: "adjust";
  namespace: string;
  id: string;
  /** The attribute's API name, for messages. */
  field: string;
  column: string;
  by: number;
  min?: number;
  max?: number;
  /** A hold on a `t.stock()` field: taken (with `until`), or confirmed or released (with `action`). */
  hold?: { id: string; key?: string; until?: number; at?: number; action?: HoldAction };
}

/** Claims or frees one unique value on the shard that owns it (tx-unique.ts). */
export interface ValidatedUniqueOp {
  kind: "unique";
  namespace: "$unique" | "$gindex";
  /** A global index entry: where its value is kept, and the row's own key. */
  index?: { key: string; rowKey: string };
  id: string;
  claim: boolean;
  row: string;
  model: string;
  field: string;
  value: string | number;
}

/** A condition the transaction runs on (tx-check.ts). Not applied and not logged. */
export interface ValidatedCheckOp {
  kind: "check";
  namespace: string;
  /** Its index in the envelope, for the error that names it. */
  opIndex: number;
  id?: string;
  where?: Record<string, unknown>;
  min?: number;
  max?: number;
}

/** Most rows a count may ask about: `min` and `max` up to this. */
export const MAX_CHECK_COUNT = 1_000;

export type ValidatedOp =
  | ValidatedBulkOp
  | ValidatedUniqueOp
  | ValidatedAdjustOp
  | ValidatedValuesOp
  | ValidatedDeleteOp
  | ValidatedLinkOp;

export interface ValidatedTx {
  txId: string;
  clientTxId?: string;
  /** When the client first issued this transaction (ms). Retries carry the original time. */
  issuedAt?: number;
  ops: ValidatedOp[];
  /**
   * The checks, apart from `ops`: they are read before the writes and never
   * applied or logged. `opIndex` maps each of `ops` back to its index in the
   * envelope, for what is keyed by it (a bulk op's `matched`).
   */
  checks: ValidatedCheckOp[];
  opIndex: number[];
  /** Original ops array, used for the stable log hash. */
  rawOps: unknown[];
  /**
   * Set only by the Worker on one shard's part of a transaction across
   * shards: the hash of every op the client sent. The part's receipt records
   * it, so a retry is recognised however a split has since divided its ops.
   */
  wholeOpsHash?: string;
  /**
   * The ops as the log stores them: index-aligned with `ops`, with every vector
   * value in its `f32le:v1:<base64>` form rather than the `number[]` a client
   * sent. The tape carries the stored value verbatim, which is what keeps an
   * embedding byte-identical through a replay (and why a log part holds 60 of
   * them instead of 15).
   */
  logOps: unknown[];
}

interface ValidationContext {
  txId: string;
  opIndex: number;
}

export function validateEnvelope(value: unknown): ValidatedTx {
  if (!isPlainObject(value)) {
    throw new TxError("invalid_envelope", "Transaction must be an object.");
  }

  const txId = value.txId;
  if (typeof txId !== "string" || txId.trim().length === 0) {
    throw new TxError(
      "invalid_envelope",
      "Transaction id must be a non-empty string."
    );
  }

  const clientTxId = value.clientTxId;
  if (
    clientTxId !== undefined &&
    (typeof clientTxId !== "string" || clientTxId.trim().length === 0)
  ) {
    throw new TxError(
      "invalid_envelope",
      "clientTxId must be a non-empty string when present.",
      { txId }
    );
  }

  const issuedAt = value.issuedAt;
  if (issuedAt !== undefined && (typeof issuedAt !== "number" || !Number.isFinite(issuedAt))) {
    throw new TxError("invalid_envelope", "issuedAt must be a timestamp in milliseconds when present.", { txId });
  }

  const rawOps = value.ops;
  if (!Array.isArray(rawOps) || rawOps.length < 1) {
    throw new TxError(
      "invalid_envelope",
      "Transaction must contain at least one op.",
      { txId }
    );
  }

  const all = rawOps.map((op, opIndex) => isPlainObject(op) && op.op === "check" ? validateCheck(op, { txId, opIndex }) : validateOp(op, { txId, opIndex }));
  const opIndex = all.flatMap((op, index) => (op.kind === "check" ? [] : [index]));
  const ops = all.filter((op): op is ValidatedOp => op.kind !== "check");
  const checks = all.filter((op): op is ValidatedCheckOp => op.kind === "check");
  const wholeOpsHash = value.wholeOpsHash;
  if (wholeOpsHash !== undefined && (typeof wholeOpsHash !== "string" || !/^[0-9a-f]{8,64}$/.test(wholeOpsHash))) {
    throw new TxError("invalid_envelope", "wholeOpsHash is the engine's own.", { txId });
  }

  return {
    txId,
    ...(clientTxId === undefined ? {} : { clientTxId }),
    ...(issuedAt === undefined ? {} : { issuedAt }),
    ops,
    checks,
    opIndex,
    rawOps,
    ...(wholeOpsHash === undefined ? {} : { wholeOpsHash }),
    logOps: opIndex.map((index, at) => loggableOp(rawOps[index], ops[at]!)),
  };
}

function validateCheck(value: Record<string, unknown>, context: ValidationContext): ValidatedCheckOp {
  const namespace = value.namespace;
  if (typeof namespace !== "string" || findNamespace(namespace) === undefined || namespace.startsWith("$")) {
    throw new TxError("unknown_namespace", `Unknown namespace "${String(namespace)}".`, { txId: context.txId, opIndex: context.opIndex });
  }
  const { id, where, count, key } = value as { id?: unknown; where?: unknown; count?: unknown; key?: unknown };
  if (where !== undefined && !isPlainObject(where)) throw invalidOp("A check's where is an object, as a query's.", context);
  if (key !== undefined && (typeof key !== "string" || key.length === 0)) throw invalidOp("A check's key is the partition key of the rows it reads.", context);
  const base = { kind: "check" as const, namespace, opIndex: context.opIndex, ...(where === undefined ? {} : { where: where as Record<string, unknown> }) };
  if (id !== undefined) {
    if (typeof id !== "string" || id.length === 0) throw invalidOp("A check's id is the row's id.", context);
    if (count !== undefined) throw invalidOp("A check names one row by id, or counts rows with count; not both.", context);
    return { ...base, id };
  }
  if (!isPlainObject(count)) throw invalidOp("A check without an id counts rows: count is { min?, max? }.", context);
  const bound = (name: "min" | "max"): number | undefined => {
    const raw = count[name];
    if (raw === undefined) return undefined;
    if (typeof raw !== "number" || !Number.isInteger(raw) || raw < 0 || raw > MAX_CHECK_COUNT) throw invalidOp(`A check's count.${name} is a whole number from 0 to ${MAX_CHECK_COUNT}.`, context);
    return raw;
  };
  const min = bound("min");
  const max = bound("max");
  if (min === undefined && max === undefined) throw invalidOp("A check's count needs min, max or both.", context);
  if (min !== undefined && max !== undefined && min > max) throw invalidOp("A check's count.min is above count.max.", context);
  return { ...base, ...(min === undefined ? {} : { min }), ...(max === undefined ? {} : { max }) };
}

/** The vector attributes of a namespace, cached: most schemas have none. */
const VECTOR_ATTRIBUTES = new WeakMap<NamespaceDefinition, string[]>();

function vectorAttributes(namespace: NamespaceDefinition): string[] {
  const cached = VECTOR_ATTRIBUTES.get(namespace);
  if (cached !== undefined) return cached;
  const found = Object.entries(namespace.attributes)
    .filter(([, definition]) => definition.type === "vector")
    .map(([attribute]) => attribute);
  VECTOR_ATTRIBUTES.set(namespace, found);
  return found;
}

/**
 * One op as the log stores it. Only a vector value differs: the client sends
 * `number[]`, and the log carries the string the row holds, so replaying it
 * cannot re-encode the value into different bytes.
 *
 * A namespace with no vector field takes the fastest path: the op it came in
 * as, untouched.
 */
function loggableOp(op: unknown, validated: ValidatedOp): unknown {
  if (!isPlainObject(op)) return op;
  const namespace = findNamespace(validated.namespace);
  if (namespace === undefined) return op;
  const vectors = vectorAttributes(namespace);
  if (vectors.length === 0) return op;

  let logged: Record<string, unknown> | null = null;
  for (const key of ["values", "create"] as const) {
    const raw = op[key];
    if (!isPlainObject(raw)) continue;
    let replaced = raw;
    for (const attribute of vectors) {
      if (!(attribute in raw)) continue;
      const column = toSnakeCase(attribute);
      const stored =
        key === "values"
          ? (validated as ValidatedValuesOp | ValidatedBulkOp).values?.[column]
          : (validated as ValidatedValuesOp).createValues?.[column];
      if (stored === undefined) continue;
      replaced = { ...replaced, [attribute]: stored };
    }
    if (replaced === raw) continue;
    logged ??= { ...op };
    logged[key] = replaced;
  }
  return logged ?? op;
}

function validateOp(value: unknown, context: ValidationContext): ValidatedOp {
  if (!isPlainObject(value)) {
    throw invalidOp("Op must be an object.", context);
  }

  const kind = value.op;
  if (typeof kind !== "string" || !OP_KINDS.has(kind as TxOpKind)) {
    throw invalidOp("Op kind is not recognised.", context);
  }
  const opKind = kind as TxOpKind;

  if (opKind === "unique") {
    const { id, claim, row, model, field } = value as Record<string, unknown>;
    const stored = (value as { value?: unknown }).value;
    if (typeof id !== "string" || !ID_PATTERN.test(id) || typeof claim !== "boolean" || typeof row !== "string" || typeof model !== "string" || typeof field !== "string" || (typeof stored !== "string" && typeof stored !== "number")) {
      throw invalidOp("A unique op is { id, claim, row, model, field, value }.", context);
    }
    if ((value as { kind?: unknown }).kind === "index") {
      const { key, rowKey } = value as { key?: unknown; rowKey?: unknown };
      if (typeof key !== "string" || !ID_PATTERN.test(key) || typeof rowKey !== "string") throw invalidOp("A global index op also needs key and rowKey.", context);
      return { kind: "unique", namespace: "$gindex", index: { key, rowKey }, id, claim, row, model, field, value: stored };
    }
    return { kind: "unique", namespace: "$unique", id, claim, row, model, field, value: stored };
  }

  const namespaceName = value.namespace;
  if (typeof namespaceName !== "string" || namespaceName.length === 0) {
    throw invalidOp("Op namespace is required.", context);
  }

  if (opKind === "patchMany" || opKind === "deleteMany") {
    const namespace = findNamespace(namespaceName);
    if (!namespace) {
      throw new TxError(
        "unknown_namespace",
        `Unknown namespace "${namespaceName}".`,
        { txId: context.txId, opIndex: context.opIndex }
      );
    }
    if (!isPlainObject(value.where)) {
      throw invalidOp(`"${opKind}" needs a "where" object.`, context);
    }
    if (value.after !== undefined && (typeof value.after !== "string" || !ID_PATTERN.test(value.after))) {
      throw invalidOp(`"${opKind}" "after" must be a row id.`, context);
    }
    return {
      kind: opKind,
      namespace: namespaceName,
      where: value.where,
      ...(value.after !== undefined ? { after: value.after } : {}),
      ...(opKind === "patchMany"
        ? { values: validateValues(namespace, value.values, context) }
        : {}),
    } as ValidatedOp;
  }

  const namespace = findNamespace(namespaceName);
  if (!namespace) {
    throw new TxError(
      "unknown_namespace",
      `Unknown namespace "${namespaceName}".`,
      { txId: context.txId, opIndex: context.opIndex }
    );
  }

  const id = value.id;
  if (typeof id !== "string" || !ID_PATTERN.test(id)) {
    throw invalidOp("Op id must match [A-Za-z0-9_:|.-]{1,128}.", context);
  }

  switch (opKind) {
    case "check":
      // Taken apart by validateEnvelope before it gets here.
      throw invalidOp("A check is validated with its envelope.", context);
    case "insert":
    case "patch":
    case "update":
    case "merge":
      return {
        kind: opKind,
        namespace: namespaceName,
        id,
        values: validateValues(namespace, value.values, context, opKind === "insert" ? "start" : "refuse"),
      };
    case "upsert":
      return {
        kind: "upsert",
        namespace: namespaceName,
        id,
        values: validateValues(namespace, value.values, context),
        createValues: validateValues(namespace, value.create, context, "start"),
      };
    case "adjust": {
      const field = value.field;
      const attribute = typeof field === "string" ? namespace.attributes[field] : undefined;
      if (typeof field !== "string" || attribute === undefined) throw new TxError("unknown_attribute", `Unknown attribute "${String(field)}" on namespace "${namespaceName}".`, { txId: context.txId, opIndex: context.opIndex });
      if (attribute.type !== "number" || attribute.personal !== undefined || attribute.references !== undefined) throw invalidOp(`"${field}" cannot be adjusted: only a plain number field can.`, context);
      const number = (name: string, raw: unknown, required: boolean): number | undefined => {
        if (raw === undefined && !required) return undefined;
        if (typeof raw !== "number" || !Number.isFinite(raw)) throw invalidOp(`adjust "${name}" must be a number.`, context);
        return raw;
      };
      const by = number("by", value.by, true)!;
      const rawHold = value.hold;
      const isHoldAction = isPlainObject(rawHold) && rawHold.action !== undefined;
      if (by === 0 && !isHoldAction) throw invalidOp('adjust "by" must not be zero.', context);
      const min = number("min", value.min, false);
      const max = number("max", value.max, false);
      if (min !== undefined && max !== undefined && min > max) throw invalidOp('adjust "min" is above "max".', context);
      if (attribute.stock) {
        if (!Number.isInteger(by)) throw invalidOp(`"${field}" is a stock field: it changes by whole numbers.`, context);
        if (max !== undefined || (min !== undefined && min !== 0)) throw invalidOp(`"${field}" is a stock field: it stops at zero and takes no other bound.`, context);
        const hold = rawHold === undefined ? undefined : validateHold(rawHold, by, context);
        return { kind: "adjust", namespace: namespaceName, id, field, column: toSnakeCase(field), by, ...(hold === undefined ? {} : { hold }) };
      }
      if (rawHold !== undefined) throw invalidOp(`"${field}" is not a stock field: only a t.stock() field takes a hold.`, context);
      return { kind: "adjust", namespace: namespaceName, id, field, column: toSnakeCase(field), by, ...(min === undefined ? {} : { min }), ...(max === undefined ? {} : { max }) };
    }
    case "delete":
      return { kind: "delete", namespace: namespaceName, id };
    case "link":
    case "unlink":
      return validateLinkOp(opKind, value, namespaceName, id, context);
  }
}

/** Longest a hold may last: a day. */
export const MAX_HOLD_SECONDS = 86_400;

/**
 * What a transaction can do to a hold it names. `extend` gives it a new end;
 * `expire` is the engine's own, from the alarm that ends holds whose time is
 * up: it releases the hold only if its end is at or before `at`, so a hold
 * extended meanwhile stays.
 */
export type HoldAction = "confirm" | "release" | "extend" | "expire";

function validateHold(raw: unknown, by: number, context: ValidationContext): { id: string; key?: string; until?: number; at?: number; action?: HoldAction } {
  if (!isPlainObject(raw)) throw invalidOp("adjust hold must be { id, seconds } or { id, action }.", context);
  const id = raw.id;
  if (typeof id !== "string" || id.length === 0 || id.length > 128) throw invalidOp("A hold's id is a string of 1 to 128 characters.", context);
  // Where the hold is placed: with the rows of this partition key (route-tx.ts).
  const key = raw.key;
  if (key !== undefined && (typeof key !== "string" || key.length === 0 || key.length > 512)) throw invalidOp("A hold's key is a string of 1 to 512 characters.", context);
  const placed = key === undefined ? {} : { key };
  if (raw.action === "expire") {
    if (by !== 0 || typeof raw.at !== "number" || !Number.isFinite(raw.at)) throw invalidOp("An expiry takes by: 0 and the time it ran.", context);
    return { id, ...placed, action: "expire", at: raw.at };
  }
  if (raw.action === "extend") {
    if (by !== 0) throw invalidOp("Extending a hold takes by: 0.", context);
    return { id, ...placed, action: "extend", until: holdEnd(raw, context) };
  }
  if (raw.action !== undefined) {
    if (raw.action !== "confirm" && raw.action !== "release") throw invalidOp('A hold\'s action is "confirm", "release" or "extend".', context);
    if (by !== 0 || raw.seconds !== undefined || raw.until !== undefined) throw invalidOp("Confirming or releasing a hold takes by: 0 and no time.", context);
    return { id, ...placed, action: raw.action };
  }
  if (!(by < 0)) throw invalidOp("A hold takes units: by must be below zero.", context);
  return { id, ...placed, until: holdEnd(raw, context) };
}

/** When a hold taken or extended ends: its `until`, or `seconds` from now. */
function holdEnd(raw: Record<string, unknown>, context: ValidationContext): number {
  let until = raw.until;
  if (until === undefined && raw.seconds !== undefined) {
    if (typeof raw.seconds !== "number" || !Number.isInteger(raw.seconds) || raw.seconds < 1 || raw.seconds > MAX_HOLD_SECONDS) throw invalidOp(`A hold lasts a whole number of seconds from 1 to ${MAX_HOLD_SECONDS}.`, context);
    // Rooms turn seconds into a time before the write is logged (stampHolds),
    // so a replay keeps the hold's end; this is for a write that skipped that.
    until = Date.now() + raw.seconds * 1000;
  }
  if (typeof until !== "number" || !Number.isFinite(until)) throw invalidOp("A hold needs seconds, or until in milliseconds since the epoch.", context);
  // A replay meets holds that have ended since; a new one may not outlast a day.
  if (until > Date.now() + (MAX_HOLD_SECONDS + 60) * 1000) throw invalidOp(`A hold lasts at most ${MAX_HOLD_SECONDS} seconds.`, context);
  return until;
}

/**
 * Turns each hold's `seconds` into `until` on the envelope itself, before it
 * is run and logged, so a replay of the log ends the hold when the first run
 * did. Returns the earliest end, for the alarm that releases holds.
 */
export function stampHolds(envelope: unknown, now: number = Date.now()): number | null {
  const ops = (envelope as { ops?: unknown } | null)?.ops;
  if (!Array.isArray(ops)) return null;
  let earliest: number | null = null;
  for (const op of ops as Array<Record<string, unknown> | null>) {
    if (op?.op !== "adjust" || !isPlainObject(op.hold)) continue;
    const hold = op.hold as Record<string, unknown>;
    if (hold.action !== undefined && hold.action !== "extend") continue;
    if (hold.until === undefined && typeof hold.seconds === "number" && Number.isInteger(hold.seconds) && hold.seconds >= 1 && hold.seconds <= MAX_HOLD_SECONDS) {
      // `seconds` stays: a retry of the same write is the same write (tx-hash.ts).
      op.hold = { ...hold, until: now + hold.seconds * 1000 };
    }
    const until = (op.hold as { until?: unknown }).until;
    if (typeof until === "number" && (earliest === null || until < earliest)) earliest = until;
  }
  return earliest;
}

function validateValues(
  namespace: NamespaceDefinition,
  value: unknown,
  context: ValidationContext,
  /** A `t.stock()` field is given its first value by the op that creates the row, and changed only by `adjust`. */
  stock: "start" | "refuse" = "refuse"
): Record<string, SqlValue> {
  if (!isPlainObject(value)) {
    throw invalidOp("update/merge values must be a plain object.", context);
  }

  const normalised: Record<string, SqlValue> = {};

  for (const [attribute, attributeValue] of Object.entries(value)) {
    if (RESERVED_ATTRIBUTES.has(attribute)) {
      throw new TxError(
        "unknown_attribute",
        `Attribute "${attribute}" is reserved.`,
        { txId: context.txId, opIndex: context.opIndex }
      );
    }

    const definition = namespace.attributes[attribute];
    if (!definition) {
      throw new TxError(
        "unknown_attribute",
        `Unknown attribute "${attribute}" on namespace "${namespace.apiName}".`,
        { txId: context.txId, opIndex: context.opIndex }
      );
    }

    const normalisedValue = normaliseValue(
      attribute,
      definition,
      attributeValue,
      context
    );

    if (definition.stock) {
      if (stock === "refuse") throw invalidOp(`"${attribute}" is a stock field: change it with increment or decrement (the "adjust" op), which is what keeps it from going below zero.`, context);
      if (typeof normalisedValue !== "number" || !Number.isInteger(normalisedValue) || normalisedValue < 0) throw invalidOp(`"${attribute}" is a stock field: it starts at a whole number of zero or more.`, context);
    }

    // The engine sets these columns itself; accept them on the wire but do not
    // let a client claim them.
    if (ENGINE_MANAGED_ATTRIBUTES.has(attribute)) continue;

    normalised[toSnakeCase(attribute)] = normalisedValue;
  }

  return normalised;
}

function validateLinkOp(
  kind: "link" | "unlink",
  value: Record<string, unknown>,
  namespaceName: string,
  id: string,
  context: ValidationContext
): ValidatedLinkOp {
  const linkName = value.link;
  if (typeof linkName !== "string" || linkName.length === 0) {
    throw invalidOp("link/unlink requires a link api name.", context);
  }

  const link = (LINKS as Record<string, LinkDefinition>)[linkName];
  if (!link) {
    throw new TxError("unknown_link", `Unknown link "${linkName}".`, {
      txId: context.txId,
      opIndex: context.opIndex,
    });
  }

  const targetId = value.targetId;
  if (typeof targetId !== "string" || !ID_PATTERN.test(targetId)) {
    throw invalidOp(
      "link/unlink target id must match [A-Za-z0-9_:|.-]{1,128}.",
      context
    );
  }

  const forwardMatch = namespaceName === link.forward.namespace;
  const reverseMatch = namespaceName === link.reverse.namespace;
  if (!forwardMatch && !reverseMatch) {
    throw invalidOp(
      `Link "${linkName}" does not connect namespace "${namespaceName}".`,
      context
    );
  }

  const childNamespace = findNamespace(link.foreignKey.namespace);
  if (!childNamespace) {
    throw new TxError(
      "unknown_namespace",
      `Unknown link child namespace "${link.foreignKey.namespace}".`,
      { txId: context.txId, opIndex: context.opIndex }
    );
  }

  const foreignKeyAttribute = link.foreignKey.attribute;
  if (!childNamespace.attributes[foreignKeyAttribute]) {
    throw new TxError(
      "unknown_link",
      `Link "${linkName}" has an unregistered foreign key.`,
      { txId: context.txId, opIndex: context.opIndex }
    );
  }

  // For a self-referential link (folderChildren, blockChildren) both labels
  // share one namespace, so the api name is interpreted in its forward
  // direction: source is the parent, target is the child.
  const useForward = forwardMatch;
  const childId = useForward ? targetId : id;
  const parentId = useForward ? id : targetId;

  return {
    kind,
    namespace: namespaceName,
    id,
    link: linkName,
    targetId,
    childNamespace: childNamespace.apiName,
    childId,
    parentId,
    foreignKeyAttribute,
    foreignKeyColumn: toSnakeCase(foreignKeyAttribute),
  };
}

/**
 * True when `value` is acceptable for the attribute under today's registry.
 * Recovery uses it to drop an old value a later type change no longer fits.
 */
export function acceptsValue(namespaceName: string, attribute: string, value: unknown): boolean {
  const definition = findNamespace(namespaceName)?.attributes[attribute];
  if (!definition) return false;
  try {
    normaliseValue(attribute, definition, value, { txId: "recovery", opIndex: 0 });
    return true;
  } catch {
    return false;
  }
}

function normaliseValue(
  attribute: string,
  definition: AttributeDefinition,
  value: unknown,
  context: ValidationContext
): SqlValue {
  if (value === null) {
    if (!definition.optional) {
      throw invalidValue(
        `Attribute "${attribute}" is required and cannot be null.`,
        context
      );
    }
    return null;
  }

  switch (definition.type) {
    case "string":
      if (typeof value !== "string") {
        throw invalidValue(
          `Attribute "${attribute}" must be a string.`,
          context
        );
      }
      if (definition.values !== undefined && !definition.values.includes(value)) {
        throw invalidValue(
          `Attribute "${attribute}" must be one of: ${definition.values.join(", ")}.`,
          context
        );
      }
      return value;
    case "number":
      if (typeof value !== "number" || !Number.isFinite(value)) {
        throw invalidValue(
          `Attribute "${attribute}" must be a finite number.`,
          context
        );
      }
      return value;
    case "boolean":
      if (typeof value !== "boolean") {
        throw invalidValue(
          `Attribute "${attribute}" must be a boolean.`,
          context
        );
      }
      return value ? 1 : 0;
    case "date":
      return normaliseDate(attribute, value, context);
    case "vector":
      return normaliseVector(attribute, definition, value, context);
    case "json":
    case "any":
      assertJsonSerialisable(attribute, value, context, new Set<object>());
      return JSON.stringify(value);
  }
}

/**
 * A vector field's stored value: `f32le:v1:<base64>`, from the `number[]` a
 * write supplies or from the string a log entry, export or backup carries.
 *
 * Every refusal here happens before the transaction opens, so a bad embedding
 * leaves no row, receipt or log entry behind.
 */
function normaliseVector(
  attribute: string,
  definition: AttributeDefinition,
  value: unknown,
  context: ValidationContext
): string {
  const dimensions = definition.dimensions;
  if (dimensions === undefined) {
    throw invalidValue(
      `Attribute "${attribute}" is a vector field without declared dimensions.`,
      context
    );
  }
  try {
    return canonicalVectorValue(value, dimensions);
  } catch (error) {
    throw invalidValue(
      `Attribute "${attribute}" ${error instanceof Error ? error.message : String(error)}`,
      context
    );
  }
}

function normaliseDate(
  attribute: string,
  value: unknown,
  context: ValidationContext
): number {
  if (typeof value === "number" && Number.isFinite(value)) {
    return value;
  }

  if (typeof value === "string" && ISO_DATE_PATTERN.test(value)) {
    const parsed = Date.parse(value);
    if (Number.isFinite(parsed)) return parsed;
  }

  throw invalidValue(
    `Attribute "${attribute}" must be epoch milliseconds or an ISO-8601 date.`,
    context
  );
}

function assertJsonSerialisable(
  attribute: string,
  value: unknown,
  context: ValidationContext,
  seen: Set<object>
): void {
  if (
    value === null ||
    typeof value === "string" ||
    typeof value === "boolean"
  ) {
    return;
  }

  if (typeof value === "number") {
    if (!Number.isFinite(value)) {
      throw invalidValue(
        `Attribute "${attribute}" contains a non-finite number.`,
        context
      );
    }
    return;
  }

  if (Array.isArray(value)) {
    enterObject(value, attribute, context, seen);
    for (const item of value) {
      assertJsonSerialisable(attribute, item, context, seen);
    }
    seen.delete(value);
    return;
  }

  if (isPlainObject(value)) {
    enterObject(value, attribute, context, seen);
    for (const item of Object.values(value)) {
      assertJsonSerialisable(attribute, item, context, seen);
    }
    seen.delete(value);
    return;
  }

  throw invalidValue(
    `Attribute "${attribute}" must be JSON-serialisable.`,
    context
  );
}

function enterObject(
  value: object,
  attribute: string,
  context: ValidationContext,
  seen: Set<object>
): void {
  if (seen.has(value)) {
    throw invalidValue(
      `Attribute "${attribute}" contains a circular value.`,
      context
    );
  }
  seen.add(value);
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return false;
  }
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

export function isEngineManagedAttribute(attribute: string): boolean {
  return ENGINE_MANAGED_ATTRIBUTES.has(attribute);
}

/**
 * Columns that must be supplied when a row is inserted. Engine-managed
 * timestamps are excluded because `tx-apply` always writes them.
 */
export function requiredColumns(namespace: NamespaceDefinition): string[] {
  return Object.entries(namespace.attributes)
    .filter(
      ([attribute, definition]) =>
        !definition.optional && !ENGINE_MANAGED_ATTRIBUTES.has(attribute)
    )
    .map(([attribute]) => toSnakeCase(attribute));
}

/** True for an unresolved bulk write. `expandBulkOps` replaces these. */
export function isBulkOp(op: ValidatedOp): op is ValidatedBulkOp {
  return op.kind === "patchMany" || op.kind === "deleteMany";
}

export function isLinkOp(op: ValidatedOp): op is ValidatedLinkOp {
  return op.kind === "link" || op.kind === "unlink";
}

function invalidOp(message: string, context: ValidationContext): TxError {
  return new TxError("invalid_op", message, {
    txId: context.txId,
    opIndex: context.opIndex,
  });
}

function invalidValue(message: string, context: ValidationContext): TxError {
  return new TxError("invalid_value", message, {
    txId: context.txId,
    opIndex: context.opIndex,
  });
}
