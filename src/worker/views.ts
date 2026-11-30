/**
 * Published views (ADR 0002, phase 4): a named SQL query marked
 * `published: { every }` is readable by anyone, without a claim, at
 * `GET /engine/workspaces/<id>/views/<name>?<param>=<value>`.
 *
 * The Worker runs it as a guest at most once per interval for each set of
 * parameters and keeps the answer in the edge cache (`caches.default`) for
 * that long, so a crowd of anonymous viewers costs the shard one run per
 * interval at each Cloudflare location. Within one Worker isolate, viewers
 * who miss the cache together share one run. An answer carries an ETag, so
 * a viewer that polls with `If-None-Match` gets 304 while it has not
 * changed.
 *
 * An unauthenticated route must not create Durable Objects for any UUID it
 * is given, so a view is served only for a workspace whose manifest is in
 * R2: one that has written and flushed at least once.
 */

import type { ConfiguredQuery } from "../engine/sql-query";

/** The answer for one view and parameter set, as cached. */
export interface ViewAnswer {
  status: number;
  body: string;
  etag: string;
}

export interface ViewCache {
  match(key: string): Promise<ViewAnswer | null>;
  put(key: string, answer: ViewAnswer, maxAgeSeconds: number): Promise<void>;
}

/** The edge cache when the runtime has one; an isolate's memory otherwise (tests, plain Node). */
export function defaultViewCache(): ViewCache {
  const edge = (globalThis as { caches?: { default?: Cache } }).caches?.default;
  if (edge !== undefined) {
    return {
      async match(key) {
        const hit = await edge.match(new Request(key));
        if (!hit) return null;
        return { status: hit.status, body: await hit.text(), etag: hit.headers.get("etag") ?? "" };
      },
      async put(key, answer, maxAgeSeconds) {
        await edge.put(new Request(key), new Response(answer.body, {
          status: answer.status,
          headers: { "content-type": "application/json", "cache-control": `public, max-age=${maxAgeSeconds}`, etag: answer.etag },
        }));
      },
    };
  }
  return memoryViewCache();
}

export function memoryViewCache(now: () => number = Date.now): ViewCache {
  const entries = new Map<string, { answer: ViewAnswer; until: number }>();
  return {
    async match(key) {
      const entry = entries.get(key);
      if (entry === undefined || entry.until <= now()) return null;
      return entry.answer;
    },
    async put(key, answer, maxAgeSeconds) {
      if (entries.size > 10_000) entries.clear();
      entries.set(key, { answer, until: now() + maxAgeSeconds * 1000 });
    },
  };
}

/** A view's parameters from the URL, typed as the query declares them, or why they are not. */
export function viewParams(query: Pick<ConfiguredQuery, "params">, search: URLSearchParams): { params: Record<string, unknown> } | { error: string } {
  const params: Record<string, unknown> = {};
  for (const key of search.keys()) {
    if (!(key in query.params)) return { error: `"${key}" is not a parameter of this view.` };
  }
  for (const [name, field] of Object.entries(query.params)) {
    const raw = search.get(name);
    const kind = field.kind;
    const optional = field.optional === true;
    if (raw === null) {
      if (!optional) return { error: `The view needs ?${name}=.` };
      continue;
    }
    switch (kind) {
      case "number": {
        const value = Number(raw);
        if (raw.trim() === "" || !Number.isFinite(value)) return { error: `?${name} is a number.` };
        params[name] = value;
        break;
      }
      case "boolean":
        if (raw !== "true" && raw !== "false") return { error: `?${name} is true or false.` };
        params[name] = raw === "true";
        break;
      case "date":
        params[name] = /^-?\d+$/.test(raw) ? Number(raw) : raw;
        break;
      case "json":
        try { params[name] = JSON.parse(raw); } catch { return { error: `?${name} is JSON.` }; }
        break;
      default:
        params[name] = raw;
    }
  }
  return { params };
}

/** One cache key per workspace, view and parameter set, whatever order the parameters came in. */
export function viewCacheKey(deployment: string, workspaceId: string, name: string, params: Record<string, unknown>): string {
  const search = new URLSearchParams(Object.keys(params).sort().map((key) => [key, JSON.stringify(params[key])]));
  return `https://tapedb-views.internal/${encodeURIComponent(deployment)}/${workspaceId}/${encodeURIComponent(name)}${search.size > 0 ? `?${search}` : ""}`;
}

/** A short, stable tag for an answer's body. */
export async function viewEtag(body: string): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(body)));
  let hex = "";
  for (const byte of digest.slice(0, 12)) hex += byte.toString(16).padStart(2, "0");
  return `"${hex}"`;
}

/** The answer a viewer gets: from the cache, or as a 304 when it already has it. */
export function viewResponse(answer: ViewAnswer, maxAgeSeconds: number, ifNoneMatch: string | null, source: "hit" | "miss"): Response {
  const headers: Record<string, string> = {
    "content-type": "application/json; charset=utf-8",
    "cache-control": answer.status === 200 ? `public, max-age=${maxAgeSeconds}` : `public, max-age=${Math.min(maxAgeSeconds, 5)}`,
    "access-control-allow-origin": "*",
    "access-control-expose-headers": "etag",
    "x-tapedb-view": source,
    ...(answer.etag ? { etag: answer.etag } : {}),
  };
  if (answer.status === 200 && ifNoneMatch !== null && answer.etag && ifNoneMatch.split(",").map((tag) => tag.trim().replace(/^W\//, "")).includes(answer.etag)) {
    return new Response(null, { status: 304, headers });
  }
  return new Response(answer.body, { status: answer.status, headers });
}
