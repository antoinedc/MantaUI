// How a conversation travels: the engine's own message records, cut into parts, put back together unchanged by the coordinator.
//
//   ordinal 0      the record without its `content` (role, model, tokens, finish, times …)
//   ordinal n ≥ 1  content[n - 1]
//
// A record without a `content` array (a user message, an idle marker) is one part. `messageSeq` is the record's place in its
// engine's session; a conversation that moved to another machine is ordered by era first (conversationReducer.mjs, `eraOf`). The payload is never interpreted here: `hello.opencode.records` names its format and the reader picks its decoder.

import { MAX_DEPTH } from "./constants.mjs";
import { tooDeep } from "./depth.mjs";

/** @returns {{ messageId:string, messageSeq:number, partId:string, ordinal:number, part:any }[]} */
export function splitRecord(record, messageSeq) {
  const base = { messageId: record.id, messageSeq };
  const part = (ordinal, value) => ({ ...base, partId: `${record.id}:${ordinal}`, ordinal, part: value });
  if (!Array.isArray(record.content)) return [part(0, record)];
  const { content } = record;
  return [part(0, { ...record, content: content.length }), ...content.map((c, i) => part(i + 1, c))];
}

/** The records of the given parts (any order), oldest first. A block that has not arrived yet is left out. */
export function joinRecords(parts) {
  const byMessage = new Map();
  for (const p of parts) {
    if (!byMessage.has(p.messageId)) byMessage.set(p.messageId, { era: p.writer?.era ?? 0, seq: p.messageSeq, parts: [] });
    byMessage.get(p.messageId).parts.push(p);
  }
  return [...byMessage.values()]
    .sort((a, b) => a.era - b.era || a.seq - b.seq)
    .map(({ parts: ps }) => {
      ps.sort((a, b) => a.ordinal - b.ordinal);
      if (ps[0].ordinal !== 0) return { id: ps[0].messageId, content: ps.map((p) => p.part) };
      const head = ps[0].part;
      return typeof head.content === "number" ? { ...head, content: ps.slice(1).map((p) => p.part) } : head;
    });
}

/** A part sits two levels down in its frame, so a joined one may be as deep as one that travelled whole. */
const PART_DEPTH = MAX_DEPTH - 2;

/** Cut one `conv.part` body whose payload is over `max` bytes into chunks (the payload's JSON text, in order). One that nests too deeply stays whole: `emit` refuses it. */
export function chunkPart(body, max = 512 * 1024) {
  const text = JSON.stringify(body.part);
  if (Buffer.byteLength(text) <= max || tooDeep(text, PART_DEPTH)) return [body];
  const step = Math.floor(max / 4); // worst case 4 bytes per character, and JSON-in-JSON escaping stays under the frame limit
  const pieces = [];
  for (let i = 0; i < text.length; i += step) pieces.push(text.slice(i, i + step));
  return pieces.map((piece, i) => ({ ...body, part: piece, chunk: i, of: pieces.length }));
}

/** The chunks of a part don't make a record (not JSON, or nested so deep that copying it would overflow). The core closes that worker's link; a store lets it through (its transaction rolls back). */
export class BadPart extends Error {}
export function joinChunks(pieces) {
  const text = pieces.join("");
  if (tooDeep(text, PART_DEPTH)) throw new BadPart("the chunks of a part nest too deeply");
  try {
    return JSON.parse(text);
  } catch {
    throw new BadPart("the chunks of a part are not JSON");
  }
}

/** What the box-wide lists need of a run's row (`runBrief` of the store). */
export const briefOf = (row) => ({ status: row.run.status, abandoned: Boolean(row.abandoned), parentId: row.params?.session?.parentId ?? null, title: row.params?.session?.title ?? null, folder: row.params?.workdir?.source === "local" });
