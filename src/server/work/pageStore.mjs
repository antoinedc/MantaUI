// The box side of a `page` artifact (spec docs/superpowers/specs/2026-12-20-html-artifacts-proposal.md §2, §4.A): an HTML document an agent delivered, kept in
// the box's own store under a 256-bit id and served to the app's frame.
//
//   - the file lives at <state>/artifact-pages/<pageId>.html (the id is the file name: the route never needs the database, as `/widgets/<id>` doesn't);
//   - `GET /artifact-pages/<pageId>`: the 256-bit id is the secret (as for `/widgets/<id>`), and `Sec-Fetch-Dest` is defence in depth on top of it: a request that SAYS it is not for a frame (a browser tab says
//     `document`) is refused (403) unless it carries a valid bearer; a request that says nothing is served, because a browser omits every `Sec-Fetch-*` header on an origin it doesn't consider trustworthy, and a
//     Tailscale box is plain http on a non-loopback address. Served with the WIDGET CSP (sandbox without allow-same-origin, `connect-src 'none'`). The box token is never in the URL;
//   - the served copy gets one small script appended that hands link clicks to the app (`{ open: url }`); the stored file and the shared copy are the agent's own;
//   - the `data-feedback` / `data-feedback-ask` tags are read once, at store time, and kept on the artifact (pins are a later step; nothing draws them yet).
import { randomBytes } from "node:crypto";
import { constants } from "node:fs";
import { lstat, mkdir, open, rm } from "node:fs/promises";
import { join } from "node:path";
import { statePath } from "../../shared/paths.mjs";
import { sandboxedHtmlHeaders } from "../htmlHeaders.mjs";
import { WIDGET_CSP } from "../widgets.mjs";

export const PAGE_MAX_BYTES = 5 * 1024 * 1024;
export const PAGE_ROUTE_PREFIX = "/artifact-pages/";
const FEEDBACK_MAX = 50;
const FEEDBACK_ID_MAX = 80;
const FEEDBACK_ASK_MAX = 300;

export const genPageId = () => randomBytes(32).toString("hex");
/** A page id is 32 random bytes in hex: the registry key and the guard before any file is touched. */
export const isValidPageId = (id) => typeof id === "string" && /^[0-9a-f]{64}$/.test(id);
export const pageRoute = (pageId) => `${PAGE_ROUTE_PREFIX}${pageId}`;

// ---- the in-page script ---------------------------------------------------------------------------------------------------------------------------------
// A click on a link (or a middle click) is handed to the app as `{ open: <absolute url> }` and does not navigate the frame; a `#fragment` link keeps working in the page.
// The app decides what to do with it (http and https only, to the system browser). The frame can also not navigate by itself on the desktop (`will-frame-navigate`).
export const LINK_SCRIPT = `<script>(function(){function a(e){while(e&&e.nodeType===1){if(e.localName==="a"&&e.hasAttribute("href"))return e;e=e.parentNode}return null}function c(e){var l=a(e.target);if(!l)return;var h=l.getAttribute("href");if(h.charAt(0)==="#")return;e.preventDefault();var u;try{u=new URL(h,document.baseURI).href}catch(x){return}parent.postMessage({open:u},"*")}document.addEventListener("click",c,true);document.addEventListener("auxclick",c,true)})();</script>`;

/** The page as the frame gets it: the stored document with the link script before its last `</body>` (at the end when it has none). */
export function withLinkScript(html) {
  const text = Buffer.isBuffer(html) ? html.toString("utf8") : String(html);
  let at = -1;
  for (const m of text.matchAll(/<\/body\s*>/gi)) at = m.index;
  return at < 0 ? text + LINK_SCRIPT : text.slice(0, at) + LINK_SCRIPT + text.slice(at);
}

// ---- the feedback tags ------------------------------------------------------------------------------------------------------------------------------------
const TAG = /<[a-zA-Z][^\s/>]*(?:\s+[^\s"'<>/=]+(?:\s*=\s*(?:"[^"]*"|'[^']*'|[^\s"'=<>`]+))?)*\s*\/?>/g;
const ATTR = /([^\s"'<>/=]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g;
const ENTITIES = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " " };
const decode = (s) => s.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, e) => {
  if (e[0] === "#") { const n = e[1] === "x" || e[1] === "X" ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10); return Number.isFinite(n) && n > 0 && n < 0x110000 ? String.fromCodePoint(n) : m; }
  return ENTITIES[e.toLowerCase()] ?? m;
});

/**
 * The spots an agent marked for feedback: every element with `data-feedback="<id>"` (and its `data-feedback-ask="<question>"`), in document order, the first of an id kept.
 * Read from the text (never run). Comments, scripts and styles are skipped, so a tag inside a string of the page's own script is not a spot. At most 50; ids ≤ 80 and questions ≤ 300 characters.
 * @returns {Array<{ id: string, ask?: string }>}
 */
export function feedbackSpots(html) {
  const text = (Buffer.isBuffer(html) ? html.toString("utf8") : String(html))
    .replace(/<!--[\s\S]*?-->/g, " ").replace(/<script\b[\s\S]*?<\/script\s*>/gi, " ").replace(/<style\b[\s\S]*?<\/style\s*>/gi, " ");
  const spots = [];
  const seen = new Set();
  for (const tag of text.matchAll(TAG)) {
    if (!/\sdata-feedback(?:\s|=|\/|>)/i.test(tag[0])) continue;
    const attrs = {};
    for (const a of tag[0].slice(1).matchAll(ATTR)) { const name = a[1].toLowerCase(); if (!(name in attrs)) attrs[name] = decode(a[2] ?? a[3] ?? a[4] ?? ""); }
    const id = (attrs["data-feedback"] ?? "").trim();
    if (!id || id.length > FEEDBACK_ID_MAX || seen.has(id)) continue;
    seen.add(id);
    const ask = (attrs["data-feedback-ask"] ?? "").replace(/\s+/g, " ").trim().slice(0, FEEDBACK_ASK_MAX);
    spots.push(ask ? { id, ask } : { id });
    if (spots.length >= FEEDBACK_MAX) break;
  }
  return spots;
}

// ---- the store --------------------------------------------------------------------------------------------------------------------------------------------
/** @param {{ dir?: string }} [o] */
export function createPageStore({ dir = statePath("artifact-pages") } = {}) {
  const file = (pageId) => {
    if (!isValidPageId(pageId)) throw new Error("invalid page id");
    return join(dir, `${pageId}.html`);
  };
  return {
    file,
    /** A new file only: `O_EXCL` also refuses a name that already is a link, so a write never lands anywhere but in the store. */
    async write(pageId, html) {
      await mkdir(dir, { recursive: true });
      const h = await open(file(pageId), constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
      try { await h.writeFile(html); } finally { await h.close(); }
    },
    /**
     * The page's bytes, or null when there is no such page. Never follows a link: a name in the store that is a link (the store holds only files the box wrote) is refused by the kernel (`O_NOFOLLOW`)
     * and answered as no page, with a warning; what is read is what the open handle is (a regular file, at most `PAGE_MAX_BYTES`, checked while reading).
     */
    async read(pageId) {
      let h;
      try { h = await open(file(pageId), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK); }
      catch (e) {
        if (e?.code === "ENOENT") return null;
        if (e?.code === "ELOOP") { console.warn("[artifact-pages] refusing a link in the page store:", pageId); return null; }
        throw e;
      }
      try {
        if (!(await h.stat()).isFile()) return null;
        const chunks = [];
        let total = 0;
        for (;;) {
          const buf = Buffer.allocUnsafe(Math.min(64 * 1024, PAGE_MAX_BYTES + 1 - total));
          const { bytesRead } = await h.read(buf, 0, buf.length, null);
          if (bytesRead === 0) break;
          total += bytesRead;
          if (total > PAGE_MAX_BYTES) throw new Error("a stored page is larger than the cap");
          chunks.push(buf.subarray(0, bytesRead));
        }
        return Buffer.concat(chunks, total);
      } finally { await h.close(); }
    },
    /** Is there a page (a regular file, not a link)? */
    async has(pageId) {
      try { return (await lstat(file(pageId))).isFile(); } catch (e) { if (e?.code === "ENOENT") return false; throw e; }
    },
    remove: (pageId) => rm(file(pageId), { force: true }),
  };
}

// ---- the route ----------------------------------------------------------------------------------------------------------------------------------------------
const json = (res, status, body) => { res.writeHead(status, { "content-type": "application/json" }); res.end(JSON.stringify(body)); };

/**
 * `GET /artifact-pages/<id>`. The id (256 random bits) is the secret, so a request that carries no `Sec-Fetch-Dest` at all is served: a browser leaves the Fetch Metadata headers off on an origin it doesn't consider
 * potentially trustworthy, and a Tailscale install is plain http on a non-loopback address. When the header IS there it is a statement the page's own script can't forge, and anything but `iframe` (a browser tab with a
 * pasted address says `document`) is a 403 that learns nothing about whether the id exists, unless the client presents a valid box token (iOS fetches natively). The token is checked by `isAuthorized(req)`
 * and never read from the URL.
 * @param {{ store: ReturnType<typeof createPageStore>, isAuthorized: (req: object) => boolean }} deps
 */
export function createPageView({ store, isAuthorized }) {
  return async function pageView(req, res, pathname) {
    const dest = req.headers["sec-fetch-dest"];
    if (dest !== undefined && dest !== "iframe" && !isAuthorized(req)) return json(res, 403, { error: "forbidden" });
    const id = pathname.slice(PAGE_ROUTE_PREFIX.length).replace(/\/+$/, "");
    if (!isValidPageId(id)) return json(res, 404, { error: "not found" });
    let html;
    try { html = await store.read(id); }
    catch (e) { console.warn("[artifact-pages] couldn't read a page:", e?.code ?? e?.message ?? e); return json(res, 500, { error: "couldn't read the page" }); }
    if (!html) return json(res, 404, { error: "not found" });
    res.writeHead(200, sandboxedHtmlHeaders(WIDGET_CSP));
    res.end(withLinkScript(html));
  };
}
