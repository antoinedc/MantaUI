// The box side of a page artifact: what the frame is served (the widget CSP, only to a frame or an authenticated client, with the link script) and what is read from the document at store time.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FRAME_SCRIPTS } from "../framedHtml.mjs";
import { PAGE_END_SCRIPT } from "../pageEndScript.mjs";
import { PAGE_TOOLS_SCRIPT } from "../pageTools/index.mjs";
import { PAGE_ROUTE_PREFIX, LINK_SCRIPT, createPageStore, createPageView, feedbackSpots, genPageId, isValidPageId, withLinkScript } from "./pageStore.mjs";
import { WIDGET_CSP } from "../widgets.mjs";
import { isExemptPath } from "../auth.mjs";

const rig = () => {
  const dir = mkdtempSync(join(tmpdir(), "pages-"));
  const store = createPageStore({ dir });
  return { dir, store, close: () => rmSync(dir, { recursive: true, force: true }) };
};
/** A request and a response that records what was written. */
function exchange(view, id, { headers = {}, path = `${PAGE_ROUTE_PREFIX}${id}` } = {}) {
  const out = { status: null, headers: null, body: "" };
  const res = { writeHead: (s, h) => { out.status = s; out.headers = h; }, end: (b) => { out.body = String(b ?? ""); } };
  return view({ headers, url: path }, res, path).then(() => out);
}

test("a frame request gets the page with the widget CSP (sandbox without allow-same-origin, connect-src 'none'), no-store and nosniff", async () => {
  const r = rig();
  try {
    const id = genPageId();
    await r.store.write(id, "<html><body><h1>Hi</h1></body></html>");
    const out = await exchange(createPageView({ store: r.store, isAuthorized: () => false }), id, { headers: { "sec-fetch-dest": "iframe" } });
    assert.equal(out.status, 200);
    assert.equal(out.headers["Content-Security-Policy"], WIDGET_CSP);
    assert.equal(out.headers["Content-Security-Policy"], "sandbox allow-scripts; default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; font-src data:; connect-src 'none'; form-action 'none'; frame-src 'none'");
    assert.ok(!out.headers["Content-Security-Policy"].includes("allow-same-origin"));
    assert.equal(out.headers["Cache-Control"], "no-store");
    assert.equal(out.headers["X-Content-Type-Options"], "nosniff");
    assert.equal(out.headers["Referrer-Policy"], "no-referrer");
    assert.match(out.headers["Content-Type"], /^text\/html/);
    assert.match(out.body, /<h1>Hi<\/h1>/);
  } finally { r.close(); }
});

test("a request that says it is not for a frame (a browser tab says `document`) and has no token gets 403, whether or not the id exists", async () => {
  const r = rig();
  try {
    const id = genPageId();
    await r.store.write(id, "<p>secret</p>");
    const view = createPageView({ store: r.store, isAuthorized: () => false });
    for (const headers of [{ "sec-fetch-dest": "document" }, { "sec-fetch-dest": "empty" }, { "sec-fetch-dest": "iframe-ish" }, { "sec-fetch-dest": "" }, { "sec-fetch-dest": "frame" }, { "sec-fetch-dest": "embed" }]) {
      const present = await exchange(view, id, { headers });
      const absent = await exchange(view, genPageId(), { headers });
      assert.equal(present.status, 403, JSON.stringify(headers));
      assert.equal(absent.status, 403);
      assert.ok(!present.body.includes("secret"));
      assert.equal(present.body, absent.body, "a 403 says nothing about whether the page exists");
      assert.equal(present.headers["content-type"], "application/json");
    }
  } finally { r.close(); }
});

test("a request with NO Sec-Fetch-Dest at all is served with the widget CSP: the 256-bit id is the secret, and a browser leaves the header off on a non-trustworthy origin (a Tailscale box is plain http on a non-loopback address)", async () => {
  const r = rig();
  try {
    const id = genPageId();
    await r.store.write(id, "<html><body><p>mine</p></body></html>");
    const view = createPageView({ store: r.store, isAuthorized: () => false });
    const out = await exchange(view, id, { headers: { host: "100.64.1.7:8787" } });
    assert.equal(out.status, 200);
    assert.equal(out.headers["Content-Security-Policy"], WIDGET_CSP);
    assert.equal(out.headers["Cache-Control"], "no-store");
    assert.match(out.body, /<p>mine<\/p>/);
    assert.ok(out.body.includes(FRAME_SCRIPTS), "the link script and the height script");
    // the id is still the whole secret: a page that isn't there, or an id that isn't one, is a 404 and nothing else
    assert.equal((await exchange(view, genPageId(), { headers: {} })).status, 404);
    for (const bad of ["short", "../../etc/passwd", `${id}/x`, ""]) assert.equal((await exchange(view, bad, { headers: {} })).status, 404, bad);
  } finally { r.close(); }
});

test("an authenticated client (iOS fetches natively with its token) gets the page even when the request says it is not a frame; a wrong token does not change that for a request that says nothing", async () => {
  const r = rig();
  try {
    const id = genPageId();
    await r.store.write(id, "<p>hello</p>");
    const seen = [];
    const view = createPageView({ store: r.store, isAuthorized: (req) => { seen.push(req.headers.authorization); return req.headers.authorization === "Bearer good"; } });
    const doc = { "sec-fetch-dest": "document" };
    assert.equal((await exchange(view, id, { headers: { ...doc, authorization: "Bearer good" } })).status, 200);
    assert.equal((await exchange(view, id, { headers: { ...doc, authorization: "Bearer bad" } })).status, 403);
    assert.equal((await exchange(view, id, { headers: { authorization: "Bearer bad" } })).status, 200, "no header: the id is the secret, the token is not asked");
    assert.deepEqual(seen, ["Bearer good", "Bearer bad"]);
  } finally { r.close(); }
});

test("the box token is never read from the URL: a query string with a token does not authorize a request that says it is a document", async () => {
  const r = rig();
  try {
    const id = genPageId();
    await r.store.write(id, "<p>x</p>");
    const view = createPageView({ store: r.store, isAuthorized: (req) => req.headers.authorization === "Bearer good" });
    const out = await exchange(view, id, { path: `${PAGE_ROUTE_PREFIX}${id}?token=good`, headers: { "sec-fetch-dest": "document" } });
    assert.equal(out.status, 403);
  } finally { r.close(); }
});

test("a frame asking for a malformed id or a page that isn't there gets 404, and a path that tries to leave the store is never read", async () => {
  const r = rig();
  try {
    const view = createPageView({ store: r.store, isAuthorized: () => false });
    const headers = { "sec-fetch-dest": "iframe" };
    assert.equal((await exchange(view, genPageId(), { headers })).status, 404);
    for (const bad of ["short", "../../etc/passwd", `${genPageId()}/x`, `${genPageId().toUpperCase()}`, ""]) {
      assert.equal((await exchange(view, bad, { headers })).status, 404, bad);
    }
    assert.equal(isValidPageId(genPageId()), true);
    assert.equal(isValidPageId("a".repeat(63)), false);
    assert.throws(() => r.store.file("../x"), /invalid page id/);
  } finally { r.close(); }
});

test("the served copy carries the page tools script first in the document (after <html> when there is no <head>) and the link and height scripts before </body> (end of file when there is none); the stored file is untouched", async () => {
  const r = rig();
  try {
    const id = genPageId();
    const html = "<html><body><a href=\"https://example.com\">x</a></body></html>";
    await r.store.write(id, html);
    const out = await exchange(createPageView({ store: r.store, isAuthorized: () => false }), id, { headers: { "sec-fetch-dest": "iframe" } });
    assert.equal(out.body, html.replace("<html>", `<html>${PAGE_TOOLS_SCRIPT}`).replace("</body>", `${FRAME_SCRIPTS}${PAGE_END_SCRIPT}</body>`));
    assert.equal((await r.store.read(id)).toString("utf8"), html);
    assert.equal(withLinkScript("<p>no body tag</p>"), `<p>no body tag</p>${LINK_SCRIPT}`);
    assert.equal(withLinkScript("<BODY>a</BODY>b</body >").endsWith(`${LINK_SCRIPT}</body >`), true, "before the LAST closing tag");
  } finally { r.close(); }
});

test("the link script posts { open: <absolute url> } to the parent on a link click, leaves #fragments to the page, and never navigates the frame", () => {
  const posted = [];
  const listeners = {};
  const fakeDocument = { baseURI: "https://page.test/dir/", addEventListener: (t, f, capture) => { listeners[t] = { f, capture }; } };
  const source = LINK_SCRIPT.replace(/^<script>/, "").replace(/<\/script>$/, "");
  new Function("document", "parent", "URL", source)(fakeDocument, { postMessage: (m, to) => posted.push([m, to]) }, URL);
  assert.equal(listeners.click.capture, true);
  assert.equal(typeof listeners.auxclick.f, "function");
  const link = (href) => ({ localName: "a", nodeType: 1, hasAttribute: () => true, getAttribute: () => href, parentNode: null });
  const click = (target) => { const e = { target, prevented: false, preventDefault() { e.prevented = true; } }; listeners.click.f(e); return e; };
  const inner = { localName: "span", nodeType: 1, parentNode: link("../x?y=1") };
  assert.equal(click(inner).prevented, true);
  assert.deepEqual(posted.pop(), [{ open: "https://page.test/x?y=1" }, "*"]);
  assert.equal(click(link("https://example.com/a")).prevented, true);
  assert.deepEqual(posted.pop(), [{ open: "https://example.com/a" }, "*"]);
  assert.equal(click(link("#top")).prevented, false, "an in-page anchor is the page's own");
  assert.equal(posted.length, 0);
  assert.equal(click({ localName: "div", nodeType: 1, parentNode: null }).prevented, false, "a click that is not on a link does nothing");
});

test("the feedback spots are read from data-feedback / data-feedback-ask in document order, once per id, never from comments, scripts or styles", () => {
  const html = `<html><body>
    <h1 data-feedback="headline" data-feedback-ask="Does this say what Envie does?">Hi</h1>
    <!-- <p data-feedback="commented" data-feedback-ask="no"> -->
    <div data-feedback='steps' data-feedback-ask='Are these the &quot;right&quot; steps?'></div>
    <button data-feedback=cta>Go</button>
    <p data-feedback="headline" data-feedback-ask="duplicate id">again</p>
    <p data-feedback="">empty id</p>
    <p data-other="x" data-feedback-ask="ask without a spot">x</p>
    <script>const s = '<p data-feedback="in-script" data-feedback-ask="no">';</script>
    <style>[data-feedback="in-style"] { color: red }</style>
    <img src="x.png" data-feedback="img" />
  </body></html>`;
  assert.deepEqual(feedbackSpots(html), [
    { id: "headline", ask: "Does this say what Envie does?" },
    { id: "steps", ask: 'Are these the "right" steps?' },
    { id: "cta" },
    { id: "img" },
  ]);
  assert.deepEqual(feedbackSpots("<p>nothing marked</p>"), []);
  assert.deepEqual(feedbackSpots(Buffer.from('<i data-feedback="b"></i>')), [{ id: "b" }]);
});

test("the feedback list is bounded: at most 50 spots, ids of at most 80 characters, questions cut to 300", () => {
  const many = Array.from({ length: 80 }, (_, i) => `<p data-feedback="s${i}"></p>`).join("");
  assert.equal(feedbackSpots(many).length, 50);
  assert.deepEqual(feedbackSpots(`<p data-feedback="${"x".repeat(81)}"></p>`), []);
  assert.equal(feedbackSpots(`<p data-feedback="a" data-feedback-ask="${"q".repeat(400)}"></p>`)[0].ask.length, 300);
});

test("reading the tags of a hostile 5 MB document is linear enough: unterminated tags and quotes finish in well under a second", () => {
  const hostile = ['<a "x'.repeat(1_000_000), "<a ".repeat(1_700_000), `<a data-feedback="x" ${"y ".repeat(2_000_000)}`];
  for (const doc of hostile) {
    const t0 = Date.now();
    feedbackSpots(doc);
    assert.ok(Date.now() - t0 < 1500, `took ${Date.now() - t0} ms`);
  }
});

test("the page route is not auth-exempt (its own handler decides who may read) and the server answers it before the auth gate, which a frame can't pass", () => {
  assert.equal(isExemptPath(`${PAGE_ROUTE_PREFIX}${genPageId()}`), false);
  assert.equal(isExemptPath("/widgets/x"), true, "(the widgets' own exemption is as it was)");
  const server = readFileSync(new URL("../index.mjs", import.meta.url), "utf8");
  const route = server.indexOf("path.startsWith(PAGE_ROUTE_PREFIX)");
  const gate = server.indexOf("// ---------- Auth gate ----------");
  assert.ok(route > 0 && gate > route, "the /artifact-pages route is handled before the auth gate");
  assert.match(server.slice(route, gate), /artifactPageView\(req, res, path\)/);
});

test("the store never follows a link out of itself: a name that is a link is no page (read, has), a write never lands through one, and a page over the cap is not served", async () => {
  const r = rig();
  const warn = console.warn; const warned = []; console.warn = (...a) => warned.push(a.join(" "));
  try {
    const out = join(r.dir, "outside.txt");
    writeFileSync(out, "SECRET");
    const id = genPageId();
    await r.store.write(id, "<p>one</p>");
    rmSync(r.store.file(id));
    symlinkSync(out, r.store.file(id));
    assert.equal(await r.store.read(id), null, "a link in the store is read as no page");
    assert.equal(await r.store.has(id), false);
    assert.match(warned.join("\n"), /refusing a link in the page store/);
    await assert.rejects(r.store.write(id, "<p>two</p>"), (e) => e.code === "EEXIST", "a write to a name that exists (a link included) is refused, nothing is written through it");
    assert.equal(readFileSync(out, "utf8"), "SECRET");
    const big = genPageId();
    await r.store.write(big, Buffer.alloc(5 * 1024 * 1024 + 1, "a"));
    await assert.rejects(r.store.read(big), /larger than the cap/);
    const view = createPageView({ store: r.store, isAuthorized: () => false });
    assert.equal((await exchange(view, id, { headers: { "sec-fetch-dest": "iframe" } })).status, 404, "and the route answers it as not found");
  } finally { console.warn = warn; r.close(); }
});
