/**
 * What a benchmark must show before it touches a Cloudflare account.
 *
 * Between 2026-11-30 and 12-03 the on-sale drill wrote 341 million rows and
 * some 700 GB of logs and traces in about thirty runs: a bill of hundreds of
 * dollars from a script whose only limit was minutes. So a run against
 * anything but this machine is refused unless every bound is stated, its worst
 * case is priced from them, and an approval covers that price, by name, for
 * that target, until a date.
 *
 * Pure: no file system, no network, no process. The scripts and the load
 * generator's Worker run the same check.
 */

/** Cloudflare list prices, USD, checked 2026-12-18. The account's included usage is assumed spent. */
export const PRICES = {
  rowsWritten: 1.0 / 1e6,
  rowsRead: 0.001 / 1e6,
  objectRequest: 0.15 / 1e6,
  workerRequest: 0.3 / 1e6,
  logIngestGb: 0.25,
  /** Kept seven days of a thirty-day month. */
  logStoredGb: (0.1 * 7) / 30,
};

/** No approval raises these. A larger run is a change to this file, reviewed. */
export const CEILINGS = { operations: 2_000_000, concurrency: 2_000, minutes: 30, retries: 8, payloadBytes: 64 * 1024, logBytes: 16 * 1024, dollars: 50 };

/** An approval is for a run about to happen, not a standing permission. */
export const APPROVAL_DAYS = 7;

const BOUNDS = ["operations", "concurrency", "minutes", "retries", "payloadBytes", "logBytes", "rowsPerOperation", "rowsReadPerOperation"];

export class CloudRunRefused extends Error {
  constructor(problems) {
    super(`This run is refused:\n${problems.map((problem) => `  - ${problem}`).join("\n")}`);
    this.name = "CloudRunRefused";
    this.problems = problems;
  }
}

/** True only for this machine. Anything that does not parse is not local. */
export function isLocal(target) {
  try {
    const { hostname, protocol } = new URL(target);
    return protocol === "http:" && (hostname === "localhost" || hostname === "127.0.0.1" || hostname === "[::1]");
  } catch {
    return false;
  }
}

/** What is missing from a plan, or past a ceiling. */
export function planProblems(plan) {
  const problems = [];
  for (const key of BOUNDS) {
    const value = plan?.[key];
    // 0 is an answer for retries and logs; for the rest it is a run that never ends or never starts.
    const least = key === "retries" || key === "logBytes" || key === "rowsReadPerOperation" ? 0 : Number.MIN_VALUE;
    if (typeof value !== "number" || !Number.isFinite(value) || value < least) problems.push(`the plan needs a number for ${key}, not ${JSON.stringify(value)}`);
    else if (CEILINGS[key] !== undefined && value > CEILINGS[key]) problems.push(`${key} is ${value}; the ceiling is ${CEILINGS[key]}`);
  }
  if (plan?.cleanup !== true) problems.push("the plan must erase what it wrote (cleanup: true): a workspace left behind goes on writing from its own alarms");
  return problems;
}

/** The most a plan can cost, every attempt failing to its last retry. */
export function worstCaseDollars(plan) {
  const attempts = plan.operations * (1 + plan.retries);
  const gb = (attempts * plan.logBytes) / 1e9;
  return (
    // A refused attempt writes and rolls back, so each is counted in full.
    attempts * (plan.rowsPerOperation * PRICES.rowsWritten + plan.rowsReadPerOperation * PRICES.rowsRead + PRICES.objectRequest + PRICES.workerRequest) +
    gb * (PRICES.logIngestGb + PRICES.logStoredGb)
  );
}

/**
 * Passes a local run, and a remote one whose approval covers it. Throws
 * `CloudRunRefused`, with every reason, otherwise.
 *
 * `approval`: { run, target, maxDollars, expires, approvedBy }.
 */
export function assertRunAllowed({ run, target, plan, approval, now = Date.now() }) {
  if (isLocal(target)) return { local: true, dollars: 0 };
  const problems = planProblems(plan);
  const dollars = problems.length === 0 ? worstCaseDollars(plan) : null;
  if (dollars !== null && dollars > CEILINGS.dollars) problems.push(`the worst case is $${dollars.toFixed(2)}; the ceiling is $${CEILINGS.dollars}`);
  if (approval === null || typeof approval !== "object") {
    problems.push(`no approval for ${run} on ${target}. Worst case: ${dollars === null ? "unknown, the plan is incomplete" : `$${dollars.toFixed(2)}`}. Cloud runs cost money and are off unless approved (bench/onsale/README.md)`);
    throw new CloudRunRefused(problems);
  }
  if (approval.run !== run) problems.push(`the approval is for ${JSON.stringify(approval.run)}, not ${JSON.stringify(run)}`);
  if (approval.target !== target) problems.push(`the approval is for ${JSON.stringify(approval.target)}, not ${JSON.stringify(target)}`);
  if (typeof approval.approvedBy !== "string" || approval.approvedBy.trim() === "") problems.push("the approval names nobody (approvedBy)");
  const expires = typeof approval.expires === "string" ? Date.parse(approval.expires) : NaN;
  if (!Number.isFinite(expires)) problems.push("the approval has no end (expires)");
  else if (expires <= now) problems.push(`the approval ended at ${approval.expires}`);
  else if (expires - now > APPROVAL_DAYS * 86_400_000) problems.push(`the approval lasts more than ${APPROVAL_DAYS} days`);
  if (typeof approval.maxDollars !== "number" || !Number.isFinite(approval.maxDollars)) problems.push("the approval states no amount (maxDollars)");
  else if (dollars !== null && dollars > approval.maxDollars) problems.push(`the worst case is $${dollars.toFixed(2)} and the approval covers $${approval.maxDollars.toFixed(2)}`);
  if (problems.length > 0) throw new CloudRunRefused(problems);
  return { local: false, dollars };
}

/** The approval in `TAPEDB_CLOUD_APPROVAL`, as JSON; null when unset, refused when unreadable. */
export function approvalFrom(text) {
  if (text === undefined || text === null || text.trim() === "") return null;
  try {
    return JSON.parse(text);
  } catch {
    throw new CloudRunRefused(["TAPEDB_CLOUD_APPROVAL is not JSON"]);
  }
}

/**
 * The on-sale drill's bounds. Rows and logs are what the runs of 2026-11-30 to
 * 12-03 used at most per buyer, not what a better engine would: 82 rows written,
 * 2,000 read and 120 kB logged. An operation here is a buyer's attempt.
 */
export function onsalePlan({ buyers, minutes, concurrency, sections = 500, logs = false, cleanup = true }) {
  return {
    // Up to three sections tried, then the payment; and the house itself.
    operations: buyers * 4 + sections,
    concurrency,
    // The sale, then up to five minutes for holds to end and the check.
    minutes: minutes + 5,
    // Retried answers are in the measured rows: the drill's retries back off and are few.
    retries: 0,
    payloadBytes: 1_024,
    logBytes: logs ? 30_000 : 0,
    rowsPerOperation: 21,
    rowsReadPerOperation: 500,
    cleanup,
  };
}
