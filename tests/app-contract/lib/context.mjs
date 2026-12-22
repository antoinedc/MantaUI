// context.mjs — what a case sees. The SAME case code runs when recording (against today's server) and when replaying (against any
// server); the only difference is what happens to the steps it collects afterwards (written as a recording / compared with it).
//
//   ctx.rpc(channel, args?, opts?)             POST /rpc/<channel>
//   ctx.http(method, path, opts?)              plain HTTP (JSON or raw bytes)
//   ctx.observeEvents(name, surfaces, frames)  an /events stream, reduced to its order-sensitive chain + payload shapes (lib/events.mjs)
//   ctx.observe(name, surfaces, value)         anything else the case measured (a terminal's output), recorded exactly
//   ctx.expect(cond, message)                  a SEMANTIC check made in both modes (the transcript has the tool part, …)
//   ctx.session(name)                          a fixture chat by NAME ("alpha/Chat one"), never by id
//   ctx.until(fn, opts)                        poll until fn() is truthy
//
// Step options (opts):
//   mode      "exact"  (default) the normalised response must equal the recording
//             "schema" the raw response must satisfy the schema inferred from the recording (types + required keys; extra keys allowed) —
//                      for responses that depend on the machine (model catalogue, update checks, clocks, …)
//             "status" only the HTTP status (and whether the body is an error) is compared
//   volatile  response paths ("body.result.cost", "body.items[].at") whose VALUE is replaced by "<volatile:type>"; the field stays
//   unordered response paths of arrays whose ORDER is not part of the contract (sorted before comparing)
//   name      a label for the step
//   binary    the body is bytes: recorded as { size, sha256 }

import { createHash } from "node:crypto";
import { inferSchema, stripRequired } from "./schema.mjs";
import { keyOf, summarizeEvents } from "./events.mjs";

const clone = (v) => (v === undefined ? undefined : JSON.parse(JSON.stringify(v)));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function applyAtPath(root, path, fn) {
  // "body.result.items[].at": walk objects; `[]` fans out over arrays; a trailing `[]` means "this array itself"
  const parts = path.split(".");
  const go = (node, i) => {
    if (node === null || node === undefined || typeof node !== "object") return;
    const part = parts[i];
    const isArr = part.endsWith("[]");
    const key = isArr ? part.slice(0, -2) : part;
    const last = i === parts.length - 1;
    if (isArr) {
      const arr = key === "" ? node : node[key];
      if (!Array.isArray(arr)) return;
      if (last) return void fn(node, key, true, arr);
      for (const el of arr) go(el, i + 1);
      return;
    }
    if (last) return void fn(node, key, false);
    go(node[key], i + 1);
  };
  go(root, 0);
}

export class CaseFailure extends Error {}

const typeName = (v) => (v === null ? "null" : Array.isArray(v) ? "array" : typeof v);

/** Does a concrete http request match a declared surface id (`http:POST /api/tracker/:op` matches `POST /api/tracker/file`)? */
function matchesDeclared(declared, method, path) {
  const want = `http:${method} ${path}`;
  if (declared === want) return true;
  if (!declared.startsWith(`http:${method} `)) return false;
  const pat = declared.slice(`http:${method} `.length).split("/");
  const got = path.split("/");
  if (pat.length !== got.length) return false;
  return pat.every((p, i) => p === got[i] || p === ":param" || p === ":op");
}

export function createContext({ client, normalizer, declared = [], mode, fixture = null }) {
  const steps = [];
  const sessions = new Map();
  let loaded = false;
  const exercised = new Set();

  function surfaceForHttp(method, path) {
    const clean = path.split("?")[0];
    const exact = `http:${method} ${clean}`;
    if (declared.includes(exact)) return exact;
    return declared.find((s) => matchesDeclared(s, method, clean)) ?? exact;
  }

  function finish(step, opts) {
    const norm = { ...step };
    norm.request = normalizer.value(step.request);
    const resp = { status: step.response.status };
    if (step.response.headers && Object.keys(step.response.headers).length) resp.headers = normalizer.value(step.response.headers);
    resp.body = opts.binary
      ? { size: step.response.raw?.length ?? 0, sha256: createHash("sha256").update(step.response.raw ?? "").digest("hex") }
      : normalizer.value(step.response.body);
    for (const p of opts.volatile ?? []) {
      applyAtPath({ body: resp.body }, p.replace(/^(response\.)?/, ""), (node, key, whole) => {
        if (whole) return;
        if (node && key in node) node[key] = `<volatile:${typeName(node[key])}>`;
      });
    }
    for (const p of opts.unordered ?? []) {
      applyAtPath({ body: resp.body }, p.replace(/^(response\.)?/, ""), (node, key, whole, arr) => {
        const a = whole ? arr : node?.[key];
        if (Array.isArray(a)) a.sort((x, y) => (JSON.stringify(x) < JSON.stringify(y) ? -1 : 1));
      });
    }
    norm.response = resp;
    norm.mode = opts.mode ?? "exact";
    if (opts.volatile?.length) norm.volatile = opts.volatile;
    if (opts.unordered?.length) norm.unordered = opts.unordered;
    if (opts.optional?.length) norm.optional = opts.optional;
    // memory only (never written): the raw body for schema validation, the raw request for schema inference
    Object.defineProperty(norm, "raw", { value: step.response.body, enumerable: false });
    Object.defineProperty(norm, "requestRaw", { value: step.request, enumerable: false });
    if (step.samples) Object.defineProperty(norm, "samples", { value: step.samples, enumerable: false });
    steps.push(norm);
    exercised.add(step.surface);
    for (const s of step.surfaces ?? []) exercised.add(s);
    return norm;
  }

  const ctx = {
    mode,
    client,
    fixture,
    steps,
    exercised,
    sleep,

    async rpc(channel, args = [], opts = {}) {
      const r = await client.rpc(channel, ...args);
      finish({ n: steps.length, name: opts.name ?? channel, surface: `rpc:${channel}`, request: { args: clone(args) }, response: { status: r.status, body: r.body } }, opts);
      return { status: r.status, body: r.body, result: r.body?.result, error: r.body?.error };
    },

    async http(method, path, opts = {}) {
      const r = await client.http(method, path, opts);
      const bodyForStep = r.body ?? (opts.binary ? null : r.text);
      finish(
        {
          n: steps.length,
          name: opts.name ?? `${method} ${path.split("?")[0]}`,
          surface: surfaceForHttp(method, path),
          request: { method, path, ...(opts.body !== undefined ? { body: clone(opts.body) } : {}), ...(opts.auth === false ? { auth: false } : {}) },
          response: { status: r.status, headers: pick(r.headers, opts.keepHeaders ?? ["content-type", "content-disposition", "content-security-policy"]), body: bodyForStep, raw: r.raw },
        },
        opts,
      );
      return r;
    },

    /** An /events (or other) frame list as one recorded observation. `opts.only(key, frame)` narrows what counts. */
    observeEvents(name, surfaces, frames, opts = {}) {
      // a declared event surface must really have been seen: a case cannot claim coverage of a frame that never arrived
      const seen = new Set(frames.map(keyOf));
      for (const sfc of surfaces) {
        if (!sfc.startsWith("event:")) continue;
        const key = sfc.slice(6);
        const ok = key === "ws /events" ? frames.length > 0 : key === "stream" ? [...seen].some((k) => k.startsWith("stream/")) : seen.has(key);
        if (!ok) throw new CaseFailure(`${name}: declares ${sfc} but no such frame arrived (saw: ${[...seen].sort().join(", ") || "nothing"})`);
      }
      const { value, samples } = summarizeEvents(frames, opts);
      finish({ n: steps.length, name, surface: surfaces[0], surfaces, request: { observe: name }, response: { status: 0, body: value }, samples }, { mode: "events" });
      return value;
    },

    /** Anything else the case measured, compared exactly. Keep it to values that are deterministic. */
    observe(name, surfaces, value, opts = {}) {
      finish({ n: steps.length, name, surface: surfaces[0], surfaces, request: { observe: name }, response: { status: 0, body: value } }, { mode: "exact", ...opts });
      return value;
    },

    expect(cond, message) {
      if (!cond) throw new CaseFailure(`expectation failed: ${message}`);
    },

    async until(fn, { timeoutMs = 30_000, intervalMs = 300, what = "condition" } = {}) {
      const deadline = Date.now() + timeoutMs;
      let last;
      for (;;) {
        last = await fn();
        if (last) return last;
        if (Date.now() > deadline) throw new CaseFailure(`timed out after ${timeoutMs}ms waiting for ${what}`);
        await sleep(intervalMs);
      }
    },

    // ---- fixture entities, by name ------------------------------------------------------------------------------------------
    async loadEntities() {
      const r = await client.http("GET", "/api/projects");
      if (r.status !== 200 || !Array.isArray(r.body)) throw new CaseFailure(`cannot list projects to find the fixture (HTTP ${r.status})`);
      sessions.clear();
      for (const p of r.body) {
        for (const w of p.windows ?? []) {
          if (!w.opencodeSessionId) continue;
          const name = `${p.tmuxSession}/${w.name}`;
          sessions.set(name, { id: w.opencodeSessionId, project: p.tmuxSession, windowIndex: w.index, cwd: w.paneCurrentPath, name });
          normalizer.alias("ses", w.opencodeSessionId, name);
        }
      }
      loaded = true;
    },
    session(name) {
      if (!loaded) throw new CaseFailure("ctx.loadEntities() was not called");
      const e = sessions.get(name);
      if (!e) throw new CaseFailure(`the fixture chat "${name}" is not on this server (have: ${[...sessions.keys()].join(", ") || "none"}) — was it seeded?`);
      return e;
    },
    alias: (kind, value, label) => normalizer.alias(kind, value, label),
    normalizer,
  };
  return ctx;
}

const pick = (h, keys) => {
  const out = {};
  for (const k of keys) if (h[k] !== undefined) out[k] = h[k];
  return out;
};

/** Schemas per surface from a case's steps (request body / args, response body). */
export function schemasOfSteps(steps) {
  const out = {};
  for (const s of steps) {
    if (!s.surface || s.mode === "events" || s.mode === "status" || !s.surface.match(/^(rpc|http):/)) continue;
    out[s.surface] ??= {};
    const rr = s.requestRaw ?? {};
    const req = rr.body !== undefined ? rr.body : rr.args !== undefined ? rr.args : undefined;
    if (req !== undefined) out[s.surface].requestSchema = inferSchema(req);
    if (s.raw !== undefined && s.raw !== null && typeof s.raw === "object") out[s.surface].responseSchema = s.optional?.length ? stripRequired(inferSchema(s.raw), s.optional) : inferSchema(s.raw);
  }
  return out;
}
