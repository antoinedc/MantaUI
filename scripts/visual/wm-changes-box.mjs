// The box half of wm-changes-electron.cjs, in Node (the desktop's Electron has no `node:sqlite`): the real artifact book, change store and page route on a database file in <dir>.
// Says `{"port":…,"id":…}` once, then one `{"hint":…}` line per `page.changes`. `POST /down` / `/up` play a box that is away; `POST /deliver {html, changes?, answers?, title?}` delivers a version with the
// real `deliver` (only who is calling is a stand-in).
import http from "node:http";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createRequestStore } from "../../src/server/requests/store.mjs";
import { createArtifactBook } from "../../src/server/work/artifactBook.mjs";
import { createPageChanges } from "../../src/server/work/pageChanges.mjs";
import { buildArtifactHandlers } from "../../src/server/work/artifactRpc.mjs";
import { createPageStore, createPageView } from "../../src/server/work/pageStore.mjs";
import { createDeliver } from "../../src/server/work/deliver.mjs";

const [dir, pageId] = process.argv.slice(2);
const say = (o) => process.stdout.write(`${JSON.stringify(o)}\n`);
const store = createRequestStore({ path: join(dir, "state.sqlite") });
const handle = store.trackerHandle();
let port = 0;
const book = createArtifactBook({ handle, warn: () => {}, hasPage: async () => true, pageUrl: (p) => `http://127.0.0.1:${port}/artifact-pages/${p}` });
const changes = createPageChanges({ handle, book, publish: (e) => e.kind === "page.changes" && say({ hint: e.payload }) });
const handlers = buildArtifactHandlers(book, { changes, warn: (...a) => console.error(...a) });
const pages = createPageStore({ dir: join(dir, "pages") });
const view = createPageView({ store: pages, isAuthorized: () => true });
let html = "";
for await (const c of process.stdin) html += c;
if (html) {
  await pages.write(pageId, html);
  book.record({ sourceKey: "page:wm:1", versionKey: "page:envie:servers", project: "envie", kind: "page", source: "deliver", title: "Servers mockup", payload: { pageId }, forUser: true });
}
// (null on a box nothing was delivered to yet)
const id = handle.get("SELECT id FROM artifact ORDER BY rowid LIMIT 1")?.id ?? null;
const folder = join(dir, "work");
mkdirSync(folder, { recursive: true });
let calls = Date.now();
let transcript = [];
const deliver = createDeliver({
  book,
  recorder: { bindProducer: async () => ({ scope: "envie", project: "envie", forUser: true, agent: "product-designer", agentName: "Product designer", model: null, itemId: null, requestId: null, jobId: null }) },
  listMessages: async () => transcript,
  sessionFolder: async () => folder,
  pushFile: async () => ({ ok: false, error: "no files here" }),
  writeBody: async () => {},
  removeBody: async () => {},
  writePage: (p, bytes) => pages.write(p, bytes),
  removePage: (p) => pages.remove(p),
});
async function delivered({ html: page, changes: what, answers, title = "Servers mockup" }) {
  writeFileSync(join(folder, "page.html"), page);
  const n = ++calls;
  const ids = { sessionID: "ses_wm", messageID: `msg_${n}`, callID: `call_${n}` };
  const args = { kind: "page", path: "page.html", title, ...(what ? { changes: what } : {}), ...(answers ? { answers } : {}) };
  transcript = [{ info: { id: ids.messageID, role: "assistant", sessionID: ids.sessionID }, parts: [{ type: "tool", tool: "deliver", callID: ids.callID, state: { status: "running", input: args } }] }];
  const out = await deliver({ ...args, ...ids });
  if (out.status !== 200) throw new Error(out.body.error);
  return out.body;
}
let down = false;
const server = http.createServer(async (req, res) => {
  const p = new URL(req.url, "http://x").pathname;
  if (p.startsWith("/artifact-pages/")) return view(req, res, p);
  res.setHeader("access-control-allow-origin", "*");
  if (p === "/down" || p === "/up") {
    down = p === "/down";
    return res.end("{}");
  }
  if (p === "/bodies") return res.end(JSON.stringify(handle.all("SELECT n, body FROM page_change")));
  if (p === "/states") return res.end(JSON.stringify(handle.all("SELECT state FROM page_change")));
  let body = "";
  for await (const c of req) body += c;
  if (p === "/deliver") {
    try {
      return res.end(JSON.stringify(await delivered(JSON.parse(body))));
    } catch (e) {
      return res.writeHead(500).end(JSON.stringify({ error: e.message }));
    }
  }
  if (down) return res.writeHead(503).end(JSON.stringify({ error: "Couldn’t save your changes. Trying again." }));
  try {
    res.end(JSON.stringify(await handlers[p.slice(1)](...JSON.parse(body || "[]"))));
  } catch (e) {
    res.writeHead(e.status ?? 500).end(JSON.stringify({ error: e.message }));
  }
});
server.listen(0, "127.0.0.1", () => {
  port = server.address().port;
  say({ port, id });
});
