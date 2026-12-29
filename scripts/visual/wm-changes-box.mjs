// The box half of wm-changes-electron.cjs, in Node (the desktop's Electron has no `node:sqlite`): the real artifact book, change store and page route on a database file in <dir>.
// Says `{"port":…,"id":…}` once, then one `{"hint":…}` line per `page.changes`. `POST /down` / `/up` play a box that is away.
import http from "node:http";
import { join } from "node:path";
import { createRequestStore } from "../../src/server/requests/store.mjs";
import { createArtifactBook } from "../../src/server/work/artifactBook.mjs";
import { createPageChanges } from "../../src/server/work/pageChanges.mjs";
import { buildArtifactHandlers } from "../../src/server/work/artifactRpc.mjs";
import { createPageStore, createPageView } from "../../src/server/work/pageStore.mjs";

const [dir, pageId] = process.argv.slice(2);
const say = (o) => process.stdout.write(`${JSON.stringify(o)}\n`);
const store = createRequestStore({ path: join(dir, "state.sqlite") });
const handle = store.trackerHandle();
const book = createArtifactBook({ handle, warn: () => {}, hasPage: async () => true });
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
const id = handle.get("SELECT id FROM artifact").id;
let down = false;
const server = http.createServer(async (req, res) => {
  const p = new URL(req.url, "http://x").pathname;
  if (p.startsWith("/artifact-pages/")) return view(req, res, p);
  res.setHeader("access-control-allow-origin", "*");
  if (p === "/down" || p === "/up") {
    down = p === "/down";
    return res.end("{}");
  }
  if (p === "/bodies") return res.end(JSON.stringify(handle.all("SELECT body FROM page_change")));
  if (p === "/states") return res.end(JSON.stringify(handle.all("SELECT state FROM page_change")));
  let body = "";
  for await (const c of req) body += c;
  if (down) return res.writeHead(503).end(JSON.stringify({ error: "Couldn’t save your changes. Trying again." }));
  try {
    res.end(JSON.stringify(await handlers[p.slice(1)](...JSON.parse(body || "[]"))));
  } catch (e) {
    res.writeHead(e.status ?? 500).end(JSON.stringify({ error: e.message }));
  }
});
server.listen(0, "127.0.0.1", () => say({ port: server.address().port, id }));
