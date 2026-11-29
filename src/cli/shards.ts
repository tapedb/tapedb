/**
 * `tapedb shards`: a workspace's shards, and splitting one (ADR 0002).
 *
 *   tapedb shards --workspace <uuid>                 the directory
 *   tapedb shards split --workspace <uuid>           split the control shard in half
 *   tapedb shards split --workspace <uuid> --shard <name> [--at <hash>]
 *
 * A split holds writes to the shard while its rows are copied, and keeps its
 * progress in the shard: when the request is cut off, or the shard answers
 * that it is still splitting, asking again resumes it, which is what this does.
 */

import { parseFlags } from "./flags";
import { mintToken } from "./studio";

interface Range { from: number; shard: string }
interface Answer { ok?: boolean; shard?: string; moved?: number; epoch?: number; ranges?: Range[]; error?: { code?: string; message?: string } }

const HASH_SPACE = 2 ** 32;

function describe(ranges: Range[]): string {
  return ranges
    .map((range, index) => {
      const to = ranges[index + 1]?.from ?? HASH_SPACE;
      return `  ${range.shard}  ${(((to - range.from) / HASH_SPACE) * 100).toFixed(1)}% of keys  [${range.from}, ${to})`;
    })
    .join("\n");
}

export async function shardsCommand(argv: string[], options: { retryMs?: number; attempts?: number } = {}): Promise<number> {
  const split = argv[0] === "split";
  const flags = parseFlags(split ? argv.slice(1) : argv);
  const url = (typeof flags.url === "string" ? flags.url : "http://localhost:8787").replace(/\/+$/, "");
  const workspace = typeof flags.workspace === "string" ? flags.workspace : process.env.TAPEDB_WORKSPACE ?? "";
  if (!workspace) {
    console.error("Name the workspace: tapedb shards [split] --workspace <uuid> [--shard <name>] [--at <hash>] [--url <worker>] [--token <claim>].");
    return 1;
  }
  const at = typeof flags.at === "string" ? Number(flags.at) : undefined;
  if (at !== undefined && !Number.isInteger(at)) {
    console.error("--at is a whole number in the hash space, 0 to 4294967295.");
    return 1;
  }
  try {
    const token = (typeof flags.token === "string" ? flags.token : undefined) || process.env.TAPEDB_TOKEN || (await mintToken(url, workspace));
    const base = `${url}/engine/workspaces/${encodeURIComponent(workspace)}/shards`;
    const headers = { authorization: `Bearer ${token}`, "content-type": "application/json" };
    if (!split) {
      const response = await fetch(base, { headers });
      const body = (await response.json().catch(() => null)) as Answer | null;
      if (!response.ok || !body?.ranges) {
        console.error(`Reading the shards failed with HTTP ${response.status}: ${body?.error?.message ?? "no details"}.`);
        return 1;
      }
      console.log(`Workspace ${workspace}: ${new Set(body.ranges.map((range) => range.shard)).size} shard(s), directory epoch ${body.epoch}.\n${describe(body.ranges)}`);
      return 0;
    }
    const request = JSON.stringify({ ...(typeof flags.shard === "string" ? { shard: flags.shard } : {}), ...(at === undefined ? {} : { at }) });
    const attempts = options.attempts ?? 150;
    for (let attempt = 1; ; attempt += 1) {
      let response: Response | null = null;
      let body: Answer | null = null;
      try {
        response = await fetch(`${base}/split`, { method: "POST", headers, body: request });
        body = (await response.json().catch(() => null)) as Answer | null;
      } catch (error) {
        if (attempt >= attempts) throw error;
      }
      if (response?.ok && body?.ok && body.ranges) {
        console.log(`Split done: ${body.moved} rows moved to ${body.shard}; directory epoch ${body.epoch}.\n${describe(body.ranges)}`);
        return 0;
      }
      // Still copying, or the request was cut off: the shard kept its place.
      const waiting = response === null || response.status === 503 || (response.status === 409 && body?.error?.code === "split_conflict" && /already running/.test(body.error.message ?? ""));
      if (!waiting || attempt >= attempts) {
        console.error(`Split did not finish (HTTP ${response?.status ?? "none"}${body?.error?.code ? `, ${body.error.code}` : ""}): ${body?.error?.message ?? "no details"}${waiting ? " Run the command again to resume it." : ""}`);
        return 1;
      }
      if (attempt === 1) console.log("The shard is copying rows; waiting for it to finish.");
      await new Promise((resolve) => setTimeout(resolve, options.retryMs ?? 2000));
    }
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    return 1;
  }
}
