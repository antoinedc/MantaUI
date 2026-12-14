#!/usr/bin/env node
// inventory.mjs — builds tests/app-contract/inventory.json FROM THE CODE of the three consumers of the box server.
//
//   node tests/app-contract/inventory.mjs            print a summary and DIFF against inventory.json (exit 1 on any difference)
//   node tests/app-contract/inventory.mjs --write    regenerate inventory.json
//   node tests/app-contract/inventory.mjs --json     print the inventory
//
// Consumers (the brief's three):
//   desktop  src/renderer, src/main, src/preload, src/shared   — the /rpc channels are the `rpc*(IPC.x | "chan")` calls in
//                                                                 src/renderer/api/httpApi.ts (the only wire client; IPC keys resolve through
//                                                                 the IPC map in src/shared/types.ts), HTTP routes are path literals,
//                                                                 /events kinds + stream subs come from the `Kind` / `StreamEnvelope` unions
//   ios      mobile/native/MantaUI/**/*.swift                  — `call("chan")` / `callVoid("chan")`, URL path literals, /events kinds and
//                                                                 stream `case "sub"` routing, the /pty socket
//   tools    docs/opencode-tools/*.ts + docs/opencode-plugins-v2/manta/{tools,lib}/*.ts — `call("METHOD", "/api/…")`
//
// A surface is `{id, surface, name, consumers, refs, requestSchema, responseSchema, case, notCovered?}`:
//   - `case`      the id of the case (cases/index.mjs) that exercises it, else null
//   - `notCovered` a reason (notcovered.mjs) — REQUIRED when `case` is null: a surface with neither makes this script fail, so a
//                  channel / route / event added to an app later cannot slip in without a case or a stated reason.
//   - schemas     the shape recorded from today's server (schemas.json, written by record.mjs); null until recorded / for event
//                  kinds whose payload is checked structurally by the case itself.
//
// Pure file reading: no network, no server, no tmux.

import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO = join(HERE, "..", "..");
const rel = (p) => relative(REPO, p).split("\\").join("/");

// ---------------------------------------------------------------------------------------------------------------------------
// file helpers
// ---------------------------------------------------------------------------------------------------------------------------

function walk(dir, exts, { skip = () => false } = {}) {
  const out = [];
  if (!existsSync(dir)) return out;
  for (const name of readdirSync(dir).sort()) {
    const p = join(dir, name);
    if (skip(p)) continue;
    const st = statSync(p);
    if (st.isDirectory()) out.push(...walk(p, exts, { skip }));
    else if (exts.some((e) => name.endsWith(e))) out.push(p);
  }
  return out;
}

const isTestOrDemo = (p) => /\.(test|spec)\.[a-z]+$|\/demo[A-Za-z]*\.|\/__|\/node_modules\/|\.d\.ts$/.test(p);
const lineOf = (text, idx) => text.slice(0, idx).split("\n").length;
const isCommentLine = (text, idx) => {
  const start = text.lastIndexOf("\n", idx - 1) + 1;
  return /^\s*(\/\/|\*|\/\*)/.test(text.slice(start, text.indexOf("\n", idx) < 0 ? undefined : text.indexOf("\n", idx)));
};

class Surfaces {
  constructor() {
    this.map = new Map();
  }
  add(surface, name, consumer, ref) {
    const id = `${surface}:${name}`;
    let s = this.map.get(id);
    if (!s) {
      s = { id, surface, name, consumers: new Set(), refs: [] };
      this.map.set(id, s);
    }
    s.consumers.add(consumer);
    const mine = s.refs.filter((r) => r.startsWith(`${consumer}:`));
    if (ref && mine.length < 3 && !s.refs.includes(`${consumer}:${ref}`)) s.refs.push(`${consumer}:${ref}`);
  }
}

// ---------------------------------------------------------------------------------------------------------------------------
// the server's side (used to resolve names and to check a consumer's surface is real)
// ---------------------------------------------------------------------------------------------------------------------------

function ipcMap() {
  const text = readFileSync(join(REPO, "src/shared/types.ts"), "utf8");
  const body = text.slice(text.indexOf("export const IPC = {"));
  const end = body.indexOf("} as const");
  const map = {};
  for (const m of body.slice(0, end).matchAll(/^\s+([A-Za-z0-9_]+):\s*"([^"]+)"/gm)) map[m[1]] = m[2];
  return map;
}

function serverHandlerChannels() {
  // The /rpc handler map is assembled from rpc.mjs plus the handler objects other modules contribute (accounts, topics, knowledge, …):
  // every `"area:name": …` object key in a non-test server module is a channel.
  const set = new Set();
  for (const f of walk(join(REPO, "src/server"), [".mjs"], { skip: (p) => /\.test\.mjs$/.test(p) })) {
    const text = readFileSync(f, "utf8");
    for (const m of text.matchAll(/^\s+"([a-z][a-z0-9-]*:[A-Za-z0-9:_-]+)"\s*:/gm)) set.add(m[1]);
    for (const m of text.matchAll(/handlers\["([a-z][a-z0-9-]*:[A-Za-z0-9:_-]+)"\]\s*=/g)) set.add(m[1]);
  }
  return set;
}

/** Every `/api/…`, `/auth/…`, `/push/…`, `/pair…`, `/hook/…`, `/pages/…` string or regex literal in the server (non-test). */
function serverRouteLiterals() {
  const files = walk(join(REPO, "src/server"), [".mjs"], { skip: (p) => /\.test\.mjs$/.test(p) });
  const lits = [];
  for (const f of files) {
    const text = readFileSync(f, "utf8");
    for (const m of text.matchAll(/["'`](\/(?:api|auth|push|pair|hook|pages|events|pty)[A-Za-z0-9/_.:-]*)["'`]/g)) lits.push({ lit: m[1], ref: `${rel(f)}:${lineOf(text, m.index)}` });
    // a regex route: keep its literal leading path (`/^\/api\/voice(?:\/…)?$/` → /api/voice, `/^\/api\/cap\/([0-9a-f]{8})…/` → /api/cap/:param)
    for (const m of text.matchAll(/\^?((?:\\\/(?:api|auth|push|pair|hook|pages))(?:\\\/(?:[A-Za-z0-9_.-]+|\([^)]*\)))*)/g)) {
      lits.push({ lit: m[1].replace(/\\\//g, "/").replace(/\/\([^)]*\)/g, "/:param"), ref: `${rel(f)}:${lineOf(text, m.index)}` });
    }
  }
  return lits;
}

/**
 * A consumer's path is real when the server holds a literal equal to it, a prefix route it falls under (startsWith / regex routes such as
 * /api/cap/:id/start under /api/cap), or a route beneath it (a consumer naming the base of a family).
 */
function serverRefFor(path, lits) {
  const norm = path.replace(/\/+$/, "");
  for (const { lit, ref } of lits) {
    const l = lit.replace(/\/+$/, "");
    if (l === norm) return ref;
    if (lit.endsWith("/") && norm.startsWith(lit)) return ref;
  }
  for (const { lit, ref } of lits) {
    const l = lit.replace(/\/+$/, "");
    if (l.split("/").length >= 3 && norm.startsWith(`${l}/`)) return ref;
  }
  for (const { lit, ref } of lits) {
    if (lit.startsWith(`${norm}/`)) return ref;
  }
  return null;
}

function serverKinds() {
  const set = new Set();
  for (const f of walk(join(REPO, "src/server"), [".mjs"], { skip: (p) => /\.test\.mjs$/.test(p) })) {
    const text = readFileSync(f, "utf8");
    for (const m of text.matchAll(/\bkind:\s*"([A-Za-z][A-Za-z0-9._-]*)"/g)) set.add(m[1]);
  }
  for (const m of readFileSync(join(REPO, "src/server/events.mjs"), "utf8").matchAll(/"([a-z][A-Za-z0-9._-]*)"/g)) set.add(m[1]);
  return set;
}

function serverSubs() {
  const set = new Set();
  const files = [...walk(join(REPO, "src/server"), [".mjs"], { skip: (p) => /\.test\.mjs$/.test(p) }), ...walk(join(REPO, "src/shared"), [".mjs"], { skip: (p) => /\.test\.mjs$/.test(p) })];
  for (const f of files) {
    const text = readFileSync(f, "utf8");
    for (const m of text.matchAll(/\bsub:\s*"([A-Za-z.]+)"|\bsub\s*===\s*"([A-Za-z.]+)"|publish\([^)]{0,80}"([A-Za-z.]+)"/g)) set.add(m[1] ?? m[2] ?? m[3]);
  }
  return set;
}

// ---------------------------------------------------------------------------------------------------------------------------
// HTTP path extraction (shared by desktop / iOS / tools)
// ---------------------------------------------------------------------------------------------------------------------------

const normPath = (p) =>
  p
    .replace(/\$\{[^}]*\}/g, ":param")
    .replace(/\\\([^)]*\)/g, ":param") // swift "\(id)"
    .split("?")[0]
    .replace(/\/+$/, "")
    .replace(/(:param)+(\/:param)*$/, ":param") || "/";

function methodNear(text, idx, fallback = "GET") {
  // the verb follows the path in every client: `postApi(c, path, "POST", …)`, `fetch(url, { method: "POST" })`, Swift `httpMethod = "POST"`
  const after = text.slice(idx, idx + 600);
  const m = after.match(/,\s*"(GET|POST|PUT|PATCH|DELETE|HEAD)"|method:\s*["'](GET|POST|PUT|PATCH|DELETE|HEAD)["']|httpMethod\s*=\s*"(GET|POST|PUT|PATCH|DELETE|HEAD)"/);
  if (m) return m[1] ?? m[2] ?? m[3];
  const before = text.slice(Math.max(0, idx - 300), idx);
  const b = [...before.matchAll(/method:\s*["'](GET|POST|PUT|PATCH|DELETE|HEAD)["']|httpMethod\s*=\s*"(GET|POST|PUT|PATCH|DELETE|HEAD)"/g)].pop();
  return (b && (b[1] ?? b[2])) || fallback;
}

// ---------------------------------------------------------------------------------------------------------------------------
// consumers
// ---------------------------------------------------------------------------------------------------------------------------

function scanDesktop(S, ipc, handlers, lits, unmatched) {
  // rpc channels: the calls in httpApi.ts
  const httpApi = join(REPO, "src/renderer/api/httpApi.ts");
  const text = readFileSync(httpApi, "utf8");
  // every IPC.<key> the wire client names is a channel it can send; keys that are not server handlers are Electron-side events
  // (pty:event, autoUpdate:*, …) and are not /rpc surfaces
  for (const m of text.matchAll(/\bIPC\.([A-Za-z0-9_]+)/g)) {
    if (isCommentLine(text, m.index)) continue;
    const chan = ipc[m[1]];
    if (!chan) throw new Error(`inventory: IPC.${m[1]} (${rel(httpApi)}:${lineOf(text, m.index)}) is not in the IPC map`);
    if (handlers.has(chan)) S.add("rpc", chan, "desktop", `${rel(httpApi)}:${lineOf(text, m.index)}`);
  }
  for (const m of text.matchAll(/\brpc[A-Za-z]*(?:<[^()]*?>)?\(\s*["']([a-z][a-z0-9-]*:[^"']+)["']/g)) {
    if (isCommentLine(text, m.index)) continue;
    if (!handlers.has(m[1])) unmatched.push({ consumer: "desktop", what: `rpc ${m[1]}`, ref: `${rel(httpApi)}:${lineOf(text, m.index)}`, why: "no handler in the server" });
    S.add("rpc", m[1], "desktop", `${rel(httpApi)}:${lineOf(text, m.index)}`);
  }
  // events: the Kind union + the stream subs
  const kindBlock = text.slice(text.indexOf("type Kind ="), text.indexOf("const listeners"));
  for (const m of kindBlock.matchAll(/\|\s*"([^"]+)"/g)) S.add("event", m[1], "desktop", `${rel(httpApi)}:${lineOf(text, text.indexOf(m[0], text.indexOf("type Kind =")))}`);
  const types = readFileSync(join(REPO, "src/shared/types.ts"), "utf8");
  const envStart = types.indexOf("export type StreamEnvelope = {");
  const envBlock = types.slice(envStart, types.indexOf("sessionId: string;", envStart));
  for (const m of envBlock.matchAll(/^\s+\|\s*"([A-Za-z.]+)"/gm)) {
    if (m[1] === "resync") continue; // client-synthesised, never sent by the box
    S.add("event", `stream/${m[1]}`, "desktop", `src/shared/types.ts:${lineOf(types, envStart + envBlock.indexOf(m[0]))}`);
  }
  // http path literals
  const files = ["src/renderer", "src/main", "src/preload", "src/shared"].flatMap((d) => walk(join(REPO, d), [".ts", ".tsx", ".mjs"], { skip: isTestOrDemo }));
  for (const f of files) {
    const t = readFileSync(f, "utf8");
    for (const m of t.matchAll(/(?<=["'`}+])(\/(?:api|auth|push)\/[A-Za-z0-9/_.${}:()-]*)/g)) {
      if (isCommentLine(t, m.index)) continue;
      const path = normPath(m[1]);
      if (path === "/api") continue;
      const sref = serverRefFor(path.replace(/:param/g, "x"), lits) ?? serverRefFor(path, lits);
      const ref = `${rel(f)}:${lineOf(t, m.index)}`;
      if (!sref) {
        unmatched.push({ consumer: "desktop", what: `http ${path}`, ref, why: "no such route literal in src/server (not a manta-server route)" });
        continue;
      }
      S.add("http", `${methodNear(t, m.index)} ${path}`, "desktop", ref);
    }
  }
  // the /pty socket: the desktop drives terminals through rpc pty:* + the `pty` event kind (counted above); no /pty socket use
}

function scanIos(S, handlers, lits, unmatched) {
  const files = walk(join(REPO, "mobile/native/MantaUI"), [".swift"]);
  const subsAll = new Set();
  for (const f of files) {
    const t = readFileSync(f, "utf8");
    for (const m of t.matchAll(/"([a-z][a-z0-9-]*:[a-z0-9:-]+)"/g)) {
      if (isCommentLine(t, m.index)) continue;
      if (handlers.has(m[1])) S.add("rpc", m[1], "ios", `${rel(f)}:${lineOf(t, m.index)}`);
    }
    for (const m of t.matchAll(/\b(?:call|callVoid)[A-Za-z]*(?:<[^>()]*>)?\(\s*"([a-z][a-z0-9-]*:[a-z0-9:-]+)"/g)) {
      if (!handlers.has(m[1])) unmatched.push({ consumer: "ios", what: `rpc ${m[1]}`, ref: `${rel(f)}:${lineOf(t, m.index)}`, why: "no handler in src/server/rpc.mjs" });
    }
    // http: appendingPathComponent("api")…("peek"), "api/voice/\(id)", comps.path = base + "/api/peek", "push/…", "auth/…"
    for (const m of t.matchAll(/appendingPathComponent\("(api|auth|push|pair)"\)(?:\s*\.appendingPathComponent\("([A-Za-z0-9/_-]+)"\))?(?:\s*\.appendingPathComponent\("([A-Za-z0-9/_-]+)"\))?/g)) {
      if (isCommentLine(t, m.index)) continue;
      const path = `/${[m[1], m[2], m[3]].filter(Boolean).join("/")}`;
      addIosHttp(S, lits, unmatched, f, t, m.index, path);
    }
    for (const m of t.matchAll(/appendingPathComponent\("((?:api|auth|push)\/[A-Za-z0-9/_\\()-]*)"\)/g)) {
      if (isCommentLine(t, m.index)) continue;
      addIosHttp(S, lits, unmatched, f, t, m.index, `/${normPath(m[1])}`);
    }
    for (const m of t.matchAll(/(?:comps|components)\??\.path\s*=\s*(?:[A-Za-z]+\s*\+\s*)?"(\/(?:api|auth|push|pty|events)[A-Za-z0-9/_-]*)"/g)) {
      if (isCommentLine(t, m.index)) continue;
      if (m[1] === "/pty") S.add("pty", "ws /pty", "ios", `${rel(f)}:${lineOf(t, m.index)}`);
      else if (m[1] === "/events") S.add("event", "ws /events", "ios", `${rel(f)}:${lineOf(t, m.index)}`);
      else addIosHttp(S, lits, unmatched, f, t, m.index, normPath(m[1]));
    }
    // /events kinds: `kinds: [...]` registrations + the storeOwned set
    for (const m of t.matchAll(/(?:kinds:|storeOwned:\s*Set<String>\s*=)\s*\[([^\]]*)\]/g)) {
      for (const k of m[1].matchAll(/"([^"]+)"/g)) S.add("event", k[1], "ios", `${rel(f)}:${lineOf(t, m.index)}`);
    }
    // stream subs routed by the event store
    if (/MantaEventStore|MantaStreamModels|StreamRouter/.test(f)) {
      for (const m of t.matchAll(/case "([A-Za-z.]+)"/g)) subsAll.add(`${m[1]}\u0000${rel(f)}:${lineOf(t, m.index)}`);
    }
  }
  return subsAll;
}

function addIosHttp(S, lits, unmatched, f, t, idx, path) {
  const ref = `${rel(f)}:${lineOf(t, idx)}`;
  const p = normPath(path);
  const sref = serverRefFor(p.replace(/:param/g, "x"), lits) ?? serverRefFor(p, lits);
  if (!sref) {
    unmatched.push({ consumer: "ios", what: `http ${p}`, ref, why: "no such route literal in src/server" });
    return;
  }
  S.add("http", `${methodNear(t, idx)} ${p}`, "ios", ref);
}

function scanTools(S, lits, unmatched) {
  const files = [
    ...walk(join(REPO, "docs/opencode-tools"), [".ts"]),
    ...walk(join(REPO, "docs/opencode-plugins-v2/manta/tools"), [".ts"]),
    ...walk(join(REPO, "docs/opencode-plugins-v2/manta/lib"), [".ts"]),
    join(REPO, "docs/opencode-plugins-v2/manta/index.ts"),
  ];
  for (const f of files) {
    const t = readFileSync(f, "utf8");
    for (const m of t.matchAll(/\bcall\(\s*"(GET|POST|PUT|PATCH|DELETE)"\s*,\s*(`[^`]*`|"[^"]*")/g)) {
      const raw = m[2].slice(1, -1);
      if (!raw.startsWith("/")) continue;
      const path = normPath(raw.replace(/\$\{op\}/g, ":op").replace(/\$\{qs[^}]*\}/g, ""));
      const ref = `${rel(f)}:${lineOf(t, m.index)}`;
      const sref = serverRefFor(path.replace(/:param|:op/g, "x"), lits) ?? serverRefFor(path.replace(/\/(:param|:op)$/, ""), lits);
      if (!sref) {
        unmatched.push({ consumer: "tools", what: `http ${m[1]} ${path}`, ref, why: "no such route literal in src/server" });
        continue;
      }
      S.add("http", `${m[1]} ${path}`, "tools", ref);
    }
  }
  // routes the tools hand out as URLs rather than call: the webhook receiver, served pages, the pairing page
  S.add("http", "POST /hook/:param", "tools", "docs/opencode-plugins-v2/manta/tools/webhook.ts:1");
  S.add("http", "GET /pages/:param", "tools", "docs/opencode-plugins-v2/manta/tools/serve-page.ts:1");
}

// Routes a consumer uses that no path literal names in code the scanners read (a URL built from a base, a WebKit scheme handler). Each
// carries the exact text that proves the consumer uses it; if that text goes away, buildInventory throws, so this list cannot rot.
const EXTRA_HTTP = [
  { method: "GET", path: "/widgets/:param", consumer: "ios", file: "mobile/native/MantaUI/WidgetWebView.swift", marker: 'comps?.path = "/widgets/\\(id)"' },
  { method: "GET", path: "/widgets/:param", consumer: "desktop", file: "src/renderer/chatUtils.ts", marker: "served by the box at GET /widgets/<id>" },
  { method: "GET", path: "/pages/:param", consumer: "desktop", file: "src/shared/planMode.mjs", marker: "}/pages/${slug}" },
];

function scanExtras(S) {
  for (const e of EXTRA_HTTP) {
    const t = readFileSync(join(REPO, e.file), "utf8");
    const i = t.indexOf(e.marker);
    if (i < 0) throw new Error(`inventory: EXTRA_HTTP marker for ${e.method} ${e.path} (${e.consumer}) is gone from ${e.file}: ${e.marker}`);
    S.add("http", `${e.method} ${e.path}`, e.consumer, `${e.file}:${lineOf(t, i)}`);
  }
}

// ---------------------------------------------------------------------------------------------------------------------------
// assemble
// ---------------------------------------------------------------------------------------------------------------------------

export async function buildInventory() {
  const S = new Surfaces();
  const unmatched = [];
  const ipc = ipcMap();
  const handlers = serverHandlerChannels();
  const lits = serverRouteLiterals();
  const kinds = serverKinds();
  const subs = serverSubs();

  scanDesktop(S, ipc, handlers, lits, unmatched);
  const iosSubs = scanIos(S, handlers, lits, unmatched);
  scanTools(S, lits, unmatched);
  scanExtras(S);

  // iOS stream subs: a `case "x"` in the event store's router that is a real sub the box emits or the desktop also consumes
  const desktopSubs = new Set([...S.map.values()].filter((s) => s.name.startsWith("stream/")).map((s) => s.name.slice(7)));
  for (const entry of [...iosSubs].sort()) {
    const [sub, ref] = entry.split("\u0000");
    if (desktopSubs.has(sub) || subs.has(sub)) S.add("event", `stream/${sub}`, "ios", ref);
  }
  // events the apps register for that the box never emits: unmatched (reported, not surfaced)
  for (const s of [...S.map.values()]) {
    if (s.surface === "event" && !s.name.startsWith("stream/") && s.name !== "ws /events" && !kinds.has(s.name)) {
      unmatched.push({ consumer: [...s.consumers].join(","), what: `event ${s.name}`, ref: s.refs[0], why: "no publisher with that kind in src/server" });
      S.map.delete(s.id);
    }
  }

  // /events itself and /pty, as sockets
  S.add("event", "ws /events", "desktop", "src/renderer/api/httpApi.ts:" + lineOf(readFileSync(join(REPO, "src/renderer/api/httpApi.ts"), "utf8"), readFileSync(join(REPO, "src/renderer/api/httpApi.ts"), "utf8").indexOf('"/events"')));
  S.add("pty", "ws /pty", "ios", "mobile/native/MantaUI/TerminalSocket.swift:1");
  for (const name of ["ws /pty client→server data", "ws /pty client→server resize", "ws /pty server→client bytes", "ws /pty server→client error", "ws /pty close (exit code)"]) {
    S.add("pty", name, "ios", "mobile/native/MantaUI/TerminalSocket.swift:1");
  }
  // the desktop's terminal path: rpc pty:* + the `pty` event kind are already in (rpc:pty:spawn …, event:pty)

  // schemas recorded from today's server
  const schemasPath = join(HERE, "schemas.json");
  const schemas = existsSync(schemasPath) ? JSON.parse(readFileSync(schemasPath, "utf8")) : {};

  // case linkage
  const { CASES } = await import("./cases/index.mjs");
  const { notCoveredReason } = await import("./notcovered.mjs");
  const caseOf = new Map();
  for (const c of CASES) for (const id of c.surfaces) if (!caseOf.has(id)) caseOf.set(id, c.id);

  const surfaces = [...S.map.values()].sort((a, b) => (a.id < b.id ? -1 : 1)).map((s) => {
    const consumers = ["desktop", "ios", "tools"].filter((c) => s.consumers.has(c));
    const out = {
      id: s.id,
      surface: s.surface,
      name: s.name,
      consumers,
      refs: s.refs.sort(),
      requestSchema: schemas[s.id]?.requestSchema ?? null,
      responseSchema: schemas[s.id]?.responseSchema ?? null,
      case: caseOf.get(s.id) ?? null,
    };
    if (!out.case) {
      const why = notCoveredReason(out);
      out.notCovered = why ?? "UNEXPLAINED";
    }
    return out;
  });

  // a case may only claim a surface the inventory knows (a typo or a removed channel fails here)
  const known = new Set(surfaces.map((s) => s.id));
  const stale = [];
  for (const c of CASES) for (const id of c.surfaces) if (!known.has(id)) stale.push(`${c.id} → ${id}`);

  const appUsed = surfaces.filter((s) => s.consumers.includes("desktop") || s.consumers.includes("ios"));
  const summary = {
    surfaces: surfaces.length,
    byConsumer: {
      desktop: surfaces.filter((s) => s.consumers.includes("desktop")).length,
      ios: surfaces.filter((s) => s.consumers.includes("ios")).length,
      tools: surfaces.filter((s) => s.consumers.includes("tools")).length,
    },
    byKind: Object.fromEntries(["rpc", "http", "event", "pty", "sse"].map((k) => [k, surfaces.filter((s) => s.surface === k).length])),
    withCase: surfaces.filter((s) => s.case).length,
    appUsedWithCase: `${appUsed.filter((s) => s.case).length}/${appUsed.length}`,
  };
  return { inventory: { generatedBy: "tests/app-contract/inventory.mjs", summary, surfaces }, unmatched, stale };
}

function stable(o) {
  return `${JSON.stringify(o, null, 2)}\n`;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const args = new Set(process.argv.slice(2));
  const { inventory, unmatched, stale } = await buildInventory();
  const target = join(HERE, "inventory.json");
  const text = stable(inventory);
  if (args.has("--json")) {
    process.stdout.write(text);
    process.exit(0);
  }
  console.log("inventory:", JSON.stringify(inventory.summary));
  if (unmatched.length) {
    console.log(`consumer references to things the box does not serve (${unmatched.length}; reported, not surfaces):`);
    for (const u of unmatched) console.log(`  - [${u.consumer}] ${u.what}  (${u.ref}) — ${u.why}`);
  }
  const unexplained = inventory.surfaces.filter((s) => s.notCovered === "UNEXPLAINED");
  let failed = false;
  if (stale.length) {
    console.error(`cases claim surfaces the inventory does not have:\n  ${stale.join("\n  ")}`);
    failed = true;
  }
  if (unexplained.length) {
    console.error(`${unexplained.length} surface(s) have no case and no stated reason (add a case, or a rule in notcovered.mjs):\n  ${unexplained.map((s) => s.id).join("\n  ")}`);
    failed = true;
  }
  if (args.has("--write")) {
    writeFileSync(target, text);
    console.log(`wrote ${rel(target)}`);
  } else {
    const current = existsSync(target) ? readFileSync(target, "utf8") : "";
    if (current !== text) {
      const a = new Map((current ? JSON.parse(current).surfaces : []).map((s) => [s.id, JSON.stringify(s)]));
      const b = new Map(inventory.surfaces.map((s) => [s.id, JSON.stringify(s)]));
      const added = [...b.keys()].filter((k) => !a.has(k));
      const removed = [...a.keys()].filter((k) => !b.has(k));
      const changed = [...b.keys()].filter((k) => a.has(k) && a.get(k) !== b.get(k));
      console.error(`inventory.json is out of date: +${added.length} -${removed.length} ~${changed.length}`);
      for (const k of added.slice(0, 40)) console.error(`  + ${k}`);
      for (const k of removed.slice(0, 40)) console.error(`  - ${k}`);
      for (const k of changed.slice(0, 40)) console.error(`  ~ ${k}`);
      console.error("re-run with --write after adding the case / reason");
      failed = true;
    } else console.log("inventory.json is up to date");
  }
  process.exit(failed ? 1 : 0);
}
