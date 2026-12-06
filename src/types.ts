import type { AuthRoom } from "./auth/room";
import type { WorkspaceRoom } from "./engine/workspace-room";

/**
 * Worker bindings and vars used by the SQLite-only and R2-backed setups.
 *
 * Workspace data lives in a Durable Object namespace. The R2 setup adds an
 * archive bucket and a file bucket.
 */
export interface Env {
  /** The database room. One instance per workspace. */
  WORKSPACE: DurableObjectNamespace<WorkspaceRoom>;
  /** Dedicated app-wide auth database, when built-in auth is enabled. */
  AUTH?: DurableObjectNamespace<AuthRoom>;
  /** Transaction log segments and snapshots. */
  DATA?: R2Bucket;
  /** SQLite-only deployments explicitly opt out of the R2 recovery archive. */
  TAPEDB_STORAGE?: "sqlite";
  /** Uploaded files. Optional unless `db.$files` is used. */
  FILES?: R2Bucket;
  /**
   * The Vectorize index, when `defineTapeDB({ vectorize })` names it. The
   * binding is read by the name the option gives, so any binding name works;
   * this field documents the conventional one and keeps `Env` closed. Absent
   * means nothing is submitted — the queue keeps its intents and counts them.
   */
  VECTORIZE?: VectorizeIndex;

  /** Original buckets and optional namespace while moving workspaces. */
  DATA_FROM?: R2Bucket;
  FILES_FROM?: R2Bucket;
  WORKSPACE_FROM?: DurableObjectNamespace<WorkspaceRoom>;
  /** Original jurisdiction during a move: eu, fedramp, or none. */
  TAPEDB_MOVE_FROM?: string;
  ENVIRONMENT?: string;
  /**
   * Restricts every workspace's Durable Object to a Cloudflare jurisdiction
   * ("eu" or "fedramp"): it runs and stores data only there. Use `tapedb move`
   * to relocate existing workspaces. The R2 buckets use the same jurisdiction.
   */
  TAPEDB_JURISDICTION?: string;

  /**
   * The local studio's address, passed by `tapedb dev` on the command line.
   * With dev claims on, outside production, `GET /` redirects there.
   */
  TAPEDB_STUDIO_URL?: string;

  /** Shared HS256 secret used to verify role claims. */
  TAPEDB_CLAIM_SECRET: string;
  /** Wraps erasable subject keys; at least 32 characters when personal fields exist. */
  TAPEDB_KEY_SECRET?: string;
  /** Optional expected `iss` claim; checked only when set. */
  TAPEDB_CLAIM_ISSUER?: string;
  /** Optional expected `aud` claim; checked only when set. */
  TAPEDB_CLAIM_AUDIENCE?: string;

  /**
   * Enables the development claim issuer. Set to `"true"` by `tapedb dev` on
   * the command line and never written to `wrangler.jsonc`, so a plain
   * `wrangler deploy` has no dev claim route.
   */
  TAPEDB_DEV_CLAIMS?: string;
  /** Requires this token (x-tapedb-dev-token) on the development claim route; for deployed test Workers. */
  TAPEDB_DEV_CLAIMS_TOKEN?: string;
}

/** A missing archive on an R2-backed deployment is a configuration error. */
export function requireDataBucket(env: Env): R2Bucket {
  if (!env.DATA) throw new Error("TapeDB requires a DATA bucket for this operation.");
  return env.DATA;
}
