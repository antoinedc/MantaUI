// Tests for widgets.mjs pure logic + injected-I/O paths — no live HTTP, no
// real disk outside the sandbox (MANTA_STATE_HOME). Run via `npm run
// test:server` (node:test).

import { test } from "node:test";
import assert from "node:assert/strict";
import { homedir } from "node:os";
import { join } from "node:path";
import { rm } from "node:fs/promises";
import {
  isValidWidgetId,
  WIDGET_CSP,
  genWidgetId,
  widgetUrl,
  registerWidget,
  readWidget,
  createCleanupSweep,
  forgetSession,
  resolveExpiresAt,
  widgetView,
} from "./widgets.mjs";
import { FRAME_SCRIPTS, HEIGHT_SCRIPT } from "./framedHtml.mjs";
import { sandboxedHtmlHeaders } from "./htmlHeaders.mjs";
import { pageResponseHeaders } from "./servePage.mjs";
import { STATE_DIRNAME } from "../shared/paths.mjs";

// ---------------------------------------------------------------------------
// isValidWidgetId — the id is a security boundary (registry key AND
// path-traversal guard). 32 bytes = 64 hex chars.
// ---------------------------------------------------------------------------

test("isValidWidgetId accepts a real 64-hex id", () => {
  const id = genWidgetId();
  assert.match(id, /^[0-9a-f]{64}$/);
  assert.equal(isValidWidgetId(id), true);
  assert.equal(isValidWidgetId("a".repeat(64)), true);
});

test("isValidWidgetId rejects traversal, uppercase, wrong length, empty", () => {
  // A path-traversal attempt must be rejected by the same validator used
  // before touching the filesystem.
  assert.equal(isValidWidgetId("../"), false);
  assert.equal(isValidWidgetId(".."), false);
  assert.equal(isValidWidgetId("../../etc/passwd"), false);
  assert.equal(isValidWidgetId("a/bc"), false);
  // Uppercase is not a valid hex widget id (lowercase only).
  assert.equal(isValidWidgetId("A".repeat(64)), false);
  // Wrong length.
  assert.equal(isValidWidgetId("a".repeat(63)), false);
  assert.equal(isValidWidgetId("a".repeat(65)), false);
  // Empty / non-string.
  assert.equal(isValidWidgetId(""), false);
  assert.equal(isValidWidgetId(null), false);
  assert.equal(isValidWidgetId(123), false);
});

// ---------------------------------------------------------------------------
// WIDGET_CSP — the load-bearing security invariants. The one that matters
// most: `connect-src 'none'` (the whole exfiltration defence) is present and
// `allow-same-origin` is ABSENT (a sandbox escape).
// ---------------------------------------------------------------------------

test("WIDGET_CSP has connect-src 'none' and NEVER allow-same-origin", () => {
  assert.match(WIDGET_CSP, /connect-src 'none'/);
  // The sandbox-same-origin escape: `allow-scripts allow-same-origin` makes a
  // sandboxed frame same-origin with its embedder, so it could rewrite its own
  // sandbox attribute. It must never appear.
  assert.equal(WIDGET_CSP.includes("allow-same-origin"), false);
  assert.match(WIDGET_CSP, /^sandbox allow-scripts/);
});

// ---------------------------------------------------------------------------
// sandboxedHtmlHeaders — the ONE header builder. servePage's policy must pass
// through it unchanged (pure refactor).
// ---------------------------------------------------------------------------

test("sandboxedHtmlHeaders returns all five defensive headers", () => {
  const h = sandboxedHtmlHeaders(WIDGET_CSP);
  assert.equal(h["Content-Type"], "text/html; charset=utf-8");
  assert.equal(h["Content-Security-Policy"], WIDGET_CSP);
  assert.equal(h["Cache-Control"], "no-store");
  assert.equal(h["X-Content-Type-Options"], "nosniff");
  assert.equal(h["Referrer-Policy"], "no-referrer");
});

test("servePage policy is unchanged through the refactor", () => {
  // servePage keeps its exact long-standing CSP (pinned by servePage.test.mjs).
  const h = pageResponseHeaders();
  assert.equal(h["Content-Security-Policy"], "sandbox allow-scripts allow-forms allow-popups allow-modals");
  assert.equal(h["Content-Type"], "text/html; charset=utf-8");
  assert.equal(h["Cache-Control"], "no-store");
  assert.equal(h["X-Content-Type-Options"], "nosniff");
  assert.equal(h["Referrer-Policy"], "no-referrer");
  assert.equal(h["Content-Security-Policy"].includes("allow-same-origin"), false);
});

// ---------------------------------------------------------------------------
// register / read round trip + the no-baseUrl guard
// ---------------------------------------------------------------------------

async function cleanup(id) {
  try {
    await rm(join(homedir(), STATE_DIRNAME, "widgets", id), { recursive: true, force: true });
  } catch {
    // best-effort — widget dir may not have been created
  }
}

test("registerWidget stores a widget, publishes the bus event, and reads back", async () => {
  const source = "<html><body>chart</body></html>";
  let saved = null;
  let published = null;
  const r = await registerWidget(
    {
      html: source,
      title: "Chart",
      width: 800,
      height: 400,
      aspectRatio: 2,
      ttlHours: 1,
      sessionId: "ses_a",
      messageId: "msg_1",
    },
    {
      baseUrl: "https://0123abc.boxes.mantaui.com",
      load: () => [],
      save: async (w) => {
        saved = w;
      },
      publish: (p) => {
        published = p;
      },
    },
  );
  assert.equal(r.ok, true);
  assert.match(r.id, /^[0-9a-f]{64}$/);
  assert.equal(r.url, `https://0123abc.boxes.mantaui.com/widgets/${r.id}`);

  assert.ok(saved && saved.length === 1);
  assert.equal(saved[0].id, r.id);
  assert.equal(saved[0].sessionId, "ses_a");
  assert.equal(saved[0].title, "Chart");
  assert.equal(saved[0].width, 800);
  assert.equal(saved[0].height, 400);
  assert.equal(saved[0].aspectRatio, 2);
  assert.ok(saved[0].createdAt > 0);
  assert.ok(saved[0].expiresAt > saved[0].createdAt);

  // The announcement mirrors media: one kind, `widget`, with an action
  // discriminator. The publish callback here receives the bare payload (index
  // wraps it in { kind: "widget", payload }).
  assert.equal(published.action, "show");
  assert.equal(published.id, r.id);
  assert.equal(published.url, r.url);
  assert.equal(published.sessionId, "ses_a");
  assert.equal(published.messageId, "msg_1");
  assert.equal(published.title, "Chart");
  assert.equal(published.width, 800);
  assert.equal(published.aspectRatio, 2);

  // Round trip: the HTML was written to ~/.manta/widgets/<id>/index.html on
  // the (sandboxed) real filesystem, so readWidget with default I/O reads it
  // back byte-for-byte.
  const read = await readWidget(r.id);
  assert.equal(read.ok, true);
  assert.equal(read.html.toString("utf-8"), source);
  await cleanup(r.id);
});

test("registerWidget rejects empty baseUrl without writing", async () => {
  let saveCalled = false;
  const r = await registerWidget(
    { html: "<html></html>", ttlHours: 1 },
    {
      baseUrl: "",
      load: () => [],
      save: async () => {
        saveCalled = true;
      },
    },
  );
  assert.equal(r.ok, false);
  assert.match(r.error, /hostname/i);
  assert.equal(saveCalled, false);
});

test("registerWidget requires html", async () => {
  const r = await registerWidget({}, { baseUrl: "https://x.test" });
  assert.equal(r.ok, false);
  assert.match(r.error, /html is required/);
});

// ---------------------------------------------------------------------------
// readWidget — prunes a registry entry whose file is missing (may have been
// swept or removed externally), matching readPage.
// ---------------------------------------------------------------------------

test("readWidget returns ok:false and prunes the entry when the file is missing", async () => {
  const id = genWidgetId(); // no on-disk file
  const widgets = [{ id, expiresAt: Date.now() + 60_000 }];
  let saved = null;
  const result = await readWidget(id, {
    load: () => widgets,
    save: async (next) => {
      saved = next;
    },
  });
  assert.equal(result.ok, false);
  assert.deepEqual(saved, [], "the missing widget's registry entry must be pruned");
});

// ---------------------------------------------------------------------------
// createCleanupSweep — expiry filtering (injected load/save, no real FS)
// ---------------------------------------------------------------------------

test("cleanup sweep removes expired entries and leaves live / never-expiry ones", async () => {
  const NOW = 1_000_000;
  const widgets = [
    { id: "a".repeat(64), expiresAt: NOW + 10_000 },
    { id: "b".repeat(64), expiresAt: NOW - 10_000 },
    { id: "c".repeat(64), expiresAt: null }, // 0 = never expires
  ];
  let saved = null;
  const { sweep } = createCleanupSweep({
    load: () => widgets,
    save: async (next) => {
      saved = next;
    },
    now: () => new Date(NOW),
  });
  await sweep();
  assert.deepEqual(
    saved.map((w) => w.id),
    ["a".repeat(64), "c".repeat(64)],
  );
});

test("widgetUrl builds the widget URL under the box's base URL", () => {
  assert.equal(
    widgetUrl("https://0123abc.boxes.mantaui.com", "a".repeat(64)),
    `https://0123abc.boxes.mantaui.com/widgets/${"a".repeat(64)}`,
  );
});

// ---------------------------------------------------------------------------
// HTML artifacts step 2 — a chat snippet is kept as long as its conversation
// ---------------------------------------------------------------------------

test("a widget made in a conversation has no expiry; one made outside any conversation keeps the 24 h default; an explicit ttlHours is honoured", () => {
  const NOW = 5_000_000;
  assert.deepEqual(resolveExpiresAt(undefined, NOW, { inConversation: true }), { ok: true, expiresAt: null });
  assert.deepEqual(resolveExpiresAt(null, NOW, { inConversation: true }), { ok: true, expiresAt: null });
  assert.deepEqual(resolveExpiresAt(undefined, NOW), { ok: true, expiresAt: NOW + 24 * 3600 * 1000 });
  assert.deepEqual(resolveExpiresAt(2, NOW, { inConversation: true }), { ok: true, expiresAt: NOW + 2 * 3600 * 1000 });
  assert.equal(resolveExpiresAt(-1, NOW, { inConversation: true }).ok, false);
});

test("registerWidget: a snippet made in a conversation is stored without an expiry, so the sweep never takes it", async () => {
  let saved = null;
  const base = { baseUrl: "https://0123abc.boxes.mantaui.com", load: () => [], save: async (w) => { saved = w; } };
  const inChat = await registerWidget({ html: "<html></html>", sessionId: "ses_a", messageId: "msg_1" }, base);
  assert.equal(inChat.ok, true);
  assert.equal(saved[0].expiresAt, null);
  const loose = await registerWidget({ html: "<html></html>" }, base);
  assert.equal(loose.ok, true);
  assert.ok(saved[0].expiresAt > Date.now(), "outside any conversation: the old 24 h default");
  // and the sweep leaves a never-expiring snippet alone, a day later or ten years later
  const entry = { id: inChat.id, sessionId: "ses_a", expiresAt: null };
  let kept = null;
  const { sweep } = createCleanupSweep({ load: () => [entry], save: async (n) => { kept = n; }, now: () => new Date(Date.now() + 10 * 365 * 24 * 3600 * 1000) });
  await sweep();
  assert.equal(kept, null, "nothing expired: nothing is rewritten");
  await cleanup(inChat.id);
  await cleanup(loose.id);
});

test("forgetSession removes the widgets of a deleted conversation (entries and files) and no other", async () => {
  const mine = await registerWidget({ html: "<html>mine</html>", sessionId: "ses_gone" }, { baseUrl: "https://x.test", load: () => [], save: async () => {} });
  const theirs = await registerWidget({ html: "<html>theirs</html>", sessionId: "ses_stays" }, { baseUrl: "https://x.test", load: () => [], save: async () => {} });
  const registry = [{ id: mine.id, sessionId: "ses_gone", expiresAt: null }, { id: theirs.id, sessionId: "ses_stays", expiresAt: null }, { id: "c".repeat(64), sessionId: null, expiresAt: 1 }];
  let saved = null;
  const n = await forgetSession("ses_gone", { load: () => registry, save: async (next) => { saved = next; } });
  assert.equal(n, 1);
  assert.deepEqual(saved.map((w) => w.id), [theirs.id, "c".repeat(64)]);
  assert.equal((await readWidget(mine.id, { load: () => [], save: async () => {} })).ok, false, "the file went");
  assert.equal((await readWidget(theirs.id)).ok, true, "another conversation's snippet stays");
  assert.equal(await forgetSession("", { load: () => registry, save: async () => { throw new Error("no write"); } }), 0);
  assert.equal(await forgetSession("ses_none", { load: () => registry, save: async () => { throw new Error("no write"); } }), 0);
  await cleanup(theirs.id);
});

const answer = () => {
  const res = { status: null, headers: null, body: null, writeHead(s, h) { res.status = s; res.headers = h; }, end(b) { res.body = b; } };
  return res;
};

test("GET /widgets/<id> serves the model's document with the link and height scripts before </body>, under the widget CSP", async () => {
  const id = genWidgetId();
  const res = answer();
  await widgetView(res, `/widgets/${id}`, { read: async () => ({ ok: true, html: Buffer.from("<html><body><p>chart</p></body></html>") }) });
  assert.equal(res.status, 200);
  assert.equal(res.headers["Content-Security-Policy"], WIDGET_CSP);
  assert.equal(res.body, `<html><body><p>chart</p>${FRAME_SCRIPTS}</body></html>`);
  for (const bad of ["/widgets/", "/widgets/short", `/widgets/${id}/x`, "/widgets/../etc"]) {
    const r = answer();
    await widgetView(r, bad, { read: async () => { throw new Error("not read"); } });
    assert.equal(r.status, 404, bad);
  }
  const gone = answer();
  await widgetView(gone, `/widgets/${id}`, { read: async () => ({ ok: false }) });
  assert.equal(gone.status, 404);
});

test("the height script reports { height } once, again only when it changes, and says nothing when the document is not in a frame", () => {
  const source = HEIGHT_SCRIPT.replace(/^<script>/, "").replace(/<\/script>$/, "");
  // run the real source against a fake frame: the observers are captured so the test can fire them
  const make = (framed, h) => {
    const posted = [];
    let observer = null;
    const win = {
      pageYOffset: 0,
      addEventListener() {},
      ResizeObserver: class { constructor(cb) { observer = cb; } observe() {} },
    };
    const doc = { documentElement: { getBoundingClientRect: () => ({ height: h.value }) }, body: { scrollHeight: 10, getBoundingClientRect: () => ({ top: 0 }) }, addEventListener() {} };
    const parent = framed ? { postMessage: (m, to) => posted.push([m, to]) } : win;
    const timers = [];
    new Function("window", "document", "parent", "ResizeObserver", "setTimeout", source)(win, doc, parent, win.ResizeObserver, (f) => { timers.push(f); return timers.length; });
    return { posted, fire: () => { observer?.(); while (timers.length) timers.shift()(); } };
  };
  const h = { value: 120.4 };
  const framed = make(true, h);
  assert.deepEqual(framed.posted, [[{ height: 121 }, "*"]], "told at once, rounded up");
  framed.fire();
  assert.equal(framed.posted.length, 1, "unchanged: nothing more is sent");
  h.value = 480;
  framed.fire();
  assert.deepEqual(framed.posted.at(-1), [{ height: 480 }, "*"]);
  assert.deepEqual(make(false, { value: 100 }).posted, [], "not in a frame: silent");
});
