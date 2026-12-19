/**
 * The Worker `scripts/cost.ts` measures: the engine's own room, unchanged, in a
 * local workerd, with its storage instrumented.
 *
 * Nothing here is shipped. The counters live in this file, never in `src/`, so
 * measuring costs a deployment nothing.
 */

import { WORKSPACE_ROLE_LEVELS } from "../../src/claims";
import { model, role, schema, t } from "../../src/schema";
import { encodeTrustedRoleClaim, TRUSTED_CLAIM_HEADER } from "../../src/verify";
import { defineTapeDB } from "../../src/worker/index";

const DAY = 24 * 60 * 60 * 1000;

const models = schema({
  note: model({ title: t.string(), body: t.string().optional(), rank: t.number().optional() }).access({
    read: role("member"),
    create: role("editor"),
    update: role("editor"),
    delete: role("editor"),
  }),
});

const deployments = {
  plain: defineTapeDB({ schema: models }),
  audit: defineTapeDB({ schema: models, audit: true }),
  noReplay: defineTapeDB({ schema: models, realtime: { replaySeconds: 0 } }),
};

/** What one phase cost, in the units Cloudflare bills. */
export interface Cost {
  rowsWritten: number;
  rowsRead: number;
  alarmsSet: number;
  r2ClassA: number;
  r2ClassB: number;
  r2BytesPut: number;
  /** Rows written by the table the statement names. */
  byTable: Record<string, number>;
}

const zero = (): Cost => ({ rowsWritten: 0, rowsRead: 0, alarmsSet: 0, r2ClassA: 0, r2ClassB: 0, r2BytesPut: 0, byTable: {} });

/** Virtual time: the retention scenarios span weeks. */
let now = Date.UTC(2026, 0, 1);
Date.now = () => now;

function tableOf(sql: string): string {
  const text = sql.replace(/\s+/g, " ").trim();
  const match = /^(?:INSERT (?:OR \w+ )?INTO|UPDATE|DELETE FROM|CREATE TABLE(?: IF NOT EXISTS)?|DROP TABLE(?: IF EXISTS)?|DROP INDEX(?: IF EXISTS)?)\s+"?([\w$]+)"?/i.exec(text);
  const name = match?.[1] ?? "(other)";
  return name.startsWith("_tapedb_snapshot_") ? "(snapshot staging)" : name;
}

type Cursor = { rowsWritten: number; rowsRead: number };

class Meter {
  cost = zero();
  alarm: number | null = null;
  private open: Array<{ cursor: Cursor; table: string }> = [];

  /** A cursor counts while it is read, so it is read off when the phase ends. */
  track(cursor: Cursor, sql: string): void {
    this.open.push({ cursor, table: tableOf(sql) });
    if (this.open.length > 5_000) this.settle();
  }

  settle(): void {
    for (const { cursor, table } of this.open) {
      this.cost.rowsWritten += cursor.rowsWritten;
      this.cost.rowsRead += cursor.rowsRead;
      if (cursor.rowsWritten > 0) this.cost.byTable[table] = (this.cost.byTable[table] ?? 0) + cursor.rowsWritten;
    }
    this.open = [];
  }

  take(): Cost {
    this.settle();
    const cost = this.cost;
    this.cost = zero();
    return cost;
  }
}

/** R2 in memory: the operations are counted, the bytes stay here. */
class MemoryBucket {
  private readonly objects = new Map<string, { bytes: Uint8Array; etag: string; uploaded: Date }>();
  private version = 0;
  constructor(private readonly meter: Meter) {}

  private describe(key: string) {
    const stored = this.objects.get(key)!;
    return { key, etag: stored.etag, httpEtag: `"${stored.etag}"`, size: stored.bytes.byteLength, uploaded: stored.uploaded, customMetadata: {}, httpMetadata: {} };
  }
  async put(key: string, value: never, options?: { onlyIf?: { etagMatches?: string; etagDoesNotMatch?: string } }) {
    this.meter.cost.r2ClassA += 1;
    const current = this.objects.get(key);
    const only = options?.onlyIf;
    if (only?.etagMatches !== undefined && current?.etag !== only.etagMatches) return null;
    if (only?.etagDoesNotMatch === "*" && current) return null;
    const bytes = new Uint8Array(await new Response(value).arrayBuffer());
    this.meter.cost.r2BytesPut += bytes.byteLength;
    this.objects.set(key, { bytes, etag: `e${(this.version += 1)}`, uploaded: new Date(now) });
    return this.describe(key);
  }
  async get(key: string) {
    this.meter.cost.r2ClassB += 1;
    const stored = this.objects.get(key);
    if (!stored) return null;
    const response = () => new Response(stored.bytes as never);
    return { ...this.describe(key), body: response().body, text: () => response().text(), json: () => response().json(), arrayBuffer: () => response().arrayBuffer() };
  }
  async head(key: string) {
    this.meter.cost.r2ClassB += 1;
    return this.objects.has(key) ? this.describe(key) : null;
  }
  async delete(keys: string | string[]) {
    for (const key of Array.isArray(keys) ? keys : [keys]) this.objects.delete(key);
  }
  async list(options: { prefix?: string; cursor?: string } = {}) {
    this.meter.cost.r2ClassA += 1;
    const keys = [...this.objects.keys()].filter((key) => key.startsWith(options.prefix ?? "")).sort();
    return { objects: keys.map((key) => this.describe(key)), truncated: false, delimitedPrefixes: [] };
  }
  text(): string {
    return [...this.objects.keys()].join("\n");
  }
}

let patched = false;
const meters = new WeakMap<object, Meter>();

/** Counts every statement through the storage's own cursor (`rowsWritten`, `rowsRead`). */
function instrument(ctx: DurableObjectState, meter: Meter): void {
  meters.set(ctx.storage.sql, meter);
  meters.set(ctx.storage, meter);
  if (patched) return;
  patched = true;
  const sqlProto = Object.getPrototypeOf(ctx.storage.sql) as { exec: (...args: unknown[]) => Cursor };
  const exec = sqlProto.exec;
  sqlProto.exec = function (this: object, ...args: unknown[]) {
    const cursor = exec.apply(this, args);
    meters.get(this)?.track(cursor, String(args[0]));
    return cursor;
  };
  // Alarms are recorded, not armed: the scenario fires them at virtual times.
  const storageProto = Object.getPrototypeOf(ctx.storage) as Record<string, unknown>;
  storageProto.setAlarm = async function (this: object, at: number | Date) {
    const own = meters.get(this)!;
    own.alarm = Number(at);
    own.cost.alarmsSet += 1;
  };
  storageProto.getAlarm = async function (this: object) { return meters.get(this)!.alarm; };
  storageProto.deleteAlarm = async function (this: object) { meters.get(this)!.alarm = null; };
}

type Room = InstanceType<typeof deployments.plain.WorkspaceRoom>;

function measured(deployment: (typeof deployments)["plain"]) {
  return class extends deployment.WorkspaceRoom {
    readonly meter: Meter;
    constructor(ctx: DurableObjectState, env: never) {
      const meter = new Meter();
      instrument(ctx, meter);
      super(ctx, { TAPEDB_CLAIM_SECRET: "local-cost-harness-secret-0123456789", DATA: new MemoryBucket(meter), FILES: new MemoryBucket(meter) } as never);
      void env;
      this.meter = meter;
    }

    async drive(scenario: string): Promise<Record<string, Cost>> {
      const run = scenarios[scenario];
      if (!run) throw new Error(`No scenario ${scenario}.`);
      const phases: Record<string, Cost> = { boot: this.meter.take() };
      await run(new Driver(this, this.ctx, this.meter, phases));
      return phases;
    }
  };
}

class Driver {
  private tx = 0;
  constructor(
    private readonly room: Room,
    private readonly ctx: DurableObjectState,
    private readonly meter: Meter,
    private readonly phases: Record<string, Cost>
  ) {}

  private headers(): Record<string, string> {
    const claim = { sub: "user-1", workspaceId: this.ctx.id.name!, role: WORKSPACE_ROLE_LEVELS.OWNER, iat: 0, exp: Math.floor(now / 1000) + 3600 };
    return { "content-type": "application/json", [TRUSTED_CLAIM_HEADER]: encodeTrustedRoleClaim(claim as never) };
  }

  async transact(ops: unknown[], clientTxId: string | null = `c-${this.tx}`, expect = 200): Promise<void> {
    this.tx += 1;
    const body = JSON.stringify({ txId: `tx-${this.tx}`, ...(clientTxId === null ? {} : { clientTxId }), ops });
    const response = await this.room.fetch(new Request("https://room.internal/transact", { method: "POST", headers: this.headers(), body }));
    const text = await response.text();
    if (response.status !== expect) throw new Error(`Expected ${expect}, got ${response.status}: ${text}`);
  }

  insert(id: string, title = `note ${id}`) {
    return this.transact([{ op: "insert", namespace: "note", id, values: { title, rank: 1 } }]);
  }

  /** Fires alarms as they fall due, up to `until`. Returns how many ran. */
  async alarms(until: number, most = 100_000): Promise<number> {
    let fired = 0;
    while (this.meter.alarm !== null && this.meter.alarm <= until && fired < most) {
      now = Math.max(now, this.meter.alarm);
      this.meter.alarm = null;
      await this.room.alarm();
      fired += 1;
    }
    now = Math.max(now, until);
    return fired;
  }

  async socket(): Promise<{ send(message: unknown): Promise<void>; close(): void }> {
    const response = await this.room.fetch(new Request("https://room.internal/websocket", { headers: { ...this.headers(), upgrade: "websocket" } }));
    if (response.status !== 101 || !response.webSocket) throw new Error(`The socket was refused: ${response.status}`);
    response.webSocket.accept();
    const server = this.ctx.getWebSockets().at(-1)!;
    return {
      send: async (message) => { await this.room.webSocketMessage(server, JSON.stringify(message)); },
      close: () => this.room.webSocketClose(server, 1000, "done"),
    };
  }

  async phase(name: string, work: () => Promise<unknown>): Promise<void> {
    this.meter.take();
    await work();
    this.phases[name] = this.meter.take();
  }
}

const N = 100;
const repeat = async (count: number, work: (index: number) => Promise<unknown>) => {
  for (let index = 0; index < count; index += 1) await work(index);
};

async function writes(d: Driver): Promise<void> {
  await d.phase(`insert x${N}`, () => repeat(N, (i) => d.insert(`n${i}`)));
  await d.phase(`update x${N}`, () => repeat(N, (i) => d.transact([{ op: "patch", namespace: "note", id: `n${i}`, values: { title: `changed ${i}` } }])));
  await d.phase(`unchanged update x${N}`, () => repeat(N, (i) => d.transact([{ op: "patch", namespace: "note", id: `n${i}`, values: { title: `changed ${i}` } }])));
  await d.phase(`one transaction of ${N} inserts`, () => d.transact(Array.from({ length: N }, (_, i) => ({ op: "insert", namespace: "note", id: `b${i}`, values: { title: "bulk" } }))));
  await d.phase(`repeated idempotency key x${N}`, () => repeat(N, () => d.transact([{ op: "insert", namespace: "note", id: "n0", values: { title: "note n0", rank: 1 } }], "c-0")));
  await d.phase(`rejected write x${N}`, () => repeat(N, (i) => d.transact([{ op: "insert", namespace: "note", id: `n${i}`, values: { title: "again" } }], null, 409)));
  await d.phase(`delete x${N}`, () => repeat(N, (i) => d.transact([{ op: "delete", namespace: "note", id: `n${i}` }])));
  await d.phase("flush to R2 and first snapshot", () => d.alarms(now + 60_000));
}

async function realtime(d: Driver): Promise<void> {
  const one = await d.socket();
  const two = await d.socket();
  await d.phase(`presence heartbeat x${N}`, () => repeat(N, (i) => one.send({ type: "presence:set", target: "board:1", presence: { name: "a", at: i } })));
  await d.phase("join a topic", async () => { await one.send({ type: "topic:join", topic: "room" }); await two.send({ type: "topic:join", topic: "room" }); });
  await d.phase(`topic message x${N}`, () => repeat(N, (i) => { now += 100; return one.send({ type: "topic:send", topic: "room", message: { i } }); }));
  await d.phase(`topic message x${N}, a minute later`, async () => { now += 120_000; await repeat(N, (i) => { now += 100; return one.send({ type: "topic:send", topic: "room", message: { i } }); }); });
  await d.phase(`reconnect x${N}`, () => repeat(N, async () => { const s = await d.socket(); s.close(); }));
}

/** A quiet workspace: ten writes, then nothing for sixty days. */
async function idle(d: Driver): Promise<void> {
  await repeat(10, (i) => d.insert(`n${i}`));
  let fired = 0;
  await d.phase("60 quiet days", async () => { fired = await d.alarms(now + 60 * DAY); });
  await d.phase(`(alarms fired: ${fired})`, async () => {});
}

/** The benchmark's shape: a burst of writes, then the workspace is left alone. */
async function burst(d: Driver): Promise<void> {
  const total = 5_000;
  const perSecond = 10;
  await d.phase(`${total} writes over ${total / perSecond / 60} minutes`, () => repeat(total, async (i) => {
    await d.insert(`n${i}`);
    await d.alarms(now + 1000 / perSecond);
  }));
  let fired = 0;
  await d.phase("the next 60 days, untouched", async () => { fired = await d.alarms(now + 60 * DAY); });
  await d.phase(`(alarms fired afterwards: ${fired})`, async () => {});
}

/** A workspace too large to snapshot from memory, then an ordinary day's writes. */
async function large(d: Driver): Promise<void> {
  const body = "x".repeat(400);
  await repeat(60, (i) => d.transact(Array.from({ length: 500 }, (_, j) => ({ op: "insert", namespace: "note", id: `l${i}-${j}`, values: { title: "stored", body } }))));
  await d.alarms(now + 60_000);
  await d.phase("5000 writes into 30,000 stored rows", () => repeat(5_000, async (i) => {
    await d.insert(`n${i}`);
    await d.alarms(now + 1000);
  }));
  await d.phase("the next 60 days, untouched", () => d.alarms(now + 60 * DAY));
}

const scenarios: Record<string, (d: Driver) => Promise<void>> = { writes, realtime, idle, burst, large };

export const PlainRoom = measured(deployments.plain);
export const AuditRoom = measured(deployments.audit as never);
export const NoReplayRoom = measured(deployments.noReplay as never);

type Measured = DurableObjectNamespace<InstanceType<typeof PlainRoom>>;

export default {
  async fetch(request: Request, env: Record<string, Measured>): Promise<Response> {
    const url = new URL(request.url);
    const namespace = env[url.searchParams.get("room") ?? "PLAIN"];
    const id = "0190a5b2-7c3d-4e8f-9a0b-1c2d3e4f5b01";
    try {
      return Response.json(await (namespace.get(namespace.idFromName(id)) as unknown as { drive(s: string): Promise<unknown> }).drive(url.searchParams.get("scenario") ?? ""));
    } catch (error) {
      return new Response(error instanceof Error ? error.stack ?? error.message : String(error), { status: 500 });
    }
  },
};
