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
  const read = await readWidget(r.id, { load: () => saved, save: async () => {} });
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
  assert.equal((await readWidget(mine.id, { load: () => saved, save: async () => {} })).ok, false, "gone from the registry: not served");
  assert.equal((await readWidget(theirs.id, { load: () => saved, save: async () => {} })).ok, true, "another conversation's snippet stays");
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

/** The height script run against a fake frame: the document's content box, the viewport, the observers (captured so the test fires them) and one frame at a time. */
function heightFrame({ framed = true, width = 600, content = 120.4 } = {}) {
  const posted = [];
  const observers = { resize: null, mutation: null };
  const listeners = { end: null };
  const on = {};
  const winOn = {};
  const frames = [];
  const env = { content, width, innerHeight: 150, measures: 0, now: 1000 };
  const zero = new Proxy({}, { get: () => "0px" });
  const win = {
    pageYOffset: 0,
    get innerWidth() { return env.width; },
    get innerHeight() { return env.innerHeight; },
    addEventListener(type, f) { winOn[type] = f; },
    ResizeObserver: class { constructor(cb) { observers.resize = cb; } observe() {} },
    MutationObserver: class { constructor(cb) { observers.mutation = cb; } observe() {} takeRecords() { return []; } },
    requestAnimationFrame: (f) => frames.push(f),
  };
  const doc = { documentElement: {}, styleSheets: [], querySelectorAll: () => [], body: { lastElementChild: null, querySelectorAll: () => [] }, createRange: () => ({ selectNodeContents() {}, getBoundingClientRect: () => { env.measures += 1; return { width: 10, height: env.content, bottom: env.content }; } }), addEventListener(type, f) { on[type] = f; if (type === "transitionend") listeners.end = f; } };
  const timers = [];
  const parent = framed ? { postMessage: (m, to) => posted.push([m, to]) } : win;
  const source = HEIGHT_SCRIPT.replace(/^<script>/, "").replace(/<\/script>$/, "");
  new Function("window", "document", "parent", "ResizeObserver", "MutationObserver", "requestAnimationFrame", "setTimeout", "getComputedStyle", "Date", source)(
    win, doc, parent, win.ResizeObserver, win.MutationObserver, win.requestAnimationFrame, (f) => timers.push(f), () => zero, { now: () => env.now },
  );
  function frame() { const run = frames.splice(0); const late = timers.splice(0); [...run, ...late].forEach((f) => f()); };
  const box = {};
  const transition = (type, target = box, propertyName = "height") => { if (on[type]) on[type]({ target, propertyName }); };
  return { posted, env, frame, fire: () => observers.mutation([]), fireEnd: () => { transition("transitionend"); frame(); },
    // the frame itself was resized (the window's own `resize` event, then the observer's tick), and a transition the page's CSS starts / ends / loses
    frameResized: () => { if (winOn.resize) winOn.resize({}); observers.resize([]); frame(); },
    transition: (type, target, prop) => { transition(type, target, prop); frame(); },
    // a person's input reaches the document (a pointer press, a key, a changed control): it changes nothing in the DOM itself
    input: (type) => { if (on[type]) on[type]({ target: box }); frame(); },
    // `changed`: the node the change was made on (an attribute set, or `childList`: a child added); none for a change to nodes the test doesn't follow
    mutate: (changed, type = "attributes") => { observers.mutation(changed ? [{ type, target: changed }] : []); frame(); }, resize: () => { observers.resize([]); frame(); } };
}

/** The app resized the frame to the 240 we said and a viewport-relative box inside grew by its margin, twice (256, then 272); the only wake-up each time is a resize, no mutation. */
function frameGrowsBoxSizedByViewport(f) {
  f.env.innerHeight = 240;
  f.env.content = 256;
  f.resize();
  f.env.innerHeight = 256;
  f.env.content = 272;
  f.resize();
}

test("the height script reports the content's height once (rounded up), and again only when it changes", () => {
  const f = heightFrame({ content: 120.4 });
  assert.deepEqual(f.posted, [[{ height: 121 }, "*"]], "told at once");
  f.mutate();
  assert.equal(f.posted.length, 1, "unchanged: nothing more is sent");
  f.env.content = 480;
  f.mutate();
  assert.deepEqual(f.posted.at(-1), [{ height: 480 }, "*"]);
  f.env.content = 200;
  f.mutate();
  assert.deepEqual(f.posted.at(-1), [{ height: 200 }, "*"], "a shrink is told too");
});

test("the height script says nothing when the document is not in a frame", () => {
  assert.deepEqual(heightFrame({ framed: false }).posted, []);
});

test("growth that comes with the frame's own new height and no change to the document (a box sized by the viewport) is not reported, so the frame can't chase its own tail; a real change always is", () => {
  const f = heightFrame({ content: 240 });
  assert.equal(f.posted.length, 1);
  frameGrowsBoxSizedByViewport(f);
  assert.equal(f.posted.length, 1, "frame height changed, no mutation, same width: not content");
  // a SECOND look at the same content with the frame's height unchanged since the last look (what the real frame does: one resize, two notifications) is the same frame-made growth, not new
  f.resize();
  f.resize();
  assert.equal(f.posted.length, 1, "seen already by the previous measurement: still not content");
  // the content really grows (a mutation): told
  f.mutate();
  assert.deepEqual(f.posted.at(-1), [{ height: 272 }, "*"]);
  // and a change of width reflows text: told on a resize
  f.env.width = 400;
  f.env.content = 300;
  f.resize();
  assert.deepEqual(f.posted.at(-1), [{ height: 300 }, "*"]);
  // a shrink on a resize is told as well
  f.env.content = 250;
  f.resize();
  assert.deepEqual(f.posted.at(-1), [{ height: 250 }, "*"]);
});

test("a change to the document that leaves the height unchanged (a ticking clock) is spent: the growth the frame's own resize causes afterwards is still not reported", () => {
  const f = heightFrame({ content: 240 });
  assert.equal(f.posted.length, 1);
  f.mutate(); // the clock ticks: the document changed, the height did not
  f.mutate();
  assert.equal(f.posted.length, 1);
  frameGrowsBoxSizedByViewport(f);
  assert.equal(f.posted.length, 1, "no new change to the document: the growth is the frame's own");
  f.mutate(); // a real change after that is told
  assert.deepEqual(f.posted.at(-1), [{ height: 272 }, "*"]);
});

test("growth while the frame's height stayed the same (a CSS transition or animation: no mutation, only resize ticks) is the content's own and is reported, step by step to its final height", () => {
  const f = heightFrame({ content: 100 });
  assert.deepEqual(f.posted.at(-1), [{ height: 100 }, "*"]);
  for (const h of [143, 260, 410, 550]) {
    f.env.content = h; // the frame is not resized between ticks (innerHeight stays): the transition is the page's own
    f.resize();
    assert.deepEqual(f.posted.at(-1), [{ height: h }, "*"]);
  }
  // and the final size after the transition ends is not swallowed either, even right after the app resized the frame to an earlier step
  f.env.innerHeight = 551;
  f.env.content = 600;
  f.fireEnd();
  assert.deepEqual(f.posted.at(-1), [{ height: 600 }, "*"]);
});

/** The app's side of the loop against the fake frame: the frame takes the last height told, then the page's CSS reacts (`height: calc(100vh + 16px)` with a height transition: a new transition runs toward the new viewport, in `steps` ticks, then ends). */
function viewportTallLoop(f, { rise = 16, steps = 4, cycles = 12 } = {}) {
  const el = {};
  for (let i = 0; i < cycles; i++) {
    const told = f.posted.at(-1)[0].height;
    if (told === f.env.innerHeight) break; // the frame already has it: nothing moves any more
    f.env.innerHeight = told;
    f.frameResized();
    const from = f.env.content, to = told + rise;
    f.transition("transitionrun", el);
    for (let s = 1; s <= steps; s++) { f.env.content = from + ((to - from) * s) / steps; f.resize(); }
    f.env.content = to;
    f.transition("transitionend", el);
  }
}

test("a box sized by the viewport with a CSS height transition (height: calc(100vh + 16px)) does not grow the frame step after step: the transitions the frame's own resize starts are the frame talking", () => {
  const f = heightFrame({ content: 232 });
  f.env.innerHeight = 216;
  assert.deepEqual(f.posted, [[{ height: 232 }, "*"]], "told once at load");
  viewportTallLoop(f);
  assert.deepEqual(f.posted, [[{ height: 232 }, "*"]], "no further message: the growth came from the frame's height, not from the page");
});

test("a transition the page starts itself (a change to the document) is still told, step by step to its final height, while the app resizes the frame in between", () => {
  const f = heightFrame({ content: 100 });
  f.env.innerHeight = 100;
  const el = {};
  f.mutate(); // the page changed: a class is set, a transition will run
  f.transition("transitionrun", el);
  f.env.content = 143;
  f.resize();
  assert.deepEqual(f.posted.at(-1), [{ height: 143 }, "*"]);
  f.env.innerHeight = 143; // the app followed
  f.frameResized();
  f.env.content = 260;
  f.resize();
  assert.deepEqual(f.posted.at(-1), [{ height: 260 }, "*"]);
  // the page reacts to the new frame height with a change of its own (a script sets a class) and a second transition starts: the page's, not the frame's
  f.env.innerHeight = 260;
  f.frameResized();
  f.mutate();
  const other = {};
  f.transition("transitionrun", other);
  f.env.content = 400;
  f.resize();
  assert.deepEqual(f.posted.at(-1), [{ height: 400 }, "*"]);
  f.env.content = 600;
  f.transition("transitionend", el);
  f.transition("transitionend", other);
  assert.deepEqual(f.posted.at(-1), [{ height: 600 }, "*"]);
});

// A transition the PAGE starts (a class set) shortly after the app resized the frame must not be claimed as the frame's: its growth after the first step and its end
// would never be told and the card would stay short of the content (measured in Chrome: chained / staggered reveals stopped 49-240 px short).
test("a page's own transition that starts soon after a frame resize is still told to its final height", () => {
  const f = heightFrame({ content: 100 });
  f.env.innerHeight = 100;
  const a = {}, b = {};
  f.mutate(); // the page opens panel a
  f.transition("transitionrun", a);
  f.env.content = 143;
  f.resize();
  assert.deepEqual(f.posted.at(-1), [{ height: 143 }, "*"]);
  f.env.innerHeight = 143; // the app followed
  f.frameResized();
  f.mutate(); // the page opens panel b (a staggered reveal, or a second click)
  f.env.content = 200;
  f.resize();
  f.transition("transitionrun", b);
  f.env.content = 300;
  f.resize();
  f.env.content = 350;
  f.transition("transitionend", b);
  assert.deepEqual(f.posted.at(-1), [{ height: 350 }, "*"], "the card reaches the content's final height");
});

test("a transition that starts after the frame was resized is the frame's only when nothing in the document changed since the resize (the page's change in between voids the claim)", () => {
  const f = heightFrame({ content: 100 });
  f.env.innerHeight = 100;
  const a = {};
  f.env.innerHeight = 140;
  f.frameResized(); // quiet frame resize: a transition starting now would be the frame's
  f.mutate(); // ...but the page changes (a class set) before the transition starts
  f.transition("transitionrun", a);
  f.env.content = 150;
  f.resize();
  assert.deepEqual(f.posted.at(-1), [{ height: 150 }, "*"]);
  f.env.content = 220;
  f.resize();
  assert.deepEqual(f.posted.at(-1), [{ height: 220 }, "*"], "its growth is told step after step");
  f.env.content = 260;
  f.transition("transitionend", a);
  assert.deepEqual(f.posted.at(-1), [{ height: 260 }, "*"], "and so is its end");
});

test("a frame resize soon after a change to the document claims no transition: the transition that change starts only runs a frame later, after the resize event (staggered reveals)", () => {
  const f = heightFrame({ content: 100 });
  const a = {}, b = {};
  f.mutate();
  f.transition("transitionrun", a);
  f.env.content = 150;
  f.resize();
  f.env.now += 30;
  f.mutate(); // the page opens panel b ...
  f.env.now += 30;
  f.env.innerHeight = 150; // ... and the app's resize to the height told for a lands first
  f.frameResized();
  f.transition("transitionrun", b); // ... then b's transition runs
  f.env.content = 220;
  f.resize();
  f.env.content = 300;
  f.resize();
  assert.deepEqual(f.posted.at(-1), [{ height: 300 }, "*"]);
  f.transition("transitionend", b);
  f.transition("transitionend", a);
});

test("a frame resize that follows a quiet 250 ms in the document claims the transition that starts next, and a change just before it does not", () => {
  const quiet = heightFrame({ content: 100 });
  quiet.env.content = 110;
  quiet.mutate(); // a change that is told (110)
  quiet.env.now += 300;
  quiet.env.innerHeight = 140;
  quiet.frameResized();
  quiet.transition("transitionrun", {});
  quiet.env.content = 150;
  quiet.resize();
  quiet.env.content = 220;
  quiet.resize();
  assert.deepEqual(quiet.posted.at(-1), [{ height: 110 }, "*"], "the frame's own transition is held");

  const busy = heightFrame({ content: 100 });
  busy.env.content = 110;
  busy.mutate();
  busy.env.now += 200;
  busy.env.innerHeight = 140;
  busy.frameResized();
  busy.transition("transitionrun", {});
  busy.env.content = 150;
  busy.resize();
  busy.env.content = 220;
  busy.resize();
  assert.deepEqual(busy.posted.at(-1), [{ height: 220 }, "*"], "a change 200 ms before: not the frame's");
});

test("a transition that starts more than 250 ms after the frame was resized is the page's; one that starts within 250 ms is the frame's", () => {
  const late = heightFrame({ content: 100 });
  late.env.innerHeight = 140;
  late.frameResized();
  late.env.now += 300;
  late.transition("transitionrun", {});
  late.env.content = 150;
  late.resize();
  late.env.content = 220;
  late.resize();
  assert.deepEqual(late.posted.at(-1), [{ height: 220 }, "*"], "told: nothing ties it to the resize");

  const soon = heightFrame({ content: 100 });
  soon.env.innerHeight = 140;
  soon.frameResized();
  soon.env.now += 200;
  soon.transition("transitionrun", {});
  soon.env.content = 150;
  soon.resize();
  soon.env.content = 220;
  soon.resize();
  assert.deepEqual(soon.posted, [[{ height: 100 }, "*"]], "held: it is the frame's own");
});

// #213: a CSS-only toggle (`input:checked + .panel { height: ... ; transition: height }`) changes no node and no attribute, so only the person's input says the page started the transition.
// Chrome: two such panels clicked 100 ms apart, the card stopped at 591 px with the content at 640.
for (const type of ["pointerdown", "keydown", "change"]) {
  test(`a transition a CSS-only toggle starts right after a frame resize (${type} reaches the document first) is the page's and is told to its final height`, () => {
    const f = heightFrame({ content: 100 });
    f.env.now += 1000;
    f.env.innerHeight = 140;
    f.frameResized(); // the app followed the last height told; the document had been quiet
    f.env.now += 100;
    f.input(type); // the person toggles a panel: no DOM change
    f.env.now += 20;
    const a = {};
    f.transition("transitionrun", a); // :checked starts the panel's height transition
    f.env.content = 150;
    f.resize();
    f.env.content = 220;
    f.resize();
    assert.deepEqual(f.posted.at(-1), [{ height: 220 }, "*"], "its growth is told");
    f.env.content = 300;
    f.transition("transitionend", a);
    assert.deepEqual(f.posted.at(-1), [{ height: 300 }, "*"], "and so is its end");
  });
}

test("a person's input just before a frame resize (a toggle's transition is only run a frame after it) claims nothing", () => {
  const f = heightFrame({ content: 100 });
  f.env.now += 1000;
  f.input("pointerdown");
  f.env.now += 30;
  f.env.innerHeight = 140;
  f.frameResized();
  const a = {};
  f.transition("transitionrun", a);
  f.env.content = 150;
  f.resize();
  f.env.content = 220;
  f.resize();
  assert.deepEqual(f.posted.at(-1), [{ height: 220 }, "*"], "told: the transition is the page's");
  f.env.content = 300;
  f.transition("transitionend", a);
  assert.deepEqual(f.posted.at(-1), [{ height: 300 }, "*"], "and so is its end");
});

// #213 round 2: a click or a key changes nothing in the document, so on a page sized by the viewport (a `100vh` wrapper and the default body margin) it must not be told as growth, or the card grows on every key (Chrome: 204 -> 528 px).
for (const type of ["pointerdown", "keydown", "change"]) {
  test(`a person's input (${type}) on a page sized by the viewport reports nothing: it is no change to the document`, () => {
    const f = heightFrame({ content: 240 });
    assert.equal(f.posted.length, 1);
    f.env.innerHeight = 240; // the app followed the height told; the wrapper, sized by the viewport, grew by its margin
    f.env.content = 256;
    f.resize();
    assert.equal(f.posted.length, 1, "growth the frame made is held");
    for (let i = 0; i < 11; i++) {
      f.env.now += 50;
      f.input(type);
      f.env.innerHeight = f.env.content; // the app follows whatever is told
      f.env.content += 16;
      f.resize();
    }
    assert.equal(f.posted.length, 1, "no step of viewport-made growth is told because a key or a click came in");
  });
}

// #220: a CSS-only toggle on a page sized by the viewport. The toggle's own `transitionend` and every key restart the quiet period, so the wrapper's transition, retargeted by each
// frame resize, was claimed by nobody and the card ratcheted (Chrome: ~1250 px instead of ~500).
test("a transition already seen to be the frame's stays the frame's when the frame is resized again soon after a toggle or a key", () => {
  const f = heightFrame({ content: 232 });
  f.env.now += 1000;
  f.env.innerHeight = 232; // the app followed; the quiet document makes the wrapper's transition the frame's
  f.frameResized();
  const wrapper = {}, panel = {};
  f.transition("transitionrun", wrapper);
  f.env.content = 248;
  f.transition("transitionend", wrapper);
  assert.deepEqual(f.posted, [[{ height: 232 }, "*"]]);
  /** The app follows the height last told, and the wrapper, sized by the viewport, transitions after it. */
  const followed = (to) => {
    f.env.innerHeight = f.posted.at(-1)[0].height;
    f.frameResized();
    f.transition("transitioncancel", wrapper);
    f.transition("transitionrun", wrapper);
    f.env.content = (f.env.content + to) / 2;
    f.resize();
    f.env.content = to;
    f.resize();
  };
  f.env.now += 1000;
  f.input("pointerdown"); // the person opens the panel
  f.env.now += 20;
  f.transition("transitionrun", panel);
  f.env.content = 300;
  f.resize();
  assert.deepEqual(f.posted.at(-1), [{ height: 300 }, "*"], "the panel's growth is told");
  f.env.now += 30;
  followed(340); // mid-toggle
  f.env.content = 448;
  f.transition("transitionend", panel);
  assert.deepEqual(f.posted.at(-1), [{ height: 448 }, "*"], "and so is its end");
  f.env.now += 30;
  f.input("keydown"); // the person types right away
  f.env.now += 20;
  followed(664);
  f.transition("transitionend", wrapper);
  assert.deepEqual(f.posted.map(([m]) => m.height), [232, 300, 448], "the wrapper's growth is the frame's own: not told");
});

/** An element as the script sees one in a mutation record: it contains itself and the ones given. A change on or around it starts its height transition (just created, so still pending), unless a test says otherwise. */
const element = (...inside) => ({ contains(other) { return other === this || inside.includes(other); }, getAnimations: () => [{ transitionProperty: "height", pending: true }] });

/** A transition on `el` that grows the content, seen by the observer halfway (150) and ending at 300. */
function playTransition(f, el) {
  f.transition("transitionrun", el);
  f.env.content = 150;
  f.resize();
  f.env.content = 300;
  f.transition("transitionend", el);
}

// #222: the same page, the panel opened by a button's script (a class set on the panel). That change forgot that the wrapper's transition was the frame's, and the card ratcheted (Chrome: ~1880 px instead of ~500).
test("a transition seen to be the frame's stays the frame's after the page changes some other node (a button's script opens a panel)", () => {
  const f = heightFrame({ content: 232 });
  f.env.now += 1000;
  f.env.innerHeight = 232;
  f.frameResized();
  const wrapper = element(), panel = element();
  f.transition("transitionrun", wrapper);
  f.env.content = 248;
  f.transition("transitionend", wrapper);
  f.env.now += 1000;
  f.input("pointerdown");
  f.env.content = 448;
  f.mutate(panel); // the script sets the panel's class
  assert.deepEqual(f.posted.at(-1), [{ height: 448 }, "*"], "the panel is told");
  f.env.now += 20;
  f.env.innerHeight = 448; // the app follows, and the wrapper transitions after it
  f.frameResized();
  f.transition("transitionrun", wrapper);
  f.env.content = 560;
  f.resize();
  f.env.content = 664;
  f.transition("transitionend", wrapper);
  assert.deepEqual(f.posted.map(([m]) => m.height), [232, 448], "the wrapper's growth is the frame's own: not told");
});

test("a script that inserts the panel (a child added around the wrapper, no attribute set) does not forget that the wrapper's transition was the frame's", () => {
  const f = heightFrame({ content: 232 });
  f.env.now += 1000;
  f.env.innerHeight = 232;
  f.frameResized();
  const wrapper = element(), body = element(wrapper);
  f.transition("transitionrun", wrapper);
  f.env.content = 248;
  f.transition("transitionend", wrapper);
  f.env.now += 1000;
  f.input("pointerdown");
  f.env.content = 448;
  f.mutate(body, "childList");
  f.env.now += 20;
  f.env.innerHeight = 448;
  f.frameResized();
  f.transition("transitionrun", wrapper);
  f.env.content = 664;
  f.transition("transitionend", wrapper);
  assert.deepEqual(f.posted.map(([m]) => m.height), [232, 448]);
});

// A change around the element may be what starts its next transition (`.open .panel`): it is forgotten, like one on the element itself (below).
test("after a change on an ancestor, a transition on an element once seen as the frame's is the page's, even right after a frame resize", () => {
  const f = heightFrame({ content: 100 });
  f.env.now += 1000;
  f.env.innerHeight = 140;
  f.frameResized();
  const el = element(), around = element(el);
  f.transition("transitionrun", el);
  f.transition("transitionend", el);
  f.env.now += 30;
  f.mutate(around);
  playTransition(f, el);
  assert.deepEqual(f.posted.at(-1), [{ height: 300 }, "*"]);
});

// #232: `body.o .p`: the class is set on an ancestor of the wrapper too, but starts no transition on it. Forgetting the wrapper there ratcheted the card (Chrome: ~830 px instead of ~470).
for (const [what, running] of [["has no transition", []], ["is still running an earlier one", [{ transitionProperty: "height", pending: false }]], ["only starts one of another property", [{ transitionProperty: "color", pending: true }]]]) {
  test(`a change on an ancestor after which a remembered element ${what} leaves it the frame's`, () => {
    const f = heightFrame({ content: 232 });
    f.env.now += 1000;
    f.env.innerHeight = 232;
    f.frameResized();
    const wrapper = element(), body = element(wrapper);
    f.transition("transitionrun", wrapper);
    f.env.content = 248;
    f.transition("transitionend", wrapper);
    wrapper.getAnimations = () => running;
    f.env.now += 1000;
    f.env.content = 448;
    f.mutate(body); // the script sets the body's class, which opens the panel
    assert.deepEqual(f.posted.at(-1), [{ height: 448 }, "*"], "the panel is told");
    f.env.now += 30;
    f.env.innerHeight = 448; // the app follows
    f.frameResized();
    f.transition("transitionrun", wrapper);
    f.env.content = 664;
    f.resize();
    f.transition("transitionend", wrapper);
    assert.deepEqual(f.posted.map(([m]) => m.height), [232, 448], "the wrapper's growth is the frame's own: not told");
  });
}

// The other side of the rule above: what the page or the person starts on that same element is still the page's.
for (const [who, act] of [["a person's input", (f) => f.input("pointerdown")], ["a change on the element", (f, el) => { f.mutate(el); }]]) {
  test(`a transition ${who} starts on an element once seen as the frame's is the page's and is told to its final height`, () => {
    const f = heightFrame({ content: 100 });
    f.env.now += 1000;
    f.env.innerHeight = 140;
    f.frameResized();
    const el = element();
    f.transition("transitionrun", el); // the frame's own
    f.transition("transitionend", el);
    f.env.now += 30;
    act(f, el);
    playTransition(f, el);
    assert.deepEqual(f.posted.at(-1), [{ height: 300 }, "*"]);
  });
}

// #220 review: a panel with a viewport-relative size (`max-height: 80vh`) is retargeted by the frame's resize while it opens, so it is seen as the frame's too. Opening it again is still the person's (Chrome: the card stopped short on the 2nd opening).
test("a panel once retargeted by the frame's resize is the page's again when the person reopens it: open, close, open", () => {
  const f = heightFrame({ content: 100 });
  const panel = {};
  /** The person presses, and a frame later the panel's transition starts. */
  const press = () => {
    f.env.now += 1000;
    f.input("pointerdown");
    f.env.now += 20;
    f.transition("transitionrun", panel);
  };
  /** The app follows the height last told and the panel, sized by the viewport, is retargeted. */
  const followed = () => {
    f.env.innerHeight = f.posted.at(-1)[0].height;
    f.frameResized();
    f.transition("transitioncancel", panel);
    f.transition("transitionrun", panel);
  };
  press(); // open
  f.env.content = 200;
  f.resize();
  f.env.now += 300; // quiet again
  followed();
  f.env.content = 240;
  f.transition("transitionend", panel);
  press(); // close
  f.env.content = 100;
  f.transition("transitionend", panel);
  assert.deepEqual(f.posted.at(-1), [{ height: 100 }, "*"]);
  press(); // open again
  f.env.content = 150;
  f.resize();
  f.env.now += 30;
  followed();
  f.env.content = 200;
  f.resize();
  f.env.content = 240;
  f.transition("transitionend", panel);
  assert.deepEqual(f.posted.at(-1), [{ height: 240 }, "*"], "as tall as the first time");
});

// #222 review: a button that shows a loading line, then sets a class on itself to open a sibling panel. The change is neither on nor around the panel; only the press tells that the next transition is the person's.

test("a vh-sized panel opened by a class on a sibling, with a loading line before each toggle, is told on the second opening too", () => {
  const f = heightFrame({ content: 216 });
  const panel = element(), button = element(), status = element();
  const follow = () => { f.env.now += 20; f.env.innerHeight = f.posted.at(-1)[0].height; f.frameResized(); };
  const toggle = (to) => {
    f.env.now += 1000;
    f.input("pointerdown");
    f.env.content = 266;
    f.mutate(status, "childList"); // "Loading"
    follow();
    f.env.now += 130;
    f.env.content = 216;
    f.mutate(button); // the loading line goes and the button's class is set
    f.transition("transitionrun", panel);
    follow();
    f.transition("transitioncancel", panel);
    f.transition("transitionrun", panel); // retargeted by the new frame height
    f.env.content = to;
    f.resize();
    f.env.now += 300;
    f.transition("transitionend", panel);
  };
  // the panel is once seen as the frame's
  f.env.now += 1000;
  f.env.innerHeight = 216;
  f.frameResized();
  f.transition("transitionrun", panel);
  f.transition("transitionend", panel);
  toggle(340);
  assert.deepEqual(f.posted.at(-1), [{ height: 340 }, "*"]);
});

test("a chained reveal (the second panel opens on the first one's transitionend) is told to its final height", () => {
  const f = heightFrame({ content: 100 });
  f.env.innerHeight = 100;
  const a = {}, b = {};
  f.mutate();
  f.transition("transitionrun", a);
  f.env.content = 200;
  f.resize();
  f.env.innerHeight = 200; // the app followed
  f.frameResized();
  f.env.content = 300;
  f.transition("transitionend", a);
  f.mutate(); // the page's handler opens the second panel
  f.transition("transitionrun", b);
  f.env.content = 450;
  f.resize();
  f.env.content = 600;
  f.transition("transitionend", b);
  assert.deepEqual(f.posted.at(-1), [{ height: 600 }, "*"]);
});

test("a claimed transition whose element is removed from the document stops holding growth", () => {
  const f = heightFrame({ content: 100 });
  const gone = { isConnected: true }, next = {};
  f.env.innerHeight = 140;
  f.frameResized();
  f.transition("transitionrun", gone); // the frame's own
  f.env.content = 110;
  f.resize();
  assert.deepEqual(f.posted, [[{ height: 100 }, "*"]], "held while it runs");
  gone.isConnected = false; // the page removes the element: no transitionend or transitioncancel reaches the document
  f.env.content = 120;
  f.mutate();
  f.transition("transitionrun", next); // a later transition the page starts
  f.env.content = 200;
  f.resize();
  f.env.content = 330;
  f.resize();
  assert.deepEqual(f.posted.at(-1), [{ height: 330 }, "*"], "the page's later growth is told");
});

test("the height script sends at most one message per frame, however many changes arrive in it", () => {
  const f = heightFrame({ content: 100 });
  f.posted.length = 0;
  f.env.measures = 0;
  for (let i = 1; i <= 50; i++) {
    f.env.content = 100 + i;
    f.fire();
  }
  assert.equal(f.posted.length, 0, "nothing is sent until the frame runs");
  assert.equal(f.env.measures, 0, "nothing is measured until the frame runs");
  f.frame();
  assert.deepEqual(f.posted, [[{ height: 150 }, "*"]], "one message, the last height");
  assert.equal(f.env.measures, 1, "one measurement for the whole burst");
});

// ---------------------------------------------------------------------------
// Review round: the registry has one writer at a time, and a widget is served only while the registry knows it
// ---------------------------------------------------------------------------

/** An in-memory registry shaped like the real one: `load` reads a fresh copy, `save` lands a tick later (the real one writes a file). */
const memoryRegistry = (initial = []) => {
  const db = { list: structuredClone(initial) };
  return { db, load: () => structuredClone(db.list), save: async (next) => { await new Promise((r) => setImmediate(r)); db.list = structuredClone(next); } };
};

test("a widget registered while a conversation's snippets are being removed keeps its entry, and the deleted ones are not served", async () => {
  const gone = await registerWidget({ html: "<html>gone</html>", sessionId: "ses_gone" }, { baseUrl: "https://x.test", load: () => [], save: async () => {} });
  const reg = memoryRegistry([{ id: gone.id, sessionId: "ses_gone", expiresAt: null }]);
  const [removed, fresh] = await Promise.all([
    forgetSession("ses_gone", reg),
    registerWidget({ html: "<html>fresh</html>", sessionId: "ses_new" }, { baseUrl: "https://x.test", load: reg.load, save: reg.save }),
  ]);
  assert.equal(removed, 1);
  assert.equal(fresh.ok, true);
  assert.deepEqual(reg.db.list.map((w) => w.id), [fresh.id], "the new widget's entry was not lost to the delete's older snapshot");
  assert.equal((await readWidget(fresh.id, reg)).ok, true);
  assert.equal((await readWidget(gone.id, reg)).ok, false, "the deleted conversation's widget is not served");
  const res = answer();
  await widgetView(res, `/widgets/${gone.id}`, { read: (id) => readWidget(id, reg) });
  assert.equal(res.status, 404);
  await cleanup(fresh.id);
  await cleanup(gone.id);
});

test("registrations, deletions and the expiry sweep running together never lose or resurrect an entry", async () => {
  const reg = memoryRegistry();
  const keep = await Promise.all(Array.from({ length: 6 }, (_, i) => registerWidget({ html: `<html>${i}</html>`, sessionId: `ses_${i % 2}` }, { baseUrl: "https://x.test", load: reg.load, save: reg.save })));
  const { sweep } = createCleanupSweep({ ...reg, now: () => new Date() });
  const late = registerWidget({ html: "<html>late</html>", sessionId: "ses_1" }, { baseUrl: "https://x.test", load: reg.load, save: reg.save });
  await Promise.all([forgetSession("ses_0", reg), sweep(), late]);
  const lateId = (await late).id;
  const want = [...keep.filter((_, i) => i % 2 === 1).map((k) => k.id), lateId].sort();
  assert.deepEqual(reg.db.list.map((w) => w.id).sort(), want);
  for (const id of want) await cleanup(id);
  for (const k of keep) await cleanup(k.id);
});

test("a widget whose file is still on disk but is not in the registry is not served (membership, not only existence)", async () => {
  const w = await registerWidget({ html: "<html>mine</html>", sessionId: "ses_a" }, { baseUrl: "https://x.test", load: () => [], save: async () => {} });
  assert.equal((await readWidget(w.id, { load: () => [], save: async () => {} })).ok, false);
  assert.equal((await readWidget(w.id, { load: () => [{ id: w.id }], save: async () => {} })).ok, true);
  await cleanup(w.id);
});

// ---------------------------------------------------------------------------
// Round 2: a registration is one turn of the registry lock, taken before its first async step
// ---------------------------------------------------------------------------

test("registering and deleting the SAME conversation at the same time: a delete asked while the registration is still writing waits for it and removes it (not served, no file left); one asked before it leaves it alone", async () => {
  const { existsSync } = await import("node:fs");
  const dirOf = (id) => join(homedir(), STATE_DIRNAME, "widgets", id);
  for (const gap of [0, 1, 3]) {
    const reg = memoryRegistry();
    const made = registerWidget({ html: "<html>x</html>", sessionId: "ses_race" }, { baseUrl: "https://x.test", load: reg.load, save: reg.save });
    for (let i = 0; i < gap; i++) await new Promise((r) => setImmediate(r)); // the file write is in flight; the delete arrives somewhere inside it
    const removed = await forgetSession("ses_race", reg);
    const out = await made;
    assert.equal(out.ok, true);
    assert.equal(removed, 1, `gap ${gap}: the delete found the pending registration`);
    assert.equal((await readWidget(out.id, reg)).ok, false, `gap ${gap}: not served after the delete`);
    assert.equal(existsSync(dirOf(out.id)), false, `gap ${gap}: no orphan file`);
    assert.deepEqual(reg.db.list, [], `gap ${gap}`);
  }
  // asked BEFORE the registration begins, the delete has nothing to remove and the widget made afterwards stands
  const reg = memoryRegistry();
  const first = forgetSession("ses_race", reg);
  const out = await registerWidget({ html: "<html>y</html>", sessionId: "ses_race" }, { baseUrl: "https://x.test", load: reg.load, save: reg.save });
  assert.equal(await first, 0);
  assert.equal((await readWidget(out.id, reg)).ok, true);
  await cleanup(out.id);
});

test("a registration whose save fails leaves no orphan file", async () => {
  const { existsSync } = await import("node:fs");
  let id = null;
  await assert.rejects(
    registerWidget({ html: "<html>x</html>", sessionId: "ses_a" }, { baseUrl: "https://x.test", load: () => [], save: async () => { throw new Error("disk full"); }, publish: (p) => { id = p.id; } }),
    /disk full/,
  );
  const dir = join(homedir(), STATE_DIRNAME, "widgets");
  const { readdirSync } = await import("node:fs");
  const before = existsSync(dir) ? readdirSync(dir).length : 0;
  await assert.rejects(registerWidget({ html: "<html>y</html>", sessionId: "ses_a" }, { baseUrl: "https://x.test", load: () => [], save: async () => { throw new Error("disk full"); } }), /disk full/);
  assert.equal(existsSync(dir) ? readdirSync(dir).length : 0, before, "nothing new on disk");
  assert.equal(id, null);
});
