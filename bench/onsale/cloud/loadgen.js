/**
 * The on-sale drill (scripts/onsale.mjs), run on Cloudflare itself, so a
 * drill needs no laptop: a Conductor Durable Object sets the sale up, splits
 * shards while it runs and checks the result; Crowd Durable Objects play the
 * buyers, each every Nth buyer, five at a time (an invocation holds six open
 * connections). A run starts when its spec is in R2 at `queue/next.json`;
 * the cron trigger looks every minute. The report goes to
 * `runs/<id>/report.json`, the progress lines to `runs/<id>/log.txt`.
 *
 * The spec carries the run's approval (bench/cloud-guard.mjs); without one that
 * covers its worst case the run is refused and the reason is its report. The
 * workspace is erased when the run ends, passed or not.
 *
 * Bindings: LOADGEN (R2), CONDUCTOR and CROWD (Durable Objects of this
 * script), TAPEDB_CLAIM_SECRET (the target's claim secret).
 * Compatibility flag global_fetch_strictly_public, so the buyers reach the
 * target's workers.dev address over the public internet, as clients do.
 */

import { DurableObject } from "cloudflare:workers";

import { assertRunAllowed, onsalePlan } from "../../cloud-guard.mjs";

const ROLES = { member: 2, owner: 6 };
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const b64url = (bytes) => btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const b64json = (value) => b64url(new TextEncoder().encode(JSON.stringify(value)));

async function mint(secret, workspaceId, sub, role, seconds = 4 * 3600) {
  const iat = Math.floor(Date.now() / 1000);
  const head = `${b64json({ alg: "HS256", typ: "JWT" })}.${b64json({ sub, workspaceId, role, iat, exp: iat + seconds })}`;
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const signature = new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(head)));
  return `${head}.${b64url(signature)}`;
}

function stats(values) {
  const sorted = [...values].sort((a, b) => a - b);
  const at = (p) => (sorted.length === 0 ? null : sorted[Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length))]);
  return { count: sorted.length, p50: at(50), p95: at(95), p99: at(99), max: sorted.at(-1) ?? null };
}

/** Section weights: a few sections are much busier than the rest (as scripts/onsale.mjs). */
function weightedPicker(count) {
  const weights = Array.from({ length: count }, (_, index) => 1 / Math.pow(index + 1, 0.8));
  const total = weights.reduce((a, b) => a + b, 0);
  const cumulative = [];
  let sum = 0;
  for (const weight of weights) cumulative.push((sum += weight / total));
  return () => {
    const roll = Math.random();
    let low = 0;
    let high = count - 1;
    while (low < high) {
      const mid = (low + high) >> 1;
      if (cumulative[mid] < roll) low = mid + 1;
      else high = mid;
    }
    return low;
  };
}

function client(engine, token) {
  const post = async (path, body, as = token) => {
    const response = await fetch(`${engine}${path}`, { method: "POST", headers: { authorization: `Bearer ${as}`, "content-type": "application/json" }, body: JSON.stringify(body) });
    const text = await response.text();
    let parsed = null;
    try { parsed = JSON.parse(text); } catch { /* not JSON */ }
    return { status: response.status, body: parsed, text };
  };
  /** A transaction, retried as the client would on answers that say to. */
  const transact = async (ops) => {
    const envelope = { txId: crypto.randomUUID(), clientTxId: crypto.randomUUID(), issuedAt: Date.now(), ops };
    for (let attempt = 0; ; attempt += 1) {
      let answer;
      try { answer = await post("/transact", envelope); } catch (error) { answer = { status: 599, body: { error: { code: "network", message: String(error) } } }; }
      const code = answer.body?.error?.code ?? null;
      const retryable = answer.status === 421 || answer.status === 429 || answer.status === 503 || answer.status >= 599 || code === "transaction_pending" || code === "transaction_aborted" || code === "moved";
      if (!retryable || attempt >= 8) return { ok: answer.status === 200, status: answer.status, code };
      await sleep(Math.min(2_000, 50 * 2 ** attempt) * (0.5 + Math.random()));
    }
  };
  return { post, transact };
}

export class Conductor extends DurableObject {
  async start(spec) {
    await this.ctx.storage.put("spec", spec);
    await this.ctx.storage.put("phase", "setup");
    await this.ctx.storage.put("log", []);
    await this.ctx.storage.setAlarm(Date.now());
    return true;
  }

  async log(line) {
    const spec = await this.ctx.storage.get("spec");
    const lines = (await this.ctx.storage.get("log")) ?? [];
    lines.push(`${new Date().toISOString()} ${line}`);
    await this.ctx.storage.put("log", lines);
    await this.env.LOADGEN.put(`runs/${spec.id}/log.txt`, lines.join("\n"));
  }

  /** A crowd's progress (every 15 s) and, at the end, everything it measured. */
  async report(crowd, part) {
    // One key per crowd: the final parts together are larger than a value may be.
    await this.ctx.storage.put(`part:${String(crowd).padStart(4, "0")}`, part);
  }

  async parts() {
    return [...(await this.ctx.storage.list({ prefix: "part:" })).values()];
  }

  async alarm() {
    const spec = await this.ctx.storage.get("spec");
    const phase = await this.ctx.storage.get("phase");
    try {
      if (phase === "setup") await this.setup(spec);
      else if (phase === "check") await this.check(spec);
    } catch (error) {
      await this.log(`onsale: conductor error in ${phase}: ${error?.stack ?? error}`);
      await this.env.LOADGEN.put(`runs/${spec.id}/report.json`, JSON.stringify({ passed: false, error: String(error), phase }, null, 2));
      await this.erase(spec);
    }
  }

  /** A workspace left behind goes on writing from its own alarms for a month, and so does what this run kept here. */
  async erase(spec) {
    const owner = await mint(this.env.TAPEDB_CLAIM_SECRET, spec.workspace, "onsale-owner", ROLES.owner);
    for (let attempt = 1; attempt <= 5; attempt += 1) {
      const response = await fetch(`${spec.url.replace(/\/$/, "")}/engine/workspaces/${spec.workspace}`, { method: "DELETE", headers: { authorization: `Bearer ${owner}` } }).catch(() => null);
      await response?.body?.cancel();
      if (response?.ok || response?.status === 410) {
        await this.log(`onsale: erased workspace ${spec.workspace}`);
        await this.ctx.storage.deleteAll();
        return;
      }
      await sleep(2_000 * attempt);
    }
    await this.log(`onsale: workspace ${spec.workspace} was NOT erased; erase it by hand`);
  }

  async setup(spec) {
    const engine = `${spec.url.replace(/\/$/, "")}/engine/workspaces/${spec.workspace}`;
    const owner = await mint(this.env.TAPEDB_CLAIM_SECRET, spec.workspace, "onsale-owner", ROLES.owner);
    const { post } = client(engine, owner);
    await this.log(`onsale: workspace ${spec.workspace}, ${spec.sections} sections x ${spec.seats} seats, ${spec.buyers} buyers over ${spec.minutes} min, ${spec.concurrency} at once, ${spec.crowds} crowds, code ${spec.label}`);
    const sectionIds = Array.from({ length: spec.sections }, (_, index) => `sec-${String(index).padStart(4, "0")}`);
    for (let start = 0; start < sectionIds.length; start += 100) {
      const ops = sectionIds.slice(start, start + 100).map((id) => ({ op: "insert", namespace: "section", id, values: { name: id, capacity: spec.seats, seats: spec.seats } }));
      const created = await post("/transact", { txId: crypto.randomUUID(), ops });
      if (created.status !== 200) throw new Error(`Creating sections failed: ${created.status} ${created.text.slice(0, 300)}`);
    }
    for (let n = 0; n < spec.presplit; n += 1) {
      const directory = await (await fetch(`${engine}/shards`, { headers: { authorization: `Bearer ${owner}` } })).json().catch(() => null);
      const ranges = directory?.ranges ?? [{ from: 0, shard: spec.workspace }];
      let widest = ranges[0];
      let width = -1;
      ranges.forEach((range, index) => {
        const span = (ranges[index + 1]?.from ?? 2 ** 32) - range.from;
        if (span > width) { width = span; widest = range; }
      });
      const split = await post("/shards/split", { shard: widest.shard });
      await this.log(`onsale: before the sale, split ${widest.shard}: ${split.body?.ok ? `moved ${split.body.moved} rows` : split.text.slice(0, 200)}`);
    }
    // Doors open a few seconds from now, for every crowd at once.
    const started = Date.now() + 5_000;
    await this.ctx.storage.put("started", started);
    const stale = [...(await this.ctx.storage.list({ prefix: "part:" })).keys()];
    if (stale.length > 0) await this.ctx.storage.delete(stale);
    const self = this.ctx.id.toString();
    await Promise.all(Array.from({ length: spec.crowds }, (_, crowd) => this.env.CROWD.get(this.env.CROWD.idFromName(`${spec.id}:${crowd}`)).start({ ...spec, crowd, started, conductor: self })));

    // Splits while they buy, the busiest shard each time.
    const durationMs = spec.minutes * 60_000;
    const splitResults = [];
    let lastProgress = 0;
    for (let n = 0; n < spec.splits; n += 1) {
      const due = started + (durationMs / (spec.splits + 1)) * (n + 1);
      while (Date.now() < due) {
        await sleep(Math.min(15_000, due - Date.now()));
        if (Date.now() - lastProgress >= 15_000) { lastProgress = Date.now(); await this.progress(started); }
      }
      const shards = ((await (await fetch(`${engine}/shards`, { headers: { authorization: `Bearer ${owner}` } })).json().catch(() => null))?.ranges ?? [{ shard: spec.workspace }]).map((range) => range.shard);
      let busiest = shards[0];
      let most = -1;
      for (const shard of shards) {
        const answer = await (await fetch(`${engine}/metrics?shard=${encodeURIComponent(shard)}`, { headers: { authorization: `Bearer ${owner}` } })).json().catch(() => null);
        const writes = answer?.metrics?.counters?.["transactions.committed"] ?? answer?.metrics?.counters?.transactions ?? 0;
        if (writes > most) { most = writes; busiest = shard; }
      }
      const at = Date.now();
      const split = await post("/shards/split", { shard: busiest });
      splitResults.push({ at: at - started, shard: busiest, ok: split.body?.ok === true, ms: Date.now() - at, fenceMs: split.body?.fenceMs ?? null, phases: split.body?.phases ?? null, moved: split.body?.moved ?? null, code: split.body?.code ?? split.body?.error?.code ?? null });
      await this.log(`onsale: split ${busiest} at ${Math.round((at - started) / 1000)} s: ${split.body?.ok ? `moved ${split.body.moved} rows, held writes ${split.body.fenceMs} ms${split.body.phases ? ` (${Object.entries(split.body.phases).map(([k, v]) => `${k.replace(/Ms$/, "")} ${v}`).join(", ")})` : ""}` : split.text.slice(0, 200)}`);
    }
    await this.ctx.storage.put("splits", splitResults);
    await this.ctx.storage.put("phase", "check");
    await this.ctx.storage.setAlarm(Date.now() + 1_000);
  }

  async progress(started) {
    const parts = await this.parts();
    const sum = (key) => parts.reduce((total, part) => total + (part.counts?.[key] ?? 0), 0);
    const recent = stats(parts.flatMap((part) => part.recentHold ?? []));
    await this.log(`onsale: ${Math.round((Date.now() - started) / 1000)} s, ${parts.reduce((t, p) => t + (p.arrived ?? 0), 0)} arrived, ${parts.reduce((t, p) => t + (p.running ?? 0), 0)} buying, ${sum("held")} holds, ${sum("paid")} paid, ${sum("soldOut")} sold-out answers, ${sum("failed")} failed, hold p99 ${recent.p99} ms`);
  }

  async check(spec) {
    const engine = `${spec.url.replace(/\/$/, "")}/engine/workspaces/${spec.workspace}`;
    const owner = await mint(this.env.TAPEDB_CLAIM_SECRET, spec.workspace, "onsale-owner", ROLES.owner);
    const member = await mint(this.env.TAPEDB_CLAIM_SECRET, spec.workspace, "onsale-buyer", ROLES.member);
    const { post } = client(engine, member);
    const started = await this.ctx.storage.get("started");
    // Every crowd done: each sends its final part.
    for (let waited = 0; ; waited += 1) {
      const done = (await this.parts()).filter((part) => part.final).length;
      if (done >= spec.crowds || waited > 60) break;
      if (waited % 3 === 0) await this.progress(started);
      await sleep(5_000);
    }
    const parts = await this.parts();
    const buyingMs = Math.max(...parts.map((part) => part.endedAt ?? Date.now())) - started;
    await this.log("onsale: waiting for holds to end");
    const sectionIds = Array.from({ length: spec.sections }, (_, index) => `sec-${String(index).padStart(4, "0")}`);
    const deadline = Date.now() + spec.hold * 1000 + 120_000;
    const stockOf = async (id) => {
      for (let attempt = 0; attempt < 6; attempt += 1) {
        const answer = await post("/stock", { model: "section", id, field: "seats" }).catch(() => null);
        if (answer?.body?.stock !== undefined) return answer.body.stock;
        await sleep(500 * (attempt + 1));
      }
      return undefined;
    };
    let stock = [];
    while (true) {
      stock = [];
      for (let start = 0; start < sectionIds.length; start += 5) stock.push(...(await Promise.all(sectionIds.slice(start, start + 5).map(stockOf))));
      const held = stock.reduce((sum, entry) => sum + (entry?.held ?? 0), 0);
      const moving = stock.reduce((sum, entry) => sum + (entry?.moving ?? 0), 0);
      if ((held === 0 && moving === 0) || Date.now() > deadline) break;
      await this.log(`onsale: ${held} seats still held, ${moving} moving`);
      await sleep(5_000);
    }
    const exported = await fetch(`${engine}/export`, { headers: { authorization: `Bearer ${owner}` } });
    const soldBySection = new Map();
    const paidOnServer = new Set();
    const leftBySection = new Map();
    for (const line of (await exported.text()).split("\n")) {
      if (!line) continue;
      const entry = JSON.parse(line);
      if (entry.type !== "row") continue;
      if (entry.model === "order" && entry.data.status === "paid") {
        paidOnServer.add(entry.data.id);
        soldBySection.set(entry.data.section, (soldBySection.get(entry.data.section) ?? 0) + entry.data.quantity);
      }
      if (entry.model === "section") leftBySection.set(entry.data.id, entry.data.seats);
    }
    const counts = { held: 0, paid: 0, expiredBeforePay: 0, walkedAway: 0, soldOut: 0, failed: 0, retriesExhausted: 0 };
    const codes = {};
    const paid = new Set();
    for (const part of parts) {
      for (const key of Object.keys(counts)) counts[key] += part.counts?.[key] ?? 0;
      for (const [code, n] of Object.entries(part.codes ?? {})) codes[code] = (codes[code] ?? 0) + n;
      for (const id of part.paidIds ?? []) paid.add(id);
    }
    const problems = [];
    let soldTotal = 0;
    sectionIds.forEach((id, index) => {
      const sold = soldBySection.get(id) ?? 0;
      soldTotal += sold;
      const left = stock[index]?.left;
      const held = stock[index]?.held ?? 0;
      if (sold > spec.seats) problems.push(`${id}: ${sold} seats sold of ${spec.seats}`);
      if (left === undefined) problems.push(`${id}: no stock answer`);
      else if (sold + left !== spec.seats) problems.push(`${id}: ${sold} sold + ${left} left is not ${spec.seats}`);
      if (held !== 0) problems.push(`${id}: ${held} seats still held`);
      if (leftBySection.has(id) && leftBySection.get(id) !== left) problems.push(`${id}: export says ${leftBySection.get(id)} left, stock says ${left}`);
    });
    for (const id of paid) if (!paidOnServer.has(id)) problems.push(`order ${id} was confirmed to the buyer but is not paid`);
    for (const id of paidOnServer) if (!paid.has(id)) problems.push(`order ${id} is paid but its buyer was refused`);
    const splitResults = (await this.ctx.storage.get("splits")) ?? [];
    const splitCount = splitResults.filter((split) => split.ok).length;
    if (spec.splits > 0 && splitCount === 0) problems.push("no split succeeded under load");
    if (parts.filter((part) => part.final).length < spec.crowds) problems.push(`${spec.crowds - parts.filter((part) => part.final).length} crowds sent no final report`);
    const hold = stats(parts.flatMap((part) => part.holdLatency ?? []));
    const report = {
      at: new Date().toISOString(),
      runner: "cloudflare",
      label: spec.label,
      url: spec.url,
      workspace: spec.workspace,
      sections: spec.sections,
      seats: spec.sections * spec.seats,
      buyers: spec.buyers,
      buyingSeconds: Math.round(buyingMs / 1000),
      concurrency: { limit: spec.concurrency, crowds: spec.crowds },
      holdSeconds: spec.hold,
      counts: { ...counts, seatsSold: soldTotal },
      codes,
      hold,
      pay: stats(parts.flatMap((part) => part.payLatency ?? [])),
      // Hold p99 per 15 s window of the sale, by when the hold was asked.
      holdWindows: (() => {
        const windows = new Map();
        for (const part of parts) for (const [at, ms] of part.holdTimed ?? []) {
          const key = Math.floor((at - started) / 15_000);
          if (!windows.has(key)) windows.set(key, []);
          windows.get(key).push(ms);
        }
        return [...windows.entries()].sort((a, b) => a[0] - b[0]).map(([key, values]) => ({ at: key * 15, ...stats(values) }));
      })(),
      holdsPerSecond: Math.round(counts.held / (buyingMs / 1000)),
      presplit: spec.presplit,
      keyed: spec.keyed,
      splits: splitResults,
      shards: (await (await fetch(`${engine}/shards`, { headers: { authorization: `Bearer ${owner}` } })).json().catch(() => null))?.ranges?.length ?? null,
      passed: problems.length === 0,
      problems: problems.slice(0, 50),
    };
    await this.env.LOADGEN.put(`runs/${spec.id}/report.json`, JSON.stringify(report, null, 2));
    await this.log(`onsale: ${report.passed ? "passed" : "FAILED"}: ${counts.held} holds (${report.holdsPerSecond}/s), ${counts.paid} paid, ${soldTotal} seats sold, ${counts.expiredBeforePay} paid too late, ${counts.walkedAway} walked away, ${counts.soldOut} sold-out answers, ${counts.failed} failed; hold p50 ${hold.p50} ms p99 ${hold.p99} ms; ${splitCount} splits; ${report.shards} shards`);
    await this.erase(spec);
  }
}

export class Crowd extends DurableObject {
  async start(spec) {
    await this.ctx.storage.put("spec", spec);
    await this.ctx.storage.setAlarm(Math.max(Date.now(), spec.started - 1_000));
    return true;
  }

  async alarm() {
    const spec = await this.ctx.storage.get("spec");
    if (!spec || (await this.ctx.storage.get("done"))) return;
    await this.ctx.storage.put("done", true);
    const conductor = this.env.CONDUCTOR.get(this.env.CONDUCTOR.idFromString(spec.conductor));
    const engine = `${spec.url.replace(/\/$/, "")}/engine/workspaces/${spec.workspace}`;
    const member = await mint(this.env.TAPEDB_CLAIM_SECRET, spec.workspace, "onsale-buyer", ROLES.member);
    const { transact } = client(engine, member);
    const placed = (section) => (spec.keyed ? { key: section } : {});
    const sectionIds = Array.from({ length: spec.sections }, (_, index) => `sec-${String(index).padStart(4, "0")}`);
    const pick = weightedPicker(spec.sections);
    const counts = { held: 0, paid: 0, expiredBeforePay: 0, walkedAway: 0, soldOut: 0, failed: 0, retriesExhausted: 0 };
    const codes = {};
    const holdLatency = [];
    const holdTimed = [];
    const payLatency = [];
    const paidIds = [];
    const limit = Math.max(1, Math.ceil(spec.concurrency / spec.crowds));
    const gap = (spec.minutes * 60_000) / spec.buyers;
    let running = 0;
    let arrived = 0;

    const buyer = async (index) => {
      const quantity = 1 + Math.floor(Math.random() * 4);
      const orderId = `ord-${index}-${crypto.randomUUID().slice(0, 8)}`;
      for (let tries = 0; tries < 3; tries += 1) {
        const section = sectionIds[pick()];
        const at = Date.now();
        const held = await transact([
          { op: "insert", namespace: "order", id: orderId, ...placed(section), values: { buyer: `buyer-${index}`, section, quantity, status: "held", at } },
          { op: "adjust", namespace: "section", id: section, field: "seats", by: -quantity, hold: { id: orderId, seconds: spec.hold, ...placed(section) } },
        ]);
        if (held.ok) {
          const ms = Date.now() - at;
          holdLatency.push(ms);
          holdTimed.push([at, ms]);
          counts.held += 1;
          const roll = Math.random();
          if (roll >= spec.pay) { counts.walkedAway += 1; return; }
          const late = roll > spec.pay * 0.95;
          await sleep(late ? spec.hold * 1000 + 3_000 + Math.random() * 2_000 : Math.random() * spec.hold * 500);
          const payAt = Date.now();
          const pay = await transact([
            { op: "patch", namespace: "order", id: orderId, ...placed(section), values: { status: "paid" } },
            { op: "adjust", namespace: "section", id: section, field: "seats", by: 0, hold: { id: orderId, action: "confirm", ...placed(section) } },
          ]);
          if (pay.ok) { payLatency.push(Date.now() - payAt); counts.paid += 1; paidIds.push(orderId); }
          else if (pay.code === "hold_not_found") counts.expiredBeforePay += 1;
          else { counts.failed += 1; codes[`pay:${pay.code ?? pay.status}`] = (codes[`pay:${pay.code ?? pay.status}`] ?? 0) + 1; }
          return;
        }
        if (held.code === "bound_exceeded") { counts.soldOut += 1; continue; }
        counts.failed += 1;
        codes[`hold:${held.code ?? held.status}`] = (codes[`hold:${held.code ?? held.status}`] ?? 0) + 1;
        return;
      }
    };

    const tasks = new Set();
    let lastReport = Date.now();
    // This crowd's buyers: every crowds-th, each arriving at its time.
    for (let index = spec.crowd; index < spec.buyers; index += spec.crowds) {
      const due = spec.started + index * gap;
      while (Date.now() < due || running >= limit) {
        await sleep(running >= limit ? 10 : Math.max(1, Math.min(250, due - Date.now())));
        if (Date.now() - lastReport >= 15_000) {
          lastReport = Date.now();
          await conductor.report(spec.crowd, { arrived, running, counts, recentHold: holdLatency.slice(-50) }).catch(() => undefined);
        }
      }
      arrived += 1;
      running += 1;
      const task = buyer(index).catch((error) => { counts.failed += 1; codes[`throw:${String(error).slice(0, 60)}`] = (codes[`throw:${String(error).slice(0, 60)}`] ?? 0) + 1; }).finally(() => { running -= 1; tasks.delete(task); });
      tasks.add(task);
    }
    await Promise.all(tasks);
    await conductor.report(spec.crowd, { final: true, endedAt: Date.now(), arrived, running: 0, counts, codes, holdLatency, holdTimed, payLatency, paidIds });
    // Its part is reported; what it keeps would be stored, and billed, for good.
    await this.ctx.storage.deleteAll();
  }
}

export default {
  async fetch() {
    return new Response("tapedb load generator: runs start from R2 queue/next.json\n");
  },
  async scheduled(_event, env) {
    const queued = await env.LOADGEN.get("queue/next.json");
    if (!queued) return;
    const spec = await queued.json();
    await env.LOADGEN.delete("queue/next.json");
    const run = {
      id: spec.id ?? new Date().toISOString().replace(/[:.]/g, "-"),
      label: spec.label ?? "",
      url: spec.url,
      workspace: spec.workspace ?? crypto.randomUUID(),
      sections: spec.sections ?? 500,
      seats: spec.seats ?? 200,
      buyers: spec.buyers ?? 250_000,
      minutes: spec.minutes ?? 10,
      concurrency: spec.concurrency ?? 2_000,
      crowds: spec.crowds ?? 400,
      hold: spec.hold ?? 60,
      pay: spec.pay ?? 0.6,
      splits: spec.splits ?? 6,
      presplit: spec.presplit ?? 8,
      keyed: spec.keyed !== false,
    };
    try {
      assertRunAllowed({ run: "onsale", target: run.url, plan: onsalePlan({ buyers: run.buyers, minutes: run.minutes, concurrency: run.concurrency, sections: run.sections, logs: true }), approval: spec.approval });
    } catch (error) {
      await env.LOADGEN.put(`runs/${run.id}/report.json`, JSON.stringify({ passed: false, refused: true, error: error.message }, null, 2));
      return;
    }
    await env.LOADGEN.put(`runs/${run.id}/spec.json`, JSON.stringify(run, null, 2));
    await env.CONDUCTOR.get(env.CONDUCTOR.idFromName(run.id)).start(run);
  },
};
