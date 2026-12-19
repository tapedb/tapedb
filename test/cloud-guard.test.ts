/**
 * A benchmark may not reach a Cloudflare account by accident (bench/cloud-guard.mjs).
 * Nothing here opens a connection: the scripts are run with the network refused
 * and must stop before they would have used it.
 */

import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { approvalFrom, assertRunAllowed, CEILINGS, isLocal, onsalePlan, planProblems, worstCaseDollars } from "../bench/cloud-guard.mjs";

const root = join(import.meta.dir, "..");
const target = "https://drill.example.workers.dev";
const now = Date.UTC(2026, 11, 19);
const plan = onsalePlan({ buyers: 10_000, minutes: 1, concurrency: 100 });
const approval = { run: "onsale", target, maxDollars: 5, expires: "2026-12-20T00:00:00Z", approvedBy: "Brandon" };
const allowed = (change: Record<string, unknown> = {}, planned: Record<string, unknown> = plan) =>
  assertRunAllowed({ run: "onsale", target, plan: planned, approval: { ...approval, ...change }, now });

describe("the guard", () => {
  test("only this machine is local", () => {
    for (const url of ["http://localhost:8787", "http://127.0.0.1:1", "http://[::1]:1"]) expect(isLocal(url)).toBe(true);
    for (const url of [target, "http://localhost.example.com", "http://127.0.0.1.nip.io", "http://10.0.0.1", "https://staging.tapedb.dev", "", "localhost"]) expect(isLocal(url)).toBe(false);
  });

  test("a remote run without an approval is refused, and told its price", () => {
    expect(() => assertRunAllowed({ run: "onsale", target, plan, approval: null, now })).toThrow(/no approval.*Worst case: \$\d/s);
  });

  test("an approval covers one run, one target, one amount, until its end", () => {
    expect(allowed()).toMatchObject({ local: false });
    expect(() => allowed({ run: "e2e" })).toThrow(/approval is for "e2e"/);
    expect(() => allowed({ target: "https://other.example" })).toThrow(/approval is for/);
    expect(() => allowed({ maxDollars: 0.01 })).toThrow(/approval covers \$0.01/);
    expect(() => allowed({ expires: "2026-12-18T00:00:00Z" })).toThrow(/ended/);
    expect(() => allowed({ expires: "2027-12-18T00:00:00Z" })).toThrow(/more than 7 days/);
    expect(() => allowed({ expires: undefined })).toThrow(/no end/);
    expect(() => allowed({ approvedBy: " " })).toThrow(/names nobody/);
    expect(() => allowed({ maxDollars: "5" })).toThrow(/no amount/);
  });

  test("every bound has to be stated, and a time limit alone is not one", () => {
    expect(planProblems({ minutes: 10 }).length).toBeGreaterThan(6);
    for (const key of ["operations", "concurrency", "retries", "payloadBytes", "logBytes"]) {
      expect(() => allowed({}, { ...plan, [key]: undefined })).toThrow(new RegExp(key));
      expect(() => allowed({}, { ...plan, [key]: Infinity })).toThrow(new RegExp(key));
    }
    expect(() => allowed({}, { ...plan, cleanup: false })).toThrow(/erase/);
  });

  test("no approval raises a ceiling", () => {
    expect(() => allowed({ maxDollars: 1e9 }, { ...plan, operations: CEILINGS.operations + 1 })).toThrow(/ceiling/);
    expect(() => allowed({ maxDollars: 1e9 }, { ...plan, retries: 100 })).toThrow(/ceiling/);
  });

  test("prices the drill no lower than what it cost", () => {
    // 2026-12-01/02, tapedb-onsale: at most 20.4 million rows in a run of 250,000 buyers.
    const full = onsalePlan({ buyers: 250_000, minutes: 10, concurrency: 2_000 });
    expect(full.operations * full.rowsPerOperation).toBeGreaterThanOrEqual(20_400_000);
    expect(worstCaseDollars(full)).toBeGreaterThan(20.4);
    // And with logs on: about 30 GB.
    const logged = onsalePlan({ buyers: 250_000, minutes: 10, concurrency: 2_000, logs: true });
    expect((logged.operations * logged.logBytes) / 1e9).toBeGreaterThanOrEqual(29);
  });

  test("an approval that cannot be read is refused, not ignored", () => {
    expect(approvalFrom(undefined)).toBeNull();
    expect(() => approvalFrom("yes")).toThrow(/not JSON/);
  });
});

describe("the scripts", () => {
  // A proxy nothing listens on: a script that got past the guard would fail on the connection instead.
  const env = { PATH: process.env.PATH, HOME: "/nonexistent", HTTPS_PROXY: "http://127.0.0.1:9", HTTP_PROXY: "http://127.0.0.1:9" } as Record<string, string>;
  const run = (args: string[], more: Record<string, string> = {}) => {
    const result = spawnSync(args[0]!, args.slice(1), { cwd: root, env: { ...env, ...more }, encoding: "utf8", timeout: 30_000 });
    return { status: result.status, output: `${result.stdout}${result.stderr}` };
  };

  for (const [name, args] of Object.entries({
    "onsale.mjs": ["node", "scripts/onsale.mjs", "--url", target, "--secret", "x".repeat(32)],
    "onsale-cloud.sh": ["bash", "scripts/onsale-cloud.sh"],
    "e2e.mjs --deploy": ["node", "scripts/e2e.mjs", "--deploy", "tapedb-staging"],
    "e2e.mjs --url": ["node", "scripts/e2e.mjs", "--url", target, "--only", "load"],
    "bench-vector.mjs": ["node", "scripts/bench-vector.mjs"],
  })) {
    test(`${name} stops before it does anything`, () => {
      const { status, output } = run(args, { TAPEDB_URL: target, TAPEDB_WORKSPACE: "w", TAPEDB_TOKEN: "t" });
      expect(output).toContain("This run is refused");
      expect(output).not.toMatch(/e2e project|== making|== deploying|ECONN|fetch failed/);
      expect(status).not.toBe(0);
    }, 40_000);
  }

  test("the load generator deploys idle: no cron and no logs", () => {
    const config = readFileSync(join(root, "bench/onsale/cloud/wrangler.jsonc"), "utf8").replace(/^\s*\/\/.*$/gm, "");
    const parsed = JSON.parse(config) as { triggers: { crons: string[] }; observability: { enabled: boolean } };
    expect(parsed.triggers.crons).toEqual([]);
    expect(parsed.observability.enabled).toBe(false);
  });
});
