#!/usr/bin/env node
/**
 * Checks `TAPEDB_CLOUD_APPROVAL` for a run before anything is deployed for it,
 * and prints the approval the run would need.
 *
 *   node scripts/cloud-approval.mjs onsale --buyers 250000 --minutes 10 --concurrency 2000
 */

import { approvalFrom, assertRunAllowed, onsalePlan, worstCaseDollars } from "../bench/cloud-guard.mjs";

const [run, ...args] = process.argv.slice(2);
const number = (name, fallback) => { const at = args.indexOf(`--${name}`); return at === -1 ? fallback : Number(args[at + 1]); };
if (run !== "onsale") {
  console.error("usage: node scripts/cloud-approval.mjs onsale [--buyers n] [--minutes n] [--concurrency n] [--sections n]");
  process.exit(2);
}
const plan = onsalePlan({ buyers: number("buyers", 250_000), minutes: number("minutes", 10), concurrency: number("concurrency", 2_000), sections: number("sections", 500), logs: true });
try {
  const approval = approvalFrom(process.env.TAPEDB_CLOUD_APPROVAL);
  const { dollars } = assertRunAllowed({ run, target: approval?.target ?? "(no target)", plan, approval });
  console.log(`approved: ${run} on ${approval.target}, worst case $${dollars.toFixed(2)}`);
} catch (error) {
  console.error(error.message);
  console.error(`\nTo approve it, the person who pays sets:\nTAPEDB_CLOUD_APPROVAL='${JSON.stringify({ run, target: "https://<deployment>", maxDollars: Math.ceil(worstCaseDollars(plan)), expires: "<within 7 days, ISO 8601>", approvedBy: "<name>" })}'`);
  process.exit(1);
}
