/**
 * Saved reads: live queries that have rows after a restart without a network.
 *
 * Everything a till does is run on both stores, IndexedDB and AsyncStorage,
 * through `createClient()`. A "restart" is a second client over the same
 * storage; nothing else survives from the first one.
 */

import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { IDBFactory } from "fake-indexeddb";

import { AsyncStorageOutbox, type AsyncStorageLike } from "../src/client/async-storage-outbox";
import { ClaimRefusedError } from "../src/client/claim-refused";
import type { FetchLike, FetchResponseLike } from "../src/client/data-client";
import { IndexedDbOutbox, MemoryOutbox, type Outbox } from "../src/client/outbox";
import {
  AsyncStorageSavedReads,
  IndexedDbSavedReads,
  MAX_SAVED_READ_BYTES,
  MemorySavedReads,
  modelsRead,
  SAVED_READS_PREFIX,
  type SavedReadsSchema,
  type SavedReadsStore,
} from "../src/client/saved-reads";
import type { WebSocketLike } from "../src/client/socket";
import { createClient, type ClientConfig, type LiveState } from "../src/model/client";
import { model, schema, t } from "../src/schema";

const WORKSPACE = "6f1c2f3e-6b1a-4c9a-9a6f-2f3e6b1a4c9a";
const OTHER_WORKSPACE = "6f1c2f3e-6b1a-4c9a-9a6f-2f3e6b1a4c9b";
const DAY = 86_400_000;

const shop = schema({
  category: model({ name: t.string(), dishes: t.hasMany("dish") }),
  dish: model({ name: t.string(), price: t.number(), category: t.belongsTo("category", { optional: true }), notes: t.hasMany("note") }),
  sale: model({ total: t.number() }),
  note: model({ text: t.string(), dish: t.belongsTo("dish") }),
  customer: model({ email: t.string().personal({ subject: "self" }) }),
});
type Shop = typeof shop.models;
const MODELS = ["category", "dish", "sale"] as const;

class FakeSocket implements WebSocketLike {
  sent: Array<Record<string, any>> = [];
  onopen: ((event: unknown) => void) | null = null;
  onmessage: ((event: { data: unknown }) => void) | null = null;
  onerror: ((event: unknown) => void) | null = null;
  onclose: ((event: unknown) => void) | null = null;
  send(data: string): void {
    this.sent.push(JSON.parse(data));
  }
  close(): void {}
  push(message: unknown): void {
    this.onmessage?.({ data: JSON.stringify(message) });
  }
  ready(shards?: { count: number; epoch: number }): void {
    this.onopen?.({});
    this.push({ type: "session:ready", workspaceId: WORKSPACE, connections: 1, ...(shards ? { shards } : {}) });
  }
  /** The id of the latest subscription to `namespace`. */
  sub(namespace: string): string {
    const found = this.sent.findLast((message) => message.type === "query:subscribe" && namespace in message.query);
    if (!found) throw new Error(`no subscription to ${namespace}`);
    return found.id;
  }
  data(namespace: string, rows: unknown[], pageInfo?: unknown): void {
    this.push({ type: "query:data", id: this.sub(namespace), seq: 1, data: { [namespace]: rows }, ...(pageInfo ? { pageInfo } : {}) });
  }
  diff(namespace: string, change: { added?: unknown[]; updated?: unknown[]; removed?: string[] }): void {
    this.push({ type: "query:diff", id: this.sub(namespace), seq: 2, namespace, added: [], updated: [], removed: [], ...change });
  }
}

class FakeAsyncStorage implements AsyncStorageLike {
  readonly values = new Map<string, string>();
  async getItem(key: string) { return this.values.get(key) ?? null; }
  async setItem(key: string, value: string) { this.values.set(key, value); }
  async removeItem(key: string) { this.values.delete(key); }
  async getAllKeys() { return [...this.values.keys()]; }
}

/** One device: what is on its disk, however often the app restarts. */
interface Device {
  reads(): SavedReadsStore;
  outbox(): Outbox;
}
const devices: Record<string, () => Device> = {
  IndexedDB: () => {
    const factory = new IDBFactory();
    return { reads: () => new IndexedDbSavedReads(factory), outbox: () => new IndexedDbOutbox(factory, "outbox") };
  },
  AsyncStorage: () => {
    const storage = new FakeAsyncStorage();
    return { reads: () => new AsyncStorageSavedReads(storage), outbox: () => new AsyncStorageOutbox(storage) };
  },
};

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
async function until(done: () => boolean | Promise<boolean>, what: string): Promise<void> {
  for (let i = 0; i < 400; i += 1) {
    if (await done()) return;
    await sleep(5);
  }
  throw new Error(`timed out waiting for ${what}`);
}
/** Long enough for anything already under way to land. */
const quiet = () => sleep(40);

type Reply = (body: Record<string, any>) => { status: number; body: unknown } | "network";
const accept: Reply = () => ({ status: 200, body: { ok: true, result: { seq: 1 } } });
const down: Reply = () => "network";

const open: Array<{ $close(): void }> = [];
afterEach(() => {
  for (const db of open.splice(0)) db.$close();
});

function start(device: Device, options: Partial<ClientConfig<Shop>> & { online?: boolean; reply?: Reply; now?: () => number } = {}) {
  const { online = true, reply = online ? accept : down, now, ...config } = options;
  const sockets: FakeSocket[] = [];
  const bodies: Array<Record<string, any>> = [];
  const state = { reply, claims: 0 };
  const fetch: FetchLike = async (_url, init) => {
    const body = init.body ? JSON.parse(init.body) : {};
    const answer = state.reply(body);
    if (answer === "network") throw new TypeError("fetch failed");
    bodies.push(body);
    return new Response(JSON.stringify(answer.body), { status: answer.status }) as unknown as FetchResponseLike;
  };
  const db = createClient<Shop>(
    {
      schema: shop as never,
      url: "http://127.0.0.1:8787",
      workspace: WORKSPACE,
      userId: "till-1",
      getToken: async () => {
        state.claims += 1;
        if (!online) throw new TypeError("fetch failed");
        return `e30.${btoa(JSON.stringify({ sub: options.userId ?? "till-1" }))}.x`;
      },
      outbox: device.outbox(),
      savedReads: { models: MODELS, store: device.reads() },
      ...config,
    },
    {
      fetch,
      now,
      createWebSocket: () => {
        const socket = new FakeSocket();
        sockets.push(socket);
        return socket;
      },
    }
  );
  open.push(db);
  return { db, sockets, bodies, state };
}

function watch<T>(query: { subscribe(listener: (state: LiveState<T>) => void): () => void }) {
  const states: LiveState<T>[] = [];
  const stop = query.subscribe((state) => states.push(state));
  return { states, stop, get last() { return states[states.length - 1]; } };
}

const savedKeys = (device: Device) => device.reads().keys(SAVED_READS_PREFIX);
const rice = { id: "d1", name: "Nasi", price: 3300 };
const soup = { id: "d2", name: "Soto", price: 1500 };

/** A session that reads the menu online and then stops. */
async function menuSaved(device: Device, rows: unknown[] = [rice, soup], options: Parameters<typeof start>[1] = {}) {
  const session = start(device, options);
  watch(session.db.dish.findMany({}));
  await until(() => session.sockets.length > 0, "a socket");
  session.sockets[0].ready();
  session.sockets[0].data("dish", rows);
  await until(async () => (await savedKeys(device)).length > 0, "the menu to be saved");
  session.db.$close();
  return session;
}

for (const [name, make] of Object.entries(devices)) {
  describe(`saved reads on ${name}`, () => {
    test("restart with no network: the menu arrives stale, and no claim was needed", async () => {
      const device = make();
      const before = Date.now();
      await menuSaved(device);

      // A getToken that never answers: the rows cannot have waited for it.
      const till = start(device, { getToken: () => new Promise(() => {}), online: false });
      const menu = watch(till.db.dish.findMany({}));
      expect(menu.states[0]).toEqual({ data: undefined, isLoading: true, error: null });
      await until(() => menu.last.data !== undefined, "the saved menu");

      expect(menu.last).toMatchObject({ data: [rice, soup], stale: true, isLoading: false, error: null });
      expect(menu.last.savedAt).toBeGreaterThanOrEqual(before);
      expect(menu.last.savedAt).toBeLessThanOrEqual(Date.now());
      expect(till.sockets).toHaveLength(0);
    });

    test("an awaited read stays a network read and fails offline", async () => {
      const device = make();
      await menuSaved(device);
      const till = start(device, { online: false });
      await expect(till.db.dish.findMany({}).then((rows) => rows)).rejects.toThrow("fetch failed");
    });

    test("reconnect: the server's rows replace the saved ones, and a deleted dish is gone", async () => {
      const device = make();
      await menuSaved(device);
      const till = start(device);
      const menu = watch(till.db.dish.findMany({}));
      await until(() => menu.last.stale === true, "the saved menu");

      till.sockets[0].ready();
      till.sockets[0].data("dish", [{ ...rice, price: 3500 }]);
      expect(menu.last).toEqual({ data: [{ ...rice, price: 3500 }] as never, isLoading: false, error: null });
      expect("stale" in menu.last || "savedAt" in menu.last).toBe(false);

      till.db.$close();
      await quiet();
      const again = watch(start(device, { online: false }).db.dish.findMany({}));
      await until(() => again.last.data !== undefined, "the newer menu");
      expect(again.last.data).toEqual([{ ...rice, price: 3500 }] as never);
    });

    test("live changes are saved too", async () => {
      const device = make();
      const first = start(device);
      watch(first.db.dish.findMany({}));
      await until(() => first.sockets.length > 0, "a socket");
      first.sockets[0].ready();
      first.sockets[0].data("dish", [rice, soup]);
      first.sockets[0].diff("dish", { updated: [{ ...rice, price: 3400 }], removed: ["d2"] });
      first.db.$close();
      await quiet();

      const menu = watch(start(device, { online: false }).db.dish.findMany({}));
      await until(() => menu.last.data !== undefined, "the saved menu");
      expect(menu.last.data).toEqual([{ ...rice, price: 3400 }] as never);
    });

    test("three sales queued, then an offline restart: the saved rows plus all three, in order", async () => {
      const device = make();
      const first = start(device);
      watch(first.db.sale.findMany({}));
      await until(() => first.sockets.length > 0, "a socket");
      first.sockets[0].ready();
      first.sockets[0].data("sale", [{ id: "s0", total: 1 }]);
      await until(async () => (await savedKeys(device)).length > 0, "the sales to be saved");
      first.state.reply = down;
      for (const n of [1, 2, 3]) {
        expect((await first.db.sale.create({ data: { id: `s${n}`, total: n * 10 } })).status).toBe("queued");
        await sleep(2);
      }
      first.db.$close();

      const till = start(device, { online: false });
      const sales = watch(till.db.sale.findMany({}));
      await until(() => sales.last.data !== undefined, "the saved sales");
      expect(sales.last.stale).toBe(true);
      expect(sales.last.data!.map((row) => [row.id, row.total])).toEqual([["s0", 1], ["s1", 10], ["s2", 20], ["s3", 30]]);
      // And one made now goes on top of those.
      await till.db.sale.create({ data: { id: "s4", total: 40 } });
      expect(sales.last.data!.map((row) => row.id)).toEqual(["s0", "s1", "s2", "s3", "s4"]);
    });

    test("queued sales stay on top when the server answers before they are sent", async () => {
      const device = make();
      const first = start(device, { online: false });
      for (const n of [1, 2]) await first.db.sale.create({ data: { id: `s${n}`, total: n } });
      first.db.$close();

      const till = start(device, { reply: down });
      const sales = watch(till.db.sale.findMany({}));
      await until(() => till.sockets.length > 0, "a socket");
      till.sockets[0].ready();
      till.sockets[0].data("sale", []);
      await until(() => sales.last.data?.length === 2, "both queued sales");
      expect(sales.last.stale).toBeUndefined();
    });

    test("an unsent or refused write is never in the saved result", async () => {
      const device = make();
      const first = start(device);
      const menu = watch(first.db.dish.findMany({}));
      await until(() => first.sockets.length > 0, "a socket");
      const [socket] = first.sockets;
      socket.ready();
      socket.data("dish", [rice, soup]);

      first.state.reply = down;
      expect((await first.db.dish.update({ where: { id: "d1" }, data: { price: 1 } })).status).toBe("queued");
      expect(menu.last.data![0].price).toBe(1);
      // A diff about another row arrives while the write waits.
      socket.diff("dish", { updated: [{ ...soup, price: 1600 }] });
      expect(menu.last.data!.map((row) => row.price)).toEqual([1, 1600]);
      // And so does a whole new result, as after a reconnect.
      socket.data("dish", [rice, { ...soup, price: 1600 }]);
      expect(menu.last.data!.map((row) => row.price)).toEqual([1, 1600]);

      first.state.reply = () => ({ status: 403, body: { ok: false, error: { code: "permission_denied", message: "no" } } });
      await first.db.$flush();
      first.db.$close();
      await quiet();

      const offline = watch(start(device, { online: false }).db.dish.findMany({}));
      await until(() => offline.last.data !== undefined, "the saved menu");
      expect(offline.last.data!.map((row) => row.price)).toEqual([3300, 1600]);
    });

    test("a query that reads an unlisted model writes nothing", async () => {
      const device = make();
      const session = start(device);
      watch(session.db.dish.findMany({ include: { notes: true } }));
      await until(() => session.sockets.length > 0, "a socket");
      session.sockets[0].ready();
      session.sockets[0].data("dish", [{ ...rice, notes: [{ id: "n1", text: "secret" }] }]);
      session.db.$close();
      await quiet();
      expect(await savedKeys(device)).toEqual([]);
    });

    test("another user, workspace, address and a changed model each start empty", async () => {
      const device = make();
      await menuSaved(device);
      const changed = schema({
        category: model({ name: t.string(), dishes: t.hasMany("dish") }),
        dish: model({ name: t.string(), price: t.number(), spicy: t.boolean().default(false), category: t.belongsTo("category", { optional: true }) }),
        sale: model({ total: t.number() }),
      });
      for (const other of [
        { userId: "till-2" },
        { workspace: OTHER_WORKSPACE },
        { url: "http://127.0.0.1:9999" },
        { schema: changed as never },
      ]) {
        const menu = watch(start(device, { ...other, online: false }).db.dish.findMany({}));
        await quiet();
        expect(menu.last).toEqual({ data: undefined, isLoading: true, error: null });
      }
      // The first one still has its own.
      const menu = watch(start(device, { online: false }).db.dish.findMany({}));
      await until(() => menu.last.data !== undefined, "the saved menu");
    });

    test("a refused claim empties the store and the screen, and reports it", async () => {
      const device = make();
      await menuSaved(device);
      let refuse = () => {};
      const till = start(device, { getToken: () => new Promise((_, reject) => { refuse = () => reject(new ClaimRefusedError(403)); }) });
      const menu = watch(till.db.dish.findMany({}));
      await until(() => menu.last.stale === true, "the saved menu");
      refuse();
      await until(() => menu.last.error !== null, "the refusal");
      expect(menu.last).toMatchObject({ data: undefined, isLoading: false, error: { code: "unauthenticated" } });
      expect(menu.last.stale).toBeUndefined();
      await until(async () => (await savedKeys(device)).length === 0, "an empty store");
    });

    test("a claim the engine refuses three times over empties the store", async () => {
      const device = make();
      await menuSaved(device);
      const till = start(device);
      const menu = watch(till.db.dish.findMany({}));
      for (let n = 0; n < 3; n += 1) {
        await until(() => till.sockets.length > n, "a socket");
        till.sockets[n].onopen?.({});
        till.sockets[n].push({ type: "session:error", code: "unauthenticated", message: "not a member" });
      }
      await until(() => menu.last.error !== null, "the refusal");
      expect(menu.last).toMatchObject({ data: undefined, error: { code: "unauthenticated", message: "not a member" } });
      await until(async () => (await savedKeys(device)).length === 0, "an empty store");
    });

    test("a network failure is not a refusal", async () => {
      const device = make();
      await menuSaved(device);
      const till = start(device, { online: false });
      const menu = watch(till.db.dish.findMany({}));
      await until(() => menu.last.stale === true, "the saved menu");
      await till.db.dish.findMany({}).then(() => {}, () => {});
      await till.db.$flush();
      await quiet();
      expect(menu.last).toMatchObject({ data: [rice, soup], stale: true, error: null });
      expect(await savedKeys(device)).toHaveLength(1);
    });

    test("after signing in again the same client saves again", async () => {
      const device = make();
      let refused = true;
      const till = start(device, {
        getToken: async () => {
          if (refused) throw new ClaimRefusedError(401);
          return `e30.${btoa(JSON.stringify({ sub: "till-1" }))}.x`;
        },
      });
      const menu = watch(till.db.dish.findMany({}));
      await until(() => menu.last.error !== null, "the refusal");
      refused = false;
      watch(till.db.sale.findMany({}));
      await until(() => till.sockets.length > 0, "a socket");
      till.sockets[0].ready();
      till.sockets[0].data("dish", [rice]);
      await until(async () => (await savedKeys(device)).length === 1, "the menu to be saved");
    });

    test("$clearSavedReads() removes this user's results in every workspace, and nothing is saved after it", async () => {
      const device = make();
      await menuSaved(device);
      await menuSaved(device, [rice], { workspace: OTHER_WORKSPACE });
      await menuSaved(device, [rice], { userId: "till-2" });
      const till = start(device);
      watch(till.db.dish.findMany({}));
      await until(() => till.sockets.length > 0, "a socket");
      till.sockets[0].ready();
      till.sockets[0].data("dish", [rice]);
      await till.db.$clearSavedReads();
      till.sockets[0].data("dish", [rice, soup]);
      till.db.$close();
      await quiet();
      const left = await savedKeys(device);
      expect(left).toHaveLength(1);
      expect(left[0]).toContain("till-2");
    });
  });
}

describe("saved reads: rules", () => {
  const memory = (): Device => {
    const reads = new MemorySavedReads();
    const outbox = new MemoryOutbox();
    return { reads: () => reads, outbox: () => outbox };
  };

  test("the server answering first wins over a slow store", async () => {
    const device = memory();
    await menuSaved(device);
    const slow = device.reads();
    const get = slow.get.bind(slow);
    slow.get = async (key) => { await sleep(30); return get(key); };
    const till = start(device);
    const menu = watch(till.db.dish.findMany({}));
    await until(() => till.sockets.length > 0, "a socket");
    till.sockets[0].ready();
    till.sockets[0].data("dish", []);
    await sleep(60);
    expect(menu.states.some((state) => state.stale)).toBe(false);
    expect(menu.last.data).toEqual([]);
  });

  test("a store that fails, throws or never answers does not touch a live query", async () => {
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    const broken: SavedReadsStore[] = [
      { get: async () => { throw new Error("x"); }, set: async () => { throw new Error("full"); }, keys: async () => { throw new Error("x"); }, remove: async () => { throw new Error("x"); } },
      { get() { throw new Error("sync"); }, set() { throw new Error("sync"); }, keys() { throw new Error("sync"); }, remove() { throw new Error("sync"); } },
      { get: () => new Promise(() => {}), set: () => new Promise(() => {}), keys: () => new Promise(() => {}), remove: () => new Promise(() => {}) },
      { get: async () => "{ not json", set: async () => {}, keys: async () => [], remove: async () => {} },
    ];
    try {
      for (const reads of broken) {
        const till = start({ reads: () => reads, outbox: () => new MemoryOutbox() });
        const menu = watch(till.db.dish.findMany({}));
        await until(() => till.sockets.length > 0, "a socket");
        till.sockets[0].ready();
        till.sockets[0].data("dish", [rice]);
        await quiet();
        till.sockets[0].diff("dish", { added: [soup] });
        expect(menu.last).toEqual({ data: [rice, soup] as never, isLoading: false, error: null });
        till.db.$close();
      }
      expect(warn.mock.calls.some(([message]) => String(message).includes("full"))).toBe(true);
    } finally {
      warn.mockRestore();
    }
  });

  test("$clearSavedReads() says so when the store could not delete", async () => {
    const device = memory();
    device.reads().keys = async () => { throw new Error("locked"); };
    await expect(start(device).db.$clearSavedReads()).rejects.toThrow("locked");
  });

  test("a listed model with a personal field, an unknown model, no userId: refused", () => {
    const device = memory();
    const making = (config: object) => () => start(device, config as never);
    const store = device.reads();
    expect(making({ savedReads: { models: ["dish", "customer"], store } })).toThrow(/"customer" has a personal field \(email\)/);
    expect(making({ savedReads: { models: ["dishes"], store } })).toThrow(/"dishes" is not a model/);
    expect(making({ savedReads: { models: [], store } })).toThrow(/needs models/);
    expect(making({ savedReads: { models: ["dish"], store, maxAgeDays: 0 } })).toThrow(/maxAgeDays/);
    expect(making({ userId: undefined })).toThrow(/needs userId/);
  });

  test("a store factory is called once, also for $across clients, whose merged rows say they are stale", async () => {
    const device = memory();
    await menuSaved(device);
    await menuSaved(device, [soup], { workspace: OTHER_WORKSPACE });
    let made = 0;
    const till = start(device, { online: false, savedReads: { models: MODELS, store: () => { made += 1; return device.reads(); } } });
    const all = watch(till.db.$across([WORKSPACE, OTHER_WORKSPACE], { getToken: () => new Promise(() => {}) }).dish.findMany({}));
    await until(() => all.last.data?.length === 3, "both saved menus");
    expect(all.last).toMatchObject({ stale: true, isLoading: false });
    expect(typeof all.last.savedAt).toBe("number");
    expect(made).toBe(1);
  });

  test("at most two saves a second, and the last one wins", async () => {
    const device = memory();
    const store = device.reads();
    const set = store.set.bind(store);
    const at: number[] = [];
    store.set = async (key, value) => { at.push(performance.now()); await set(key, value); };
    const till = start(device);
    watch(till.db.dish.findMany({}));
    await until(() => till.sockets.length > 0, "a socket");
    till.sockets[0].ready();
    till.sockets[0].data("dish", [rice]);
    for (let price = 0; price < 60; price += 1) {
      till.sockets[0].diff("dish", { updated: [{ ...rice, price }] });
      await sleep(20);
    }
    await sleep(550);
    expect(at.length).toBeLessThanOrEqual(5);
    for (let n = 1; n < at.length; n += 1) expect(at[n] - at[n - 1]).toBeGreaterThan(480);
    const [key] = await store.keys(SAVED_READS_PREFIX);
    expect(JSON.parse((await store.get(key))!).data.dish[0].price).toBe(59);
  }, 10_000);

  test("a result over 2 MB is not kept, and development is told", async () => {
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    try {
      const device = memory();
      const till = start(device);
      watch(till.db.dish.findMany({}));
      await until(() => till.sockets.length > 0, "a socket");
      till.sockets[0].ready();
      till.sockets[0].data("dish", [rice]);
      await until(async () => (await savedKeys(device)).length === 1, "the small result");
      // Counted in bytes: each of these is two.
      till.sockets[0].data("dish", [{ ...rice, name: "é".repeat(MAX_SAVED_READ_BYTES / 2) }]);
      till.db.$close();
      await quiet();
      expect(await savedKeys(device)).toEqual([]);
      expect(warn.mock.calls.filter(([message]) => String(message).includes("over the 2 MB"))).toHaveLength(1);
    } finally {
      warn.mockRestore();
    }
  });

  test("results older than maxAgeDays are dropped, other users' too", async () => {
    const disk = new FakeAsyncStorage();
    // A new store object per start, as after a real restart.
    const device: Device = { reads: () => new AsyncStorageSavedReads(disk), outbox: () => new MemoryOutbox() };
    const old = () => Date.now() - 31 * DAY;
    await menuSaved(device, [rice], { now: old });
    await menuSaved(device, [rice], { now: old, userId: "till-2" });
    disk.values.set("another-app", "kept");
    const menu = watch(start(device, { online: false }).db.dish.findMany({}));
    await until(async () => (await savedKeys(device)).length === 0, "the old results to go");
    expect(menu.last.data).toBeUndefined();
    expect(disk.values.get("another-app")).toBe("kept");
  });

  test("a query the caller may no longer read is forgotten", async () => {
    const device = memory();
    await menuSaved(device);
    const till = start(device);
    const menu = watch(till.db.dish.findMany({}));
    await until(() => menu.last.stale === true, "the saved menu");
    till.sockets[0].ready();
    till.sockets[0].push({ type: "query:error", id: till.sockets[0].sub("dish"), code: "permission_denied", message: "no" });
    expect(menu.last).toMatchObject({ data: undefined, error: { code: "permission_denied" } });
    await until(async () => (await savedKeys(device)).length === 0, "an empty store");
  });

  test("a workspace with several shards saves nothing", async () => {
    const device = memory();
    await menuSaved(device);
    const till = start(device, { reply: down });
    watch(till.db.dish.findMany({}));
    await until(() => till.sockets.length > 0, "a socket");
    till.sockets[0].ready({ count: 2, epoch: 2 });
    till.sockets[0].data("dish", [rice]);
    till.db.$close();
    await quiet();
    expect(await savedKeys(device)).toEqual([]);
  });

  test("a saved page does not load more until the server has answered", async () => {
    const device = memory();
    const pageInfo = { dish: { limit: 1, returned: 1, hasMore: true, nextCursor: "c1" } };
    const first = start(device);
    watch(first.db.dish.findPage({ take: 1 }));
    await until(() => first.sockets.length > 0, "a socket");
    first.sockets[0].ready();
    first.sockets[0].data("dish", [rice], pageInfo);
    first.db.$close();
    await quiet();
    const till = start(device, { online: false });
    const query = till.db.dish.findPage({ take: 1 });
    const page = watch(query);
    await until(() => page.last.stale === true, "the saved page");
    expect(page.last.data).toEqual({ rows: [rice] as never, hasMore: true, cursor: "c1" });
    expect(await query.loadMore()).toBe(false);
  });

  test("a sale that landed before the crash is not counted twice after it", async () => {
    const device = memory();
    const first = start(device);
    watch(first.db.dish.findMany({}));
    await until(() => first.sockets.length > 0, "a socket");
    first.sockets[0].ready();
    first.sockets[0].data("dish", [{ ...rice, price: 10 }]);
    // The engine applied this, but the answer was lost.
    first.state.reply = down;
    await first.db.dish.update({ where: { id: "d1" }, data: { price: { decrement: 1 } } });
    first.db.$close();

    const till = start(device, { reply: down });
    const menu = watch(till.db.dish.findMany({}));
    await until(() => till.sockets.length > 0, "a socket");
    const [socket] = till.sockets;
    socket.ready();
    socket.data("dish", [{ ...rice, price: 9 }]);
    till.state.reply = accept; // a replay: acknowledged, and no diff follows
    const asked = socket.sent.length;
    await till.db.$flush();
    await until(() => till.bodies.length > 0 && socket.sent.length > asked, "a fresh read after the replay");
    socket.data("dish", [{ ...rice, price: 9 }]);
    expect(menu.last.data![0].price).toBe(9);
  });

  test("writes another tab sent from the same queue stop being laid over the rows", async () => {
    const device = memory();
    const first = start(device, { online: false });
    await first.db.sale.create({ data: { id: "s1", total: 1 } });
    first.db.$close();
    await menuSaved(device, [], { reply: down });

    const till = start(device, { reply: down });
    const sales = watch(till.db.sale.findMany({}));
    await until(() => till.sockets.length > 0, "a socket");
    till.sockets[0].ready();
    till.sockets[0].data("sale", []);
    await until(() => sales.last.data?.length === 1, "the queued sale");
    await quiet();
    await device.outbox().clear();
    await till.db.$flush();
    expect(sales.last.data).toEqual([]);
  });

  test("without savedReads nothing is stored or read", async () => {
    const device = memory();
    await menuSaved(device);
    const till = start(device, { savedReads: undefined, online: false });
    const menu = watch(till.db.dish.findMany({}));
    await quiet();
    expect(menu.states).toEqual([{ data: undefined, isLoading: true, error: null }]);
    await till.db.$clearSavedReads();
    expect(await savedKeys(device)).toHaveLength(1);
  });

  test("the models a query reads include relations and relation filters, at any depth", () => {
    const { db } = start(memory());
    const reads = (query: { document: never }) => [...(modelsRead((shop as unknown as SavedReadsSchema).graph, query.document) ?? [])].sort();
    expect(reads(db.dish.findMany({ where: { price: { gt: 1 } } }) as never)).toEqual(["dish"]);
    expect(reads(db.category.findMany({ include: { dishes: { include: { notes: true } } } }) as never)).toEqual(["category", "dish", "note"]);
    expect(reads(db.dish.count({ where: { OR: [{ price: 1 }, { NOT: { notes: { some: { text: "x" } } } }] } }) as never)).toEqual(["dish", "note"]);
    expect(reads(db.category.findMany({ where: { dishes: { some: { notes: { some: { text: "x" } } } } } }) as never)).toEqual(["category", "dish", "note"]);
    expect(modelsRead((shop as unknown as SavedReadsSchema).graph, { nope: {} })).toBeNull();
  });
});
