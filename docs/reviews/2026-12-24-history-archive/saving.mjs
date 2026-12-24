// #93 real saving. Read-only on the live history; prints sizes only, never text, ids or titles.
import { DatabaseSync } from "node:sqlite"; import zlib from "node:zlib";
const db = new DatabaseSync(process.env.HOME + "/.local/share/opencode/opencode-v2.db", { readOnly: true }), cut = Date.now() - 14 * 864e5, C = zlib.constants;
const z = (b, l) => zlib.zstdCompressSync(b, { params: { [C.ZSTD_c_compressionLevel]: l } }).length;
const max = db.prepare("select max(rowid) m from session_message").get().m, last = db.prepare("select max(time_created) t from session_message where session_id=?"), get = db.prepare("select session_id s,data from session_message where rowid=?"), all = db.prepare("select data from session_message where session_id=? order by seq limit 400");
const idle = new Map(), isIdle = (s) => { if (!idle.has(s)) idle.set(s, (last.get(s).t ?? 0) < cut); return idle.get(s); };
let n = 0, tries = 0; const A = { raw: 0, gzip: 0, zstd3: 0, zstd9: 0 }, ids = new Set(), t0 = Date.now();
while (n < 20000 && tries < 80000 && Date.now() - t0 < 240000) { tries++; const r = get.get(1 + Math.floor(Math.random() * max)); if (!r || !isIdle(r.s)) continue; n++; ids.add(r.s); const b = Buffer.from(r.data); A.raw += b.length; A.gzip += zlib.gzipSync(b).length; A.zstd3 += z(b, 3); A.zstd9 += z(b, 9); }
const R = (o) => Object.fromEntries(Object.entries(o).map(([k, v]) => [k, `${Math.round(v / 1e6)} MB, ${(o.raw / v).toFixed(2)}x`]));
console.log("each message alone:", n, "messages, idle share", (n / tries).toFixed(2), Math.round((Date.now() - t0) / 1000) + "s", R(A));
const B = { raw: 0, single3: 0, group9: 0 }; let g = 0; const t1 = Date.now();
for (const id of ids) { if (g >= 250 || Date.now() - t1 > 120000) break; g++; const rows = all.all(id).map((r) => Buffer.from(r.data)); for (let i = 0; i < rows.length; i += 60) B.group9 += z(Buffer.concat(rows.slice(i, i + 60)), 9); for (const b of rows) { B.raw += b.length; B.single3 += z(b, 3); } }
console.log("grouped by 60:", g, "conversations", R(B));
