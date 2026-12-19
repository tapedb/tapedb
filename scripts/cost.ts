/**
 * What the engine's work costs, counted by the real storage.
 *
 * Runs the room in a local workerd (miniflare) and reads `rowsWritten` and
 * `rowsRead` off each SQL cursor: the numbers Cloudflare bills a Durable
 * Object for, index rows and trigger writes included. bun's SQLite cannot
 * report them. R2 operations and alarms are counted too; sockets are real.
 *
 * It never touches an account: there are no credentials, every outbound
 * request is refused, and the work is fixed in scripts/cost/worker.ts.
 *
 *   bun scripts/cost.ts
 *   bun scripts/cost.ts --only burst,idle --json cost.json
 *
 * A local count is not a bill. Duration, requests and stored bytes are not
 * measured here.
 */

import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { convertV4MiniflareOptions, Miniflare } from "miniflare";

const LIMIT_MS = 180_000;

interface Cost {
  rowsWritten: number;
  rowsRead: number;
  alarmsSet: number;
  r2ClassA: number;
  r2ClassB: number;
  r2BytesPut: number;
  byTable: Record<string, number>;
}

const RUNS = [
  { name: "writes", room: "PLAIN", scenario: "writes" },
  { name: "writes, audit on", room: "AUDIT", scenario: "writes" },
  { name: "realtime, 60 s of replay", room: "PLAIN", scenario: "realtime" },
  { name: "realtime, replay off", room: "NO_REPLAY", scenario: "realtime" },
  { name: "idle", room: "PLAIN", scenario: "idle" },
  { name: "burst", room: "PLAIN", scenario: "burst" },
  { name: "large", room: "PLAIN", scenario: "large" },
];

export async function measure(only: readonly string[] | null = null): Promise<Record<string, Record<string, Cost>>> {
  const dir = mkdtempSync(join(tmpdir(), "tapedb-cost-"));
  try {
    const built = await Bun.build({ entrypoints: [join(import.meta.dir, "cost/worker.ts")], outdir: dir, target: "browser", format: "esm", external: ["cloudflare:*", "node:*"] });
    if (!built.success) throw new AggregateError(built.logs, "The cost Worker did not build.");
    const results: Record<string, Record<string, Cost>> = {};
    for (const run of RUNS) {
      if (only !== null && !only.includes(run.scenario)) continue;
      // A fresh runtime each: module state and virtual time start over.
      const runtime = new Miniflare(convertV4MiniflareOptions({
        modules: true,
        rootPath: dir,
        scriptPath: "worker.js",
        compatibilityDate: "2026-11-01",
        compatibilityFlags: ["nodejs_compat"],
        durableObjects: {
          PLAIN: { className: "PlainRoom", useSQLite: true },
          AUDIT: { className: "AuditRoom", useSQLite: true },
          NO_REPLAY: { className: "NoReplayRoom", useSQLite: true },
        },
        outboundService: () => { throw new Error("The cost harness makes no outbound requests."); },
      } as never));
      try {
        const response = await fetch(new URL(`/?room=${run.room}&scenario=${run.scenario}`, await runtime.ready), { signal: AbortSignal.timeout(LIMIT_MS) });
        if (!response.ok) throw new Error(`${run.name}: ${await response.text()}`);
        results[run.name] = (await response.json()) as Record<string, Cost>;
      } finally {
        await runtime.dispose();
      }
    }
    return results;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

if (import.meta.main) {
  const flag = (name: string) => { const at = process.argv.indexOf(`--${name}`); return at === -1 ? null : process.argv[at + 1] ?? null; };
  const results = await measure(flag("only")?.split(",") ?? null);
  for (const [name, phases] of Object.entries(results)) {
    process.stdout.write(`\n${name}\n`);
    for (const [phase, cost] of Object.entries(phases)) {
      const tables = Object.entries(cost.byTable).sort((a, b) => b[1] - a[1]).slice(0, 5).map(([table, rows]) => `${table} ${rows}`).join(", ");
      process.stdout.write(`  ${phase.padEnd(40)} written ${String(cost.rowsWritten).padStart(8)}  read ${String(cost.rowsRead).padStart(9)}  alarms ${String(cost.alarmsSet).padStart(5)}  R2 A/B ${cost.r2ClassA}/${cost.r2ClassB}${tables ? `  (${tables})` : ""}\n`);
    }
  }
  const out = flag("json");
  if (out !== null) writeFileSync(out, `${JSON.stringify(results, null, 2)}\n`);
}
