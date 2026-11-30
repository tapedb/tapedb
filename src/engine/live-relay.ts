/**
 * Relays for live queries at crowd scale (ADR 0002, phase 4).
 *
 * A shard pushes every change to every socket it holds, so the sockets a
 * shard can serve bound how many people can watch one key. Past
 * `live.relayAt` sockets the shard sends new sockets to a relay instead: the
 * same Durable Object class under the name `<shard>#relay<n>`. A relay holds
 * the viewers' sockets and, for each live query they share, one upstream
 * subscription at the shard. The shard runs and diffs that query once for
 * the relay, and the relay sends the result to each viewer.
 *
 * Viewers share an upstream subscription only when the shard would give
 * them the same answer: the same query and role, and the same subject when a
 * read rule of a queried model depends on it (`viewDependsOnSubject`), which
 * is how the shard groups its own sockets.
 *
 * Anything else a viewer sends (presence, topics, cursors) goes over a
 * socket of its own between the relay and the shard, opened when it is
 * first needed and carrying the viewer's claim and client id, so the shard
 * treats it as that viewer.
 *
 * A relay keeps nothing in storage. Viewers' sockets are accepted for
 * hibernation and their subscriptions kept in the socket attachment; the
 * upstream sockets keep the relay awake while they are open. When the shard
 * closes an upstream socket (a split, an erase, a restart), the relay closes
 * the viewers that depended on it with the same code, and their clients
 * reconnect through the Worker.
 */

import type { RoleClaim } from "../claims";
import { encodeTrustedRoleClaim, TRUSTED_CLAIM_HEADER } from "../verify";
import { parseShardsHeader, SHARDS_HEADER } from "../shards/moved";
import { applyQueryDiff } from "../client/query-cache";
import type { QueryResult } from "../client/types";
import { acceptVerifiedSocket } from "./ws-handshake";
import { compileQuery } from "./query-compile";
import { viewAccess } from "./query-execute";
import { queriedNamespaces } from "./subscriptions";
import { viewDependsOnSubject } from "./tx-permissions";
import { stableStringify } from "./tx-hash";
import { parseShardName } from "./r2-keys";

/** Set by a relay on the requests it makes to its shard: never send these to a relay. */
export const RELAY_HEADER = "x-tapedb-relay";
/** The client id a relay asks the shard to give a viewer's own socket, so presence lists it as the viewer. */
export const RELAY_CLIENT_HEADER = "x-tapedb-relay-client";
/** A shard's answer to a socket it sends to a relay: the relay's name. */
export const RELAY_TO_HEADER = "x-tapedb-relay-to";

const RELAY_MARK = "#relay";
/** The claim an upstream subscription is made with lasts this long; the relay checks each viewer's own. */
const UPSTREAM_CLAIM_SECONDS = 7 * 24 * 3600;

export function relayName(shard: string, index: number): string {
  return `${shard}${RELAY_MARK}${index}`;
}

/** The shard a relay serves, or null when the name is not a relay's. */
export function parseRelayName(name: string | undefined): { shard: string; index: number } | null {
  if (typeof name !== "string") return null;
  const at = name.lastIndexOf(RELAY_MARK);
  if (at <= 0) return null;
  const shard = name.slice(0, at);
  const index = Number(name.slice(at + RELAY_MARK.length));
  if (!Number.isInteger(index) || index < 0 || parseShardName(shard) === null) return null;
  return { shard, index };
}

/** One socket to the shard, from the relay's side. */
export interface UpstreamSocket {
  send(data: string): void;
  close(code?: number, reason?: string): void;
  addEventListener(type: "message", listener: (event: { data: unknown }) => void): void;
  addEventListener(type: "close", listener: (event: { code: number; reason: string }) => void): void;
}

/** Opens a socket to the shard with these headers, or throws. */
export type UpstreamConnector = (shard: string, headers: Headers) => Promise<UpstreamSocket>;

interface ViewerAttachment {
  clientId: string;
  sub: string;
  role: number;
  exp: number;
  subscriptions: Array<{ id: string; query: unknown }>;
  shards?: { count: number; epoch: number };
  relay: true;
}

interface Member {
  ws: WebSocket;
  subId: string;
  /** This viewer's own sequence for the query: one more for each update. */
  seq: number;
}

interface Group {
  id: string;
  key: string;
  upstream: string;
  query: unknown;
  state: { data: QueryResult; pageInfo?: unknown } | null;
  /** The upstream sequence last passed on, so frames of one update share a viewer sequence. */
  upstreamSeq: number;
  members: Map<string, Member>;
}

interface Upstream {
  key: string;
  socket: Promise<UpstreamSocket>;
  groups: Set<string>;
}

export interface LiveRelayOptions {
  ctx: DurableObjectState;
  shard: string;
  workspaceId: string;
  connect: UpstreamConnector;
}

export class LiveRelay {
  private readonly ctx: DurableObjectState;
  private readonly shard: string;
  private readonly workspaceId: string;
  private readonly connect: UpstreamConnector;
  private readonly groups = new Map<string, Group>();
  private readonly groupsById = new Map<string, Group>();
  private readonly upstreams = new Map<string, Upstream>();
  /** A viewer's own socket to the shard, for everything but queries. */
  private readonly privates = new Map<string, Promise<UpstreamSocket>>();
  private nextGroup = 0;
  private restored = false;
  private shardsSeen: { count: number; epoch: number } | null = null;

  constructor(options: LiveRelayOptions) {
    this.ctx = options.ctx;
    this.shard = options.shard;
    this.workspaceId = options.workspaceId;
    this.connect = options.connect;
  }

  /** Viewers on this relay, and the upstream subscriptions they share. */
  status(): { viewers: number; queries: number; upstreams: number } {
    return { viewers: this.ctx.getWebSockets().length, queries: this.groups.size, upstreams: this.upstreams.size };
  }

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname !== "/websocket") return new Response(JSON.stringify({ ok: false, error: { code: "not_found", message: "A relay only takes sockets." } }), { status: 404, headers: { "content-type": "application/json" } });
    const shards = parseShardsHeader(request.headers.get(SHARDS_HEADER));
    if (shards) this.shardsSeen = shards;
    const accepted = acceptVerifiedSocket<ViewerAttachment>({
      ctx: this.ctx,
      request,
      workspaceId: this.workspaceId,
      buildAttachment: (claim, clientId) => ({ clientId, sub: claim.sub, role: claim.role, exp: claim.exp, subscriptions: [], relay: true, ...(shards ? { shards } : {}) }),
    });
    if (!accepted.accepted) return accepted.response;
    this.send(accepted.server, {
      type: "session:ready",
      workspaceId: this.workspaceId,
      connections: Math.max(1, this.ctx.getWebSockets().length),
      clientId: accepted.attachment.clientId,
      ...(shards ? { shards } : {}),
    });
    const offered = (request.headers.get("sec-websocket-protocol") ?? "").split(",").map((value) => value.trim());
    return new Response(null, {
      status: 101,
      webSocket: accepted.client,
      ...(offered.includes("tapedb") ? { headers: { "sec-websocket-protocol": "tapedb" } } : {}),
    } as ResponseInit);
  }

  async webSocketMessage(ws: WebSocket, message: string | ArrayBuffer): Promise<void> {
    await this.restore();
    const viewer = this.viewer(ws);
    if (viewer === null) { this.closeSocket(ws, 1008, "unauthenticated"); return; }
    if (viewer.exp <= Math.floor(Date.now() / 1000)) {
      this.send(ws, { type: "session:error", code: "claim_expired", message: "The role claim for this socket has expired." });
      this.leaveAll(ws, viewer);
      this.closeSocket(ws, 1008, "claim expired");
      return;
    }
    const text = typeof message === "string" ? message : new TextDecoder().decode(message);
    let payload: Record<string, unknown>;
    try {
      const parsed = JSON.parse(text) as unknown;
      if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) throw new Error();
      payload = parsed as Record<string, unknown>;
    } catch {
      this.send(ws, { type: "error", code: "invalid_json", message: "Message is not valid JSON." });
      return;
    }
    switch (payload.type) {
      case "ping":
        this.send(ws, { type: "pong", now: Date.now(), ...("at" in payload ? { at: payload.at } : {}) });
        return;
      case "query:subscribe": {
        const id = payload.id;
        if (typeof id !== "string" || id.length === 0 || id.length > 128 || typeof payload.query !== "object" || payload.query === null) {
          this.send(ws, { type: "query:error", id: typeof id === "string" ? id : null, code: "invalid_query", message: "A subscription is { id, query }." });
          return;
        }
        // A resubscribe under the same id replaces the old one.
        viewer.subscriptions = [...viewer.subscriptions.filter((subscription) => subscription.id !== id), { id, query: payload.query }];
        this.saveViewer(ws, viewer);
        this.leave(ws, viewer.clientId, id);
        await this.join(ws, viewer, id, payload.query);
        return;
      }
      case "query:unsubscribe": {
        const id = payload.id;
        if (typeof id !== "string") return;
        viewer.subscriptions = viewer.subscriptions.filter((subscription) => subscription.id !== id);
        this.saveViewer(ws, viewer);
        this.leave(ws, viewer.clientId, id);
        this.send(ws, { type: "query:unsubscribed", id });
        return;
      }
      default:
        await this.forward(ws, viewer, text);
    }
  }

  webSocketClose(ws: WebSocket, code: number, reason: string): void {
    const viewer = this.viewer(ws);
    if (viewer) this.leaveAll(ws, viewer);
    this.closeSocket(ws, code === 1005 || code === 1006 ? 1000 : code, reason);
  }

  webSocketError(ws: WebSocket): void {
    const viewer = this.viewer(ws);
    if (viewer) this.leaveAll(ws, viewer);
    this.closeSocket(ws, 1011, "websocket error");
  }

  // ---- Shared subscriptions -------------------------------------------------

  /** After a wake from hibernation, the viewers' subscriptions are joined again. */
  private async restore(): Promise<void> {
    if (this.restored) return;
    this.restored = true;
    for (const ws of this.ctx.getWebSockets()) {
      const viewer = this.viewer(ws);
      if (viewer === null) continue;
      for (const subscription of viewer.subscriptions) await this.join(ws, viewer, subscription.id, subscription.query);
    }
  }

  private groupKeys(viewer: ViewerAttachment, query: unknown): { group: string; upstream: string; bySubject: boolean } {
    let bySubject = true;
    try {
      const claim = this.claimOf(viewer);
      const compiled = compileQuery(query as never, viewAccess(claim));
      bySubject = queriedNamespaces(compiled).some(viewDependsOnSubject);
    } catch {
      // A query that does not compile is answered by the shard, per viewer.
    }
    const upstream = `${viewer.role}\u0000${bySubject ? viewer.sub : ""}`;
    return { group: `${upstream}\u0000${stableStringify(query)}`, upstream, bySubject };
  }

  private async join(ws: WebSocket, viewer: ViewerAttachment, subId: string, query: unknown): Promise<void> {
    const keys = this.groupKeys(viewer, query);
    let group = this.groups.get(keys.group);
    const member: Member = { ws, subId, seq: 0 };
    if (group !== undefined) {
      group.members.set(`${viewer.clientId}\u0000${subId}`, member);
      if (group.state !== null) {
        member.seq = 1;
        this.send(ws, { type: "query:data", id: subId, seq: 1, data: group.state.data, ...(group.state.pageInfo === undefined ? {} : { pageInfo: group.state.pageInfo }) });
      }
      return;
    }
    this.nextGroup += 1;
    group = { id: `relay${this.nextGroup}`, key: keys.group, upstream: keys.upstream, query, state: null, upstreamSeq: -1, members: new Map([[`${viewer.clientId}\u0000${subId}`, member]]) };
    this.groups.set(group.key, group);
    this.groupsById.set(group.id, group);
    const upstream = this.upstreamFor(keys.upstream, viewer, keys.bySubject);
    upstream.groups.add(group.id);
    try {
      (await upstream.socket).send(JSON.stringify({ type: "query:subscribe", id: group.id, query }));
    } catch {
      this.lostUpstream(upstream, 1012, "The relay could not reach the shard; reconnect.");
    }
  }

  private leave(ws: WebSocket, clientId: string, subId: string): void {
    const member = `${clientId}\u0000${subId}`;
    for (const group of this.groups.values()) {
      const entry = group.members.get(member);
      if (entry === undefined || entry.ws !== ws) continue;
      group.members.delete(member);
      if (group.members.size === 0) this.dropGroup(group);
    }
  }

  private leaveAll(ws: WebSocket, viewer: ViewerAttachment): void {
    for (const subscription of viewer.subscriptions) this.leave(ws, viewer.clientId, subscription.id);
    const own = this.privates.get(viewer.clientId);
    this.privates.delete(viewer.clientId);
    void own?.then((socket) => socket.close(1000, "viewer left")).catch(() => undefined);
  }

  private dropGroup(group: Group): void {
    this.groups.delete(group.key);
    this.groupsById.delete(group.id);
    const upstream = this.upstreams.get(group.upstream);
    if (upstream === undefined) return;
    upstream.groups.delete(group.id);
    void upstream.socket.then((socket) => {
      socket.send(JSON.stringify({ type: "query:unsubscribe", id: group.id }));
      if (upstream.groups.size === 0 && this.upstreams.get(upstream.key) === upstream) {
        this.upstreams.delete(upstream.key);
        socket.close(1000, "no viewers");
      }
    }).catch(() => undefined);
  }

  private upstreamFor(key: string, viewer: ViewerAttachment, bySubject: boolean): Upstream {
    const existing = this.upstreams.get(key);
    if (existing !== undefined) return existing;
    const now = Math.floor(Date.now() / 1000);
    // The shard answers this socket with what this role (and subject, when a
    // rule reads it) may see; each viewer's own claim is checked here.
    const claim: RoleClaim = { sub: bySubject ? viewer.sub : "__tapedb_relay", workspaceId: this.workspaceId, role: viewer.role as RoleClaim["role"], iat: now, exp: now + UPSTREAM_CLAIM_SECONDS };
    const upstream: Upstream = { key, groups: new Set(), socket: this.open(claim) };
    this.upstreams.set(key, upstream);
    upstream.socket.then((socket) => {
      socket.addEventListener("message", (event) => this.fromUpstream(upstream, event.data));
      socket.addEventListener("close", (event) => this.lostUpstream(upstream, event.code, event.reason));
    }, () => this.lostUpstream(upstream, 1012, "The relay could not reach the shard; reconnect."));
    return upstream;
  }

  private open(claim: RoleClaim, clientId?: string): Promise<UpstreamSocket> {
    const headers = new Headers({ upgrade: "websocket", [RELAY_HEADER]: "1", [TRUSTED_CLAIM_HEADER]: encodeTrustedRoleClaim(claim) });
    if (clientId !== undefined) headers.set(RELAY_CLIENT_HEADER, clientId);
    if (this.shardsSeen) headers.set(SHARDS_HEADER, `${this.shardsSeen.count}:${this.shardsSeen.epoch}`);
    return this.connect(this.shard, headers);
  }

  private fromUpstream(upstream: Upstream, data: unknown): void {
    let message: Record<string, unknown>;
    try { message = JSON.parse(typeof data === "string" ? data : new TextDecoder().decode(data as ArrayBuffer)) as Record<string, unknown>; } catch { return; }
    if (message.type === "session:ready") {
      const shards = message.shards as { count?: unknown; epoch?: unknown } | undefined;
      if (typeof shards?.count === "number" && typeof shards.epoch === "number") this.shardsSeen = { count: shards.count, epoch: shards.epoch };
      return;
    }
    if (message.type !== "query:data" && message.type !== "query:diff" && message.type !== "query:error") return;
    const group = typeof message.id === "string" ? this.groupsById.get(message.id) : undefined;
    if (group === undefined || group.upstream !== upstream.key) return;
    const now = Math.floor(Date.now() / 1000);
    if (message.type === "query:error") {
      group.state = null;
      for (const member of group.members.values()) this.send(member.ws, { ...message, id: member.subId });
      return;
    }
    const seq = Number(message.seq);
    const fresh = seq !== group.upstreamSeq;
    group.upstreamSeq = seq;
    if (message.type === "query:data") {
      group.state = { data: message.data as QueryResult, ...(message.pageInfo === undefined ? {} : { pageInfo: message.pageInfo }) };
    } else if (group.state !== null) {
      group.state = {
        data: applyQueryDiff(group.state.data, message as never),
        ...(message.pageInfo !== undefined ? { pageInfo: message.pageInfo } : group.state.pageInfo === undefined ? {} : { pageInfo: group.state.pageInfo }),
      };
    }
    for (const [key, member] of group.members) {
      const viewer = this.viewer(member.ws);
      if (viewer === null || viewer.exp <= now) {
        group.members.delete(key);
        if (viewer !== null) {
          this.send(member.ws, { type: "session:error", code: "claim_expired", message: "The role claim for this socket has expired." });
          this.leaveAll(member.ws, viewer);
        }
        this.closeSocket(member.ws, 1008, "claim expired");
        continue;
      }
      // A viewer that joined after this update's first frame waits for the next whole one.
      if (member.seq === 0 && message.type === "query:diff") continue;
      if (fresh || member.seq === 0) member.seq += 1;
      this.send(member.ws, { ...message, id: member.subId, seq: member.seq });
    }
    if (group.members.size === 0) this.dropGroup(group);
  }

  /**
   * The shard closed an upstream socket. Every viewer whose subscriptions
   * went over it is closed with the shard's code, so a split's `moved`
   * reaches the clients, which reconnect through the Worker.
   */
  private lostUpstream(upstream: Upstream, code: number, reason: string): void {
    if (this.upstreams.get(upstream.key) !== upstream) return;
    this.upstreams.delete(upstream.key);
    const closing = new Set<WebSocket>();
    for (const id of upstream.groups) {
      const group = this.groupsById.get(id);
      if (group === undefined) continue;
      this.groups.delete(group.key);
      this.groupsById.delete(id);
      for (const member of group.members.values()) closing.add(member.ws);
    }
    const sendable = code === 4421 || code === 4410 || code === 1008 ? code : 1012;
    for (const ws of closing) {
      const viewer = this.viewer(ws);
      if (viewer) this.leaveAll(ws, viewer);
      this.closeSocket(ws, sendable, reason || "The relay lost the shard; reconnect.");
    }
  }

  // ---- A viewer's own socket -------------------------------------------------

  /** Presence, topics and anything else: on the viewer's own socket to the shard, both ways. */
  private async forward(ws: WebSocket, viewer: ViewerAttachment, text: string): Promise<void> {
    let own = this.privates.get(viewer.clientId);
    if (own === undefined) {
      own = this.open(this.claimOf(viewer), viewer.clientId);
      this.privates.set(viewer.clientId, own);
      own.then((socket) => {
        socket.addEventListener("message", (event) => {
          const data = typeof event.data === "string" ? event.data : new TextDecoder().decode(event.data as ArrayBuffer);
          // The viewer already has its session from the relay.
          if (data.startsWith('{"type":"session:ready"')) return;
          try { ws.send(data); } catch { /* the viewer's close handler cleans up */ }
        });
        socket.addEventListener("close", (event) => {
          if (this.privates.get(viewer.clientId) !== own) return;
          this.privates.delete(viewer.clientId);
          // Presence and topics are this viewer's alone; its queries go on.
          if (event.code === 4421 || event.code === 4410) {
            this.leaveAll(ws, viewer);
            this.closeSocket(ws, event.code, event.reason);
          }
        });
      }, () => this.privates.delete(viewer.clientId));
    }
    try {
      (await own).send(text);
    } catch {
      this.send(ws, { type: "error", code: "relay_unavailable", message: "The relay could not reach the shard for this message; send it again." });
    }
  }

  // ---- Helpers ---------------------------------------------------------------

  private claimOf(viewer: ViewerAttachment): RoleClaim {
    return { sub: viewer.sub, workspaceId: this.workspaceId, role: viewer.role as RoleClaim["role"], exp: viewer.exp, iat: 0 };
  }

  private viewer(ws: WebSocket): ViewerAttachment | null {
    const raw = ws.deserializeAttachment() as ViewerAttachment | null;
    if (raw === null || typeof raw !== "object" || raw.relay !== true || typeof raw.clientId !== "string") return null;
    return { ...raw, subscriptions: Array.isArray(raw.subscriptions) ? raw.subscriptions : [] };
  }

  private saveViewer(ws: WebSocket, viewer: ViewerAttachment): void {
    try {
      ws.serializeAttachment(viewer);
    } catch {
      // Past the 16 KiB attachment: the subscription still runs, and is
      // joined again from the client if the relay ever wakes without it.
    }
  }

  private send(ws: WebSocket, message: unknown): void {
    try { ws.send(JSON.stringify(message)); } catch { /* closing */ }
  }

  private closeSocket(ws: WebSocket, code: number, reason: string): void {
    try { ws.close(code, reason.slice(0, 120)); } catch { /* already closed */ }
  }
}
