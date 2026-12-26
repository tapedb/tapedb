import { expect, test } from "@playwright/test";

const workspace = "6f1c2f3e-6b1a-4c9a-9a6f-2f3e6b1a4c9a";
const other = "7f1c2f3e-6b1a-4c9a-9a6f-2f3e6b1a4c9a";

test("offline write survives a full page reload and replays the identical transaction", async ({ page, context }) => {
  await page.goto("/");
  await page.evaluate(async () => { (window as any).tapedb = await import("/client.js"); });
  await context.setOffline(true);
  const before = await page.evaluate(async (workspace) => {
    const { client, createOutbox, scopedOutboxName } = (window as any).tapedb;
    const db = client(workspace);
    const status = await db.transact([{ op: "insert", namespace: "task", id: "offline", values: { title: "kept after reload" } }]);
    db.close();
    return { status, entries: await createOutbox({ dbName: scopedOutboxName(location.origin, "browser-user") }).list(workspace) };
  }, workspace);
  expect(before.status).toBe("queued");
  expect(before.entries).toHaveLength(1);
  await context.setOffline(false);
  await page.reload();
  const sent = page.waitForRequest(request => request.url().endsWith("/transact"));
  await page.evaluate(async workspace => {
    const { client } = await import("/client.js");
    (window as any).db = client(workspace);
    await (window as any).db.flushOutbox();
  }, workspace);
  const replay = (await sent).postDataJSON();
  expect(replay).toMatchObject({
    txId: before.entries[0].txId, clientTxId: before.entries[0].clientTxId,
    issuedAt: before.entries[0].createdAt, ops: before.entries[0].ops,
  });
  await expect.poll(() => page.evaluate(async workspace => {
    const { createOutbox, scopedOutboxName } = await import("/client.js");
    return (await createOutbox({ dbName: scopedOutboxName(location.origin, "browser-user") }).list(workspace)).length;
  }, workspace)).toBe(0);
});

test("committed entries are isolated by workspace and removed durably", async ({ page }) => {
  await page.goto("/");
  const result = await page.evaluate(async ({ workspace, other }) => {
    const { createOutbox } = await import("/client.js");
    const outbox = createOutbox({ dbName: "workspace-test" });
    const entry = (id: string, workspaceId: string) => ({ clientTxId: id, txId: id, workspaceId, createdAt: 1, attempts: 1, ops: [] });
    await outbox.add(entry("a", workspace));
    await outbox.add(entry("b", other));
    const before = await outbox.list(workspace);
    await outbox.clear(workspace);
    const remaining = await createOutbox({ dbName: "workspace-test" }).list(other);
    await outbox.remove("b");
    return { before, remaining, after: await outbox.list(other), cleared: await outbox.list(workspace) };
  }, { workspace, other });
  expect(result.before.map((e: any) => e.clientTxId)).toEqual(["a"]);
  expect(result.remaining.map((e: any) => e.clientTxId)).toEqual(["b"]);
  expect(result.after).toEqual([]);
  expect(result.cleared).toEqual([]);
});

test("a transaction aborted after put succeeds does not lose the queued write", async ({ page }) => {
  await page.goto("/");
  const entries = await page.evaluate(async workspace => {
    const { createOutbox } = await import("/client.js");
    const outbox = createOutbox({ dbName: "abort-test" });
    const put = IDBObjectStore.prototype.put;
    IDBObjectStore.prototype.put = function (...args) {
      const request = put.apply(this, args as [any]);
      request.addEventListener("success", () => this.transaction.abort(), { once: true });
      return request;
    };
    try {
      await outbox.add({ clientTxId: "aborted", txId: "aborted", workspaceId: workspace, createdAt: 1, attempts: 1, ops: [] });
    } finally {
      IDBObjectStore.prototype.put = put;
    }
    return outbox.list(workspace);
  }, workspace);
  expect(entries.map((e: any) => e.clientTxId)).toEqual(["aborted"]);
});

test("saved reads: after a reload with no network the menu and the unsent sales are there", async ({ page, context }) => {
  await page.goto("/");
  await page.evaluate(async workspace => {
    const { till } = await import("/client.js");
    const db = till(workspace, { dish: [{ id: "d1", name: "Nasi" }], sale: [{ id: "s0", total: 1 }] });
    const seen: Record<string, boolean> = {};
    await new Promise<void>((resolve) => {
      const done = (name: string) => (state: any) => { if (state.data) seen[name] = true; if (seen.dish && seen.sale) resolve(); };
      db.dish.findMany({}).subscribe(done("dish"));
      db.sale.findMany({}).subscribe(done("sale"));
    });
    db.$close();
    // The two results reach the disk.
    await expect2(async () => {
      const request = indexedDB.open("tapedb-saved-reads");
      const opened: IDBDatabase = await new Promise((resolve) => { request.onsuccess = () => resolve(request.result); });
      const keys: unknown[] = await new Promise((resolve) => {
        const all = opened.transaction("reads").objectStore("reads").getAllKeys();
        all.onsuccess = () => resolve(all.result);
      });
      opened.close();
      return keys.length === 2;
    });
    async function expect2(done: () => Promise<boolean>) {
      for (let i = 0; i < 100; i += 1) { if (await done()) return; await new Promise((r) => setTimeout(r, 20)); }
      throw new Error("not saved");
    }
  }, workspace);
  // The app's own files come from a service worker on a real till; here the
  // server gives the script, and everything the client asks for fails.
  await page.reload();
  await page.evaluate(async () => { (window as any).tapedb = await import("/client.js"); });
  await context.setOffline(true);
  const offline = await page.evaluate(async workspace => {
    const db = (window as any).tapedb.till(workspace);
    const last = (query: any) => new Promise<any>((resolve) => { query.subscribe((state: any) => { if (state.data) resolve(state); }); });
    const menu = await last(db.dish.findMany({}));
    for (const n of [1, 2]) void db.sale.create({ data: { id: `s${n}`, total: n } }).then(() => {}, () => {});
    await new Promise((r) => setTimeout(r, 100));
    db.$close();
    const again = (window as any).tapedb.till(workspace);
    const sales = await last(again.sale.findMany({}));
    await again.$clearSavedReads();
    again.$close();
    return { menu, sales };
  }, workspace);
  expect(offline.menu).toMatchObject({ data: [{ id: "d1", name: "Nasi" }], stale: true, isLoading: false });
  expect(offline.sales.data.map((row: any) => row.id)).toEqual(["s0", "s1", "s2"]);
  await context.setOffline(false);
});
