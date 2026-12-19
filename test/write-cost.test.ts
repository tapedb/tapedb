/**
 * What a write stores besides the app's own rows.
 *
 * A Durable Object bills every row and index entry a statement writes, so a
 * second statement or an unread index is a cost on every transaction of every
 * deployment. These tests hold the shape; `bun scripts/cost.ts` counts it in
 * workerd.
 */

import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

import { WORKSPACE_ROLE_LEVELS } from "../src/claims";
import { auditRowKey, AUDIT_OF_ROW, rowHistory } from "../src/engine/audit";
import { deploymentConfig } from "../src/engine/config";
import { ENGINE_MIGRATIONS } from "../src/engine/migrations-bundle";
import { runTransaction } from "../src/engine/tx-pipeline";
import { logParts } from "../src/engine/tx-log";
import type { SqlExecutor, SqlRow } from "../src/engine/tx-sql";
import { useLegacyFixture } from "./fixtures/registry";
import { openTestDb, TEST_WORKSPACE } from "./fixtures/test-support";

useLegacyFixture();

const claim = { sub: "user-1", workspaceId: TEST_WORKSPACE, role: WORKSPACE_ROLE_LEVELS.OWNER, iat: 0, exp: Math.floor(Date.now() / 1000) + 600 } as never;

function createSqlExecutor(db: Database): SqlExecutor {
  return {
    exec: (query, ...params) => db.prepare(query).run(...params).changes,
    all: <T extends SqlRow>(query: string, ...params: never[]) => db.query(query).all(...params) as T[],
    one: <T extends SqlRow>(query: string, ...params: never[]) => (db.query(query).get(...params) ?? undefined) as T | undefined,
    transactionSync: (fn) => db.transaction(fn)(),
  };
}

/** The executor, with every writing statement recorded. */
function recorded() {
  const { db } = openTestDb();
  const sql = createSqlExecutor(db);
  const statements: string[] = [];
  const recording: SqlExecutor = { ...sql, exec: (text, ...params) => { statements.push(text.replace(/\s+/g, " ").trim()); return sql.exec(text, ...params); } };
  return { db, sql: recording, statements };
}

const folder = (id: string, name: string) => ({ op: "insert", namespace: "folders", id, values: { name } });

describe("the log entry", () => {
  test("is inserted whole: no transaction writes its log row twice", () => {
    const { sql, statements, db } = recorded();
    runTransaction(sql, TEST_WORKSPACE, claim, { txId: "t1", clientTxId: "c1", ops: [folder("a", "A")] }, deploymentConfig({}));
    expect(statements.filter((text) => text.includes('"_tx_log"'))).toHaveLength(1);
    expect(JSON.parse((db.query(`SELECT ops FROM "_tx_log"`).get() as { ops: string }).ops)).toMatchObject([{ op: "insert", id: "a" }]);
  });

  test("larger than a part keeps every op, in order", () => {
    const { sql, db } = recorded();
    const ops = Array.from({ length: 40 }, (_, i) => folder(`f${i}`, "x".repeat(50)));
    const { seq } = runTransaction(sql, TEST_WORKSPACE, claim, { txId: "t1", ops }, deploymentConfig({ logPartBytes: 512 }));
    const first = (db.query(`SELECT ops FROM "_tx_log" WHERE seq = ?`).get(seq) as { ops: string }).ops;
    const parts = [...logParts(sql, seq, first)];
    expect(parts.length).toBeGreaterThan(5);
    expect(parts.flat().map((op) => (op as { id: string }).id)).toEqual(ops.map((op) => op.id));
  });

  test("without a log, a large transaction leaves no parts behind", () => {
    const { sql, db } = recorded();
    const ops = Array.from({ length: 40 }, (_, i) => folder(`f${i}`, "x".repeat(50)));
    runTransaction(sql, TEST_WORKSPACE, claim, { txId: "t1", ops }, { ...deploymentConfig({ logPartBytes: 512 }), sqliteOnly: true });
    expect(db.query(`SELECT COUNT(*) AS n FROM "_tx_log_parts"`).get()).toEqual({ n: 0 });
    expect(db.query(`SELECT COUNT(*) AS n FROM "_tx_log"`).get()).toEqual({ n: 0 });
    expect(db.query(`SELECT COUNT(*) AS n FROM "folders"`).get()).toEqual({ n: 40 });
  });
});

describe("tapedb_0014_fewer_writes", () => {
  const at = ENGINE_MIGRATIONS.findIndex((migration) => migration.id === "tapedb_0014_fewer_writes");
  const indexes = (db: { query(sql: string): { all(): unknown[] } }) =>
    (db.query(`SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name IN ('_tx_log', '_tx_receipts', '_tx_audit') AND name NOT LIKE 'sqlite_%'`).all() as Array<{ name: string }>).map((row) => row.name);

  test("no index is left on a table every write appends to, beyond its key", () => {
    const { db } = openTestDb();
    expect(at).toBeGreaterThan(0);
    expect(indexes(db)).toEqual([]);
    // The unique key and AUTOINCREMENT each cost a row more per transaction.
    const log = (db.query(`SELECT sql FROM sqlite_master WHERE name = '_tx_log'`).get() as { sql: string }).sql;
    expect(log).not.toMatch(/UNIQUE|AUTOINCREMENT/);
  });

  test("keeps the log, the receipts and where the sequence stands", () => {
    const db = new Database(":memory:");
    const dir = join(import.meta.dir, "fixtures/migrations");
    for (const file of readdirSync(dir).filter((name) => name.endsWith(".sql")).sort()) db.exec(readFileSync(join(dir, file), "utf8"));
    for (const migration of ENGINE_MIGRATIONS.slice(0, at)) db.exec(migration.sql);
    db.exec(`INSERT INTO "_tx_log" (seq, client_tx_id, ops, ops_hash, user_id, role, at, schema_version) VALUES (41, 'c41', '[]', 'h', 'u', 3, 5, 'v'), (42, NULL, '[1]', 'h', NULL, NULL, 6, 'v')`);
    db.exec(`INSERT INTO "_tx_receipts" (id, seq, ops_hash, at) VALUES ('c41', 41, 'h', 5)`);
    db.exec(`UPDATE "_tx_state" SET high_water_seq = 42`);
    const before = db.query(`SELECT * FROM "_tx_log" ORDER BY seq`).all();
    db.exec(ENGINE_MIGRATIONS[at]!.sql);
    expect(db.query(`SELECT * FROM "_tx_log" ORDER BY seq`).all()).toEqual(before);
    const sql = createSqlExecutor(db);
    // The next write follows on, and a retry of an old one is still recognised.
    expect(runTransaction(sql, TEST_WORKSPACE, claim, { txId: "t", clientTxId: "c43", ops: [folder("a", "A")] }, deploymentConfig({})).seq).toBe(43);
    expect(() => runTransaction(sql, TEST_WORKSPACE, claim, { txId: "t", clientTxId: "c41", ops: [folder("b", "B")] }, deploymentConfig({}))).toThrow(/already used/);
  });
});

describe("a row's audit history", () => {
  test("is found by the primary key, and only that row's", () => {
    const { db } = openTestDb();
    const sql = createSqlExecutor(db);
    const add = (table: string, row: string, seq: number) =>
      db.prepare(`INSERT INTO "_tx_audit" (id, table_name, row_id, seq, at, user_id, role, action) VALUES (?, ?, ?, ?, 1, 'u', 3, 'update')`).run(`${table}\u001f${row}\u001f${seq}`, table, row, seq);
    // Sequences past nine: as text 10 sorts before 9, so order comes from seq.
    for (const seq of [9, 10, 100, 11]) add("folders", "a", seq);
    add("folders", "ab", 12);
    add("folders", "a b", 13);
    add("items", "a", 14);
    expect(rowHistory(sql, "folders", "a").map((entry) => entry.seq)).toEqual([9, 10, 11, 100]);
    const plan = db.query(`EXPLAIN QUERY PLAN SELECT * FROM "_tx_audit" WHERE ${AUDIT_OF_ROW}`).all(...auditRowKey("folders", "a")) as Array<{ detail: string }>;
    expect(plan[0]!.detail).toContain("SEARCH");
  });
});
