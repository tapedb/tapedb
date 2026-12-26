export { createOutbox, IndexedDbOutbox, scopedOutboxName } from "../../src/client/outbox";
import { createHeadlessClient } from "../../src/client/data-client";
import { createClient } from "../../src/model/client";
import { model, schema, t } from "../../src/schema";

const shop = schema({ dish: model({ name: t.string() }), sale: model({ total: t.number() }) });

/**
 * A till on the default stores. Its socket answers a subscription with `rows`
 * when there are any; without, neither the socket nor a claim ever answers.
 */
export function till(workspace: string, rows?: Record<string, unknown[]>) {
  return createClient({
    schema: shop, url: location.origin, workspace, userId: "browser-user",
    getToken: async () => {
      if (!rows) return new Promise<string>(() => {});
      return `e30.${btoa(JSON.stringify({ sub: "browser-user" }))}.test`;
    },
    savedReads: { models: ["dish", "sale"] },
  }, {
    createWebSocket: () => {
      const socket: any = { close() {} };
      const push = (message: unknown) => queueMicrotask(() => socket.onmessage?.({ data: JSON.stringify(message) }));
      socket.send = (text: string) => {
        const message = JSON.parse(text);
        if (message.type !== "query:subscribe") return;
        const [name] = Object.keys(message.query);
        push({ type: "query:data", id: message.id, seq: 1, data: { [name]: rows?.[name] ?? [] } });
      };
      queueMicrotask(() => { socket.onopen?.({}); push({ type: "session:ready", workspaceId: workspace, connections: 1 }); });
      return socket;
    },
  });
}

export function client(workspaceId: string) {
  return createHeadlessClient({
    workspaceId, apiUrl: location.origin, userId: "browser-user",
    getToken: async () => `e30.${btoa(JSON.stringify({ sub: "browser-user" }))}.test`,
  }, {
    createWebSocket: () => ({
      onopen: null, onclose: null, onmessage: null, onerror: null,
      send() {}, close() {},
    }),
  });
}
