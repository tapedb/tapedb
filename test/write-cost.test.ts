/**
 * What a write stores besides the app's own rows.
 *
 * A Durable Object bills every row and index entry a statement writes, so a
 * second statement or an unread index is a cost on every transaction of every
 * deployment. These tests hold the shape; `bun scripts/cost.ts` counts it in
 * workerd.
 */

import type { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";

import { WORKSPACE_ROLE_LEVELS } from "../src/claims";
import { deploymentConfig } from "../src/engine/config";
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
