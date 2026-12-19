/**
 * What snapshots and age-based pruning write.
 *
 * Both used to copy the whole workspace into staging tables, each copied row a
 * billed write, once per thousand transactions and again every thirty seconds
 * while a burst of old writes came of age. `bun scripts/cost.ts` counts it in
 * workerd; these tests hold the rules that keep it bounded, and that a
 * snapshot is still one moment of the workspace.
 */

import { useLegacyFixture } from "../../fixtures/registry";
useLegacyFixture();

import { gunzipSync } from "node:zlib";
import { describe, expect, test } from "bun:test";

import { durabilityTick } from "../../../src/engine/durability";
import { DAY_MS, DEFAULT_HISTORY_RETENTION_MS } from "../../../src/engine/durability/retention";
import { historyPruneAt, MAX_SNAPSHOT_SEQ_THRESHOLD, pruneHistory, shouldSnapshot, SNAPSHOT_SEQ_THRESHOLD, snapshotWorkspace } from "../../../src/engine/durability/snapshot";
import type { SqlExecutor } from "../../../src/engine/durability/sql";
import { FakeR2Bucket, insertFolder, insertTxLog, openTestDb, setFlushSeq, setHighWater, TEST_WORKSPACE } from "../../fixtures/test-support";

const R = DEFAULT_HISTORY_RETENTION_MS;

function recorded(): { sql: SqlExecutor; statements: string[] } {
  const { sql } = openTestDb();
  const statements: string[] = [];
  return { statements, sql: { exec: ((query: string, ...params: never[]) => { statements.push(query.replace(/\s+/g, " ").trim()); return sql.exec(query, ...params); }) as SqlExecutor["exec"] } };
}

const copies = (statements: string[]) => statements.filter((text) => text.startsWith("CREATE TABLE"));

/** Every row of a snapshot, by table. */
function contents(bucket: FakeR2Bucket, seq: number): Record<string, unknown[]> {
  const out: Record<string, unknown[]> = {};
  const prefix = `ws/${TEST_WORKSPACE}/snapshots/${seq}/`;
  const order = (key: string) => Number(/(\d+)\.ndjson/.exec(key)![1]);
  for (const key of [...bucket.objects.keys()].filter((name) => name.startsWith(prefix)).sort((a, b) => order(a) - order(b))) {
    const table = key.slice(prefix.length).split("/")[0]!;
    const rows = gunzipSync(Buffer.from(bucket.bodyOf(key)!)).toString("utf8").trimEnd().split("\n").map((line) => JSON.parse(line) as unknown);
    (out[table] ??= []).push(...rows);
  }
  return out;
}

const fill = (sql: SqlExecutor, count: number) => {
  // Not inserted in id order, so a staging copy has to put them in it.
  for (let i = 0; i < count; i += 1) insertFolder(sql, `f${String((i * 7919) % count).padStart(5, "0")}`, `Folder é ${i}`);
  setHighWater(sql, count);
  setFlushSeq(sql, count);
};

describe("a snapshot", () => {
  test("of a workspace that fits in memory copies nothing", async () => {
    const { sql, statements } = recorded();
    fill(sql, 50);
    statements.length = 0;
    const result = await snapshotWorkspace(new FakeR2Bucket(), sql, TEST_WORKSPACE, 0);
    expect(result).toMatchObject({ snapshotted: true, rows: 50 });
    expect(copies(statements)).toEqual([]);
    expect(statements.filter((text) => /^(INSERT|UPDATE)/.test(text)).length).toBeLessThanOrEqual(6);
  });

  test("is the same from memory as from staging tables, across pages and chunks", async () => {
    const results = [];
    for (const memoryBytes of [undefined, 1]) {
      const { sql, statements } = recorded();
      fill(sql, 1_234);
      const bucket = new FakeR2Bucket();
      const result = await snapshotWorkspace(bucket, sql, TEST_WORKSPACE, 0, { chunkRows: 100, chunkBytes: 4_000, ...(memoryBytes === undefined ? {} : { memoryBytes }) });
      expect(result).toMatchObject({ snapshotted: true, rows: 1_234 });
      expect(copies(statements).length > 0).toBe(memoryBytes === 1);
      const rows = contents(bucket, 1_234);
      expect(rows.folders!.map((row) => (row as { id: string }).id)).toEqual(Array.from({ length: 1_234 }, (_, i) => `f${String(i).padStart(5, "0")}`));
      expect(sql.exec(`SELECT name FROM sqlite_master WHERE name LIKE '%tapedb_snapshot%'`).toArray()).toEqual([]);
      results.push({ chunks: result.chunks, rows });
    }
    expect(results[0]!.chunks).toBe(results[1]!.chunks);
    expect(Object.keys(results[0]!.rows)).toEqual(Object.keys(results[1]!.rows));
  });

  for (const memoryBytes of [undefined, 1]) {
    test(`holds one moment while writes land during its upload (${memoryBytes === 1 ? "staging tables" : "memory"})`, async () => {
      const { sql } = recorded();
      fill(sql, 20);
      const bucket = new FakeR2Bucket();
      let interrupted = false;
      bucket.beforePut = () => {
        if (!interrupted) {
          interrupted = true;
          sql.exec(`DELETE FROM "folders" WHERE id = 'f00019'`);
          sql.exec(`UPDATE "folders" SET name = 'later'`);
          insertFolder(sql, "zz", "later");
          setHighWater(sql, 21);
        }
        return undefined as never;
      };
      expect(await snapshotWorkspace(bucket, sql, TEST_WORKSPACE, 0, { chunkRows: 3, ...(memoryBytes === undefined ? {} : { memoryBytes }) })).toMatchObject({ snapshotted: true, baseSeq: 20 });
      expect(interrupted).toBe(true);
      const { folders } = contents(bucket, 20) as { folders: Array<{ id: string; name: string }> };
      expect(folders).toHaveLength(20);
      expect(folders.map((row) => row.id)).toContain("f00019");
      expect(folders.some((row) => row.name === "later")).toBe(false);
    });
  }

  test("clears staging tables an interrupted one left, and keeps the base threshold", async () => {
    const { sql } = recorded();
    fill(sql, 5);
    sql.exec(`CREATE TABLE "_tapedb_snapshot_folders" AS SELECT * FROM "folders"`);
    await snapshotWorkspace(new FakeR2Bucket(), sql, TEST_WORKSPACE, 0);
    expect(sql.exec(`SELECT name FROM sqlite_master WHERE name LIKE '%tapedb_snapshot%'`).toArray()).toEqual([]);
    setHighWater(sql, 5 + SNAPSHOT_SEQ_THRESHOLD - 1);
    expect(shouldSnapshot(sql, 1)).toBe(false);
    setHighWater(sql, 5 + SNAPSHOT_SEQ_THRESHOLD);
    expect(shouldSnapshot(sql, 1)).toBe(true);
  });

  test("that had to copy the workspace is not due again until the copy is paid for", async () => {
    const { sql } = recorded();
    const rows = 4_000;
    fill(sql, rows);
    await snapshotWorkspace(new FakeR2Bucket(), sql, TEST_WORKSPACE, 0, { memoryBytes: 1 });
    const due = (lag: number) => { setHighWater(sql, rows + lag); return shouldSnapshot(sql, 1); };
    expect(due(SNAPSHOT_SEQ_THRESHOLD)).toBe(false);
    expect(due(rows / 2 - 1)).toBe(false);
    expect(due(rows / 2)).toBe(true);
    // Bounded, so recovery never has an unbounded log to replay.
    sql.exec(`UPDATE "_engine_meta" SET value = '100000000' WHERE "key" = 'snapshot_staged_rows'`);
    expect(due(MAX_SNAPSHOT_SEQ_THRESHOLD - 1)).toBe(false);
    expect(due(MAX_SNAPSHOT_SEQ_THRESHOLD)).toBe(true);
    // Fits again: back to the base threshold.
    await snapshotWorkspace(new FakeR2Bucket(), sql, TEST_WORKSPACE, 0);
    setHighWater(sql, rows + MAX_SNAPSHOT_SEQ_THRESHOLD + SNAPSHOT_SEQ_THRESHOLD);
    expect(shouldSnapshot(sql, 1)).toBe(true);
  });
});

describe("pruning by age", () => {
  test("a burst that comes of age is pruned in one batch, not a snapshot per alarm", async () => {
    const { sql } = recorded();
    const bucket = new FakeR2Bucket();
    const start = 10 * DAY_MS;
    // Ten minutes of writes, a second apart.
    const writes = 600;
    for (let i = 1; i <= writes; i += 1) {
      const at = start + i * 1_000;
      insertFolder(sql, `f${i}`, "x");
      insertTxLog(sql, { seq: i, ops: [], at });
      sql.exec(`INSERT INTO "_tx_receipts" (id, seq, ops_hash, at) VALUES (?, ?, 'hash', ?)`, `c${i}`, i, at);
    }
    setHighWater(sql, writes);
    let snapshots = 0;
    for (let now = start + writes * 1_000; now <= start + R; now += 30_000) {
      // The room's alarm, as scheduled: only when something is due.
      const pruneAt = historyPruneAt(sql);
      if (!(shouldSnapshot(sql, now) || (pruneAt !== null && pruneAt <= now))) continue;
      bucket.clock = now;
      if ((await durabilityTick(bucket, sql, TEST_WORKSPACE, now)).snapshot?.snapshotted) snapshots += 1;
    }
    expect(snapshots).toBeLessThanOrEqual(3);
    expect(sql.exec(`SELECT COUNT(*) AS n FROM "_tx_receipts" WHERE ops_hash IS NOT NULL`).toArray()).toEqual([{ n: 0 }]);
    // Gone from R2 as well, within the retention.
    const copiesInR2 = [...bucket.objects.entries()].map(([key, stored]) => (key.endsWith(".gz") ? gunzipSync(Buffer.from(stored.body)).toString() : new TextDecoder().decode(stored.body))).join("\n");
    expect(copiesInR2.includes('"ops_hash":"hash"')).toBe(false);
  });

  test("runs in a workspace that takes several snapshots a day", async () => {
    const { sql } = recorded();
    const bucket = new FakeR2Bucket();
    insertFolder(sql, "a", "a");
    sql.exec(`INSERT INTO "_tx_receipts" (id, seq, ops_hash, at) VALUES ('old', 1, 'hash', 0)`);
    let seq = 0;
    let pruned = 0;
    for (let now = 0; now <= R / 2 + 2 * DAY_MS; now += DAY_MS / 8) {
      bucket.clock = now;
      seq += SNAPSHOT_SEQ_THRESHOLD;
      setHighWater(sql, seq);
      setFlushSeq(sql, seq);
      pruned += (await durabilityTick(bucket, sql, TEST_WORKSPACE, now)).history?.receipts ?? 0;
    }
    expect(pruned).toBe(1);
  });

  test("scrubs no hash before the oldest is half the retention old, then its batch together", async () => {
    const { sql } = recorded();
    insertFolder(sql, "a", "a");
    setHighWater(sql, 3);
    setFlushSeq(sql, 3);
    await snapshotWorkspace(new FakeR2Bucket(), sql, TEST_WORKSPACE, 0);
    const hour = DAY_MS / 24;
    sql.exec(`INSERT INTO "_tx_receipts" (id, seq, ops_hash, at) VALUES ('a', 1, 'h', 0), ('b', 2, 'h', ?), ('c', 3, 'h', ?)`, 23 * hour, 25 * hour);
    expect(await pruneHistory(new FakeR2Bucket(), sql, TEST_WORKSPACE, R / 2 - 1)).toMatchObject({ receipts: 0, nextAt: R / 2 });
    expect(await pruneHistory(new FakeR2Bucket(), sql, TEST_WORKSPACE, R / 2)).toMatchObject({ receipts: 2, nextAt: 25 * hour + R / 2 });
    // The ids stay: a retry is recognised for good.
    expect(sql.exec(`SELECT id FROM "_tx_receipts" ORDER BY seq`).toArray()).toEqual([{ id: "a" }, { id: "b" }, { id: "c" }]);
  });
});
