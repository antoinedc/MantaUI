// Anthropic prompt-cache simulation over recorded request bodies (docs: https://docs.anthropic.com/en/docs/build-with-claude/prompt-caching).
//
// The rule it models: an entry is WRITTEN only at a `cache_control` breakpoint, keyed by everything before it (system, then messages, block by
// block); a request READS the longest entry it matches by looking back at most 20 positions from each of its own breakpoints (a run of
// tool_use / tool_result blocks counts as one position). A byte changed in an earlier block therefore makes every entry past it miss.
// OpenCode 2.0.30 puts one message breakpoint on the newest message, so an edit to a message already sent costs the whole conversation.
//
// `simulate(bodies)` → one row per request, in order: { total, read, written, wroteTo, bps, msgBps }, sizes in bytes of the JSON of the blocks.
//   read     the size of the longest cached prefix this request found
//   wroteTo  the size of the prefix its last breakpoint caches (what the NEXT request should be able to read)
//   written  what this request had to write again: wroteTo - read
//   msgBps   how many of its breakpoints sit on a message (OpenCode: one, on the newest)
import { createHash } from "node:crypto";

const strip = (b) => {
  const { cache_control, ...rest } = b;
  return rest;
};

function flatten(body) {
  const blocks = [];
  for (const b of body.system ?? []) blocks.push({ v: strip(b), bp: !!b.cache_control, kind: b.type });
  for (const m of body.messages ?? []) {
    const parts = typeof m.content === "string" ? [{ type: "text", text: m.content }] : m.content;
    for (const p of parts) blocks.push({ v: { role: m.role, ...strip(p) }, bp: !!p.cache_control, kind: p.type });
  }
  return blocks;
}

export function simulate(bodies) {
  const store = new Set();
  const rows = [];
  for (const body of bodies) {
    const blocks = flatten(body);
    const h = createHash("sha256");
    const hashes = [];
    const sizes = [];
    let size = 0;
    for (const b of blocks) {
      const s = JSON.stringify(b.v);
      h.update(s);
      hashes.push(h.copy().digest("hex"));
      size += s.length;
      sizes.push(size);
    }
    // positions: a run of tool_use / tool_result blocks is one position
    const pos = [];
    for (let i = 0; i < blocks.length; i++) {
      const k = blocks[i].kind;
      if ((k === "tool_use" || k === "tool_result") && i > 0 && blocks[i - 1].kind === k) {
        pos[pos.length - 1] = i;
        continue;
      }
      pos.push(i);
    }
    const bps = blocks.map((b, i) => (b.bp ? i : -1)).filter((i) => i >= 0);
    let read = 0;
    for (const bp of bps) {
      const pi = pos.findIndex((p) => p >= bp);
      for (let k = pi, n = 0; k >= 0 && n < 20; k--, n++) {
        const at = Math.min(pos[k], bp);
        if (store.has(hashes[at])) {
          read = Math.max(read, sizes[at]);
          break;
        }
      }
    }
    const wroteTo = bps.length ? sizes[Math.max(...bps)] : 0;
    for (const bp of bps) store.add(hashes[bp]);
    rows.push({ total: sizes.at(-1) ?? 0, read, written: Math.max(0, wroteTo - read), wroteTo, bps: bps.length, msgBps: bps.filter((i) => i >= (body.system ?? []).length).length });
  }
  return rows;
}
