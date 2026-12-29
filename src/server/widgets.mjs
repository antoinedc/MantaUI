// widgets.mjs — inline widget store + read for manta-server.
//
// The remote AI authors a full standalone HTML document (an inline widget —
// e.g. a chart, a mini-app) and calls the global opencode `widget_show` tool
// (docs/opencode-tools/widget.ts), which POSTs to manta-server's /api/widgets.
// The HTML is stored under ~/.manta/widgets/<id>/index.html and served from
// manta-server itself at GET /widgets/<id> under the box's own published
// hostname. Registration announces the widget to the clients on the bus as
// ONE kind, `widget`, with an `action` discriminator — mirroring media.mjs's
// announcement pattern. servePage.mjs is the storage sibling; this module is
// servePage's storage + media's announcement.
//
// The widget id is a security boundary: 32 crypto-random bytes, hex (64
// chars). It is both the registry key and the path-traversal guard before any
// filesystem touch, mirroring servePage's isValidSubdomain.
//
// A widget is a chat snippet, kept as long as its conversation exists (HTML
// artifacts step 2): it has no expiry when it was made in a conversation, and
// goes when that conversation is deleted (`forgetSession`). A caller's own
// `ttlHours` is still honoured, and a widget made outside any conversation keeps
// the old 24 h default. A cleanup sweep removes expired entries every 5 minutes
// (the same startPoller shape the neighbouring stores use).

import { mkdir, writeFile, rm } from "node:fs/promises";
import { existsSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { join, dirname } from "node:path";
import { statePath } from "../shared/paths.mjs";
import { readJsonSync, writeJsonAtomic } from "./jsonStore.mjs";
import { startPoller } from "./startPoller.mjs";
import { sandboxedHtmlHeaders } from "./htmlHeaders.mjs";
import { withFrameScripts } from "./framedHtml.mjs";
import { openSendable } from "./sendableFile.mjs";

const STORE_PATH = statePath("widgets.json");
const WIDGETS_DIR = statePath("widgets");
const DEFAULT_TTL_HOURS = 24;

// Cleanup sweep interval — 5 min, matching servePage. Coarse enough to be
// cheap, fine enough that expired widgets don't linger.
const CLEANUP_MS = 5 * 60 * 1000;

// ---------------------------------------------------------------------------
// The widget CSP — defined ONCE here and exported. The clients do not restate
// it, do not parse it, and do not carry their own copy.
// ---------------------------------------------------------------------------
//
// Three things here are load-bearing. Do not "tidy" any of them (see issue):
//   - `sandbox` WITHOUT `allow-same-origin`. `allow-scripts allow-same-origin`
//     together is a documented sandbox escape — the frame becomes same-origin
//     with its embedder and can rewrite its own sandbox attribute. Never add it.
//   - `connect-src 'none'` is the whole exfiltration defence. A widget that can
//     draw but cannot open a socket has a tiny blast radius. Never relax it,
//     and never add a "just for charts" exception — chart libraries must be
//     inlined into the widget HTML by the model, not fetched.
//   - `'unsafe-inline'` for script/style is deliberate and safe here precisely
//     because there is no network and no same-origin. Do not replace it with a
//     nonce scheme; that buys nothing and adds a code path.
export const WIDGET_CSP = [
  "sandbox allow-scripts",
  "default-src 'none'",
  "script-src 'unsafe-inline'",
  "style-src 'unsafe-inline'",
  "img-src data: blob:",
  "font-src data:",
  "connect-src 'none'",
  "form-action 'none'",
  "frame-src 'none'",
].join("; ");

// Strict widget-id validator — 32 bytes of hex = 64 hex chars. Used both as
// the registry key and as the path-traversal guard before touching the
// filesystem, so a crafted `/widgets/../../etc/passwd` can never escape
// ~/.manta/widgets/.
export function isValidWidgetId(id) {
  return typeof id === "string" && /^[0-9a-f]{64}$/.test(id);
}

export function genWidgetId() {
  return randomBytes(32).toString("hex");
}

// Pure URL builder. Centralises the path shape so callers don't reconstruct
// it independently. The URL is served from manta-server itself under the box's
// own hostname (/widgets/<id>), like /pages/<sub>.
export function widgetUrl(baseUrl, id) {
  return `${baseUrl}/widgets/${id}`;
}

function resolveWidgetFile(id) {
  return join(WIDGETS_DIR, id, "index.html");
}

function resolveWidgetDir(id) {
  return join(WIDGETS_DIR, id);
}

// ---------------------------------------------------------------------------
// Store — durable registry in ~/.manta/widgets.json
// ---------------------------------------------------------------------------

export function loadWidgets(path = STORE_PATH) {
  const parsed = readJsonSync(path, {});
  return Array.isArray(parsed.widgets) ? parsed.widgets : [];
}

export function saveWidgets(widgets, path = STORE_PATH) {
  return writeJsonAtomic(path, JSON.stringify({ widgets }, null, 2));
}

// Resolve the registry's `expiresAt` from the caller-provided `ttlHours`,
// mirroring servePage's resolveExpiresAt:
//   - undefined/null → null (kept with its conversation) when the widget was made
//                      in one (`inConversation`), else DEFAULT_TTL_HOURS from `now`
//   - 0              → null (never expires; sweep filter skips falsy)
//   - any other number → now + ttlHours * 3600 * 1000
//   - non-number / negative / non-finite → {ok:false, error}
export function resolveExpiresAt(ttlHours, now = Date.now(), { inConversation = false } = {}) {
  if (ttlHours === undefined || ttlHours === null) {
    return { ok: true, expiresAt: inConversation ? null : now + DEFAULT_TTL_HOURS * 3600 * 1000 };
  }
  if (ttlHours === 0) {
    return { ok: true, expiresAt: null };
  }
  if (
    typeof ttlHours !== "number" ||
    !Number.isFinite(ttlHours) ||
    ttlHours < 0
  ) {
    return {
      ok: false,
      error: "ttlHours must be a non-negative number (0 = never expires)",
    };
  }
  return { ok: true, expiresAt: now + ttlHours * 3600 * 1000 };
}

// Normalise a dimensions field for storage + bus publication: any non-number
// becomes null. A widget that declares neither width/height nor aspectRatio is
// legal (the client falls back to its own default box); the tool description
// pushes the model to declare them so the client can reserve the box up front.
function numOrNull(v) {
  return typeof v === "number" && Number.isFinite(v) ? v : null;
}

// ---------------------------------------------------------------------------
// One writer at a time. Every change to the registry (register, delete a conversation's snippets, the expiry sweep, the prune of an entry whose file is gone) is
// load → change → save, and a save that lands after another change's load would put the older list back: a widget registered meanwhile would lose its entry (and
// a deleted one could come back). They all run through `withRegistryLock`, in order, so each loads what the one before saved. Reads of the list do not wait.
// ---------------------------------------------------------------------------

let registryTail = Promise.resolve();
/** Run `fn` after every earlier registry change has finished; its result (or error) is its caller's, and a failure never blocks the ones after it. */
export function withRegistryLock(fn) {
  const run = registryTail.then(() => fn());
  registryTail = run.then(() => {}, () => {});
  return run;
}

// ---------------------------------------------------------------------------
// CRUD — injectable via {load, save, publish, baseUrl}
// ---------------------------------------------------------------------------

// Routing fields published here are sessionId / messageId (lowercase `d`) —
// see the shared bus routing-field casing contract in src/shared/types.ts
// (BET-1328). The sibling `media` kind deliberately uses uppercase `ID`.
export async function registerWidget(
  { html, title, width, height, aspectRatio, ttlHours, sessionId, messageId },
  { load = loadWidgets, save = saveWidgets, publish, baseUrl } = {},
) {
  if (typeof html !== "string" || html.trim() === "") {
    return { ok: false, error: "html is required" };
  }
  // An unregistered box has no published hostname, so any URL we returned
  // would be unreachable — the same failure servePage guards against. There is
  // no stable widget URL without a base.
  if (!baseUrl) {
    return {
      ok: false,
      error:
        "This box has no published public hostname, so a widget URL would not " +
        "be reachable from anywhere. Inline widgets are unavailable on this box.",
    };
  }

  // Validate ttlHours before anything is written.
  const ttlResult = resolveExpiresAt(ttlHours, Date.now(), { inConversation: typeof sessionId === "string" && sessionId !== "" });
  if (!ttlResult.ok) {
    return { ok: false, error: ttlResult.error };
  }
  const expiresAt = ttlResult.expiresAt;

  const id = genWidgetId();
  const widgetFile = resolveWidgetFile(id);

  const entry = {
    id,
    sessionId: sessionId ?? null,
    title: typeof title === "string" && title ? title : null,
    width: numOrNull(width),
    height: numOrNull(height),
    aspectRatio: numOrNull(aspectRatio),
    createdAt: Date.now(),
    expiresAt,
  };
  // The whole registration is ONE turn of the registry lock, taken before the first async step: the file is written and the entry saved while no deletion of the same conversation (or sweep) can run in
  // between. A deletion that comes while the file is still being written waits, and then finds the entry and removes both; one that came before finds nothing of this widget. (Taking the lock only for the
  // entry let a delete miss a registration that was still writing its file, and the widget stayed served after it.) A save that fails removes the file it wrote: no orphan.
  await withRegistryLock(async () => {
    // Write the HTML as a stable snapshot (exactly as servePage copies the source file at register time).
    await mkdir(dirname(widgetFile), { recursive: true });
    await writeFile(widgetFile, html);
    try {
      const widgets = load();
      widgets.push(entry);
      await save(widgets);
    } catch (e) {
      await rm(resolveWidgetDir(id), { recursive: true, force: true }).catch(() => {});
      throw e;
    }
  });

  const url = widgetUrl(baseUrl, id);
  if (publish) {
    publish({
      action: "show",
      id,
      url,
      title: entry.title,
      width: entry.width,
      height: entry.height,
      aspectRatio: entry.aspectRatio,
      sessionId: entry.sessionId,
      messageId: messageId ?? null,
    });
  }

  return { ok: true, id, url };
}

// Read a served widget from disk. Returns {ok:true, html:Buffer} on success,
// or {ok:false} when the widget is missing — in which case the matching
// registry entry is also pruned (the file may have been removed externally or
// swept), matching readPage. I/O is injectable so tests don't need a real
// filesystem.
export async function readWidget(id, { load = loadWidgets, save = saveWidgets } = {}) {
  // A widget is served only while the registry knows it: a deleted conversation's snippet (or an expired one) is gone from the registry first, whether or not its file has been removed yet.
  if (!load().some((w) => w.id === id)) return { ok: false };
  const widgetFile = resolveWidgetFile(id);
  if (!existsSync(widgetFile)) {
    // Best-effort prune — a missing widget file is treated as "gone".
    try {
      await withRegistryLock(async () => {
        const widgets = load();
        const filtered = widgets.filter((w) => w.id !== id);
        if (filtered.length < widgets.length) await save(filtered);
      });
    } catch {
      // best-effort
    }
    return { ok: false };
  }
  try {
    const opened = await openSendable(widgetFile);
    if (!opened) return { ok: false };
    try { return { ok: true, html: await opened.handle.readFile() }; } finally { await opened.handle.close(); }
  } catch {
    return { ok: false };
  }
}

// ---------------------------------------------------------------------------
// The route — GET /widgets/<id>
// ---------------------------------------------------------------------------

const jsonAnswer = (res, status, body) => {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(body));
};

/**
 * `GET /widgets/<id>` (public: the frame can't send a header; the 256-bit id is the secret). The document is the model's own with the box's two small scripts
 * before `</body>` (the link hand-off and the height report, `framedHtml.mjs`), under the widget CSP. A sub-path, a malformed id or a widget that isn't there is a 404.
 */
export async function widgetView(res, pathname, { read = readWidget } = {}) {
  const id = pathname.slice("/widgets/".length).replace(/\/+$/, "");
  // Sub-paths (/widgets/a/b) → 404 JSON. isValidWidgetId concurrently guards the registry key and the filesystem traversal.
  if (!id || id.includes("/") || !isValidWidgetId(id)) return jsonAnswer(res, 404, { error: "not found" });
  const result = await read(id);
  if (!result.ok) return jsonAnswer(res, 404, { error: `widget "${id}" not found` });
  res.writeHead(200, sandboxedHtmlHeaders(WIDGET_CSP));
  res.end(withFrameScripts(result.html));
}

// ---------------------------------------------------------------------------
// A deleted conversation takes its snippets with it
// ---------------------------------------------------------------------------

/**
 * The widgets made in this conversation go: their registry entries and their files. Called when opencode says the session was deleted. A conversation
 * the box never heard about being deleted (the box was off) keeps its snippets: they are a few KB each. Returns how many went.
 */
export async function forgetSession(sessionId, { load = loadWidgets, save = saveWidgets } = {}) {
  if (typeof sessionId !== "string" || sessionId === "") return 0;
  return withRegistryLock(async () => {
    const widgets = load();
    const gone = widgets.filter((w) => w.sessionId === sessionId);
    if (gone.length === 0) return 0;
    // the registry first: from this save on the widgets are not served, even if removing their files fails or is cut short
    await save(widgets.filter((w) => w.sessionId !== sessionId));
    for (const entry of gone) {
      if (isValidWidgetId(entry.id)) await rm(resolveWidgetDir(entry.id), { recursive: true, force: true });
    }
    return gone.length;
  });
}

// ---------------------------------------------------------------------------
// Cleanup sweep — removes expired widgets every 5 min
// ---------------------------------------------------------------------------

export function createCleanupSweep({
  load = loadWidgets,
  save = saveWidgets,
  now = () => new Date(),
} = {}) {
  let inFlight = false;

  async function sweep() {
    if (inFlight) return;
    inFlight = true;
    try {
      await withRegistryLock(async () => {
        const widgets = load();
        const isExpired = (w) => w.expiresAt && now().getTime() > w.expiresAt;
        const expired = widgets.filter(isExpired);
        if (expired.length === 0) return;
        // the registry first (the widgets stop being served), then the files
        await save(widgets.filter((w) => !isExpired(w)));
        for (const entry of expired) {
          try {
            const dir = resolveWidgetDir(entry.id);
            if (existsSync(dir)) {
              await rm(dir, { recursive: true });
            }
          } catch {
            // best-effort per-widget cleanup
          }
        }
      });
    } finally {
      inFlight = false;
    }
  }

  return { sweep };
}

export function startCleanupPoller({ intervalMs = CLEANUP_MS } = {}) {
  const { sweep } = createCleanupSweep();
  return startPoller(sweep, { intervalMs, label: "widgets" });
}
