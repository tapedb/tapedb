import { Database } from "bun:sqlite";
import { afterEach, expect, test } from "bun:test";
import { AuthMembers, INVITE_LIMITS } from "../src/auth/members";
import type { SqlExecutor } from "../src/engine/tx-sql";

const databases: Database[] = [];
afterEach(() => {
  for (const db of databases.splice(0)) db.close();
});
function fixture() {
  const db = new Database(":memory:");
  databases.push(db);
  db.exec("PRAGMA foreign_keys=ON");
  const sql: SqlExecutor = {
    exec: (q, ...p) => db.query(q).run(...p).changes,
    all: (q, ...p) => db.query(q).all(...p) as never,
    one: (q, ...p) => db.query(q).get(...p) as never,
    transactionSync: (fn) => db.transaction(fn)(),
  };
  return { members: new AuthMembers(sql), db };
}

const NOW = 1_800_000_000_000;
const DAY = 86_400_000;
const verified = (email: string) => ({ email, verified: true });
let n = 0;
const invite = (members: AuthMembers, actor: string, workspace: string, role = 3, email: string | null = null, now = NOW) =>
  members.invite(actor, workspace, { role: role as never, email, tokenHash: `hash-${++n}`, now, ttlMs: 7 * DAY });

test("only owners invite, with a role from user to owner", () => {
  const { members } = fixture();
  const { id: ws } = members.create("owner");
  members.set("owner", ws, "admin", 5);
  expect(() => invite(members, "admin", ws)).toThrow("membership_forbidden");
  expect(() => invite(members, "stranger", ws)).toThrow("membership_forbidden");
  expect(() => invite(members, "owner", ws, 0)).toThrow("invalid_role");
  expect(() => invite(members, "owner", ws, 7)).toThrow("invalid_role");
  expect(invite(members, "owner", ws, 6).role).toBe(6);
});

test("accepting joins with the invite's role, once", () => {
  const { members } = fixture();
  const { id: ws } = members.create("owner");
  members.invite("owner", ws, { role: 3, email: null, tokenHash: "t", now: NOW, ttlMs: DAY });
  expect(members.acceptInvite("ana", { tokenHash: "t", now: NOW + 1, account: null })).toEqual({ workspace: ws, role: 3 });
  expect(members.role(ws, "ana")).toBe(3);
  expect(() => members.acceptInvite("bo", { tokenHash: "t", now: NOW + 2, account: null })).toThrow("invite_invalid");
  expect(members.role(ws, "bo")).toBeNull();
});

test("an expired, revoked or unknown invite is refused the same way", () => {
  const { members } = fixture();
  const { id: ws } = members.create("owner");
  members.invite("owner", ws, { role: 2, email: null, tokenHash: "old", now: NOW, ttlMs: DAY });
  const gone = members.invite("owner", ws, { role: 2, email: null, tokenHash: "gone", now: NOW, ttlMs: DAY });
  members.revokeInvite("owner", ws, gone.id);
  for (const tokenHash of ["old", "gone", "never"])
    expect(() => members.acceptInvite("ana", { tokenHash, now: tokenHash === "old" ? NOW + DAY : NOW + 1, account: null })).toThrow("invite_invalid");
  expect(members.role(ws, "ana")).toBeNull();
});

test("an invite bound to an email needs that address, verified", () => {
  const { members } = fixture();
  const { id: ws } = members.create("owner");
  members.invite("owner", ws, { role: 3, email: "ana@example.test", tokenHash: "t", now: NOW, ttlMs: DAY });
  expect(() => members.acceptInvite("bo", { tokenHash: "t", now: NOW, account: verified("bo@example.test") })).toThrow("invite_email_mismatch");
  expect(() => members.acceptInvite("ana", { tokenHash: "t", now: NOW, account: { email: "ana@example.test", verified: false } })).toThrow("invite_email_mismatch");
  expect(() => members.acceptInvite("ana", { tokenHash: "t", now: NOW, account: null })).toThrow("invite_email_mismatch");
  // A refused attempt does not use the invite up.
  expect(members.acceptInvite("ana", { tokenHash: "t", now: NOW, account: verified("ana@example.test") })).toEqual({ workspace: ws, role: 3 });
});

test("accepting never lowers a role someone already has", () => {
  const { members } = fixture();
  const { id: ws } = members.create("owner");
  members.set("owner", ws, "ana", 5);
  members.invite("owner", ws, { role: 2, email: null, tokenHash: "low", now: NOW, ttlMs: DAY });
  expect(members.acceptInvite("ana", { tokenHash: "low", now: NOW, account: null })).toEqual({ workspace: ws, role: 5 });
  expect(members.role(ws, "ana")).toBe(5);
  members.invite("owner", ws, { role: 6, email: null, tokenHash: "high", now: NOW, ttlMs: DAY });
  expect(members.acceptInvite("ana", { tokenHash: "high", now: NOW, account: null }).role).toBe(6);
});

test("admins and owners list pending invites, without tokens; others cannot", () => {
  const { members } = fixture();
  const { id: ws } = members.create("owner");
  members.set("owner", ws, "admin", 5);
  members.set("owner", ws, "editor", 3);
  invite(members, "owner", ws, 3, "ana@example.test");
  members.invite("owner", ws, { role: 2, email: null, tokenHash: "used", now: NOW, ttlMs: DAY });
  members.acceptInvite("bo", { tokenHash: "used", now: NOW, account: null });
  const listed = members.invites("admin", ws, NOW);
  expect(listed).toHaveLength(1);
  expect(listed[0]).toMatchObject({ role: 3, email: "ana@example.test", createdBy: "owner" });
  expect(Object.keys(listed[0]!)).not.toContain("tokenHash");
  expect(() => members.invites("editor", ws, NOW)).toThrow("membership_forbidden");
  expect(() => members.revokeInvite("admin", ws, String(listed[0]!.id))).toThrow("membership_forbidden");
});

test("an invite from one workspace cannot be revoked through another", () => {
  const { members } = fixture();
  const { id: a } = members.create("owner");
  const { id: b } = members.create("owner");
  const pending = invite(members, "owner", a);
  members.revokeInvite("owner", b, pending.id);
  expect(members.invites("owner", a, NOW)).toHaveLength(1);
});

test("a workspace has at most 100 pending invites and 50 new ones an hour", () => {
  const { members } = fixture();
  const { id: ws } = members.create("owner");
  for (let i = 0; i < INVITE_LIMITS.perHour; i++) invite(members, "owner", ws);
  expect(() => invite(members, "owner", ws)).toThrow("invite_limit");
  for (let i = 0; i < INVITE_LIMITS.pending - INVITE_LIMITS.perHour; i++) invite(members, "owner", ws, 3, null, NOW + 3_600_001);
  expect(() => invite(members, "owner", ws, 3, null, NOW + 7_200_002)).toThrow("invite_limit");
});

test("erasing the workspace removes its invites", () => {
  const { members, db } = fixture();
  const { id: ws } = members.create("owner");
  invite(members, "owner", ws);
  db.exec(`DELETE FROM __tapedb_workspaces WHERE id='${ws}'`);
  expect(db.query("SELECT COUNT(*) AS n FROM __tapedb_invites").get()).toEqual({ n: 0 });
});
