/**
 * One export of a workspace with several shards (ADR 0002, step 5b).
 *
 * Each shard streams its own export. This joins them into one stream in the
 * same format, so `tapedb export`, `tapedb backup`, `restore` and `/import`
 * read it as they read a single shard's: one header, every row once, the
 * files, one end line.
 *
 * - The header is the control shard's, with the highest sequence of any
 *   shard: an import sets the destination's sequence from it, and every row's
 *   `updatedSeq` is at or below its own shard's.
 * - A replicated model (auth profiles) is on every shard, so its rows are
 *   taken from the control shard alone.
 * - Each shard's export is consistent on its own terms, at its own
 *   sequence. The joined export says `consistent` only when all of them are.
 *   Shards are not read at one instant: without transactions across shards
 *   no write spans two of them, so there is no state between them to tear.
 */

import { REPLICATED_MODELS } from "./read-fanout";

async function* linesOf(stream: ReadableStream<Uint8Array>): AsyncGenerator<string> {
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  let tail = "";
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      tail += decoder.decode(value, { stream: true });
      for (let at = tail.indexOf("\n"); at >= 0; at = tail.indexOf("\n")) {
        const line = tail.slice(0, at);
        tail = tail.slice(at + 1);
        if (line.trim()) yield line;
      }
    }
    if (tail.trim()) yield tail;
  } finally {
    await reader.cancel().catch(() => undefined);
  }
}

/** `streams[0]` is the control shard's export; the rest are the other shards'. */
export function mergeExports(streams: ReadableStream<Uint8Array>[]): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder();
  const lines = joined(streams.map(linesOf));
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      let text = "";
      for (let count = 0; count < 256; count += 1) {
        const next = await lines.next();
        if (next.done) {
          if (text) controller.enqueue(encoder.encode(text));
          controller.close();
          return;
        }
        text += next.value + "\n";
      }
      controller.enqueue(encoder.encode(text));
    },
    async cancel() {
      await lines.return(undefined);
    },
  });
}

async function* joined(shards: AsyncGenerator<string>[]): AsyncGenerator<string> {
  try {
    // Every shard's header first: the joined header needs the highest sequence.
    const headers: Record<string, unknown>[] = [];
    for (const shard of shards) {
      const first = await shard.next();
      const header = first.done ? null : (JSON.parse(first.value) as Record<string, unknown>);
      if (header?.type !== "header") {
        yield JSON.stringify(header?.type === "error" ? header : { type: "error", code: "storage_error", message: "A shard's export did not begin with a header." });
        return;
      }
      headers.push(header);
    }
    const seq = Math.max(...headers.map((header) => Number(header.seq) || 0));
    yield JSON.stringify({ ...headers[0], seq, shards: shards.length });

    let rows = 0;
    let consistent = true;
    const counts: Record<string, number> = {};
    for (const [index, shard] of shards.entries()) {
      let ended = false;
      for await (const text of shard) {
        const line = JSON.parse(text) as { type?: string; model?: string; consistent?: boolean };
        if (line.type === "error") { yield text; return; }
        if (line.type === "end") { ended = true; consistent &&= line.consistent === true; continue; }
        if (line.type === "row") {
          if (index > 0 && REPLICATED_MODELS.has(String(line.model))) continue;
          counts[String(line.model)] = (counts[String(line.model)] ?? 0) + 1;
          rows += 1;
        }
        yield text;
      }
      if (!ended) {
        yield JSON.stringify({ type: "error", code: "storage_error", message: "A shard's export stopped before its end line." });
        return;
      }
    }
    for (const model of (headers[0]!.models as string[] | undefined) ?? []) counts[model] ??= 0;
    yield JSON.stringify({ type: "end", startSeq: seq, seq, rows, counts, consistent });
  } finally {
    await Promise.all(shards.map((shard) => shard.return(undefined).catch(() => undefined)));
  }
}
