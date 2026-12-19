#!/usr/bin/env node
/**
 * The on-sale drill (ADR 0002, bench/onsale/README.md): sections of seats as
 * t.stock() quantities, buyers who hold seats under their order's id and
 * then pay or walk away, splits while they buy, and a check at the end that
 * no seat sold twice and every expired hold came back.
 *
 *   node scripts/onsale.mjs --url <tapedb url> [--secret <claim secret>]
 *     [--workspace <uuid>] [--sections 500] [--seats 200] [--buyers 250000]
 *     [--minutes 10] [--concurrency 2000] [--hold 60] [--pay 0.6]
 *     [--splits 6] [--presplit 0] [--colocate] [--keyed] [--out <file>]
 *
 * Against anything but this machine it needs an approval that covers its worst
 * case (bench/cloud-guard.mjs), and it erases its workspace when it ends,
 * fails or is interrupted.
 *
 * Without --secret it asks the dev server for claims (`tapedb dev`). The
 * deployment must use bench/onsale/tapedb.schema.ts. Also importable:
 * `runOnsale(options)` returns the report, and throws when a check fails.
 */

import { createHmac, randomUUID } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { approvalFrom, assertRunAllowed, isLocal, onsalePlan } from "../bench/cloud-guard.mjs";

const ROLES = { member: 2, owner: 6 };
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const b64 = (value) => Buffer.from(typeof value === "string" ? value : JSON.stringify(value)).toString("base64url");

function mint(secret, workspaceId, sub, role, seconds = 4 * 3600) {
  const iat = Math.floor(Date.now() / 1000);
  const head = `${b64({ alg: "HS256", typ: "JWT" })}.${b64({ sub, workspaceId, role, iat, exp: iat + seconds })}`;
  return `${head}.${createHmac("sha256", secret).update(head).digest("base64url")}`;
}

function percentile(sorted, p) {
  if (sorted.length === 0) return null;
  return sorted[Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length))];
}

function stats(values) {
  const sorted = [...values].sort((a, b) => a - b);
  return { count: sorted.length, p50: percentile(sorted, 50), p95: percentile(sorted, 95), p99: percentile(sorted, 99), max: sorted.at(-1) ?? null };
}

/** Section weights: a few sections are much busier than the rest, as at a real on-sale. */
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

/** The drill, allowed and cleaned up after. */
export async function runOnsale(options) {
  const url = options.url.replace(/\/$/, "");
  const buyers = options.buyers ?? 250_000;
  const concurrency = options.concurrency ?? 2_000;
  const minutes = options.minutes ?? 10;
  assertRunAllowed({ run: "onsale", target: url, plan: onsalePlan({ buyers, minutes, concurrency, sections: options.sections ?? 500, logs: true }), approval: approvalFrom(process.env.TAPEDB_CLOUD_APPROVAL) });
  if (isLocal(url)) return drill(options);

  const workspace = options.workspace ?? randomUUID();
  const log = options.log ?? ((line) => console.log(line));
  // A workspace left behind goes on writing: its alarms prune and snapshot it for a month.
  let erased = null;
  const erase = () => (erased ??= eraseWorkspace(url, workspace, options.secret, log));
  const interrupted = (signal) => { log(`onsale: ${signal}, erasing ${workspace}`); void erase().finally(() => process.exit(130)); };
  process.once("SIGINT", interrupted);
  process.once("SIGTERM", interrupted);
  try {
    return await drill({ ...options, workspace });
  } finally {
    await erase();
    process.off("SIGINT", interrupted);
    process.off("SIGTERM", interrupted);
  }
}

async function eraseWorkspace(url, workspace, secret, log) {
  const token = mint(secret, workspace, "onsale-owner", ROLES.owner);
  for (let attempt = 1; attempt <= 5; attempt += 1) {
    const response = await fetch(`${url}/engine/workspaces/${workspace}`, { method: "DELETE", headers: { authorization: `Bearer ${token}` } }).catch(() => null);
    await response?.body?.cancel();
    if (response?.ok || response?.status === 410) { log(`onsale: erased workspace ${workspace}`); return true; }
    await sleep(2_000 * attempt);
  }
  log(`onsale: workspace ${workspace} was NOT erased; erase it by hand or it goes on costing: npx tapedb erase --workspace ${workspace} --confirm ${workspace}`);
  process.exitCode = 1;
  return false;
}

async function drill(options) {
  const url = options.url.replace(/\/$/, "");
  const workspace = options.workspace ?? randomUUID();
  const sections = options.sections ?? 500;
  const seats = options.seats ?? 200;
  const buyers = options.buyers ?? 250_000;
  const durationMs = (options.minutes ?? 10) * 60_000;
  const concurrency = options.concurrency ?? 2_000;
  const holdSeconds = options.hold ?? 60;
  const payShare = options.pay ?? 0.6;
  const splits = options.splits ?? 6;
  // Splits before the first buyer, as an operator does for an on-sale they know is coming.
  const presplit = options.presplit ?? 0;
  // Each order's id picked so the order, and the hold placed by its id, land
  // on the shard of its section: no hold borrows seats from another shard.
  const colocate = options.colocate === true;
  // The schema an app would write (bench/onsale/tapedb.keyed.schema.ts):
  // orders partitioned by section, each hold keyed by its section.
  const keyed = options.keyed === true;
  const placed = (section) => (keyed ? { key: section } : {});
  const log = options.log ?? ((line) => console.log(line));
  const engine = `${url}/engine/workspaces/${workspace}`;

  let memberToken;
  let ownerToken;
  if (options.secret) {
    memberToken = mint(options.secret, workspace, "onsale-buyer", ROLES.member);
    ownerToken = mint(options.secret, workspace, "onsale-owner", ROLES.owner);
  } else {
    const claim = await (await fetch(`${url}/_tapedb/claim`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ workspaceId: workspace }) })).json();
    if (!claim.token) throw new Error(`The dev server gave no claim: ${JSON.stringify(claim)}`);
    memberToken = ownerToken = claim.token;
  }

  const post = async (path, body, token = memberToken) => {
    const response = await fetch(`${engine}${path}`, { method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: JSON.stringify(body) });
    const text = await response.text();
    let parsed = null;
    try { parsed = JSON.parse(text); } catch { /* not JSON */ }
    return { status: response.status, body: parsed, text };
  };
  /** A transaction, retried as the client would on answers that say to. */
  const transact = async (ops) => {
    const envelope = { txId: randomUUID(), clientTxId: randomUUID(), issuedAt: Date.now(), ops };
    for (let attempt = 0; ; attempt += 1) {
      let answer;
      try {
        answer = await post("/transact", envelope);
      } catch (error) {
        answer = { status: 599, body: { error: { code: "network", message: String(error) } } };
      }
      const code = answer.body?.error?.code ?? null;
      const retryable = answer.status === 421 || answer.status === 429 || answer.status === 503 || answer.status >= 599 || code === "transaction_pending" || code === "transaction_aborted" || code === "moved";
      if (!retryable || attempt >= 8) return { ok: answer.status === 200, status: answer.status, code };
      await sleep(Math.min(2_000, 50 * 2 ** attempt) * (0.5 + Math.random()));
    }
  };

  // ---- The house -----------------------------------------------------------
  log(`onsale: workspace ${workspace}, ${sections} sections x ${seats} seats, ${buyers} buyers over ${durationMs / 60_000} min, ${concurrency} at once`);
  const sectionIds = Array.from({ length: sections }, (_, index) => `sec-${String(index).padStart(4, "0")}`);
  for (let start = 0; start < sectionIds.length; start += 100) {
    const ops = sectionIds.slice(start, start + 100).map((id) => ({ op: "insert", namespace: "section", id, values: { name: id, capacity: seats, seats } }));
    const created = await post("/transact", { txId: randomUUID(), ops }, ownerToken);
    if (created.status !== 200) throw new Error(`Creating sections failed: ${created.status} ${created.text}`);
  }

  // ---- Shards ready before the doors open ---------------------------------------
  for (let n = 0; n < presplit; n += 1) {
    const directory = await (await fetch(`${engine}/shards`, { headers: { authorization: `Bearer ${ownerToken}` } })).json().catch(() => null);
    const ranges = directory?.ranges ?? [{ from: 0, shard: workspace }];
    // The shard with the widest range of keys.
    let widest = ranges[0];
    let width = -1;
    ranges.forEach((range, index) => {
      const span = (ranges[index + 1]?.from ?? 2 ** 32) - range.from;
      if (span > width) { width = span; widest = range; }
    });
    const split = await post("/shards/split", { shard: widest.shard }, ownerToken);
    log(`onsale: before the sale, split ${widest.shard}: ${split.body?.ok ? `moved ${split.body.moved} rows` : split.text.slice(0, 200)}`);
  }

  // ---- Buyers ----------------------------------------------------------------
  const pick = weightedPicker(sections);
  const holdLatency = [];
  const payLatency = [];
  const counts = { held: 0, paid: 0, expiredBeforePay: 0, walkedAway: 0, soldOut: 0, failed: 0, retriesExhausted: 0 };
  const codes = {};
  const paid = new Map();
  const started = Date.now();
  const arrivalGap = durationMs / buyers;
  let arrived = 0;
  let running = 0;
  let maxRunning = 0;

  // The directory, for --colocate: read again every few seconds, as splits change it.
  let directory = null;
  const readDirectory = async () => { directory = (await (await fetch(`${engine}/shards`, { headers: { authorization: `Bearer ${ownerToken}` } })).json().catch(() => null)) ?? directory; };
  if (colocate) await readDirectory();
  const directoryTimer = colocate ? setInterval(() => { readDirectory().catch(() => undefined); }, 5_000) : null;

  const buyer = async (index) => {
    const quantity = 1 + Math.floor(Math.random() * 4);
    let orderId = `ord-${index}-${randomUUID().slice(0, 8)}`;
    for (let tries = 0; tries < 3; tries += 1) {
      const section = sectionIds[pick()];
      if (colocate && directory?.ranges) {
        const home = shardForKey(directory, section);
        do orderId = `ord-${index}-${randomUUID().slice(0, 8)}`; while (shardForKey(directory, orderId) !== home);
      }
      const at = Date.now();
      const held = await transact([
        { op: "insert", namespace: "order", id: orderId, ...placed(section), values: { buyer: `buyer-${index}`, section, quantity, status: "held", at } },
        { op: "adjust", namespace: "section", id: section, field: "seats", by: -quantity, hold: { id: orderId, seconds: holdSeconds, ...placed(section) } },
      ]);
      if (held.ok) {
        holdLatency.push(Date.now() - at);
        counts.held += 1;
        // Most buyers pay within the hold; a few take too long; the rest leave.
        const roll = Math.random();
        if (roll >= payShare) { counts.walkedAway += 1; return; }
        const late = roll > payShare * 0.95;
        await sleep(late ? holdSeconds * 1000 + 3_000 + Math.random() * 2_000 : Math.random() * holdSeconds * 500);
        const payAt = Date.now();
        const pay = await transact([
          { op: "patch", namespace: "order", id: orderId, ...placed(section), values: { status: "paid" } },
          { op: "adjust", namespace: "section", id: section, field: "seats", by: 0, hold: { id: orderId, action: "confirm", ...placed(section) } },
        ]);
        if (pay.ok) {
          payLatency.push(Date.now() - payAt);
          counts.paid += 1;
          paid.set(orderId, { section, quantity });
        } else if (pay.code === "hold_not_found") counts.expiredBeforePay += 1;
        else { counts.failed += 1; codes[`pay:${pay.code ?? pay.status}`] = (codes[`pay:${pay.code ?? pay.status}`] ?? 0) + 1; }
        return;
      }
      if (held.code === "bound_exceeded") { counts.soldOut += 1; continue; }
      counts.failed += 1;
      codes[`hold:${held.code ?? held.status}`] = (codes[`hold:${held.code ?? held.status}`] ?? 0) + 1;
      return;
    }
  };

  // ---- Splits while they buy ---------------------------------------------------
  const splitResults = [];
  const splitter = (async () => {
    for (let n = 0; n < splits; n += 1) {
      await sleep(durationMs / (splits + 1));
      const metrics = await (async () => {
        const directory = await (await fetch(`${engine}/shards`, { headers: { authorization: `Bearer ${ownerToken}` } })).json().catch(() => null);
        return directory?.ranges?.map((range) => range.shard) ?? [workspace];
      })();
      // The shard with the most writes since it started.
      let busiest = metrics[0];
      let most = -1;
      for (const shard of metrics) {
        const answer = await (await fetch(`${engine}/metrics?shard=${encodeURIComponent(shard)}`, { headers: { authorization: `Bearer ${ownerToken}` } })).json().catch(() => null);
        const writes = answer?.metrics?.counters?.["transactions.committed"] ?? answer?.metrics?.counters?.transactions ?? 0;
        if (writes > most) { most = writes; busiest = shard; }
      }
      const at = Date.now();
      const split = await post("/shards/split", { shard: busiest }, ownerToken);
      splitResults.push({ at: at - started, shard: busiest, ok: split.body?.ok === true, ms: Date.now() - at, fenceMs: split.body?.fenceMs ?? null, phases: split.body?.phases ?? null, outside: split.body?.outside ?? null, moved: split.body?.moved ?? null, code: split.body?.code ?? split.body?.error?.code ?? null });
      log(`onsale: split ${busiest} at ${Math.round((at - started) / 1000)} s: ${split.body?.ok ? `moved ${split.body.moved} rows, held writes ${split.body.fenceMs} ms${split.body.phases ? ` (${Object.entries(split.body.phases).map(([k, v]) => `${k.replace(/Ms$/, "")} ${v}`).join(", ")})` : ""}` : split.text.slice(0, 200)}`);
    }
  })();

  const tasks = new Set();
  let lastReport = started;
  while (arrived < buyers) {
    const due = Math.min(buyers, Math.floor((Date.now() - started) / arrivalGap) + 1);
    while (arrived < due && running < concurrency) {
      const index = arrived++;
      running += 1;
      maxRunning = Math.max(maxRunning, running);
      const task = buyer(index).catch((error) => { counts.failed += 1; codes[`throw:${String(error).slice(0, 60)}`] = (codes[`throw:${String(error).slice(0, 60)}`] ?? 0) + 1; }).finally(() => { running -= 1; tasks.delete(task); });
      tasks.add(task);
    }
    if (Date.now() - lastReport > 15_000) {
      lastReport = Date.now();
      const recent = stats(holdLatency.slice(-5_000));
      log(`onsale: ${Math.round((Date.now() - started) / 1000)} s, ${arrived} arrived, ${running} buying, ${counts.held} holds, ${counts.paid} paid, ${counts.soldOut} sold-out answers, ${counts.failed} failed, hold p99 ${recent.p99} ms`);
    }
    await sleep(arrived < due ? 5 : Math.max(1, Math.min(50, arrivalGap)));
  }
  await Promise.all(tasks);
  await splitter;
  if (directoryTimer) clearInterval(directoryTimer);
  const buyingMs = Date.now() - started;

  // ---- The check -----------------------------------------------------------
  // Every hold has ended by now plus the time the alarms take.
  log("onsale: waiting for holds to end");
  const deadline = Date.now() + holdSeconds * 1000 + 120_000;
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
    for (let start = 0; start < sectionIds.length; start += 50) stock.push(...(await Promise.all(sectionIds.slice(start, start + 50).map(stockOf))));
    const held = stock.reduce((sum, entry) => sum + (entry?.held ?? 0), 0);
    const moving = stock.reduce((sum, entry) => sum + (entry?.moving ?? 0), 0);
    if ((held === 0 && moving === 0) || Date.now() > deadline) break;
    log(`onsale: ${held} seats still held, ${moving} moving`);
    await sleep(5_000);
  }

  const exported = await fetch(`${engine}/export`, { headers: { authorization: `Bearer ${ownerToken}` } });
  const lines = (await exported.text()).split("\n").filter(Boolean).map((line) => JSON.parse(line));
  const soldBySection = new Map();
  const paidOnServer = new Set();
  const leftBySection = new Map();
  for (const line of lines) {
    if (line.type !== "row") continue;
    if (line.model === "order" && line.data.status === "paid") {
      paidOnServer.add(line.data.id);
      soldBySection.set(line.data.section, (soldBySection.get(line.data.section) ?? 0) + line.data.quantity);
    }
    if (line.model === "section") leftBySection.set(line.data.id, line.data.seats);
  }

  const problems = [];
  let soldTotal = 0;
  sectionIds.forEach((id, index) => {
    const sold = soldBySection.get(id) ?? 0;
    soldTotal += sold;
    const left = stock[index]?.left;
    const held = stock[index]?.held ?? 0;
    if (sold > seats) problems.push(`${id}: ${sold} seats sold of ${seats}`);
    if (left === undefined) problems.push(`${id}: no stock answer`);
    else if (sold + left !== seats) problems.push(`${id}: ${sold} sold + ${left} left is not ${seats}`);
    if (held !== 0) problems.push(`${id}: ${held} seats still held`);
    if (leftBySection.has(id) && leftBySection.get(id) !== left) problems.push(`${id}: export says ${leftBySection.get(id)} left, stock says ${left}`);
  });
  for (const id of paid.keys()) if (!paidOnServer.has(id)) problems.push(`order ${id} was confirmed to the buyer but is not paid`);
  for (const id of paidOnServer) if (!paid.has(id)) problems.push(`order ${id} is paid but its buyer was refused`);
  const splitCount = splitResults.filter((split) => split.ok).length;
  if (splits > 0 && splitCount === 0) problems.push("no split succeeded under load");

  const report = {
    at: new Date().toISOString(),
    url: options.url.replace(/\/\/[^/]*@/, "//"),
    workspace,
    sections,
    seats: sections * seats,
    buyers,
    buyingSeconds: Math.round(buyingMs / 1000),
    concurrency: { limit: concurrency, max: maxRunning },
    holdSeconds,
    counts: { ...counts, seatsSold: soldTotal },
    codes,
    hold: stats(holdLatency),
    pay: stats(payLatency),
    holdsPerSecond: Math.round(counts.held / (buyingMs / 1000)),
    presplit,
    colocate,
    keyed,
    splits: splitResults,
    shards: (await (await fetch(`${engine}/shards`, { headers: { authorization: `Bearer ${ownerToken}` } })).json().catch(() => null))?.ranges?.length ?? null,
    passed: problems.length === 0,
    problems: problems.slice(0, 50),
  };
  log(`onsale: ${report.passed ? "passed" : "FAILED"}: ${counts.held} holds (${report.holdsPerSecond}/s), ${counts.paid} paid, ${soldTotal} seats sold, ${counts.expiredBeforePay} paid too late, ${counts.walkedAway} walked away, ${counts.soldOut} sold-out answers, ${counts.failed} failed; hold p50 ${report.hold.p50} ms p99 ${report.hold.p99} ms; ${splitCount} splits; ${report.shards} shards`);
  if (!report.passed) throw Object.assign(new Error(`On-sale drill failed:\n  ${report.problems.join("\n  ")}`), { report });
  return report;
}

/** The engine's shard hash (src/shards/directory.ts), for --colocate. */
function hashKey(key) {
  let hash = 0x811c9dc5;
  for (const byte of new TextEncoder().encode(key)) {
    hash ^= byte;
    hash = Math.imul(hash, 0x01000193);
  }
  hash ^= hash >>> 16;
  hash = Math.imul(hash, 0x85ebca6b);
  hash ^= hash >>> 13;
  hash = Math.imul(hash, 0xc2b2ae35);
  hash ^= hash >>> 16;
  return hash >>> 0;
}

function shardForKey(directory, key) {
  const { ranges } = directory;
  const hash = hashKey(key);
  let low = 0;
  let high = ranges.length - 1;
  while (low < high) {
    const middle = (low + high + 1) >>> 1;
    if (ranges[middle].from <= hash) low = middle;
    else high = middle - 1;
  }
  return ranges[low].shard;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const args = process.argv.slice(2);
  const flag = (name, fallback) => {
    const index = args.indexOf(`--${name}`);
    return index === -1 ? fallback : args[index + 1];
  };
  const number = (name, fallback) => (flag(name) === undefined ? fallback : Number(flag(name)));
  const url = flag("url");
  if (!url) {
    console.error("usage: node scripts/onsale.mjs --url <tapedb url> [--secret <claim secret>] [--sections 500] [--seats 200] [--buyers 250000] [--minutes 10] [--concurrency 2000] [--hold 60] [--pay 0.6] [--splits 6] [--presplit 0] [--colocate] [--keyed]");
    process.exit(2);
  }
  const options = {
    url, secret: flag("secret", process.env.TAPEDB_CLAIM_SECRET), workspace: flag("workspace"),
    sections: number("sections", 500), seats: number("seats", 200), buyers: number("buyers", 250_000),
    minutes: number("minutes", 10), concurrency: number("concurrency", 2_000), hold: number("hold", 60),
    pay: number("pay", 0.6), splits: number("splits", 6), presplit: number("presplit", 0),
    colocate: args.includes("--colocate"),
    keyed: args.includes("--keyed"),
  };
  const out = flag("out", join(dirname(fileURLToPath(import.meta.url)), "..", "bench", "results", `onsale-${new Date().toISOString().replace(/[:.]/g, "-")}.json`));
  let report;
  try {
    report = await runOnsale(options);
  } catch (error) {
    report = error.report;
    console.error(error.message);
    process.exitCode = 1;
  }
  if (report) {
    mkdirSync(dirname(out), { recursive: true });
    writeFileSync(out, `${JSON.stringify(report, null, 2)}\n`);
    console.log(`onsale: report in ${out}`);
  }
}
