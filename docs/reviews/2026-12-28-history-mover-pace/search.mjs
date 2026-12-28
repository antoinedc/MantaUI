// Full text search through the product's own reader seam and its own chat search. Usage: node search.mjs <all|windows|chats> <ids.json>; the caller caps the disk and drops the caches.
import { DatabaseSync } from "node:sqlite";
import { readFileSync } from "node:fs";
import { attachArchive } from "../../../src/server/historyArchiveFile.mjs";
import { searchMessages } from "../../../src/server/messageSearch.mjs";
import { _shutdownOffload } from "../../../src/server/dbOffload.mjs";
const [, , part, file] = process.argv, db = process.env.MANTA_OPENCODE_DB, out = { part };
let t = performance.now();
if (part === "all") {
  const d = new DatabaseSync(db, { readOnly: true });
  attachArchive(d, db);
  t = performance.now();
  out.rows = d.prepare("select count(*) n, sum(data like '%no such words%') hits from session_message").get();
} else if (part === "windows") { // the same read of everything, but 1,000 messages a step, so the memory of each step is given back
  const d = new DatabaseSync(db, { readOnly: true });
  attachArchive(d, db);
  t = performance.now();
  out.rows = 0;
  for (const [file, text] of [["main", "data"], ["arch", "cast(history_unz(data) as text)"]]) {
    const top = d.prepare(`select max(rowid) m from ${file}.session_message`).get().m, q = d.prepare(`select count(*) n, sum(${text} like '%no such words%') hits from ${file}.session_message where rowid > ? and rowid <= ?`);
    for (let r = 0; r < top; r += 1000) { out.rows += q.get(r, r + 1000).n; await new Promise(setImmediate); }
  }
  d.close();
} else {
  const r = await searchMessages({ query: "no such words", sessionIds: JSON.parse(readFileSync(file)) });
  Object.assign(out, { supported: r.supported, truncated: r.truncated === true, degraded: r.degraded === true });
}
out.ms = Math.round(performance.now() - t);
console.log(JSON.stringify(out));
await _shutdownOffload();
process.exit(0);
