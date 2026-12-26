/**
 * Saved reads: the last server result of a live query, kept on the device so
 * the query has rows after a restart without a network.
 *
 * `SavedReads` holds every rule: which queries may be saved, under which key,
 * how often, how large and for how long. A store only keeps strings, so the
 * browser and React Native behave the same.
 *
 * Nothing here may break a live query: a store that fails, is full or holds
 * something unreadable reads as "nothing saved".
 */

import type { AsyncStorageLike } from "./async-storage-outbox";
import { removeStorageKeys } from "./async-storage-outbox";
import { stableStringify } from "./stable";
import type { QueryDocument, QueryPageInfo, QueryResult } from "./types";

export const SAVED_READS_DB_NAME = "tapedb-saved-reads";
const SAVED_READS_STORE_NAME = "reads";

/** Every key starts here, so a shared store keeps its other keys. */
export const SAVED_READS_PREFIX = "tapedb-reads:v1:";

/** Results are written at most this often per query. */
export const SAVE_INTERVAL_MS = 500;
/** A larger result is not saved. */
export const MAX_SAVED_READ_BYTES = 2 * 1024 * 1024;
export const DEFAULT_SAVED_READS_MAX_AGE_DAYS = 30;
const DAY_MS = 86_400_000;

/**
 * Where saved reads are kept: strings by key. The browser default is
 * `IndexedDbSavedReads`; `@tapedb/react-native` passes `AsyncStorageSavedReads`.
 */
export interface SavedReadsStore {
  get(key: string): Promise<string | null>;
  set(key: string, value: string): Promise<void>;
  /** Every key that starts with `prefix`. */
  keys(prefix: string): Promise<readonly string[]>;
  remove(keys: readonly string[]): Promise<void>;
}

/** `savedReads.store` accepts the store itself or something that makes one. */
export type SavedReadsStoreFactory = () => SavedReadsStore;

/** Kept in memory only: for tests and server rendering. */
export class MemorySavedReads implements SavedReadsStore {
  private readonly values = new Map<string, string>();

  async get(key: string): Promise<string | null> {
    return this.values.get(key) ?? null;
  }

  async set(key: string, value: string): Promise<void> {
    this.values.set(key, value);
  }

  async keys(prefix: string): Promise<readonly string[]> {
    return [...this.values.keys()].filter((key) => key.startsWith(prefix));
  }

  async remove(keys: readonly string[]): Promise<void> {
    for (const key of keys) this.values.delete(key);
  }
}

/** The browser default: one IndexedDB database for the origin. */
export class IndexedDbSavedReads implements SavedReadsStore {
  private opened: Promise<IDBDatabase> | null = null;

  constructor(
    private readonly factory: IDBFactory,
    private readonly dbName: string = SAVED_READS_DB_NAME
  ) {}

  async get(key: string): Promise<string | null> {
    const value = await this.request<unknown>("readonly", (store) => store.get(key));
    return typeof value === "string" ? value : null;
  }

  async set(key: string, value: string): Promise<void> {
    await this.request("readwrite", (store) => store.put(value, key));
  }

  async keys(prefix: string): Promise<readonly string[]> {
    const keys = await this.request<IDBValidKey[]>("readonly", (store) => store.getAllKeys());
    return keys.filter((key): key is string => typeof key === "string" && key.startsWith(prefix));
  }

  async remove(keys: readonly string[]): Promise<void> {
    if (keys.length === 0) return;
    await this.request("readwrite", (store) => {
      for (const key of keys.slice(1)) store.delete(key);
      return store.delete(keys[0]);
    });
  }

  private open(): Promise<IDBDatabase> {
    if (this.opened) return this.opened;
    const opened = new Promise<IDBDatabase>((resolve, reject) => {
      const request = this.factory.open(this.dbName, 1);
      request.onupgradeneeded = () => {
        if (!request.result.objectStoreNames.contains(SAVED_READS_STORE_NAME)) {
          request.result.createObjectStore(SAVED_READS_STORE_NAME);
        }
      };
      request.onsuccess = () => {
        const db = request.result;
        // The browser may close the database (site data cleared): open it again.
        db.onclose = () => { this.opened = null; };
        db.onversionchange = () => { this.opened = null; db.close(); };
        resolve(db);
      };
      request.onerror = () => reject(request.error ?? new Error("IndexedDB open failed."));
      request.onblocked = () => reject(new Error("IndexedDB open was blocked."));
    });
    this.opened = opened;
    opened.catch(() => {
      if (this.opened === opened) this.opened = null;
    });
    return opened;
  }

  private async request<T>(mode: IDBTransactionMode, run: (store: IDBObjectStore) => IDBRequest<T>): Promise<T> {
    const db = await this.open();
    return new Promise<T>((resolve, reject) => {
      const transaction = db.transaction(SAVED_READS_STORE_NAME, mode);
      const request = run(transaction.objectStore(SAVED_READS_STORE_NAME));
      // A request that succeeded is not committed yet: a full disk aborts later.
      transaction.oncomplete = () => resolve(request.result);
      transaction.onerror = () => reject(transaction.error ?? new Error("IndexedDB transaction failed."));
      transaction.onabort = () => reject(transaction.error ?? new Error("IndexedDB transaction aborted."));
    });
  }
}

/** Saved reads over AsyncStorage, or any store with its five calls. */
export class AsyncStorageSavedReads implements SavedReadsStore {
  constructor(private readonly storage: AsyncStorageLike) {}

  get(key: string): Promise<string | null> {
    return this.storage.getItem(key);
  }

  set(key: string, value: string): Promise<void> {
    return this.storage.setItem(key, value);
  }

  async keys(prefix: string): Promise<readonly string[]> {
    return (await this.storage.getAllKeys()).filter((key) => key.startsWith(prefix));
  }

  remove(keys: readonly string[]): Promise<void> {
    return removeStorageKeys(this.storage, keys);
  }
}

/** IndexedDB where there is one, otherwise memory. */
export function createSavedReadsStore(): SavedReadsStore {
  try {
    if (typeof indexedDB !== "undefined" && indexedDB) return new IndexedDbSavedReads(indexedDB);
  } catch {
    // Reading `indexedDB` itself can throw where storage is blocked.
  }
  return new MemorySavedReads();
}

// ---- Which queries, under which key ------------------------------------------

/** The part of a schema this file reads. */
export interface SavedReadsSchema {
  graph: Record<string, { relations: Record<string, { target: string }> }>;
  models: Record<string, { fields: Record<string, unknown> }>;
  registry: { namespaces: Record<string, unknown> };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Every model a query document reads: the top level, included relations at
 * any depth, and models named only by a relation filter. Null when it names
 * something the schema does not know.
 */
export function modelsRead(graph: SavedReadsSchema["graph"], document: QueryDocument): Set<string> | null {
  const models = new Set<string>();
  let known = true;

  const enter = (model: string | undefined): string | null => {
    if (model === undefined || !Object.hasOwn(graph, model)) {
      known = false;
      return null;
    }
    models.add(model);
    return model;
  };
  const related = (model: string, label: unknown): string | null =>
    enter(typeof label === "string" && Object.hasOwn(graph[model].relations, label) ? graph[model].relations[label].target : undefined);

  const filter = (model: string, where: unknown): void => {
    if (Array.isArray(where)) {
      for (const branch of where) filter(model, branch);
      return;
    }
    if (!isRecord(where)) return;
    for (const [key, value] of Object.entries(where)) {
      if (key === "$and" || key === "$or" || key === "$not") filter(model, value);
      if (key !== "$link") continue;
      for (const link of Array.isArray(value) ? value : [value]) {
        const target = related(model, isRecord(link) ? link.label : undefined);
        if (target !== null) filter(target, (link as Record<string, unknown>).where);
      }
    }
  };
  const node = (model: string, value: unknown): void => {
    if (!isRecord(value)) return;
    for (const [key, child] of Object.entries(value)) {
      if (key === "$") {
        if (isRecord(child)) filter(model, child.where);
        continue;
      }
      const target = related(model, key);
      if (target !== null) node(target, child);
    }
  };

  for (const [name, value] of Object.entries(document)) {
    const model = enter(name);
    if (model !== null) node(model, value);
  }
  return known ? models : null;
}

/** A 106-bit fingerprint (two cyrb53 passes). It names a schema; it protects nothing. */
function fingerprint(text: string): string {
  const pass = (seed: number): string => {
    let a = 0xdeadbeef ^ seed;
    let b = 0x41c6ce57 ^ seed;
    for (let index = 0; index < text.length; index += 1) {
      const code = text.charCodeAt(index);
      a = Math.imul(a ^ code, 2654435761);
      b = Math.imul(b ^ code, 1597334677);
    }
    a = Math.imul(a ^ (a >>> 16), 2246822507) ^ Math.imul(b ^ (b >>> 13), 3266489909);
    b = Math.imul(b ^ (b >>> 16), 2246822507) ^ Math.imul(a ^ (a >>> 13), 3266489909);
    return (4294967296 * (2097151 & b) + (a >>> 0)).toString(36);
  };
  return `${pass(0)}.${pass(1)}`;
}

/** UTF-8 length of `text`, counted without allocating a copy. */
function utf8Bytes(text: string): number {
  let bytes = 0;
  for (let index = 0; index < text.length; index += 1) {
    const code = text.charCodeAt(index);
    // Each half of a surrogate pair counts two of the pair's four bytes.
    bytes += code < 0x80 ? 1 : code < 0x800 || (code >= 0xd800 && code <= 0xdfff) ? 2 : 3;
  }
  return bytes;
}

function warnInDevelopment(message: string): void {
  let production = true;
  try {
    // Written out in full: bundlers replace exactly this expression.
    production = process.env.NODE_ENV === "production";
  } catch {
    // No `process` and no bundler: say nothing.
  }
  if (!production) console.warn(`tapedb: ${message}`);
}

// ---- The policy --------------------------------------------------------------

export interface SavedResult {
  data: QueryResult;
  pageInfo?: QueryPageInfo;
  /** When the server sent it, ms since the epoch. */
  savedAt: number;
}

export interface SavedReadsConfig {
  schema: SavedReadsSchema;
  url: string;
  workspace: string;
  userId: string | undefined;
  models: readonly string[];
  maxAgeDays?: number;
  store: SavedReadsStore;
  now?: () => number;
}

interface Slot {
  /** The newest result not written yet. */
  next: SavedResult | null;
  timer: ReturnType<typeof setTimeout> | null;
  writing: boolean;
  lastWrite: number;
}

/** `{"expiresAt":…` leads every value, so pruning need not parse the rows. */
const EXPIRES = /^\{"expiresAt":(\d+)/;

/** Stores already pruned by this process: once per start is enough. */
const pruned = new WeakSet<SavedReadsStore>();

export class SavedReads {
  private readonly models: ReadonlySet<string>;
  private readonly graph: SavedReadsSchema["graph"];
  private readonly store: SavedReadsStore;
  private readonly now: () => number;
  private readonly maxAgeMs: number;
  /** This address and user, in every workspace. */
  private readonly accountPrefix: string;
  private readonly workspacePrefix: string;
  /** …and this version of the listed models. */
  private readonly prefix: string;

  private readonly slots = new Map<string, Slot>();
  private readonly writes = new Set<Promise<void>>();
  private readonly warned = new Set<string>();
  /** Removal under way; a write waits for it, so it cannot be undone by one. */
  private removing: Promise<void> = Promise.resolve();
  /** Moves on when saved results stop being this caller's to see. */
  private epoch = 0;
  private paused = false;
  private stopped = false;

  constructor(config: SavedReadsConfig) {
    const { schema, models } = config;
    if (!Array.isArray(models) || models.length === 0) {
      throw new Error("tapedb: savedReads needs models: name the models whose live queries may be kept on this device.");
    }
    for (const name of models) {
      if (!Object.hasOwn(schema.graph, name)) throw new Error(`tapedb: savedReads.models: "${name}" is not a model of this schema.`);
      for (const [field, member] of Object.entries(schema.models[name].fields)) {
        if (isRecord(member) && "personalSubject" in member) {
          throw new Error(
            `tapedb: savedReads.models: "${name}" has a personal field (${field}). Erasing a person could not reach a copy on this device, so it cannot be saved.`
          );
        }
      }
    }
    if (typeof config.userId !== "string" || config.userId.length === 0) {
      throw new Error("tapedb: savedReads needs userId (the claim subject), so one person's rows are never shown to another.");
    }
    const days = config.maxAgeDays ?? DEFAULT_SAVED_READS_MAX_AGE_DAYS;
    if (typeof days !== "number" || !Number.isFinite(days) || days <= 0) {
      throw new Error("tapedb: savedReads.maxAgeDays must be a number of days above 0.");
    }

    this.models = new Set(models);
    this.graph = schema.graph;
    this.store = config.store;
    this.now = config.now ?? (() => Date.now());
    this.maxAgeMs = days * DAY_MS;
    const version = fingerprint(
      stableStringify([...this.models].sort().map((name) => [name, schema.registry.namespaces[name], schema.graph[name].relations]))
    );
    // JSON strings end at their quote, so no scope is a prefix of another.
    this.accountPrefix = `${SAVED_READS_PREFIX}${JSON.stringify([config.url.replace(/\/+$/, ""), config.userId])}`;
    this.workspacePrefix = `${this.accountPrefix}${JSON.stringify(config.workspace)}`;
    this.prefix = `${this.workspacePrefix}${version}:`;
  }

  /** True when every model the query reads is listed. */
  covers(document: QueryDocument): boolean {
    const read = modelsRead(this.graph, document);
    return read !== null && read.size > 0 && [...read].every((name) => this.models.has(name));
  }

  /** The saved result, or null: none, too old, unreadable, or not to be shown any more. */
  async load(query: string): Promise<SavedResult | null> {
    if (this.paused || this.stopped) return null;
    const epoch = this.epoch;
    this.prune();
    try {
      const text = await this.store.get(this.prefix + query);
      if (text === null || epoch !== this.epoch) return null;
      const value: unknown = JSON.parse(text);
      if (!isRecord(value) || !isRecord(value.data) || typeof value.savedAt !== "number") return null;
      if (value.savedAt <= this.now() - this.maxAgeMs) {
        await this.store.remove([this.prefix + query]);
        return null;
      }
      return {
        data: value.data as QueryResult,
        savedAt: value.savedAt,
        ...(isRecord(value.pageInfo) ? { pageInfo: value.pageInfo as QueryPageInfo } : {}),
      };
    } catch {
      return null;
    }
  }

  /** Keeps `result` as the query's latest. Calls close together become one write. */
  save(query: string, result: SavedResult): void {
    if (this.paused || this.stopped) return;
    let slot = this.slots.get(query);
    if (!slot) {
      slot = { next: null, timer: null, writing: false, lastWrite: -Infinity };
      this.slots.set(query, slot);
    }
    slot.next = result;
    this.arm(query, slot);
  }

  /** Forgets one query, such as one the caller may no longer read. */
  drop(query: string): void {
    const slot = this.slots.get(query);
    if (slot) this.cancel(slot);
    void this.remove(async () => [this.prefix + query]).catch(() => undefined);
  }

  /**
   * Access to the workspace ended, or it has several shards: deletes its saved
   * reads and saves nothing until `resume()`.
   */
  forgetWorkspace(): void {
    this.paused = true;
    this.halt();
    void this.remove(() => this.store.keys(this.workspacePrefix)).catch(() => undefined);
  }

  resume(): void {
    this.paused = false;
  }

  /**
   * Signing out: deletes this user's saved reads in every workspace of this
   * address, and saves nothing more. Rejects when the store could not delete.
   */
  async clear(): Promise<void> {
    this.stopped = true;
    this.halt();
    await this.remove(() => this.store.keys(this.accountPrefix));
  }

  /** Writes what is waiting, without the pause between writes. */
  close(): void {
    for (const [query, slot] of this.slots) {
      if (slot.timer === null) continue;
      clearTimeout(slot.timer);
      slot.timer = null;
      this.write(query, slot);
    }
  }

  private arm(query: string, slot: Slot): void {
    if (slot.timer !== null || slot.writing || slot.next === null) return;
    // Bounded both ways, so a clock that was set back cannot hold a write.
    const wait = Math.min(SAVE_INTERVAL_MS, Math.max(0, slot.lastWrite + SAVE_INTERVAL_MS - Date.now()));
    slot.timer = setTimeout(() => {
      slot.timer = null;
      this.write(query, slot);
    }, wait);
  }

  private write(query: string, slot: Slot): void {
    const result = slot.next;
    slot.next = null;
    if (result === null || slot.writing || this.paused || this.stopped) return;
    slot.writing = true;
    slot.lastWrite = Date.now();
    const epoch = this.epoch;
    const work = this.removing
      .then(() => (epoch === this.epoch ? this.put(query, result) : undefined))
      .catch((error: unknown) => {
        this.warnOnce("store", `saving a live query failed (${error instanceof Error ? error.message : String(error)}). Live queries go on; the device keeps the older result.`);
      })
      .finally(() => {
        this.writes.delete(work);
        slot.writing = false;
        this.arm(query, slot);
      });
    this.writes.add(work);
  }

  private async put(query: string, result: SavedResult): Promise<void> {
    const text = JSON.stringify({
      expiresAt: Math.ceil(result.savedAt + this.maxAgeMs),
      savedAt: result.savedAt,
      data: result.data,
      ...(result.pageInfo === undefined ? {} : { pageInfo: result.pageInfo }),
    });
    const bytes = utf8Bytes(text);
    if (bytes > MAX_SAVED_READ_BYTES) {
      this.warnOnce(
        query,
        `a live query's result is ${(bytes / 1024 / 1024).toFixed(1)} MB, over the 2 MB savedReads keeps, so it will be missing after an offline restart. Narrow it with where, take or select: ${query.slice(0, 200)}`
      );
      // An older, smaller result would only be more wrong.
      await this.store.remove([this.prefix + query]);
      return;
    }
    await this.store.set(this.prefix + query, text);
  }

  private cancel(slot: Slot): void {
    if (slot.timer !== null) clearTimeout(slot.timer);
    slot.timer = null;
    slot.next = null;
  }

  private halt(): void {
    this.epoch += 1;
    for (const slot of this.slots.values()) this.cancel(slot);
  }

  /** Removes keys once the writes already under way are done, and before any later one. */
  private remove(keys: () => Promise<readonly string[]>): Promise<void> {
    const running = [...this.writes];
    const work = this.removing.then(async () => {
      await Promise.all(running);
      await this.store.remove(await keys());
    });
    this.removing = work.catch(() => undefined);
    return work;
  }

  /** Drops expired results of every account and schema version, once per start. */
  private prune(): void {
    if (pruned.has(this.store)) return;
    pruned.add(this.store);
    void (async () => {
      for (const key of await this.store.keys(SAVED_READS_PREFIX)) {
        const expires = EXPIRES.exec((await this.store.get(key)) ?? "")?.[1];
        // Not written by this session: that one is fresh.
        const fresh = key.startsWith(this.prefix) && this.slots.has(key.slice(this.prefix.length));
        if (!fresh && (expires === undefined || Number(expires) <= this.now())) await this.store.remove([key]);
      }
    })().catch(() => undefined);
  }

  private warnOnce(about: string, message: string): void {
    if (this.warned.has(about)) return;
    this.warned.add(about);
    warnInDevelopment(message);
  }
}
