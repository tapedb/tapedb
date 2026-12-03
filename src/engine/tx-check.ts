/**
 * Checks: the conditions a transaction runs on.
 *
 * A rule that reads before it writes (no single-seat gap in a row, a sales
 * channel's limit, a seat still free when a best-available pick is taken)
 * sends its reads with its writes as `check` ops. They run inside the
 * transaction, against the rows as they are before any of its writes, while
 * this shard takes no other write: a write that lands between the check and
 * the transaction's own writes cannot happen. On several shards each part's
 * checks run on its shard when it prepares, and the shard is held until the
 * outcome, so the same is true there.
 *
 * A check reads through the query executor with the writer's claim, so it
 * sees exactly the rows the writer could read: `read` rules narrow it like
 * any query. Checks are not logged; a replay does not check again.
 */

import type { RoleClaim } from "../claims";
import { compileQuery } from "./query-compile";
import { authorizeQuery, executeCompiledQueryWithPageInfo, viewAccess } from "./query-execute";
import type { SqlExecutor } from "./tx-sql";
import { TxError } from "./tx-types";
import type { ValidatedCheckOp } from "./tx-validate";

/** Throws `check_failed` naming the first check the rows do not meet. */
export function runChecks(sql: SqlExecutor, claim: RoleClaim, txId: string, checks: readonly ValidatedCheckOp[]): void {
  for (const check of checks) {
    const where = check.id === undefined
      ? (check.where ?? {})
      : check.where === undefined ? { id: check.id } : { $and: [check.where, { id: check.id }] };
    // Enough rows to tell a bound is passed, and no more.
    const limit = check.id !== undefined ? 1 : (check.max ?? check.min ?? 0) + 1;
    const compiled = compileQuery({ [check.namespace]: { $: { where, order: { id: "asc" }, limit, select: ["id"] } } }, viewAccess(claim));
    authorizeQuery(claim, compiled);
    const { data } = executeCompiledQueryWithPageInfo(sql, compiled, claim);
    const found = (data[check.namespace] ?? []).length;
    if (check.id !== undefined) {
      if (found === 0) {
        throw new TxError("check_failed", `Check ${check.opIndex}: no "${check.namespace}" row "${check.id}"${check.where === undefined ? "" : " matches its where"}.`, { txId, opIndex: check.opIndex });
      }
      continue;
    }
    if (check.min !== undefined && found < check.min) {
      throw new TxError("check_failed", `Check ${check.opIndex}: ${found} "${check.namespace}" rows match, fewer than ${check.min}.`, { txId, opIndex: check.opIndex });
    }
    if (check.max !== undefined && found > check.max) {
      throw new TxError("check_failed", `Check ${check.opIndex}: more than ${check.max} "${check.namespace}" rows match.`, { txId, opIndex: check.opIndex });
    }
  }
}
