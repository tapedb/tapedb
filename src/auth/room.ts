import { isWorkspaceId } from "../engine/r2-keys";
import { DurableObject } from "cloudflare:workers";
import { durableObjectSqlExecutor } from "../engine/tx-sql";
import { AuthMembers } from "./members";
import type { WorkspaceRole } from "../claims";
import { AuthSqlStore } from "./sql-store";
import type { AuthCommand, AuthTables } from "./types";

/** One dedicated SQLite object for the app's users, sessions and credentials.
 * Bind AUTH to this class and always address it with idFromName("auth").
 * Only trusted Worker code can call these RPC methods; there is no HTTP API.
 */
export class AuthRoom extends DurableObject<unknown> {
  private readonly database: AuthSqlStore;
  private readonly members: AuthMembers;

  constructor(ctx: DurableObjectState, env: unknown) {
    super(ctx, env);
    const sql = durableObjectSqlExecutor(ctx.storage);
    this.database = new AuthSqlStore(sql);
    this.members = new AuthMembers(sql);
  }

  /** Trusted migration only: preserve an existing workspace id during auth adoption. */
  async adoptWorkspace(workspace: string, user: string): Promise<void> {
    if (!isWorkspaceId(workspace)) throw Error("invalid_workspace_id");
    if (!(await this.database.profile(user))) throw Error("user_not_found");
    this.members.adopt(workspace, user);
  }
  async prepareUserErasure(user: string) {
    return this.members.prepareErasure(user);
  }
  async finishUserErasure(user: string) {
    this.members.finishErasure(user);
  }
  async createWorkspace(user: string) {
    if (this.members.isErasing(user)) throw Error("user_erasing");
    if (!(await this.database.profile(user))) throw Error("user_not_found");
    return this.members.create(user);
  }
  async getRole(workspace: string, user: string) {
    return this.members.isErasing(user)
      ? null
      : this.members.role(workspace, user);
  }
  async workspaces(user: string) {
    return this.members.workspaces(user);
  }
  /**
   * A workspace's members for its admins and owners, with each one's profile
   * and email address (to tell people apart). A member being erased has
   * neither.
   */
  async listMembers(actor: string, workspace: string): Promise<WorkspaceMember[]> {
    const members = this.members.list(actor, workspace);
    return Promise.all(
      members.map(async (row) => {
        const id = String(row.id);
        const role = Number(row.role);
        if (this.members.isErasing(id)) return { id, role, email: null };
        const profile = await this.database.profile(id);
        const account = await this.database.accountEmail(id);
        return { ...profile, id, role, email: account?.email ?? null };
      }),
    );
  }
  async setMember(
    actor: string,
    workspace: string,
    user: string,
    role: WorkspaceRole | null,
  ) {
    if (role !== null && !(await this.database.profile(user)))
      throw Error("user_not_found");
    this.members.set(actor, workspace, user, role);
  }
  async workspaceProfiles(workspace: string, user: string) {
    if (this.members.role(workspace, user) === null)
      throw Error("membership_forbidden");
    return (
      await Promise.all(
        this.members
          .ids(workspace)
          .map((member) =>
            this.members.isErasing(String(member.id))
              ? Promise.resolve(null)
              : this.database.profile(String(member.id)),
          ),
      )
    ).filter(
      (profile): profile is NonNullable<typeof profile> => profile !== null,
    );
  }
  async profile(user: string) {
    return this.database.profile(user);
  }

  /** Creates an invite and returns its token, which is not stored and not shown again. */
  async createInvite(actor: string, workspace: string, input: { role: WorkspaceRole; email: string | null; ttlMs: number }) {
    const token = inviteToken();
    const invite = this.members.invite(actor, workspace, { ...input, tokenHash: await hashToken(token), now: Date.now() });
    return { invite, token, inviter: await this.database.profile(actor) };
  }
  async listInvites(actor: string, workspace: string) {
    return this.members.invites(actor, workspace, Date.now());
  }
  async revokeInvite(actor: string, workspace: string, id: string) {
    this.members.revokeInvite(actor, workspace, id);
  }
  async acceptInvite(user: string, token: string) {
    if (!(await this.database.profile(user))) throw Error("user_not_found");
    return this.members.acceptInvite(user, { tokenHash: await hashToken(token), now: Date.now(), account: await this.database.accountEmail(user) });
  }

  async configure(tables: AuthTables): Promise<void> {
    await this.database.configure(tables);
  }

  async execute(command: AuthCommand): Promise<unknown> {
    return this.database.execute(command);
  }
}

/** 32 random bytes, base64url: the part of an invite link that lets someone in. */
function inviteToken(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  return btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

/** A row of `GET /_tapedb/auth/members`. */
export interface WorkspaceMember {
  id: string;
  role: number;
  name?: string;
  image?: string | null;
  email: string | null;
}

export async function hashToken(token: string): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(token)));
  return [...digest].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}
