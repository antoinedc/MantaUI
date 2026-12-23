// How a conversation travels: the engine's own message records, cut into parts, put back together unchanged by the coordinator.
//
//   ordinal 0      the record without its `content` (role, model, tokens, finish, times …)
//   ordinal n ≥ 1  content[n - 1]
//
// A record without a `content` array (a user message, an idle marker) is one part. `messageSeq` is the record's place in the
// conversation. The payload is never interpreted here: `hello.opencode.records` names its format and the reader picks its decoder.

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
    if (!byMessage.has(p.messageId)) byMessage.set(p.messageId, { seq: p.messageSeq, parts: [] });
    byMessage.get(p.messageId).parts.push(p);
  }
  return [...byMessage.values()]
    .sort((a, b) => a.seq - b.seq)
    .map(({ parts: ps }) => {
      ps.sort((a, b) => a.ordinal - b.ordinal);
      if (ps[0].ordinal !== 0) return { id: ps[0].messageId, content: ps.map((p) => p.part) };
      const head = ps[0].part;
      return typeof head.content === "number" ? { ...head, content: ps.slice(1).map((p) => p.part) } : head;
    });
}

/** Cut one `conv.part` body whose payload is over `max` bytes into chunks (the payload's JSON text, in order). */
export function chunkPart(body, max = 512 * 1024) {
  const text = JSON.stringify(body.part);
  if (Buffer.byteLength(text) <= max) return [body];
  const step = Math.floor(max / 4); // worst case 4 bytes per character, and JSON-in-JSON escaping stays under the frame limit
  const pieces = [];
  for (let i = 0; i < text.length; i += step) pieces.push(text.slice(i, i + step));
  return pieces.map((piece, i) => ({ ...body, part: piece, chunk: i, of: pieces.length }));
}

export const joinChunks = (pieces) => JSON.parse(pieces.join(""));
