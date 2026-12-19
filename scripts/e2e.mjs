// End-to-end: the packed package, in a fresh project, against a real Worker.
//
//   node scripts/e2e.mjs                    pack this checkout, `tapedb dev`, every scenario,
//                                           then the local drills (migration rebuild, recovery)
//   node scripts/e2e.mjs --url <worker>     the scenarios against a deployed Worker
//                                           (dev claims on; deployed with scripts/e2e/common.mjs's schema)
//   node scripts/e2e.mjs --deploy <name>    deploy a staging Worker <name> with your wrangler login
//                                           (buckets <name>-data / <name>-files, ENVIRONMENT=staging,
//                                           dev claims on), then run the scenarios and the load
//                                           test against it; --domain <host> serves it on a
//                                           custom domain (e.g. staging.tapedb.dev) instead of workers.dev
//   node scripts/e2e.mjs --deploy <name> --drill   also run the drills against it: a migration
//                                           that rebuilds a referenced table, then a real wipe
//                                           (the Durable Object class deleted and recreated)
//                                           and recovery from R2 (needs CLOUDFLARE_API_TOKEN)
//   node scripts/e2e.mjs --jurisdiction eu  init the project (and staging buckets) in a jurisdiction
//   node scripts/e2e.mjs --only select,bulk only these scenarios; --no-drills skips the drills
//   node scripts/e2e.mjs --suite bench [--out <file>]   the benchmark workloads in scripts/bench
//                                           instead of the scenarios (no drills); their BENCH lines
//                                           are collected into <file> with the run's environment
//
// Scenarios live in scripts/e2e/*.mjs. Each is a plain Node script against `tapedb` as a
// consumer installs it; it throws (exits non-zero) on failure.
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { appendFileSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { createServer } from "node:net";
import { approvalFrom, assertRunAllowed } from "../bench/cloud-guard.mjs";
import { packedArchive } from "./packed-archive.mjs";
import os, { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

// Before useDevToken adds the run's token to claim requests.
const plainFetch = globalThis.fetch;

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const args = process.argv.slice(2);
const flag = (name) => {
  const index = args.indexOf(`--${name}`);
  return index === -1 ? undefined : args[index + 1];
};
const suiteName = flag("suite") ?? "e2e";
if (suiteName !== "e2e" && suiteName !== "bench") throw new Error(`--suite is e2e or bench, not ${JSON.stringify(suiteName)}`);
const bench = suiteName === "bench";
const suite = join(root, "scripts", suiteName);
const benchOut = flag("out");
const deployName = flag("deploy");
if (deployName !== undefined && !/^[a-z0-9-]{1,54}$/.test(deployName)) {
  throw new Error(`--deploy takes a Worker name (a-z 0-9 -), not ${JSON.stringify(deployName)}`);
}
const domain = flag("domain");
if (domain !== undefined && !/^[a-z0-9.-]+\.[a-z]{2,}$/.test(domain)) {
  throw new Error(`--domain takes a host name, not ${JSON.stringify(domain)}`);
}
const jurisdiction = flag("jurisdiction");
if (jurisdiction !== undefined && !["eu", "fedramp"].includes(jurisdiction)) {
  throw new Error(`--jurisdiction takes eu or fedramp, not ${JSON.stringify(jurisdiction)}`);
}
let remote = flag("url");
const only = flag("only")?.split(",");
const runDrills = deployName
  ? args.includes("--drill")
  : !remote && !args.includes("--no-drills") && only === undefined;

// A remote run is bounded by its scenarios, not by a duration: at most what the
// load scenario and the drills write (31,000 seeded rows, snapshotted, migrated
// and recovered). Staging itself measured about 0.1 to 0.4 million rows a run.
if (deployName !== undefined || remote !== undefined) {
  const target = deployName ?? remote;
  try {
    const { dollars } = assertRunAllowed({
      run: bench ? "bench" : "e2e",
      target,
      plan: { operations: 100_000, concurrency: 50, minutes: 20, retries: 1, payloadBytes: 64 * 1024, logBytes: 2_048, rowsPerOperation: 10, rowsReadPerOperation: 500, cleanup: true },
      approval: approvalFrom(process.env.TAPEDB_CLOUD_APPROVAL),
    });
    console.log(`approved: ${target}, worst case $${dollars.toFixed(2)}`);
  } catch (error) {
    console.error(error.message);
    process.exit(1);
  }
}

function run(command, commandArgs, options = {}) {
  const result = spawnSync(command, commandArgs, { encoding: "utf8", timeout: 600_000, ...options });
  if (result.status !== 0) {
    throw new Error(`${command} ${commandArgs.join(" ")} failed\n${result.stdout ?? ""}\n${result.stderr ?? ""}`);
  }
  return result.stdout;
}

function freePort() {
  return new Promise((resolvePort) => {
    const server = createServer();
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address();
      server.close(() => resolvePort(port));
    });
  });
}

const sleep = (ms) => new Promise((resolveSleep) => setTimeout(resolveSleep, ms));

// ---- Project ----------------------------------------------------------------

const project = mkdtempSync(join(tmpdir(), "tapedb-e2e-"));
console.log(`e2e project: ${project}`);
run("npm", ["run", "build"], { cwd: root });
const packed = packedArchive(run("npm", ["pack", "--json", "--pack-destination", project], { cwd: root }));
writeFileSync(join(project, "package.json"), JSON.stringify({ name: "tapedb-e2e", private: true, type: "module" }));
run("npm", ["install", join(project, packed), "wrangler@4", "--no-audit", "--no-fund"], { cwd: project });
run(process.execPath, [join(project, "node_modules/@tapedb/tapedb/dist/cli.js"), "init", "--r2", "--no-install", "--no-start", ...(jurisdiction ? ["--jurisdiction", jurisdiction] : [])], { cwd: project });

const schemaSource = `import { fileCheck, model, schema, sqlQuery, t } from "@tapedb/tapedb/schema";

export default schema({
  person: model({ name: t.string().personal({ subject: "self" }), data: t.json().personal({ subject: "self" }).optional() }),
  board: model({
    name: t.string(),
    columns: t.hasMany("column"),
  }),
  column: model({
    name: t.string(),
    position: t.number().default(0).index(),
    board: t.belongsTo("board", { onDelete: "cascade" }),
    tasks: t.hasMany("task"),
  }),
  task: model({
    title: t.string(),
    done: t.boolean().default(false),
    column: t.belongsTo("column").optional(),
  }),
}, {
  files: {
    read: fileCheck(({ file }) => !file.path.startsWith("sealed/")),
    write: fileCheck(({ file }) => !file.path.startsWith("sealed/")),
  },
  queries: {
    columnStats: sqlQuery({
      params: { boardId: t.string() },
      returns: { name: t.string(), open: t.number() },
      sql: \`WITH open AS (SELECT column_id, count(*) AS n FROM task WHERE done = 0 GROUP BY column_id)
            SELECT c.name, coalesce(o.n, 0) AS open FROM "column" c LEFT JOIN open o ON o.column_id = c.id
            WHERE c.board_id = :boardId ORDER BY c.position\`,
    }),
    countdown: sqlQuery({
      params: { upto: t.number() },
      returns: { i: t.number() },
      sql: \`WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < :upto) SELECT i FROM n\`,
    }),
    people: sqlQuery({ returns: { n: t.number() }, sql: \`SELECT count(id) AS n FROM person\` }),
  },
});
`;
writeFileSync(join(project, "tapedb.schema.ts"), schemaSource);
run(process.execPath, [join(project, "node_modules/@tapedb/tapedb/dist/cli.js"), "migrate", "dev", "--name", "personal_fields"], { cwd: project });
run(process.execPath, [join(project, "node_modules/@tapedb/tapedb/dist/cli.js"), "migrate", "check"], { cwd: project });
for (const file of readdirSync(suite)) copyFileSync(join(suite, file), join(project, file));
// The workloads share the scenarios' schema and URL.
if (bench) copyFileSync(join(root, "scripts", "e2e", "common.mjs"), join(project, "common.mjs"));

// Presence refusals and webhook delivery are deployment configuration, not
// request behaviour, so a local run bakes them into the Worker it generates
// and hands the same values to the two scenarios that assert them. A deployed
// Worker cannot reach this process's loopback receiver (and no other scenario
// uses presence), so those two scenarios skip what --deploy and --url do not
// configure.
const localRun = !deployName && !remote;
const presenceRooms = 2;
const refusedRoom = "secret:room";
const hookPort = localRun ? await freePort() : null;
const hookSecret = localRun ? randomUUID() : null;
const hookUrl = `http://127.0.0.1:${hookPort}/tapedb`;
if (localRun) {
  Object.assign(process.env, {
    TAPEDB_E2E_WEBHOOK_URL: hookUrl,
    TAPEDB_E2E_WEBHOOK_SECRET: hookSecret,
    TAPEDB_E2E_PRESENCE_ROOMS: String(presenceRooms),
    TAPEDB_E2E_REFUSED_ROOM: refusedRoom,
  });
}
// Both defineTapeDB calls below need these: the configuration is per Worker,
// so a second instance defined without them clears the first one's.
const deployment = localRun
  ? `  realtime: {
    maxPresenceRooms: ${presenceRooms},
    authorize: ({ kind, target }: { kind: string; target: string }) =>
      !(kind === "presence" && target === ${JSON.stringify(refusedRoom)}),
  },
  webhooks: [
    {
      url: ${JSON.stringify(hookUrl)},
      secret: ${JSON.stringify(hookSecret)},
      events: ["create", "update", "delete"],
      models: ["board", "person"],
    },
  ],
`
  : "";

// The audit is opt-in; the suite runs with it on (audit.mjs).
{
  const path = join(project, "worker.ts");
  const source = readFileSync(path, "utf8");
  if (!source.includes("devClaims: true,")) throw new Error("worker.ts template changed: cannot turn the audit on.");
  let worker = source.replace("devClaims: true,", `devClaims: true,\n  audit: true,${deployment ? `\n${deployment}` : ""}`);
  // A second instance on /_e2e/claim serves claims the way a production
  // deployment does: through an identity adapter, under the built-in claim
  // limits (claim-limits.mjs). The subject comes from a header, which mints
  // no more than the development route next to it already does.
  if (!worker.includes("export default tapedb.worker;")) throw new Error("worker.ts template changed: cannot add the identity route.");
  worker = worker.replace(
    "export default tapedb.worker;",
    `const identified = defineTapeDB({
  schema,
  migrations,
  audit: true,
${deployment}  identity: {
    async getSubject(headers) {
      const sub = headers.get("x-e2e-user");
      return sub ? { sub } : null;
    },
    async getRole() {
      return 1;
    },
    limits: { ip: { requests: 1000, perSeconds: 60 }, subject: { requests: 3, perSeconds: 60 } },
  },
});

export default {
  fetch(request, env, ctx) {
    const url = new URL(request.url);
    if (url.pathname !== "/_e2e/claim") return tapedb.worker.fetch(request, env, ctx);
    url.pathname = "/_tapedb/claim";
    return identified.worker.fetch(new Request(url, request), { ...env, TAPEDB_DEV_CLAIMS: "false" }, ctx);
  },
};`
  );
  writeFileSync(path, worker);
}
// Two local namespaces exercise the same move protocol without jurisdictions.
if (!deployName && !remote) {
  const path = join(project, "wrangler.jsonc");
  const config = JSON.parse(readFileSync(path, "utf8"));
  config.vars.TAPEDB_MOVE_FROM = "none";
  config.r2_buckets.push({ binding: "DATA_FROM", bucket_name: "move-source-data" }, { binding: "FILES_FROM", bucket_name: "move-source-files" });
  config.durable_objects.bindings.push({ name: "WORKSPACE_FROM", class_name: "MoveSourceRoom" });
  config.migrations[0].new_sqlite_classes.push("MoveSourceRoom");
  writeFileSync(path, JSON.stringify(config));
  appendFileSync(join(project, "worker.ts"), `
export class MoveSourceRoom extends WorkspaceRoom {
  constructor(ctx: DurableObjectState, env: any) {
    super(ctx, { ...env, DATA: env.DATA_FROM, FILES: env.FILES_FROM, TAPEDB_MOVE_FROM: undefined });
  }
}
`);
}


// ---- Staging deploy -----------------------------------------------------------

/** Runs wrangler from the project with the caller's own login; streams its output. */
function wrangler(commandArgs, input) {
  // Workers Builds pins deploys to the Worker the build is connected to
  // (and to its tag). A run deploying a different name, such as the EU
  // staging Worker, must not be redirected onto it.
  const pinned = process.env.WRANGLER_CI_OVERRIDE_NAME;
  const env = { ...process.env };
  if (deployName !== undefined && pinned !== undefined && pinned !== deployName) {
    delete env.WRANGLER_CI_OVERRIDE_NAME;
    delete env.WRANGLER_CI_MATCH_TAG;
  }
  const result = spawnSync(join(project, "node_modules/.bin/wrangler"), commandArgs, {
    cwd: project,
    encoding: "utf8",
    env,
    input,
    timeout: 600_000,
  });
  return { ok: result.status === 0, output: `${result.stdout ?? ""}${result.stderr ?? ""}` };
}

/** The Cloudflare API, with the token Workers Builds (or the caller) provides. */
async function cloudflareApi(path, init = {}) {
  const token = process.env.CLOUDFLARE_API_TOKEN;
  if (!token) return null;
  let account = process.env.CLOUDFLARE_ACCOUNT_ID;
  const call = async (target) => {
    const response = await fetch(`https://api.cloudflare.com/client/v4${target}`, {
      ...init,
      headers: { authorization: `Bearer ${token}`, ...(init.headers ?? {}) },
    });
    const body = await response.json().catch(() => null);
    if (!response.ok || body?.success === false) throw new Error(`${target}: HTTP ${response.status} ${JSON.stringify(body?.errors ?? body)}`);
    return body.result;
  };
  if (!account) account = (await call("/accounts"))[0]?.id;
  return call(path.replace(":account", account));
}

/**
 * The Durable Object migration the Worker is at, so the deploy declares a
 * history that ends there (a drill deletes and recreates the class under new
 * tags). Without API access, the tag `init` writes.
 */
async function currentMigrationTag(name) {
  const scripts = await cloudflareApi("/accounts/:account/workers/scripts").catch(() => null);
  return scripts?.find((script) => script.id === name)?.migration_tag ?? "v1";
}

/**
 * The history to declare when the Worker is at `tag`, ending with the class
 * present. Wrangler checks a history is consistent from its first step (a
 * delete needs a create before it), and applies the steps after `tag`.
 */
function migrationsFrom(tag) {
  const created = { tag: "v1", new_sqlite_classes: ["WorkspaceRoom"] };
  const drill = /^(drill-\d+)-(delete|recreate)$/.exec(tag);
  if (!drill) return [{ ...created, tag }];
  // The last drill's pair; a drill that stopped after deleting recreates the class.
  return [
    created,
    { tag: `${drill[1]}-delete`, deleted_classes: ["WorkspaceRoom"] },
    { tag: `${drill[1]}-recreate`, new_sqlite_classes: ["WorkspaceRoom"] },
  ];
}

/** Wrangler reads the tag back to pick which steps to apply; wait until it reads this one. */
async function waitForMigrationTag(name, tag) {
  for (let waited = 0; (await currentMigrationTag(name)) !== tag; waited += 2000) {
    if (waited > 120_000) throw new Error(`${name} did not report migration tag ${tag}`);
    await sleep(2000);
  }
}

/**
 * A signed request through the Worker, until the claim secret just set
 * answers everywhere (a secret change is a new version, which takes a
 * moment to replace the old one).
 */
async function waitForClaimSecret(url) {
  const probe = randomUUID();
  let streak = 0;
  for (let waited = 0; streak < 5; waited += 1000) {
    if (waited > 120_000) throw new Error(`${url} kept rejecting claims signed with the new secret`);
    const claim = await fetch(`${url}/_tapedb/claim`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ workspaceId: probe }) })
      .then((response) => (response.ok ? response.json() : null))
      .catch(() => null);
    const status = claim?.token
      ? await fetch(`${url}/engine/workspaces/${probe}/status`, { headers: { authorization: `Bearer ${claim.token}` } })
          .then((response) => response.status)
          .catch(() => 0)
      : 0;
    streak = status === 200 ? streak + 1 : 0;
    await sleep(1000);
  }
  // And the route refuses anyone without the token, on the live Worker.
  if (process.env.TAPEDB_DEV_CLAIMS_TOKEN) {
    for (const headers of [{}, { "x-tapedb-dev-token": "guess" }]) {
      const refused = await plainFetch(`${url}/_tapedb/claim`, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify({ workspaceId: probe }) });
      const body = await refused.json().catch(() => null);
      if (refused.status !== 401 || body?.token) throw new Error(`${url}/_tapedb/claim answered ${refused.status} without the dev token`);
    }
    console.log("  dev claim route refuses requests without this run's token");
  }
}

let stagingConfig = null;
let stagingUrl = null;

/** Deploys the project as it stands with `config`, and waits for it to answer. */
async function deployConfig(config, file = "wrangler.jsonc") {
  writeFileSync(join(project, file), JSON.stringify(config, null, 2));
  const deployed = wrangler(["deploy", "--config", file]);
  if (!deployed.ok) throw new Error(`wrangler deploy (${file}) failed:\n${deployed.output}`);
  return deployed.output;
}

async function waitForStatus(url, ms) {
  for (let waited = 0; ; waited += 2000) {
    const response = await fetch(`${url}/status`).catch(() => null);
    if (response?.ok) return;
    if (waited > ms) throw new Error(`${url}/status did not answer after deploy`);
    await sleep(2000);
  }
}

async function deployStaging(name) {
  const config = JSON.parse(readFileSync(join(project, "wrangler.jsonc"), "utf8").replace(/^\s*\/\/.*$/gm, ""));
  config.migrations = migrationsFrom(await currentMigrationTag(name));
  config.name = name;
  // TAPEDB_DEV_CLAIMS is not a var: it is set as a secret after the token
  // that gates it, so the deployed Worker never has an open claim route.
  config.vars = { ENVIRONMENT: "staging", ...(jurisdiction ? { TAPEDB_JURISDICTION: jurisdiction } : {}) };
  // Keep hosted ingestion off during load and recovery drills.
  config.observability = { enabled: false };
  if (domain) {
    // A Workers custom domain: Cloudflare creates the DNS record and certificate.
    config.routes = [{ pattern: domain, custom_domain: true }];
    config.workers_dev = false;
  }
  const where = jurisdiction ? { jurisdiction } : {};
  config.r2_buckets = [
    { binding: "DATA", bucket_name: `${name}-data`, ...where },
    { binding: "FILES", bucket_name: `${name}-files`, ...where },
  ];
  const fromWorker = flag("move-from-worker") ?? (name === "tapedb-staging-eu" ? "tapedb-staging" : undefined);
  if (fromWorker) {
    config.vars.TAPEDB_MOVE_FROM = "none";
    config.r2_buckets.push({ binding: "DATA_FROM", bucket_name: `${fromWorker}-data` }, { binding: "FILES_FROM", bucket_name: `${fromWorker}-files` });
    config.durable_objects.bindings.push({ name: "WORKSPACE_FROM", class_name: "WorkspaceRoom", script_name: fromWorker });
  }
  for (const bucket of [`${name}-data`, `${name}-files`]) {
    const created = wrangler(["r2", "bucket", "create", bucket, ...(jurisdiction ? ["--jurisdiction", jurisdiction] : [])]);
    if (!created.ok && !/already exists|already own/i.test(created.output)) {
      throw new Error(`creating bucket ${bucket} failed:\n${created.output}`);
    }
    console.log(`  bucket ${bucket}: ${created.ok ? "created" : "exists"}`);
  }

  const output = await deployConfig(config);
  const url = domain ? `https://${domain}` : /https:\/\/[\w.-]+\.workers\.dev/.exec(output)?.[0];
  if (!url) throw new Error(`deployed, but found no workers.dev URL in:\n${output}`);

  // The claim secret init generated for this project, shared with the load test.
  const secret = /^TAPEDB_CLAIM_SECRET=(.*)$/m.exec(readFileSync(join(project, ".dev.vars"), "utf8"))?.[1];
  // A deployed test Worker is reachable by anyone, so its dev claim route
  // mints only for this run's token: set it first, then turn the route on.
  const devToken = `${randomUUID()}${randomUUID()}`.replaceAll("-", "");
  const keyPath = join(tmpdir(), "tapedb-e2e-key-secret");
  if (!existsSync(keyPath)) writeFileSync(keyPath, `${randomUUID()}${randomUUID()}`, { mode: 0o600 });
  const keySecret = readFileSync(keyPath, "utf8");
  for (const [secretName, value] of [["TAPEDB_KEY_SECRET", keySecret], ["TAPEDB_CLAIM_SECRET", secret], ["TAPEDB_DEV_CLAIMS_TOKEN", devToken], ["TAPEDB_DEV_CLAIMS", "true"]]) {
    const put = wrangler(["secret", "put", secretName], `${value}\n`);
    if (!put.ok) throw new Error(`setting ${secretName} failed:\n${put.output}`);
  }
  process.env.TAPEDB_CLAIM_SECRET = secret;
  await useDevToken(devToken);

  // A new version takes a few seconds to answer everywhere; a new custom
  // domain also waits on its certificate.
  await waitForStatus(url, domain ? 300_000 : 60_000);
  await waitForClaimSecret(url);
  console.log(`  deployed ${name} at ${url}`);
  stagingConfig = config;
  stagingUrl = url;
  return url;
}

/**
 * Sends the run's dev token with every request to the claim route, from this
 * process and (through a preload) from every scenario and CLI it starts.
 */
async function useDevToken(token) {
  const preload = join(project, "dev-token-preload.mjs");
  writeFileSync(
    preload,
    `const token = process.env.TAPEDB_DEV_CLAIMS_TOKEN;
if (token) {
  const original = globalThis.fetch;
  globalThis.fetch = (input, init = {}) => {
    const url = typeof input === "string" || input instanceof URL ? String(input) : input.url;
    if (!url.includes("/_tapedb/claim")) return original(input, init);
    const headers = new Headers(init.headers ?? (input instanceof Request ? input.headers : undefined));
    headers.set("x-tapedb-dev-token", token);
    return original(input, { ...init, headers });
  };
}
`
  );
  process.env.TAPEDB_DEV_CLAIMS_TOKEN = token;
  process.env.NODE_OPTIONS = `${process.env.NODE_OPTIONS ?? ""} --import=${pathToFileURL(preload).href}`.trim();
  await import(pathToFileURL(preload).href);
}

/** Redeploys staging as the project now stands (after a migration). */
async function redeployStaging() {
  await deployConfig(stagingConfig);
  await waitForStatus(stagingUrl, 120_000);
}

/**
 * The real disaster: every Durable Object's storage gone, R2 intact. Deletes
 * the class with a migration (deployed with a Worker that does not export
 * it), then recreates it; the workspace must recover from R2.
 */
async function wipeStagingObjects() {
  if (!process.env.CLOUDFLARE_API_TOKEN) throw new Error("the remote drill needs CLOUDFLARE_API_TOKEN to track migration tags");
  const run = Date.now();
  const deleted = { tag: `drill-${run}-delete`, deleted_classes: ["WorkspaceRoom"] };
  writeFileSync(join(project, "wipe-worker.js"), 'export default { fetch: () => new Response("wiping", { status: 503 }) };\n');
  const wipe = { ...stagingConfig, main: "wipe-worker.js", migrations: [...stagingConfig.migrations, deleted] };
  delete wipe.durable_objects;
  await deployConfig(wipe, "wrangler.wipe.jsonc");
  await waitForMigrationTag(stagingConfig.name, deleted.tag);
  console.log("  drill: Durable Object class deleted (every object's storage)");
  stagingConfig = {
    ...stagingConfig,
    migrations: [...wipe.migrations, { tag: `drill-${run}-recreate`, new_sqlite_classes: ["WorkspaceRoom"] }],
  };
  await redeployStaging();
  // The wipe Worker answers 503 to everything, and a new version takes a
  // moment to replace it everywhere: wait until it is gone for good.
  let streak = 0;
  for (let waited = 0; streak < 10; waited += 1000) {
    if (waited > 180_000) throw new Error("the wipe Worker kept answering after the redeploy");
    const status = await fetch(`${base}/status`).then((response) => response.status).catch(() => 0);
    streak = status === 200 ? streak + 1 : 0;
    await sleep(1000);
  }
  console.log("  drill: class recreated, empty");
}

// ---- Worker -----------------------------------------------------------------

let dev = null;
let base = remote?.replace(/\/+$/, "");

async function startDev() {
  const port = await freePort();
  const log = [];
  dev = spawn(process.execPath, [join(project, "node_modules/@tapedb/tapedb/dist/cli.js"), "dev", "--port", String(port)], {
    cwd: project,
    detached: true,
    stdio: ["ignore", "pipe", "pipe"],
  });
  // TAPEDB_E2E_DEV_LOG=<file> keeps the dev server's output, for debugging a run.
  const keep = process.env.TAPEDB_E2E_DEV_LOG;
  const record = (chunk) => {
    log.push(String(chunk));
    if (keep) appendFileSync(keep, String(chunk));
  };
  dev.stdout.on("data", record);
  dev.stderr.on("data", record);
  for (let waited = 0; !log.join("").includes("Ready on"); waited += 250) {
    if (waited > 90_000 || dev.exitCode !== null) throw new Error(`tapedb dev did not start:\n${log.join("")}`);
    await sleep(250);
  }
  base = `http://127.0.0.1:${port}`;
}

async function stopDev() {
  if (!dev) return;
  try {
    process.kill(-dev.pid, "SIGTERM");
  } catch {
    // Already gone.
  }
  for (let waited = 0; dev.exitCode === null && waited < 10_000; waited += 100) await sleep(100);
  try {
    process.kill(-dev.pid, "SIGKILL");
  } catch {
    // Already gone.
  }
  dev = null;
}

function scenario(file) {
  return new Promise((resolveScenario) => {
    const started = Date.now();
    const child = spawn(process.execPath, [file], {
      cwd: project,
      env: { ...process.env, TAPEDB_URL: base },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let output = "";
    child.stdout.on("data", (chunk) => (output += chunk));
    child.stderr.on("data", (chunk) => (output += chunk));
    const timer = setTimeout(() => child.kill("SIGKILL"), bench ? 3_600_000 : 300_000);
    child.on("exit", (code) => {
      clearTimeout(timer);
      resolveScenario({ ok: code === 0, ms: Date.now() - started, output });
    });
  });
}

// ---- Drills (local only) -------------------------------------------------------

// Fresh per run: a deployed staging Worker keeps earlier runs' workspaces.
const WORKSPACE = randomUUID();

async function client() {
  const { createClient } = await import(join(project, "node_modules/@tapedb/tapedb/dist/index.js"));
  const { s } = await import(join(project, "common.mjs"));
  return createClient({ schema: s, url: base, workspace: WORKSPACE });
}

async function exported(db) {
  let records = [];
  try {
    // A workspace restoring from R2 answers 503 until it is complete.
    for (const deadline = Date.now() + 180_000; ; ) {
      try {
        records = [];
        for await (const record of db.$export()) records.push(record);
        break;
      } catch (error) {
        if (error?.status !== 503 || Date.now() > deadline) throw error;
        await new Promise((resolve) => setTimeout(resolve, 2_000));
      }
    }
  } catch (error) {
    // Show what the server said, not only the status.
    const { token } = await (
      await fetch(`${base}/_tapedb/claim`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ workspaceId: WORKSPACE }) })
    ).json();
    const raw = await fetch(`${base}/engine/workspaces/${WORKSPACE}/export`, { headers: { authorization: `Bearer ${token}` } });
    const status = await fetch(`${base}/engine/workspaces/${WORKSPACE}/status`, { headers: { authorization: `Bearer ${token}` } });
    throw new Error(`${error.message} Now: export ${raw.status} ${(await raw.text()).slice(0, 600)}; status ${status.status} ${(await status.text()).slice(0, 600)}`);
  }
  const end = records.at(-1);
  assert.equal(end.type, "end", "export ended without an end line");
  return {
    end,
    rows: records.filter((record) => record.type === "row").map((record) => JSON.stringify(record)).sort(),
    files: records.filter((record) => record.type === "file").map((record) => record.file.path),
  };
}

/**
 * Waits until a workspace's log has reached R2 up to its last write (and,
 * with `snapshot`, until a snapshot exists), from the room's own status, so
 * a drill never wipes storage that is still only local.
 */
async function durable(workspaceId, { snapshot = false } = {}) {
  const deadline = Date.now() + 300_000;
  for (;;) {
    const { token } = await (
      await fetch(`${base}/_tapedb/claim`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ workspaceId }) })
    ).json();
    const status = await (await fetch(`${base}/engine/workspaces/${workspaceId}/status`, { headers: { authorization: `Bearer ${token}` } })).json();
    const state = status.durability;
    if (state && state.flushedSeq >= state.seq && (!snapshot || state.snapshotSeq > 0)) return state;
    if (Date.now() > deadline) throw new Error(`workspace ${workspaceId} is not durable in R2: ${JSON.stringify(state ?? status)}`);
    await sleep(2000);
  }
}

async function transact(body) {
  const { token } = await (
    await fetch(`${base}/_tapedb/claim`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ workspaceId: WORKSPACE }) })
  ).json();
  const response = await fetch(`${base}/engine/workspaces/${WORKSPACE}/transact`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
    body: JSON.stringify(body),
  });
  return response.json();
}

/**
 * Seeds past a snapshot, lets the durability alarm flush and snapshot, rebuilds a
 * referenced table through a migration, then wipes the Durable Object's storage and
 * checks it comes back from R2 identical: every row, the file index, receipts, the sequence.
 */
/**
 * The shards drill, against workerd: a second project with a schema whose
 * rows can be placed (the scenarios' schema links models that are not placed
 * together, which a split refuses). It splits a workspace twice with
 * `tapedb shards split`, then checks reads across shards, a transaction
 * across shards that commits, one that is refused and leaves nothing, and
 * the joined export. This is the only place the shard code runs on real
 * Durable Objects: calls between objects, R2's conditional writes, and
 * SQLite transactions inside transactions.
 */
/**
 * The on-sale drill (scripts/onsale.mjs) at a size workerd on one machine
 * runs in a couple of minutes: holds, payments, expiries and splits under
 * load, with every seat accounted for at the end. The full size runs on
 * Cloudflare (bench/onsale/README.md).
 */
async function onsaleDrill() {
  await stopDev();
  const cli = join(project, "node_modules/@tapedb/tapedb/dist/cli.js");
  const dir = join(project, "onsale");
  mkdirSync(dir, { recursive: true });
  run(process.execPath, [cli, "init", "--r2", "--dir", dir, "--no-install", "--no-start"], { cwd: project });
  // ONSALE_KEYED=1: orders partitioned by section, holds keyed by section.
  writeFileSync(join(dir, "tapedb.schema.ts"), readFileSync(join(root, `bench/onsale/${process.env.ONSALE_KEYED === "1" ? "tapedb.keyed.schema.ts" : "tapedb.schema.ts"}`), "utf8"));
  run(process.execPath, [cli, "migrate", "dev", "--dir", dir, "--name", "onsale", "--accept-data-loss"], { cwd: project });
  const port = await freePort();
  const log = [];
  dev = spawn(process.execPath, [cli, "dev", "--dir", dir, "--port", String(port)], { cwd: project, detached: true, stdio: ["ignore", "pipe", "pipe"] });
  dev.stdout.on("data", (chunk) => log.push(String(chunk)));
  dev.stderr.on("data", (chunk) => log.push(String(chunk)));
  for (let waited = 0; !log.join("").includes("Ready on"); waited += 250) {
    if (waited > 90_000 || dev.exitCode !== null) throw new Error(`tapedb dev (onsale) did not start:\n${log.join("")}`);
    await sleep(250);
  }
  const { runOnsale } = await import(pathToFileURL(join(root, "scripts/onsale.mjs")).href);
  const lines = [];
  try {
    const report = await runOnsale({
      url: `http://127.0.0.1:${port}`,
      sections: Number(process.env.ONSALE_SECTIONS ?? 40), seats: Number(process.env.ONSALE_SEATS ?? 50),
      buyers: Number(process.env.ONSALE_BUYERS ?? 3_000), minutes: Number(process.env.ONSALE_MINUTES ?? 1),
      concurrency: Number(process.env.ONSALE_CONCURRENCY ?? 200), hold: 8, pay: 0.6, splits: 2,
      colocate: process.env.ONSALE_COLOCATE === "1",
      keyed: process.env.ONSALE_KEYED === "1",
      log: (line) => lines.push(line),
    });
    console.log(`  drill: on-sale on workerd: ${report.seats} seats, ${report.buyers} buyers in ${report.buyingSeconds} s, ${report.counts.held} holds (hold p50 ${report.hold.p50} ms, p99 ${report.hold.p99} ms), ${report.counts.seatsSold} seats sold, ${report.counts.expiredBeforePay} paid too late, ${report.splits.filter((split) => split.ok).length} splits under load, ${report.shards} shards; every seat accounted for`);
  } catch (error) {
    throw new Error(`${error instanceof Error ? error.message : String(error)}\n${lines.join("\n")}\n--- tapedb dev ---\n${log.join("").split("\n").slice(-40).join("\n")}`);
  }
}

async function shardsDrill() {
  await stopDev();
  const cli = join(project, "node_modules/@tapedb/tapedb/dist/cli.js");
  const dir = join(project, "shards");
  mkdirSync(dir, { recursive: true });
  run(process.execPath, [cli, "init", "--r2", "--dir", dir, "--no-install", "--no-start"], { cwd: project });
  const source = `import { model, role, schema, sqlQuery, t } from "@tapedb/tapedb/schema";
export default schema({
  spot: model({ aisle: t.string(), number: t.number() }).access({ read: role("guest") }),
  account: model({ owner: t.string(), balance: t.number().default(0), entries: t.hasMany("entry") }),
  entry: model({ amount: t.number(), account: t.belongsTo("account", { onDelete: "cascade" }) }).partitionBy("account"),
  show: model({ name: t.string(), seats: t.stock() }),
  seat: model({ section: t.string(), number: t.number(), status: t.string() }).partitionBy("section"),
  post: model({ feed: t.string(), body: t.string(), at: t.number() }).partitionBy("feed", { buckets: 8 }),
  ticket: model({ buyer: t.string(), show: t.string() }),
  member: model({ email: t.string().unique(), name: t.string() }),
  pass: model({ eventId: t.string().index({ global: true }), n: t.number() }),
}, {
  queries: {
    spots: sqlQuery({
      role: "guest",
      params: { aisle: t.string() },
      returns: { id: t.string(), number: t.number() },
      sql: "SELECT id, number FROM spot WHERE aisle = :aisle ORDER BY number",
      published: { every: 1 },
      shards: { merge: { orderBy: { number: "asc" } } },
    }),
  },
});
`;
  writeFileSync(join(dir, "tapedb.schema.ts"), source);
  // Relays from the fourth socket on a shard, so the drill reaches them with a handful of clients.
  const workerFile = join(dir, "worker.ts");
  writeFileSync(workerFile, readFileSync(workerFile, "utf8").replace("  devClaims: true,", "  devClaims: true,\n  live: { relayAt: 3, relays: 2 },"));
  writeFileSync(join(dir, "schema.mjs"), source.replace("export default schema(", "export const s = schema("));
  run(process.execPath, [cli, "migrate", "dev", "--dir", dir, "--name", "shards", "--accept-data-loss"], { cwd: project });

  const port = await freePort();
  const log = [];
  dev = spawn(process.execPath, [cli, "dev", "--dir", dir, "--port", String(port)], { cwd: project, detached: true, stdio: ["ignore", "pipe", "pipe"] });
  dev.stdout.on("data", (chunk) => log.push(String(chunk)));
  dev.stderr.on("data", (chunk) => log.push(String(chunk)));
  for (let waited = 0; !log.join("").includes("Ready on"); waited += 250) {
    if (waited > 90_000 || dev.exitCode !== null) throw new Error(`tapedb dev (shards) did not start:\n${log.join("")}`);
    await sleep(250);
  }
  const url = `http://127.0.0.1:${port}`;
  try {
    const { createClient } = await import(join(project, "node_modules/@tapedb/tapedb/dist/index.js"));
    const { s } = await import(pathToFileURL(join(dir, "schema.mjs")).href);
    const workspace = randomUUID();
    const db = createClient({ schema: s, url, workspace });
    const ids = Array.from({ length: 300 }, (_, n) => `acct-${String(n).padStart(3, "0")}`);
    for (let start = 0; start < ids.length; start += 100) {
      await db.$transaction(ids.slice(start, start + 100).map((id) => db.account.create({ data: { id, owner: "drill", balance: 1 } })));
    }
    await db.$transaction(ids.slice(0, 50).map((id) => db.entry.create({ data: { amount: 5, account: { connect: id } } })));

    const shards = (...more) => run(process.execPath, [cli, "shards", ...more, "--workspace", workspace, "--url", url], { cwd: project });
    assert.match(shards("split"), /Split done: \d+ rows moved to .*\.s1; directory epoch 1/);
    // The second split runs while writes land: the copy holds none, and the
    // last step holds them only for moments (the client retries those).
    const claim = await (await fetch(`${url}/_tapedb/claim`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ workspaceId: workspace }) })).json();
    let splitting = true;
    const during = [];
    const writer = (async () => {
      for (let n = 0; splitting || n < 60; n += 1) {
        const id = `during-${String(n).padStart(4, "0")}`;
        await db.account.create({ data: { id, owner: "during", balance: n } });
        during.push(id);
        if (n % 5 === 0) await db.account.update({ where: { id: ids[n % ids.length] }, data: { balance: 100 + n } });
      }
    })();
    const second = await (await fetch(`${url}/engine/workspaces/${workspace}/shards/split`, { method: "POST", headers: { authorization: `Bearer ${claim.token}`, "content-type": "application/json" }, body: JSON.stringify({ shard: `${workspace}.s1` }) })).json();
    splitting = false;
    await writer;
    assert.equal(second.ok, true, JSON.stringify(second));
    assert.equal(second.epoch, 2);
    assert.match(shards(), /3 shard\(s\), directory epoch 2/);
    assert.equal(await db.account.count({ where: { owner: "during" } }), during.length);
    await db.account.deleteMany({ where: { owner: "during" } });
    await db.account.updateMany({ where: { owner: "drill" }, data: { balance: 1 } });

    // Reads across three shards: every row once, in order, children with their parent.
    assert.equal(await db.account.count(), 300);
    assert.deepEqual((await db.account.findMany({ orderBy: { id: "asc" }, take: 300 })).map((row) => row.id), ids);
    assert.equal(await db.entry.count(), 50);
    const withEntries = await db.account.findMany({ where: { id: { in: ids.slice(0, 50) } }, include: { entries: true }, take: 50 });
    assert.equal(withEntries.every((row) => row.entries.length === 1), true);

    // A transaction across shards commits everywhere.
    const fresh = Array.from({ length: 40 }, (_, n) => `fresh-${n}`);
    await db.$transaction(fresh.map((id) => db.account.create({ data: { id, owner: "tx", balance: 2 } })));
    assert.equal(await db.account.count({ where: { owner: "tx" } }), 40);
    // One that a shard refuses (an id that exists) leaves nothing on any shard.
    const doomed = Array.from({ length: 40 }, (_, n) => `doomed-${n}`);
    await assert.rejects(db.$transaction([...doomed.map((id) => db.account.create({ data: { id, owner: "doomed" } })), db.account.create({ data: { id: ids[7], owner: "doomed" } })]));
    assert.equal(await db.account.count({ where: { owner: "doomed" } }), 0);
    // Nothing is left locked: ordinary writes land on every shard.
    await Promise.all(Array.from({ length: 30 }, (_, n) => db.account.create({ data: { id: `after-${n}`, owner: "after" } })));
    assert.equal(await db.account.count(), 370);

    // Counting in the transaction: 30 left, 80 buyers at once, 30 get one.
    await db.account.create({ data: { id: "stock", owner: "stock", balance: 30 } });
    const buys = await Promise.allSettled(Array.from({ length: 80 }, () => db.account.update({ where: { id: "stock" }, data: { balance: { decrement: 1, min: 0 } } })));
    assert.equal(buys.filter((buy) => buy.status === "fulfilled").length, 30);
    assert.equal((await db.account.findUnique({ where: { id: "stock" } })).balance, 0);
    await db.account.delete({ where: { id: "stock" } });

    // A quantity kept as pools: 200 seats, 500 buyers at once on three
    // shards, each buying in the transaction that writes their ticket. No
    // seat is sold twice, and every seat is sold in the end.
    await db.show.create({ data: { id: "gig", name: "Gig", seats: 200 } });
    const buy = (n) => db.$transaction([db.ticket.create({ data: { id: `ticket-${n}`, buyer: `buyer-${n}`, show: "gig" } }), db.show.update({ where: { id: "gig" }, data: { seats: { decrement: 1 } } })]);
    const rush = await Promise.allSettled(Array.from({ length: 500 }, (_, n) => buy(n)));
    let seated = rush.filter((result) => result.status === "fulfilled").length;
    assert.equal(seated <= 200, true, `sold ${seated} of 200`);
    assert.equal(await db.ticket.count(), seated);
    assert.equal((await db.show.stock({ id: "gig" })).left, 200 - seated);
    const rushed = seated;
    for (let n = 500; seated < 200 && n < 900; n += 1) {
      try { await buy(n); seated += 1; } catch { await sleep(600); }
    }
    assert.equal(seated, 200);
    await sleep(600);
    await assert.rejects(buy(1000));
    assert.equal(await db.ticket.count(), 200);
    assert.deepEqual(await db.show.stock({ id: "gig" }), { left: 0, moving: 0, held: 0 });
    assert.throws(() => db.show.update({ where: { id: "gig" }, data: { seats: 50 } }), /cannot be set/);
    await db.show.update({ where: { id: "gig" }, data: { seats: { increment: 5 } } });
    assert.equal((await db.show.stock({ id: "gig" })).left, 5);
    // One busy feed, bucketed: written on every shard, read back in order, live.
    const live = db.post.findMany({ where: { feed: "main" }, orderBy: { at: "desc" }, take: 10 });
    let liveRows = null;
    let relayed = 0;
    const stop = live.subscribe((state) => { if (state.data) liveRows = state.data.map((row) => row.at); });
    await Promise.all(Array.from({ length: 90 }, (_, n) => db.post.create({ data: { feed: "main", body: `post ${n}`, at: n } })));
    assert.equal(await db.post.count({ where: { feed: "main" } }), 90);
    const newest = [89, 88, 87, 86, 85, 84, 83, 82, 81, 80];
    assert.deepEqual((await db.post.findMany({ where: { feed: "main" }, orderBy: { at: "desc" }, take: 10 })).map((row) => row.at), newest);
    // The live query follows the shards it reads and shows the same ten.
    for (let waited = 0; JSON.stringify(liveRows) !== JSON.stringify(newest) && waited < 5000; waited += 100) await sleep(100);
    stop();
    assert.deepEqual(liveRows, newest);
    const first = (await db.post.findMany({ where: { feed: "main", at: 0 } }))[0];
    await db.post.update({ where: { id: first.id, feed: "main" }, data: { body: "edited" } });
    assert.equal((await db.post.findUnique({ where: { id: first.id } })).body, "edited");

    // Viewers past the third socket of a shard are served by relays, over
    // real Durable Object sockets: each sees every change, and the shard runs
    // the query for the relays, not for each viewer.
    {
      const room = randomUUID();
      const watchers = Array.from({ length: 12 }, () => createClient({ schema: s, url, workspace: room }));
      const seen = watchers.map(() => null);
      const stops = watchers.map((watcher, n) => watcher.post.findMany({ where: { feed: "live" }, orderBy: { at: "asc" } }).subscribe((state) => { if (state.data) seen[n] = state.data.map((row) => row.at); }));
      for (let waited = 0; seen.some((rows) => rows === null) && waited < 10_000; waited += 100) await sleep(100);
      assert.equal(seen.every((rows) => Array.isArray(rows) && rows.length === 0), true, JSON.stringify(seen));
      const writer = createClient({ schema: s, url, workspace: room });
      for (let n = 0; n < 3; n += 1) await writer.post.create({ data: { feed: "live", body: `live ${n}`, at: n } });
      for (let waited = 0; seen.some((rows) => JSON.stringify(rows) !== "[0,1,2]") && waited < 10_000; waited += 100) await sleep(100);
      assert.deepEqual(seen, watchers.map(() => [0, 1, 2]));
      const { token } = await (await fetch(`${url}/_tapedb/claim`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ workspaceId: room }) })).json();
      const metrics = await (await fetch(`${url}/engine/workspaces/${room}/metrics`, { headers: { authorization: `Bearer ${token}` } })).json();
      assert.equal(metrics.metrics.counters["sockets.relayed"] >= 9, true, JSON.stringify(metrics.metrics.counters));
      for (const stop of stops) stop();
      for (const watcher of [...watchers, writer]) watcher.$close();
      relayed = metrics.metrics.counters["sockets.relayed"];
    }

    // A split moves rows, not pools: the quantity is the same after it, and still sells.
    assert.match(shards("split"), /directory epoch 3/);
    assert.equal((await db.show.stock({ id: "gig" })).left, 5);
    for (let n = 2000; n < 2005; n += 1) await buy(n);
    await sleep(600);
    await assert.rejects(buy(2005));
    assert.deepEqual(await db.show.stock({ id: "gig" }), { left: 0, moving: 0, held: 0 });
    assert.equal(await db.ticket.count(), 205);

    // One export of the whole workspace.
    const { token } = await (await fetch(`${url}/_tapedb/claim`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ workspaceId: workspace }) })).json();
    const text = await (await fetch(`${url}/engine/workspaces/${workspace}/export`, { headers: { authorization: `Bearer ${token}` } })).text();
    const lines = text.split("\n").filter(Boolean).map((line) => JSON.parse(line));
    assert.equal(lines[0].shards, 4);
    assert.equal(lines.filter((line) => line.type === "row" && line.model === "account").length, 370);
    assert.equal(lines.filter((line) => line.type === "row" && line.model === "post").length, 90);
    assert.equal(lines.at(-1).consistent, true);
    // The quantity is carried whole in its row, and the shards' pools are not exported.
    assert.equal(lines.find((line) => line.type === "row" && line.model === "show").data.seats, 0);
    assert.equal(lines.some((line) => line.model === "$stock"), false);
    // A unique value across shards: forty writers on every shard, five emails, five rows.
    const emails = Array.from({ length: 5 }, (_, n) => `drill${n}@unique.test`);
    const signups = await Promise.allSettled(Array.from({ length: 40 }, (_, n) => db.member.create({ data: { email: emails[n % 5], name: `m${n}` } })));
    const joined = signups.filter((result) => result.status === "fulfilled").length;
    assert.equal(joined, 5, JSON.stringify(signups.filter((result) => result.status === "rejected").map((result) => String(result.reason?.code ?? result.reason)).slice(0, 5)));
    assert.equal(signups.filter((result) => result.status === "rejected").every((result) => /unique/.test(String(result.reason?.code ?? result.reason?.message ?? result.reason))), true);
    const members = await db.member.findMany({ where: { email: { in: emails } } });
    assert.equal(members.length, 5);
    assert.equal(new Set(members.map((row) => row.email)).size, 5);

    // A global index: reads of one event find its passes on whichever shards hold them.
    await db.$transaction(Array.from({ length: 60 }, (_, n) => db.pass.create({ data: { eventId: `ev-${n % 3}`, n } })));
    for (let event = 0; event < 3; event += 1) {
      const passes = await db.pass.findMany({ where: { eventId: `ev-${event}` }, orderBy: { n: "asc" } });
      assert.deepEqual(passes.map((row) => row.n), Array.from({ length: 20 }, (_, n) => n * 3 + event));
    }
    const moved = (await db.pass.findMany({ where: { eventId: "ev-0" }, take: 1 }))[0];
    await db.pass.update({ where: { id: moved.id }, data: { eventId: "ev-9" } });
    assert.equal((await db.pass.findMany({ where: { eventId: "ev-0" } })).length, 19);
    assert.equal((await db.pass.findMany({ where: { eventId: "ev-9" } })).length, 1);

    // A published view: no claim, one run per interval, the edge cache between.
    await db.$transaction(Array.from({ length: 20 }, (_, n) => db.spot.create({ data: { aisle: "A", number: n } })));
    const viewUrl = `${url}/engine/workspaces/${workspace}/views/spots?aisle=A`;
    let viewed = null;
    for (let waited = 0; waited < 60_000; waited += 1000) {
      const response = await fetch(viewUrl);
      if (response.status === 200) { viewed = response; break; }
      assert.equal(response.status, 404, await response.text());
      await sleep(1000);
    }
    assert.ok(viewed, "the view never answered");
    let viewBody = await viewed.json();
    for (let waited = 0; viewBody.data.rows.length < 20 && waited < 5000; waited += 500) { await sleep(1100); viewBody = await (await fetch(viewUrl)).json(); }
    assert.deepEqual(viewBody.data.rows.map((row) => row.number), Array.from({ length: 20 }, (_, n) => n));
    const etag = (await fetch(viewUrl)).headers.get("etag");
    const crowd = await Promise.all(Array.from({ length: 50 }, () => fetch(viewUrl, { headers: { "if-none-match": etag } })));
    assert.equal(crowd.every((response) => response.status === 304 || response.status === 200), true);
    const sources = crowd.map((response) => response.headers.get("x-tapedb-view"));
    assert.equal(sources.filter((source) => source === "hit").length >= 40, true, JSON.stringify(sources));
    assert.equal((await fetch(`${url}/engine/workspaces/${randomUUID()}/views/spots?aisle=A`)).status, 404);
    // Sixteen shards (ADR 0002, phase 1's check): the widest range split
    // each time, then every check again across all of them.
    const ranges = async () => (await (await fetch(`${url}/engine/workspaces/${workspace}/shards`, { headers: { authorization: `Bearer ${token}` } })).json()).ranges;
    for (let count = new Set((await ranges()).map((range) => range.shard)).size; count < 16; count += 1) {
      const list = await ranges();
      let widest = list[0];
      let width = -1;
      list.forEach((range, index) => {
        const span = (list[index + 1]?.from ?? 2 ** 32) - range.from;
        if (span > width) { width = span; widest = range; }
      });
      assert.match(shards("split", "--shard", widest.shard), /Split done/);
    }
    assert.match(shards(), /16 shard\(s\)/);
    // Every row once, in order, children with their parents.
    assert.equal(await db.account.count(), 370);
    assert.deepEqual((await db.account.findMany({ where: { owner: "drill" }, orderBy: { id: "asc" }, take: 300 })).map((row) => row.id), ids);
    assert.equal(await db.entry.count(), 50);
    assert.equal((await db.account.findMany({ where: { id: { in: ids.slice(0, 50) } }, include: { entries: true }, take: 50 })).every((row) => row.entries.length === 1), true);
    assert.equal(await db.post.count({ where: { feed: "main" } }), 90);
    assert.deepEqual((await db.post.findMany({ where: { feed: "main" }, orderBy: { at: "desc" }, take: 10 })).map((row) => row.at), newest);
    // A transaction over rows on every shard commits on all of them; one that a shard refuses, on none.
    const wide = Array.from({ length: 160 }, (_, n) => `wide-${n}`);
    await db.$transaction(wide.map((id) => db.account.create({ data: { id, owner: "wide", balance: 3 } })));
    assert.equal(await db.account.count({ where: { owner: "wide" } }), 160);
    await assert.rejects(db.$transaction([...Array.from({ length: 160 }, (_, n) => db.account.create({ data: { id: `nope-${n}`, owner: "nope" } })), db.account.create({ data: { id: ids[3], owner: "nope" } })]));
    assert.equal(await db.account.count({ where: { owner: "nope" } }), 0);
    // The quantity still sells once per seat, from all sixteen.
    await db.show.update({ where: { id: "gig" }, data: { seats: { increment: 32 } } });
    const sixteenRush = await Promise.allSettled(Array.from({ length: 96 }, (_, n) => buy(3000 + n)));
    let sold16 = sixteenRush.filter((result) => result.status === "fulfilled").length;
    for (let n = 3100; sold16 < 32 && n < 3400; n += 1) {
      try { await buy(n); sold16 += 1; } catch { await sleep(600); }
    }
    assert.equal(sold16, 32);
    await sleep(600);
    await assert.rejects(buy(3500));
    assert.deepEqual(await db.show.stock({ id: "gig" }), { left: 0, moving: 0, held: 0 });
    assert.equal(await db.ticket.count(), 237);
    // A seat sold only while it is free: forty buyers at once, one wins, the rest write nothing.
    await db.seat.create({ data: { id: "S-1", section: "S", number: 1, status: "free" } });
    const seatRush = await Promise.allSettled(Array.from({ length: 40 }, (_, n) => db.$transaction([
      db.seat.update({ where: { id: "S-1", section: "S", status: "free" }, data: { status: "sold" } }),
      db.ticket.create({ data: { id: `seat-ticket-${n}`, buyer: `seat-buyer-${n}`, show: "S-1" } }),
    ])));
    assert.equal(seatRush.filter((result) => result.status === "fulfilled").length, 1);
    assert.ok(seatRush.filter((result) => result.status === "rejected").every((result) => /check_failed/.test(String(result.reason?.code ?? result.reason?.message ?? result.reason))));
    assert.equal(await db.ticket.count({ where: { show: "S-1" } }), 1);
    // A count: no more than two of section S sold.
    await db.seat.create({ data: { id: "S-2", section: "S", number: 2, status: "free" } });
    await db.seat.create({ data: { id: "S-3", section: "S", number: 3, status: "free" } });
    const limited = (id) => db.$transaction([db.seat.check({ where: { section: "S", status: "sold" }, count: { max: 1 } }), db.seat.update({ where: { id, section: "S", status: "free" }, data: { status: "sold" } })]);
    await limited("S-2");
    await assert.rejects(limited("S-3"), /check_failed|More than|more than/);
    // A hold extended outlasts its first end.
    await db.show.update({ where: { id: "gig" }, data: { seats: { increment: 2 } } });
    // The gig was sold out, and the shards that remember it hear of the new seats in a notice gathered for 50 ms:
    // until then a hold that lands on one of them is refused.
    await sleep(600);
    await db.show.update({ where: { id: "gig" }, data: { seats: { decrement: 2, hold: { id: "long-checkout", for: "2s" } } } });
    await db.show.update({ where: { id: "gig" }, data: { seats: { extend: "long-checkout", for: "5m" } } });
    await sleep(3_000);
    assert.deepEqual(await db.show.stock({ id: "gig" }), { left: 0, moving: 0, held: 2 });
    await db.show.update({ where: { id: "gig" }, data: { seats: { release: "long-checkout" } } });
    assert.deepEqual(await db.show.stock({ id: "gig" }), { left: 2, moving: 0, held: 0 });
    // Unique across sixteen shards, and a global index read.
    const emails16 = Array.from({ length: 8 }, (_, n) => `sixteen${n}@unique.test`);
    const signups16 = await Promise.allSettled(Array.from({ length: 80 }, (_, n) => db.member.create({ data: { email: emails16[n % 8], name: `s${n}` } })));
    assert.equal(signups16.filter((result) => result.status === "fulfilled").length, 8);
    assert.equal((await db.member.findMany({ where: { email: { in: emails16 } } })).length, 8);
    assert.deepEqual((await db.pass.findMany({ where: { eventId: "ev-1" }, orderBy: { n: "asc" } })).map((row) => row.n), Array.from({ length: 20 }, (_, n) => n * 3 + 1));
    // One export, consistent across sixteen.
    const text16 = await (await fetch(`${url}/engine/workspaces/${workspace}/export`, { headers: { authorization: `Bearer ${token}` } })).text();
    const lines16 = text16.split("\n").filter(Boolean).map((line) => JSON.parse(line));
    assert.equal(lines16[0].shards, 16);
    assert.equal(lines16.filter((line) => line.type === "row" && line.model === "account").length, 530);
    assert.equal(lines16.at(-1).consistent, true);

    db.$close();
    console.log(`  drill: shards on workerd: two splits (one under ${during.length} writes, held ${second.fenceMs} ms), reads over three shards and again over sixteen, transactions across them, 200 seats sold once to 500 buyers (${rushed} in the rush), a bucketed feed on every shard, ${relayed} viewers through relays, a published view served from the cache, five of forty sign-ups with five emails kept unique across shards, reads through a global index, one export; at sixteen, one of forty buyers gets a seat that must be free, a count caps a section, and an extended hold outlasts its first end`);
  } catch (error) {
    console.log(log.join("").split("\n").slice(-40).join("\n"));
    throw error;
  }
}

async function drills() {
  const db = await client();
  const board = await db.board.create({ data: { id: "drill-board", name: "Drill" } });
  await db.column.create({ data: { id: "drill-col", name: "Todo", board: { connect: board.id } } });
  // More than one snapshot's worth of sequences, one transaction each.
  for (let start = 0; start < 1100; start += 50) {
    await Promise.all(Array.from({ length: 50 }, (_, n) => db.task.create({ data: { title: `t${start + n}`, column: { connect: "drill-col" } } })));
  }
  // Enough rows that one bulk write over them is a log entry in parts.
  for (let start = 0; start < 30_000; start += 1000) {
    await db.$transaction(Array.from({ length: 1000 }, (_, n) => db.task.create({ data: { title: `bulk${start + n}` } })));
  }
  const receipt = await transact({ txId: "drill-tx", clientTxId: "drill-receipt", ops: [{ op: "insert", namespace: "task", id: "drill-once", values: { title: "once", done: false } }] });
  assert.equal(receipt.ok, true, JSON.stringify(receipt));
  await db.$files.upload(new Blob(["drill"], { type: "text/plain" }), { path: "drill/file.txt" });
  // A second workspace, durable in R2 by the same wait, erased before the wipe.
  const { createClient } = await import(join(project, "node_modules/@tapedb/tapedb/dist/index.js"));
  const { s } = await import(join(project, "common.mjs"));
  const erasedId = randomUUID();
  const doomed = createClient({ schema: s, url: base, workspace: erasedId });
  for (let n = 0; n < 20; n += 1) await doomed.task.create({ data: { title: `erase-me-${n}` } });
  await doomed.$files.upload(new Blob(["erase me"], { type: "text/plain" }), { path: "erase/me.txt" });
  doomed.$close();
  console.log("  drill: seeded 31,103 rows (and a workspace to erase); waiting for the durability alarm to flush and snapshot");
  await durable(WORKSPACE, { snapshot: true });
  await durable(erasedId);
  // Writes after the snapshot, replayed from log segments on recovery.
  for (let n = 0; n < 5; n += 1) await db.task.create({ data: { title: `late${n}` } });
  // One transaction over every task: its log entry is larger than a row, so it
  // is stored in parts and flushed as its own object, then replayed part by part.
  assert.deepEqual(await db.task.updateMany({ where: {}, data: { done: true } }), { count: 31_106 });
  const flushed = await durable(WORKSPACE);
  console.log(`  drill: log in R2 through seq ${flushed.flushedSeq} (snapshot at ${flushed.snapshotSeq})`);
  db.$close();

  // Rebuild of a referenced table (board <- column, cascade) with data in it.
  if (deployName) {
    writeFileSync(join(project, "tapedb.schema.ts"), schemaSource.replace("name: t.string(),\n    columns", 'name: t.string().default("untitled"),\n    columns'));
    run(process.execPath, [join(project, "node_modules/@tapedb/tapedb/dist/cli.js"), "migrate", "dev", "--name", "board_default"], { cwd: project });
    await redeployStaging();
  } else {
    await stopDev();
    writeFileSync(join(project, "tapedb.schema.ts"), schemaSource.replace("name: t.string(),\n    columns", 'name: t.string().default("untitled"),\n    columns'));
    run(process.execPath, [join(project, "node_modules/@tapedb/tapedb/dist/cli.js"), "migrate", "dev", "--name", "board_default"], { cwd: project });
    await startDev();
  }
  const migrated = await client();
  assert.deepEqual(await migrated.column.findMany({ select: { id: true, boardId: true } }), [{ id: "drill-col", boardId: "drill-board" }]);
  assert.equal(await migrated.task.count({ where: { columnId: "drill-col" } }), 1100);
  const before = await exported(migrated);
  migrated.$close();
  console.log(`  drill: referenced table rebuilt, children intact; export at seq ${before.end.seq}`);

  // Erase the second workspace. The wipe below removes its tombstone with
  // everything else, so after it the workspace must come back from R2 empty.
  run(process.execPath, [join(project, "node_modules/@tapedb/tapedb/dist/cli.js"), "erase", "--workspace", erasedId, "--confirm", erasedId, "--url", base], { cwd: project });

  // Wipe every Durable Object's storage; R2 stays.
  if (deployName) {
    await wipeStagingObjects();
  } else {
    await stopDev();
    const objects = join(project, ".wrangler/state/v3/do");
    assert.ok(existsSync(objects), "no local Durable Object state to wipe");
    for (const dir of readdirSync(objects)) rmSync(join(objects, dir), { recursive: true, force: true });
    await startDev();
  }

  const restored = await client();
  const after = await exported(restored);
  assert.equal(after.end.seq, before.end.seq, `sequence after recovery: ${after.end.seq}, before the wipe: ${before.end.seq}`);
  assert.deepEqual(after.files, before.files, "file index after recovery");
  assert.equal(after.rows.length, before.rows.length, `row count after recovery: ${after.rows.length}, before the wipe: ${before.rows.length}`);
  assert.deepEqual(after.rows, before.rows, "rows after recovery");
  const retry = await transact({ txId: "drill-tx-2", clientTxId: "drill-receipt", ops: [{ op: "insert", namespace: "task", id: "drill-once", values: { title: "once", done: false } }] });
  assert.deepEqual([retry.result?.seq, retry.result?.applied], [receipt.result.seq, 0], "receipt after recovery");
  const next = await restored.task.create({ data: { title: "after" } });
  assert.ok(next.id);
  restored.$close();

  console.log(`  drill: recovered ${after.rows.length} rows, ${after.files.length} file, seq ${after.end.seq}, receipt kept`);
  // Nothing of the erased workspace was left in R2 to recover from.
  const reborn = createClient({ schema: s, url: base, workspace: erasedId });
  const leftovers = await exported(reborn);
  reborn.$close();
  assert.deepEqual([leftovers.rows.length, leftovers.files.length, leftovers.end.seq], [0, 0, 0], "erased workspace after recovery");
  console.log("  drill: the erased workspace recovered with nothing: R2 held none of it");
}

// ---- Benchmark results --------------------------------------------------------

const benchResults = [];
const benchStarted = new Date();

/** The headline numbers of one measurement, for the console. */
function benchLine(metrics) {
  const parts = [];
  for (const [key, value] of Object.entries(metrics)) {
    if (typeof value === "number") parts.push(`${key} ${value}`);
    else if (value && typeof value === "object" && "p50" in value) parts.push(`${key} p50 ${value.p50} p95 ${value.p95} p99 ${value.p99}`);
  }
  return parts.join("  ");
}

/** Writes every measurement with what it was measured on. */
function writeBenchResults(file) {
  const target = deployName ? "deployed (--deploy)" : remote ? "deployed (--url)" : "local (tapedb dev, workerd)";
  const config = Object.fromEntries(
    Object.entries(process.env).filter(([key]) =>
      /^(SCALE|WRITE_|SUSTAIN_|QUERY_|SUBSCRIBERS|LIVE_|SUBS_|FANOUT_|DURABILITY_|MANY_|ACROSS_)/.test(key)
    )
  );
  const commit = spawnSync("git", ["rev-parse", "HEAD"], { cwd: root, encoding: "utf8" }).stdout?.trim() || null;
  const results = {
    tapedb: JSON.parse(readFileSync(join(root, "package.json"), "utf8")).version,
    commit,
    target,
    url: target.startsWith("local") ? null : base,
    jurisdiction: jurisdiction ?? null,
    startedAt: benchStarted.toISOString(),
    finishedAt: new Date().toISOString(),
    runner: { node: process.version, platform: process.platform, arch: process.arch, cpus: os.cpus().length, cpuModel: os.cpus()[0]?.model ?? null, memoryBytes: os.totalmem() },
    config,
    measurements: benchResults,
  };
  mkdirSync(dirname(resolve(file)), { recursive: true });
  writeFileSync(file, `${JSON.stringify(results, null, 2)}\n`);
  console.log(`bench: ${benchResults.length} measurements written to ${file}`);
}

// ---- Run --------------------------------------------------------------------

const scenarios = readdirSync(suite)
  .filter((file) => file.endsWith(".mjs") && file !== "common.mjs" && file !== "lib.mjs")
  .map((file) => file.replace(/\.mjs$/, ""))
  // The load run measures rather than checks, and takes a while: only on request.
  .filter(name => name !== "workspace-move" || !deployName && !remote)
  .filter((name) => (only === undefined ? bench || name !== "load" || deployName !== undefined : only.includes(name)))
  .sort();

let failed = 0;
try {
  if (deployName) {
    base = remote = await deployStaging(deployName);
  } else if (!remote) {
    await startDev();
  } else if (process.env.TAPEDB_DEV_CLAIMS_TOKEN) {
    // A Worker deployed with a gated dev claim route.
    await useDevToken(process.env.TAPEDB_DEV_CLAIMS_TOKEN);
  }
  if (deployName && stagingConfig?.vars?.TAPEDB_MOVE_FROM !== undefined) {
    const moved = await scenario("workspace-move.mjs");
    if (!moved.ok) throw new Error(`jurisdiction move drill failed: ${moved.output}`);
    console.log("ok   jurisdiction move (none -> eu): rows, files and retry receipts kept; source erased");
    delete stagingConfig.vars.TAPEDB_MOVE_FROM;
    stagingConfig.r2_buckets = stagingConfig.r2_buckets.filter(bucket => !bucket.binding.endsWith("_FROM"));
    stagingConfig.durable_objects.bindings = stagingConfig.durable_objects.bindings.filter(binding => binding.name !== "WORKSPACE_FROM");
    await deployConfig(stagingConfig);
    await waitForStatus(base, 300_000);
  }
  console.log(`against ${base}`);
  for (const name of scenarios) {
    const result = await scenario(`${name}.mjs`);
    console.log(`${result.ok ? "ok  " : "FAIL"} ${name} (${result.ms} ms)`);
    if (bench) {
      for (const line of result.output.split("\n")) {
        if (!line.startsWith("BENCH ")) continue;
        const measurement = JSON.parse(line.slice(6));
        benchResults.push(measurement);
        console.log(`     ${measurement.workload}/${measurement.scenario} ${JSON.stringify(measurement.params)} ${benchLine(measurement.metrics)}`);
      }
    }
    if (result.ok && (name === "load" || name === "metrics")) console.log(result.output.split("\n").map((line) => `     ${line}`).join("\n"));
    if (!result.ok) {
      failed += 1;
      console.log(result.output.split("\n").map((line) => `     ${line}`).join("\n"));
    }
  }
  if (!bench && !deployName && !remote && (runDrills || args.includes("--shards-drill"))) {
    try {
      await shardsDrill();
      console.log("ok   shards drill");
    } catch (error) {
      failed += 1;
      console.log(`FAIL shards drill\n     ${error instanceof Error ? error.stack : String(error)}`);
    }
    await stopDev();
    if (runDrills) await startDev();
  }
  if (!bench && !deployName && !remote && (runDrills || args.includes("--onsale-drill"))) {
    try {
      await onsaleDrill();
      console.log("ok   on-sale drill");
    } catch (error) {
      failed += 1;
      console.log(`FAIL on-sale drill\n     ${error instanceof Error ? error.stack : String(error)}`);
    }
    await stopDev();
    if (runDrills) await startDev();
  }
  if (runDrills && !bench) {
    try {
      await drills();
      console.log("ok   drills");
    } catch (error) {
      failed += 1;
      console.log(`FAIL drills\n     ${error instanceof Error ? error.stack : String(error)}`);
    }
  }
} finally {
  await stopDev();
  if (!args.includes("--keep")) rmSync(project, { recursive: true, force: true });
}
if (bench && benchOut) writeBenchResults(benchOut);
console.log(failed === 0 ? "e2e: all passed" : `e2e: ${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
