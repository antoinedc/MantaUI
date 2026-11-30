#!/usr/bin/env node
// Compare two V8 heap snapshots by constructor: which kinds of object grew, and by how many bytes (self size).
//   node scripts/opencode-v2/heap-diff.mjs before.heapsnapshot after.heapsnapshot [top=25]
// Self size only (no retained sizes): enough to name what piles up when the same workload runs between two snapshots.
import { readFileSync } from "node:fs";

// `--strings`: which STRINGS grew, grouped by their first 60 characters (what the text is, not which object holds it).
const STRINGS = process.argv.includes("--strings");
function summarize(file) {
  const snap = JSON.parse(readFileSync(file, "utf8"));
  const f = snap.snapshot.meta.node_fields;
  const stride = f.length;
  const iType = f.indexOf("type");
  const iName = f.indexOf("name");
  const iSize = f.indexOf("self_size");
  const types = snap.snapshot.meta.node_types[0];
  const out = new Map();
  let total = 0;
  for (let i = 0; i < snap.nodes.length; i += stride) {
    const type = types[snap.nodes[i + iType]];
    // strings/arrays are grouped by kind (their name is the content); objects by constructor name
    const isStr = type === "string" || type === "concatenated string" || type === "sliced string";
    const name = isStr ? (STRINGS ? `"${String(snap.strings[snap.nodes[i + iName]]).slice(0, 60).replace(/\s+/g, " ")}"` : "(string)") : type === "number" ? "(number)" : snap.strings[snap.nodes[i + iName]];
    const key = `${type}:${name}`.slice(0, 90);
    const e = out.get(key) ?? { n: 0, bytes: 0 };
    e.n++;
    e.bytes += snap.nodes[i + iSize];
    total += snap.nodes[i + iSize];
    out.set(key, e);
  }
  return { out, total };
}

const [a, b, topArg] = process.argv.slice(2).filter((x) => x !== "--strings");
const top = Number(topArg ?? 25);
const A = summarize(a);
const B = summarize(b);
const rows = [...B.out].map(([k, v]) => [k, v.n - (A.out.get(k)?.n ?? 0), v.bytes - (A.out.get(k)?.bytes ?? 0), v.bytes]).sort((x, y) => y[2] - x[2]).slice(0, top);
console.log(`total self size: ${(A.total / 1048576).toFixed(1)} MB -> ${(B.total / 1048576).toFixed(1)} MB`);
for (const [k, dn, db, bytes] of rows) console.log(`${(db / 1048576).toFixed(2).padStart(8)} MB  ${String(dn).padStart(9)} objs  (now ${(bytes / 1048576).toFixed(1)} MB)  ${k}`);
