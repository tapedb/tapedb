/**
 * Uniqueness across shards (ADR 0002, phase 5): a unique value has an index
 * row placed by the value, so two shards cannot both take it. On real rooms
 * behind the real Worker.
 */

import { Database } from "bun:sqlite";
import { afterEach, describe, expect, mock, test } from "bun:test";

import { WORKSPACE_ROLE_LEVELS } from "../src/claims";
import { signRoleClaim } from "../src/mint";
import { model, role, schema, t } from "../src/schema";
import { shardName } from "../src/engine/r2-keys";
import { uniqueId } from "../src/engine/tx-unique";
import { HASH_SPACE, shardForKey, type ShardDirectory } from "../src/shards/directory";
import { useStoredDirectorySource } from "../src/shards/router";
import { storeDirectory } from "../src/shards/stored";
import { FakeR2Bucket } from "./fixtures/test-support";
import { FakeRoomContext } from "./fixtures/room-harness";

class MockDurableObject {
  constructor(protected ctx: unknown, protected env: unknown) {}
}
mock.module("cloudflare:workers", () => ({ DurableObject: MockDurableObject }));
const { defineTapeDB } = await import("../src/worker/index");

const SECRET = "unique-test-secret-long-enough-32-chars";
const WS = "0190a5b2-7c3d-4e8f-9a0b-1c2d3e4f5b88";
const anyone = { read: role("member"), create: role("member"), update: role("member"), delete: role("member") } as const;
const four: ShardDirectory = { workspaceId: WS, epoch: 1, ranges: [0, 1, 2, 3].map((i) => ({ from: (HASH_SPACE / 4) * i, shard: shardName(WS, i) })) };
const shards = four.ranges.map((range) => range.shard);
const models = () => ({
  account: model({ name: t.string(), profiles: t.hasMany("profile") }).access(anyone),
  profile: model({ handle: t.string().unique(), account: t.belongsTo("account", { onDelete: "cascade" }) }).access(anyone).partitionBy("account"),
  person: model({ email: t.string().unique(), name: t.string() }).access(anyone),
  ticket: model({ eventId: t.string().index({ global: true }), seat: t.number() }).access(anyone),
});

function idOn(index: number, label: string): string {
  for (let n = 0; ; n += 1) {
    const id = `${label}-${n}`;
    if (shardForKey(four, id) === shards[index]) return id;
  }
}
/** An email whose index row is on shard `index`. */
function emailOn(index: number, label: string): string {
  for (let n = 0; ; n += 1) {
    const email = `${label}${n}@example.test`;
    if (shardForKey(four, uniqueId("person", "email", email)) === shards[index]) return email;
  }
}

async function harness(directory?: ShardDirectory) {
  useStoredDirectorySource();
  const app = defineTapeDB({ schema: schema(models()) });
  const data = new FakeR2Bucket();
  if (directory) await storeDirectory(data as never, directory, null);
  const rooms = new Map<string, { context: FakeRoomContext; room: InstanceType<typeof app.WorkspaceRoom>; db: Database }>();
  const calls: string[] = [];
  const open = (name: string) => {
    let entry = rooms.get(name);
    if (!entry) {
      const db = new Database(":memory:");
      const context = new FakeRoomContext(db, name);
      entry = { context, db, room: new app.WorkspaceRoom(context as never, env as never) };
      rooms.set(name, entry);
    }
    return entry;
  };
  const env = {
    DATA: data, FILES: new FakeR2Bucket(), TAPEDB_CLAIM_SECRET: SECRET, ENVIRONMENT: "development",
    WORKSPACE: { idFromName: (name: string) => name, get: (name: string) => new Proxy({}, { get: (_t, method: string) => async (...args: unknown[]) => {
      const entry = open(name);
      await entry.context.ready;
      if (method === "fetch") {
        const [input, init] = args as [Request | string, RequestInit | undefined];
        const request = typeof input === "string" ? new Request(input, init) : input;
        calls.push(`${new URL(request.url).pathname}@${name}`);
        return entry.room.fetch(request);
      }
      calls.push(method);
      return (entry.room as unknown as Record<string, (...a: unknown[]) => unknown>)[method]!(...args);
    } }) },
  } as never;
  const call = async (path: string, body: unknown, level: number = WORKSPACE_ROLE_LEVELS.MEMBER) => {
    const { token } = await signRoleClaim(SECRET, { sub: "u", workspaceId: WS, role: level });
    const response = await app.worker.fetch(new Request(`https://tapedb.test/engine/workspaces/${WS}${path}`, { method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: JSON.stringify(body) }), env, {} as ExecutionContext);
    const parsed = (await response.json()) as { ok: boolean; error?: { code: string; message: string } };
    return { status: response.status, code: parsed.error?.code ?? null, message: parsed.error?.message ?? "" };
  };
  const transact = (ops: unknown[]) => call("/transact", { txId: crypto.randomUUID(), clientTxId: crypto.randomUUID(), ops });
  /** Where each value's index row is, by value. */
  const index = () => {
    const found: Array<{ shard: string; value: unknown; row: string }> = [];
    for (const [shard, entry] of rooms) for (const row of entry.db.query(`SELECT value, row_id FROM _tapedb_unique WHERE id NOT IN (SELECT id FROM _tapedb_split_hidden)`).all() as Array<{ value: unknown; row_id: string }>) found.push({ shard, value: row.value, row: row.row_id });
    return found.sort((a, b) => String(a.value).localeCompare(String(b.value)));
  };
  const people = () => [...rooms.values()].flatMap((entry) => (entry.db.query("SELECT id, email FROM person WHERE id NOT IN (SELECT id FROM _tapedb_split_hidden)").all() as Array<{ id: string; email: string }>));
  const person = (id: string, email: string) => ({ op: "insert", namespace: "person", id, values: { email, name: id } });
  const query = async (document: unknown) => {
    const { token } = await signRoleClaim(SECRET, { sub: "u", workspaceId: WS, role: WORKSPACE_ROLE_LEVELS.MEMBER });
    const response = await app.worker.fetch(new Request(`https://tapedb.test/engine/workspaces/${WS}/query`, { method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: JSON.stringify({ query: document }) }), env, {} as ExecutionContext);
    return (await response.json()) as { ok: boolean; data: Record<string, Array<Record<string, unknown>>>; error?: { code: string } };
  };
  const entries = () => [...rooms.entries()].flatMap(([shard, entry]) => (entry.db.query(`SELECT row_id, value FROM _tapedb_gindex WHERE id NOT IN (SELECT id FROM _tapedb_split_hidden)`).all() as Array<{ row_id: string; value: string }>).map((row) => ({ shard, row: row.row_id, value: row.value })));
  return { transact, call, rooms, open, index, people, person, calls, query, entries };
}

afterEach(() => useStoredDirectorySource());

describe("unique values on one shard", () => {
  test("have an index row each, kept with every insert, change and delete", async () => {
    const h = await harness();
    expect((await h.transact([h.person("p1", "a@x.test"), h.person("p2", "b@x.test")])).status).toBe(200);
    expect(h.index().map((entry) => entry.value)).toEqual(["a@x.test", "b@x.test"]);
    expect((await h.transact([{ op: "patch", namespace: "person", id: "p1", values: { email: "c@x.test" } }])).status).toBe(200);
    expect(h.index().map((entry) => [entry.value, entry.row])).toEqual([["b@x.test", "p2"], ["c@x.test", "p1"]]);
    expect((await h.transact([h.person("p3", "b@x.test")])).code).toBe("unique_violation");
    expect((await h.transact([{ op: "delete", namespace: "person", id: "p2" }])).status).toBe(200);
    expect((await h.transact([h.person("p3", "b@x.test")])).status).toBe(200);
    expect(h.index().map((entry) => [entry.value, entry.row])).toEqual([["b@x.test", "p3"], ["c@x.test", "p1"]]);
  });

  test("rows written before the index existed are put in it when the shard wakes", async () => {
    const h = await harness();
    await h.transact([h.person("p1", "a@x.test"), h.person("p2", "b@x.test")]);
    const shard = [...h.rooms.keys()][0]!;
    const db = h.rooms.get(shard)!.db;
    db.exec(`DELETE FROM _tapedb_unique; DELETE FROM _engine_meta WHERE key LIKE 'unique_backfilled:%'`);
    const entry = h.rooms.get(shard)!;
    h.rooms.set(shard, { ...entry, room: new (entry.room.constructor as new (...args: unknown[]) => typeof entry.room)(entry.context, (entry.room as never as { roomEnv: unknown }).roomEnv) });
    await h.rooms.get(shard)!.context.ready;
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(h.index().map((item) => item.value)).toEqual(["a@x.test", "b@x.test"]);
  });
});

describe("global indexes", () => {
  const ticket = (id: string, eventId: string, seat: number) => ({ op: "insert", namespace: "ticket", id, values: { eventId, seat } });
  const asked = (h: Awaited<ReturnType<typeof harness>>) => new Set(h.calls.filter((call) => call.startsWith("/query@")).map((call) => call.slice("/query@".length)));

  test("a read of one value asks only the shards that hold it", async () => {
    const h = await harness(four);
    const ids = [idOn(0, "t"), idOn(0, "t2"), idOn(2, "t")];
    for (const [n, id] of ids.entries()) expect((await h.transact([ticket(id, "concert", n)])).status).toBe(200);
    expect((await h.transact([ticket(idOn(1, "other"), "opera", 9), ticket(idOn(3, "other"), "opera", 8)])).status).toBe(200);
    // Every entry for one value is on the value's shard.
    const concert = h.entries().filter((entry) => entry.value === "concert");
    expect(concert.map((entry) => entry.row).sort()).toEqual([...ids].sort());
    expect(new Set(concert.map((entry) => entry.shard)).size).toBe(1);

    h.calls.length = 0;
    const read = await h.query({ ticket: { $: { where: { eventId: "concert" }, order: { seat: "asc" } } } });
    expect(read.data.ticket!.map((row) => row.id)).toEqual(ids);
    expect(asked(h)).toEqual(new Set([shards[0]!, shards[2]!]));

    h.calls.length = 0;
    expect((await h.query({ ticket: { $: { where: { eventId: "nothing" } } } })).data.ticket).toEqual([]);
    expect(asked(h).size).toBe(1);

    // A read that pins nothing still asks every shard.
    h.calls.length = 0;
    expect((await h.query({ ticket: { $: { where: { seat: { $gte: 0 } } } } })).data.ticket!.length).toBe(5);
    expect(asked(h).size).toBe(4);
  });

  test("changes and deletes move and remove entries, and reads follow", async () => {
    const h = await harness(four);
    const a = idOn(1, "ta");
    const b = idOn(3, "tb");
    await h.transact([ticket(a, "concert", 1), ticket(b, "concert", 2)]);
    expect((await h.transact([{ op: "patch", namespace: "ticket", id: a, values: { eventId: "opera" } }])).status).toBe(200);
    expect(h.entries().filter((entry) => entry.value === "concert").map((entry) => entry.row)).toEqual([b]);
    expect(h.entries().filter((entry) => entry.value === "opera").map((entry) => entry.row)).toEqual([a]);
    h.calls.length = 0;
    expect((await h.query({ ticket: { $: { where: { eventId: "opera" } } } })).data.ticket!.map((row) => row.id)).toEqual([a]);
    expect(asked(h)).toEqual(new Set([shards[1]!]));
    expect((await h.transact([{ op: "delete", namespace: "ticket", id: b }])).status).toBe(200);
    expect(h.entries().filter((entry) => entry.value === "concert")).toEqual([]);
  });

  test("a split moves entries with their values, and reads stay whole", async () => {
    const one: ShardDirectory = { workspaceId: WS, epoch: 1, ranges: [{ from: 0, shard: shardName(WS, 0) }] };
    const h = await harness(one);
    for (let n = 0; n < 40; n += 1) expect((await h.transact([ticket(`tk-${n}`, `event-${n % 4}`, n)])).status).toBe(200);
    expect((await h.call("/shards/split", {}, WORKSPACE_ROLE_LEVELS.OWNER)).status).toBe(200);
    expect(h.entries().length).toBe(40);
    for (let event = 0; event < 4; event += 1) {
      const read = await h.query({ ticket: { $: { where: { eventId: `event-${event}` }, order: { seat: "asc" } } } });
      expect(read.data.ticket!.map((row) => row.seat)).toEqual(Array.from({ length: 10 }, (_, n) => n * 4 + event));
    }
  });
});

describe("unique values across shards", () => {
  test("two shards cannot both take one value, however the writes meet", async () => {
    const h = await harness(four);
    const email = emailOn(3, "shared");
    const a = idOn(0, "pa");
    const b = idOn(1, "pb");
    expect((await h.transact([h.person(a, email)])).status).toBe(200);
    // The row is on shard 0, the value's index row on shard 3.
    expect(h.index()).toEqual([{ shard: shards[3]!, value: email, row: a }]);
    expect(h.people()).toEqual([{ id: a, email }]);
    expect(h.calls.filter((method) => method.startsWith("tx"))).toContain("txPrepare");
    const second = await h.transact([h.person(b, email)]);
    expect(second.code).toBe("unique_violation");
    expect(h.people()).toEqual([{ id: a, email }]);

    // Freed when the row lets it go, and then free for the other.
    expect((await h.transact([{ op: "patch", namespace: "person", id: a, values: { email: emailOn(0, "moved") } }])).status).toBe(200);
    expect((await h.transact([h.person(b, email)])).status).toBe(200);
    expect(h.index().find((entry) => entry.value === email)).toEqual({ shard: shards[3]!, value: email, row: b });
    expect((await h.transact([{ op: "delete", namespace: "person", id: b }])).status).toBe(200);
    expect(h.index().find((entry) => entry.value === email)).toBeUndefined();
  });

  test("forty buyers of five handles on four shards: five get one each", async () => {
    const h = await harness(four);
    const emails = [0, 1, 2, 3, 0].map((index, n) => emailOn(index, `rush${n}-`));
    const results = await Promise.all(Array.from({ length: 40 }, (_, n) => h.transact([h.person(idOn(n % 4, `rush-${n}`), emails[n % 5]!)])));
    const won = results.filter((result) => result.status === 200).length;
    const lost = results.filter((result) => result.code === "unique_violation").length;
    expect(won).toBe(5);
    expect(won + lost + results.filter((result) => result.status === 503 || result.code === "conflict").length).toBe(40);
    const held = h.people();
    expect(new Set(held.map((row) => row.email)).size).toBe(held.length);
    expect(held.length).toBe(5);
    expect(h.index().map((entry) => entry.value).sort()).toEqual([...emails].sort());
  });

  test("a cascade frees the values of the rows it deletes", async () => {
    const h = await harness(four);
    const account = idOn(0, "acct");
    const handle = (() => { for (let n = 0; ; n += 1) if (shardForKey(four, uniqueId("profile", "handle", `h${n}`)) === shards[2]) return `h${n}`; })();
    expect((await h.transact([
      { op: "insert", namespace: "account", id: account, values: { name: "A" } },
      { op: "insert", namespace: "profile", id: "prof-1", key: account, values: { handle, accountId: account } },
    ])).status).toBe(200);
    expect(h.index().map((entry) => [entry.shard, entry.value])).toEqual([[shards[2]!, handle]]);
    expect((await h.transact([{ op: "delete", namespace: "account", id: account }])).status).toBe(200);
    expect(h.index()).toEqual([]);
  });

  test("a client cannot send the engine's own unique ops or index", async () => {
    const h = await harness(four);
    const forged = { op: "unique", namespace: "$unique", id: uniqueId("person", "email", "x@x.test"), claim: false, row: "p", model: "person", field: "email", value: "x@x.test" };
    expect((await h.transact([forged])).code).toBe("invalid_op");
    expect((await h.call("/transact", { txId: "t", ops: [h.person(idOn(0, "p"), "y@x.test")], index: [] })).code).toBe("invalid_op");
    const single = await harness();
    expect((await single.transact([forged])).code).toBe("invalid_op");
  });

  test("a split moves index rows with their values, and uniqueness holds after it", async () => {
    const one: ShardDirectory = { workspaceId: WS, epoch: 1, ranges: [{ from: 0, shard: shardName(WS, 0) }] };
    const h = await harness(one);
    const emails = Array.from({ length: 30 }, (_, n) => `split${n}@x.test`);
    for (const [n, email] of emails.entries()) expect((await h.transact([h.person(`sp-${n}`, email)])).status).toBe(200);
    expect((await h.call("/shards/split", {}, WORKSPACE_ROLE_LEVELS.OWNER)).status).toBe(200);
    const where = h.index();
    expect(where.length).toBe(30);
    expect(new Set(where.map((entry) => entry.shard)).size).toBe(2);
    // Every value, wherever its row is, is still taken.
    const results = await Promise.all(emails.map((email, n) => h.transact([h.person(`again-${n}`, email)])));
    expect(results.every((result) => result.code === "unique_violation")).toBe(true);
    expect(h.people().length).toBe(30);
    expect((await h.transact([h.person("fresh", "fresh@x.test")])).status).toBe(200);
  });
});
