import type { Env } from "../types";
import type { ClaimIdentity } from "../mint";
import { apiError, json } from "../http";
import { isWorkspaceId } from "../engine/r2-keys";
import { isRoleLevel, WORKSPACE_ROLE_LEVELS } from "../claims";
import { mailer } from "../email";
import type { TapeDBAuthEnv } from "./types";
/** Structural Better Auth surface; the Worker entry never imports Better Auth. */
export interface TapeDBAuthServer {
  handler(request: Request): Promise<Response>;
  api: {
    getSession(input: {
      headers: Headers;
    }): Promise<{ user: { id: string } } | null>;
  };
}
export function authRoom(env: Env) {
  if (!env.AUTH) throw Error("AUTH binding is required with built-in auth");
  const namespace = env.TAPEDB_JURISDICTION
    ? env.AUTH.jurisdiction(
        env.TAPEDB_JURISDICTION as DurableObjectJurisdiction,
      )
    : env.AUTH;
  return namespace.get(namespace.idFromName("auth"));
}
export function authIdentity(
  auth: TapeDBAuthServer,
  request: Request,
  env: Env,
  projectUsers = false,
): ClaimIdentity {
  let session: ReturnType<TapeDBAuthServer["api"]["getSession"]> | undefined;
  return {
    async getSubject() {
      const found = await (session ??= auth.api.getSession({
        headers: request.headers,
      }));
      return found ? { sub: found.user.id } : null;
    },
    async getRole(workspace, user) {
      const room = authRoom(env);
      const role = await room.getRole(workspace, user);
      if (role !== null && projectUsers) {
        const namespace = env.TAPEDB_JURISDICTION
          ? env.WORKSPACE.jurisdiction(
              env.TAPEDB_JURISDICTION as DurableObjectJurisdiction,
            )
          : env.WORKSPACE;
        await namespace
          .get(namespace.idFromName(workspace))
          .syncAuthUsers(await room.workspaceProfiles(workspace, user));
      }
      return role;
    },
  };
}
export async function authManagement(
  request: Request,
  env: Env,
  auth: TapeDBAuthServer,
): Promise<Response> {
  const session = await auth.api.getSession({ headers: request.headers });
  if (!session) return apiError(401, "not_signed_in", "Sign in first.");
  const url = new URL(request.url),
    room = authRoom(env),
    actor = session.user.id;
  if (request.method !== "GET") {
    const origin = request.headers.get("origin");
    if (origin && origin !== url.origin)
      return apiError(403, "invalid_origin", "Use the app's own origin.");
    if (
      !request.headers
        .get("content-type")
        ?.toLowerCase()
        .startsWith("application/json")
    )
      return apiError(415, "json_required", "Use application/json.");
  }
  try {
    if (url.pathname === "/_tapedb/workspaces") {
      if (request.method === "GET")
        return json({ workspaces: await room.workspaces(actor) });
      if (request.method === "POST")
        return json(await room.createWorkspace(actor), 201);
    }
    if (url.pathname === "/_tapedb/auth/invites/accept") {
      if (request.method !== "POST") return apiError(405, "method_not_allowed", "Use POST.");
      const body = (await request.json()) as { token?: unknown };
      if (!body || typeof body.token !== "string" || !INVITE_TOKEN.test(body.token))
        return apiError(400, "invalid_invite", "Provide the invite's token.");
      return json(await room.acceptInvite(actor, body.token));
    }
    if (url.pathname === "/_tapedb/auth/invites" || url.pathname === "/_tapedb/auth/invites/revoke") {
      const workspace = url.searchParams.get("workspaceId");
      if (!workspace || !isWorkspaceId(workspace))
        return apiError(400, "invalid_workspace_id", "workspaceId must be a UUID.");
      if (url.pathname.endsWith("/revoke")) {
        if (request.method !== "POST") return apiError(405, "method_not_allowed", "Use POST.");
        const body = (await request.json()) as { id?: unknown };
        if (!body || typeof body.id !== "string" || !isWorkspaceId(body.id))
          return apiError(400, "invalid_invite", "Provide the invite's id.");
        await room.revokeInvite(actor, workspace, body.id);
        return json({ ok: true });
      }
      if (request.method === "GET") return json({ invites: await room.listInvites(actor, workspace) });
      if (request.method === "POST") {
        const body = (await request.json()) as { role?: unknown; email?: unknown; expiresInDays?: unknown; returnTo?: unknown };
        const email = body?.email === undefined || body.email === null || body.email === "" ? null : body.email;
        const days = body?.expiresInDays === undefined ? INVITE_DAYS.default : body.expiresInDays;
        const returnTo = body?.returnTo === undefined ? "/" : body.returnTo;
        if (
          !body ||
          !isRoleLevel(body.role) ||
          body.role < WORKSPACE_ROLE_LEVELS.USER ||
          body.role > WORKSPACE_ROLE_LEVELS.OWNER ||
          (email !== null && (typeof email !== "string" || !EMAIL.test(email) || email.length > 254)) ||
          typeof days !== "number" ||
          !Number.isInteger(days) ||
          days < 1 ||
          days > INVITE_DAYS.max ||
          !sameOriginPath(returnTo, url)
        )
          return apiError(
            400,
            "invalid_invite",
            `Provide a role from 1 to 6, optionally an email, expiresInDays from 1 to ${INVITE_DAYS.max}, and returnTo as a path on this site.`,
          );
        const bound = email === null ? null : (email as string).toLowerCase();
        const { invite, token, inviter } = await room.createInvite(actor, workspace, {
          role: body.role as never,
          email: bound,
          ttlMs: days * 86_400_000,
        });
        const link = new URL(returnTo as string, url.origin);
        link.searchParams.set("invite", token);
        const emailed = bound !== null && (await sendInvite(env as TapeDBAuthEnv, { to: bound, link: link.toString(), inviter: inviter?.name ?? "", host: url.host, expiresAt: invite.expiresAt }));
        return json({ invite, url: link.toString(), emailed }, 201);
      }
      return apiError(405, "method_not_allowed", "Use GET or POST.");
    }
    if (url.pathname === "/_tapedb/auth/members") {
      const workspace = url.searchParams.get("workspaceId");
      if (!workspace || !isWorkspaceId(workspace))
        return apiError(
          400,
          "invalid_workspace_id",
          "workspaceId must be a UUID.",
        );
      if (request.method === "GET")
        return json({ members: await room.listMembers(actor, workspace) });
      if (request.method === "POST") {
        const body = (await request.json()) as {
          userId?: unknown;
          role?: unknown;
        };
        if (
          !body ||
          typeof body.userId !== "string" ||
          !body.userId ||
          body.userId.length > 256 ||
          (body.role !== null &&
            (!isRoleLevel(body.role) ||
              body.role > WORKSPACE_ROLE_LEVELS.OWNER))
        )
          return apiError(
            400,
            "invalid_membership",
            "Provide userId and a role from 0 to 6, or null to remove.",
          );
        await room.setMember(actor, workspace, body.userId, body.role as never);
        return json({ ok: true });
      }
    }
    return apiError(405, "method_not_allowed", "Use GET or POST.");
  } catch (error) {
    const code = error instanceof Error ? error.message : "auth_unavailable";
    if (code.includes("membership_forbidden"))
      return apiError(
        403,
        "membership_forbidden",
        "Only workspace owners can change membership; admins can list it.",
      );
    if (code.includes("last_owner"))
      return apiError(
        409,
        "last_owner",
        "Add another owner before removing the last owner.",
      );
    if (code.includes("invite_limit"))
      return apiError(429, "invite_limit", "Too many invites for this workspace: revoke some, or try again in an hour.");
    if (code.includes("invalid_role"))
      return apiError(400, "invalid_role", "Use a role from 1 to 6.");
    if (code.includes("invite_invalid"))
      return apiError(410, "invite_invalid", "This invite has expired, was used, or was withdrawn. Ask for a new one.");
    if (code.includes("invite_email_mismatch"))
      return apiError(403, "invite_email_mismatch", "This invite is for another email address. Sign in with that address, verified, to accept it.");
    if (code.includes("user_erasing"))
      return apiError(409, "user_erasing", "This account is being erased.");
    if (code.includes("user_not_found"))
      return apiError(404, "user_not_found", "This user has not signed up.");
    if (error instanceof SyntaxError)
      return apiError(400, "invalid_body", "Provide a JSON object.");
    throw error;
  }
}

/** An invite token: 32 bytes, base64url. */
const INVITE_TOKEN = /^[A-Za-z0-9_-]{43}$/;
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
/** How long an invite works, in days. */
export const INVITE_DAYS = { default: 7, max: 30 } as const;

/** A path on this site, for the link in an invite: never another origin. */
function sameOriginPath(value: unknown, url: URL): value is string {
  if (typeof value !== "string" || !value.startsWith("/") || value.startsWith("//") || value.includes("\\") || value.length > 512) return false;
  try {
    return new URL(value, url.origin).origin === url.origin;
  } catch {
    return false;
  }
}

/**
 * Emails an invite through the app's sender (EMAIL and EMAIL_FROM, as sign-in
 * links). Answers whether it went out; the invite stands either way, and its
 * link is in the response for the inviter to send.
 */
async function sendInvite(env: TapeDBAuthEnv, invite: { to: string; link: string; inviter: string; host: string; expiresAt: number }): Promise<boolean> {
  const development = env.ENVIRONMENT !== "production" && env.TAPEDB_DEV_CLAIMS === "true";
  if (!development && (!env.EMAIL || !env.EMAIL_FROM)) return false;
  const who = invite.inviter.trim() || "Someone";
  const until = new Date(invite.expiresAt).toUTCString();
  try {
    await mailer({ from: env.EMAIL_FROM ?? "invites@localhost", binding: env.EMAIL, development }).send({
      to: invite.to,
      subject: `You're invited to a workspace on ${invite.host}`,
      text: `${who} invited you to a workspace on ${invite.host}.\n\nAccept the invite:\n${invite.link}\n\nThe link works once, for ${invite.to}, until ${until}. If you weren't expecting it, you can ignore this email.`,
    });
    return true;
  } catch {
    return false;
  }
}
