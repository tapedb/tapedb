import type { SqlExecutor } from "../engine/tx-sql";
import {
  WORKSPACE_ROLE_LEVELS,
  isRoleLevel,
  type WorkspaceRole,
} from "../claims";

/** Trusted server-side membership operations; every change is checked atomically. */
export class AuthMembers {
  constructor(private sql: SqlExecutor) {
    sql.exec(
      "CREATE TABLE IF NOT EXISTS __tapedb_workspaces (id TEXT PRIMARY KEY NOT NULL, createdAt INTEGER NOT NULL)",
    );
    sql.exec("CREATE TABLE IF NOT EXISTS __tapedb_erasing_users (user TEXT PRIMARY KEY NOT NULL)");
    sql.exec(
      "CREATE TABLE IF NOT EXISTS __tapedb_erasure_jobs (user TEXT NOT NULL, workspace TEXT NOT NULL, PRIMARY KEY(user,workspace))",
    );
    sql.exec(
      "CREATE TABLE IF NOT EXISTS __tapedb_members (workspace TEXT NOT NULL REFERENCES __tapedb_workspaces(id) ON DELETE CASCADE, user TEXT NOT NULL, role INTEGER NOT NULL CHECK(role BETWEEN 0 AND 6), PRIMARY KEY(workspace,user))",
    );    // Invites: only the token's SHA-256 is stored; the token itself is shown once.
    sql.exec(
      "CREATE TABLE IF NOT EXISTS __tapedb_invites (id TEXT PRIMARY KEY NOT NULL, workspace TEXT NOT NULL REFERENCES __tapedb_workspaces(id) ON DELETE CASCADE, tokenHash TEXT NOT NULL UNIQUE, role INTEGER NOT NULL CHECK(role BETWEEN 1 AND 6), email TEXT, createdBy TEXT NOT NULL, createdAt INTEGER NOT NULL, expiresAt INTEGER NOT NULL, acceptedBy TEXT, acceptedAt INTEGER)",
    );
    sql.exec("CREATE INDEX IF NOT EXISTS __tapedb_invites_workspace ON __tapedb_invites(workspace, createdAt)");
  }
  create(user: string): { id: string; role: WorkspaceRole } {
    if (!user) throw Error("not_signed_in");
    if (this.isErasing(user)) throw Error("user_erasing");
    return this.sql.transactionSync(() => {
      const id = crypto.randomUUID();
      this.sql.exec(
        "INSERT INTO __tapedb_workspaces(id,createdAt) VALUES(?,?)",
        id,
        Date.now(),
      );
      this.sql.exec(
        "INSERT INTO __tapedb_members(workspace,user,role) VALUES(?,?,?)",
        id,
        user,
        WORKSPACE_ROLE_LEVELS.OWNER,
      );
      return { id, role: WORKSPACE_ROLE_LEVELS.OWNER };
    });
  }
  /** Trusted migration only. There is intentionally no public adoption route. */
  adopt(workspace: string, user: string): void {
    this.sql.transactionSync(() => {
      if (
        this.sql.one("SELECT id FROM __tapedb_workspaces WHERE id=?", workspace)
      )
        throw Error("workspace_already_registered");
      if (!user || this.isErasing(user)) throw Error("user_erasing");
      this.sql.exec(
        "INSERT INTO __tapedb_workspaces(id,createdAt) VALUES(?,?)",
        workspace,
        Date.now(),
      );
      this.sql.exec(
        "INSERT INTO __tapedb_members(workspace,user,role) VALUES(?,?,6)",
        workspace,
        user,
      );
    });
  }
  isErasing(user: string) {
    return Boolean(
      this.sql.one(
        "SELECT user FROM __tapedb_erasing_users WHERE user=?",
        user,
      ),
    );
  }
  prepareErasure(user: string): string[] {
    return this.sql.transactionSync(() => {
      const workspaces = this.workspaces(user);
      for (const workspace of workspaces) {
        if (
          workspace.role === WORKSPACE_ROLE_LEVELS.OWNER &&
          Number(
            this.sql.one(
              "SELECT COUNT(*) AS n FROM __tapedb_members m WHERE workspace=? AND role=6 AND NOT EXISTS(SELECT 1 FROM __tapedb_erasing_users e WHERE e.user=m.user)",
              workspace.id,
            )?.n,
          ) < (this.isErasing(user) ? 1 : 2)
        )
          throw Error(
            "Transfer workspace ownership before erasing your account.",
          );
      }
      this.sql.exec("INSERT OR IGNORE INTO __tapedb_erasing_users(user) VALUES(?)",user);
      for (const workspace of workspaces)
        this.sql.exec(
          "INSERT OR IGNORE INTO __tapedb_erasure_jobs(user,workspace) VALUES(?,?)",
          user,
          workspace.id,
        );
      return this.sql
        .all(
          "SELECT workspace FROM __tapedb_erasure_jobs WHERE user=? ORDER BY workspace",
          user,
        )
        .map((row) => String(row.workspace));
    });
  }
  finishErasure(user: string) {
    this.sql.exec("DELETE FROM __tapedb_members WHERE user=?", user);
  }
  role(workspace: string, user: string): WorkspaceRole | null {
    const row = this.sql.one(
      "SELECT role FROM __tapedb_members WHERE workspace=? AND user=?",
      workspace,
      user,
    );
    return row ? (row.role as WorkspaceRole) : null;
  }
  workspaces(user: string) {
    return this.sql.all(
      "SELECT workspace AS id,role FROM __tapedb_members WHERE user=? ORDER BY workspace",
      user,
    );
  }
  ids(workspace: string) {
    return this.sql.all(
      "SELECT user AS id FROM __tapedb_members WHERE workspace=? ORDER BY user",
      workspace,
    );
  }
  list(actor: string, workspace: string) {
    if ((this.role(workspace, actor) ?? -1) < WORKSPACE_ROLE_LEVELS.ADMIN)
      throw Error("membership_forbidden");
    return this.sql.all(
      "SELECT user AS id,role FROM __tapedb_members WHERE workspace=? ORDER BY user",
      workspace,
    );
  }
  set(
    actor: string,
    workspace: string,
    user: string,
    role: WorkspaceRole | null,
  ): void {
    this.sql.transactionSync(() => {
      if (
        this.isErasing(actor) ||
        this.role(workspace, actor) !== WORKSPACE_ROLE_LEVELS.OWNER
      )
        throw Error("membership_forbidden");
      if (
        role !== null &&
        (!isRoleLevel(role) || role > WORKSPACE_ROLE_LEVELS.OWNER)
      )
        throw Error("invalid_role");
      if (this.isErasing(user)) throw Error("user_erasing");
      const prior = this.role(workspace, user);
      if (
        prior === WORKSPACE_ROLE_LEVELS.OWNER &&
        role !== WORKSPACE_ROLE_LEVELS.OWNER
      ) {
        const owners = this.sql.one(
          "SELECT COUNT(*) AS n FROM __tapedb_members m WHERE workspace=? AND role=? AND NOT EXISTS(SELECT 1 FROM __tapedb_erasing_users e WHERE e.user=m.user)",
          workspace,
          WORKSPACE_ROLE_LEVELS.OWNER,
        );
        if (Number(owners?.n) <= 1) throw Error("last_owner");
      }
      if (role === null)
        this.sql.exec(
          "DELETE FROM __tapedb_members WHERE workspace=? AND user=?",
          workspace,
          user,
        );
      else
        this.sql.exec(
          "INSERT INTO __tapedb_members(workspace,user,role) VALUES(?,?,?) ON CONFLICT(workspace,user) DO UPDATE SET role=excluded.role",
          workspace,
          user,
          role,
        );
    });
  }

  /** Creates an invite. Owners only; the role is at most owner, and the caps hold. */
  invite(actor: string, workspace: string, input: { role: WorkspaceRole; email: string | null; tokenHash: string; now: number; ttlMs: number }) {
    return this.sql.transactionSync(() => {
      if (this.isErasing(actor) || this.role(workspace, actor) !== WORKSPACE_ROLE_LEVELS.OWNER) throw Error("membership_forbidden");
      if (!isRoleLevel(input.role) || input.role < WORKSPACE_ROLE_LEVELS.USER || input.role > WORKSPACE_ROLE_LEVELS.OWNER) throw Error("invalid_role");
      const pending = Number(this.sql.one("SELECT COUNT(*) AS n FROM __tapedb_invites WHERE workspace=? AND acceptedAt IS NULL AND expiresAt>?", workspace, input.now)?.n);
      if (pending >= INVITE_LIMITS.pending) throw Error("invite_limit");
      const lastHour = Number(this.sql.one("SELECT COUNT(*) AS n FROM __tapedb_invites WHERE workspace=? AND createdAt>?", workspace, input.now - 3_600_000)?.n);
      if (lastHour >= INVITE_LIMITS.perHour) throw Error("invite_limit");
      const invite = { id: crypto.randomUUID(), role: input.role, email: input.email, createdBy: actor, createdAt: input.now, expiresAt: input.now + input.ttlMs };
      this.sql.exec(
        "INSERT INTO __tapedb_invites(id,workspace,tokenHash,role,email,createdBy,createdAt,expiresAt) VALUES(?,?,?,?,?,?,?,?)",
        invite.id, workspace, input.tokenHash, invite.role, invite.email, actor, invite.createdAt, invite.expiresAt,
      );
      return invite;
    });
  }
  /** Pending invites, newest first. Admins and owners; never the token or its hash. */
  invites(actor: string, workspace: string, now: number): PendingInvite[] {
    if ((this.role(workspace, actor) ?? -1) < WORKSPACE_ROLE_LEVELS.ADMIN) throw Error("membership_forbidden");
    return this.sql
      .all(
        "SELECT id,role,email,createdBy,createdAt,expiresAt FROM __tapedb_invites WHERE workspace=? AND acceptedAt IS NULL AND expiresAt>? ORDER BY createdAt DESC",
        workspace,
        now,
      )
      .map((row) => ({
        id: String(row.id),
        role: Number(row.role),
        email: row.email === null ? null : String(row.email),
        createdBy: String(row.createdBy),
        createdAt: Number(row.createdAt),
        expiresAt: Number(row.expiresAt),
      }));
  }
  /** Withdraws a pending invite. Owners only. */
  revokeInvite(actor: string, workspace: string, id: string) {
    this.sql.transactionSync(() => {
      if (this.isErasing(actor) || this.role(workspace, actor) !== WORKSPACE_ROLE_LEVELS.OWNER) throw Error("membership_forbidden");
      this.sql.exec("DELETE FROM __tapedb_invites WHERE id=? AND workspace=? AND acceptedAt IS NULL", id, workspace);
    });
  }
  /**
   * Accepts an invite once: the user joins with the invite's role, or keeps a
   * higher one they already have. An invite bound to an email needs that
   * address, verified. Unknown, used, expired and revoked invites all answer
   * invite_invalid, so a refusal says nothing about which.
   */
  acceptInvite(user: string, input: { tokenHash: string; now: number; account: { email: string; verified: boolean } | null }) {
    return this.sql.transactionSync(() => {
      if (!user || this.isErasing(user)) throw Error("user_erasing");
      const invite = this.sql.one("SELECT id,workspace,role,email,expiresAt,acceptedAt FROM __tapedb_invites WHERE tokenHash=?", input.tokenHash);
      if (!invite || invite.acceptedAt !== null || Number(invite.expiresAt) <= input.now) throw Error("invite_invalid");
      if (invite.email !== null && (!input.account?.verified || input.account.email !== invite.email)) throw Error("invite_email_mismatch");
      const workspace = String(invite.workspace);
      const prior = this.role(workspace, user);
      const role = Math.max(prior ?? 0, Number(invite.role)) as WorkspaceRole;
      if (prior === null || role !== prior)
        this.sql.exec(
          "INSERT INTO __tapedb_members(workspace,user,role) VALUES(?,?,?) ON CONFLICT(workspace,user) DO UPDATE SET role=excluded.role",
          workspace,
          user,
          role,
        );
      this.sql.exec("UPDATE __tapedb_invites SET acceptedBy=?, acceptedAt=? WHERE id=?", user, input.now, invite.id);
      return { workspace, role };
    });
  }
}

/** Per workspace: pending invites at once, and invites created in an hour. */
/** A pending invite as listed to a workspace's admins and owners: never its token or the token's hash. */
export interface PendingInvite {
  id: string;
  role: number;
  /** The only address that can accept it, or null for a link anyone can use once. */
  email: string | null;
  createdBy: string;
  createdAt: number;
  expiresAt: number;
}

export const INVITE_LIMITS = { pending: 100, perHour: 50 } as const;
