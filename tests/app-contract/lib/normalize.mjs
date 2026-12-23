// normalize.mjs — turns a live response into the stable form that is recorded and compared.
//
// THE RULE: a volatile VALUE is replaced by a typed placeholder; a FIELD is never deleted. Keys, nesting, array lengths and the
// type of every leaf survive, so a renamed / removed / retyped field still fails the comparison. The rules, in order:
//
//   R1  sandbox root path        "/tmp/manta-contract-AbC123/…"   → "<ROOT>/…"           (also its realpath)
//   R2  loopback ports           "127.0.0.1:41233"                → "127.0.0.1:<port>"
//   R3  the box token / id       fixed in the fixture             → "<box_token>" / "<box_id>"
//   R4  prefixed ids             ses_ msg_ prt_ frm_ evt_ per_ que_ call_ itm_ job_ …  → "<ses:1>" "<msg:2>" …   numbered by FIRST
//                                APPEARANCE within the case, so "the same id" stays "the same placeholder" everywhere it occurs
//   R5  uuids, 32-hex tokens     "9b2e…-…" / "a3c6…"              → "<uuid:n>" / "<hex32:n>"     (same numbering)
//   R6  signing secrets          "whsec_…"                        → "<whsec>"
//   R7  short hex ids            8 / 10 hex chars, ONLY under a key that names an id (id, jobId, routineId, runId, rootJobId, …)
//                                                                 → "<id8:n>" / "<id10:n>"
//   R8  timestamps               ISO-8601 strings → "<iso>"; numbers 1.5e12–4e12 (epoch ms) → "<ts>"; any number ≥ 1e9 under a
//                                key that names a time (…At, …Ms, time, created, updated, expires, since, ts, startedAt, …)  → "<ts>"
//   R9  durations                numbers under idleMs / elapsedMs / durationMs / latencyMs / tookMs → "<dur>"
//   R10 hostnames                the machine's hostname in a string → "<host>"
//
// Everything else — including costs, token counts, version strings, model ids — is compared as is: the fixture and the scripted
// model make them deterministic, and a coordinator that changes them has changed the contract.
// `README.md` documents these rules for the people who read a diff.

const PREFIXED = /\b(ses|msg|prt|frm|evt|per|que|call|toolu|itm|job|rtn|run|req|wrk|hdl|tpc)_[A-Za-z0-9][A-Za-z0-9-]*/g;
const UUID = /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/g;
const HEX32 = /\b[0-9a-f]{32}\b/g;
const ISO = /\b\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})?\b/g;
const ID_KEY = /^(id|jobId|routineId|runId|rootJobId|followupId|dispatchId|webhookId|secretId|scheduleId|requestId|grantId|seatId|flowId|deviceId|device_id|inboxID|inboxId|attemptId|parentJobId|jobID|taskId)$/;
const TIME_KEY = /(At|Ms|Time|time|created|updated|expires|expiry|since|^ts$|^at$|completed|started|ended|finished|lastSeen|last_seen|mtime|ctime|nextRun|mtimeMs)$/;
const DUR_KEY = /^(idleMs|elapsedMs|durationMs|latencyMs|tookMs|sinceMs|ageMs)$/;

/** @param {{ root?: string, realRoot?: string, token?: string, boxId?: string, hostname?: string }} ctx */
export function createNormalizer({ root, realRoot, token, boxId, hostname } = {}) {
  const maps = new Map(); // kind → Map(value → n)
  const place = (kind, value) => {
    let m = maps.get(kind);
    if (!m) maps.set(kind, (m = new Map()));
    if (!m.has(value)) m.set(value, [...m.values()].filter((x) => typeof x === "number").length + 1);
    return `<${kind}:${m.get(value)}>`;
  };
  // A fixture entity the case resolved by NAME gets that name as its placeholder ("<ses:alpha/Chat one>"): stable whatever order the
  // box happens to list things in.
  const alias = (kind, value, label) => {
    let m = maps.get(kind);
    if (!m) maps.set(kind, (m = new Map()));
    m.set(value, label);
  };

  const lit = (s, from, to) => (from ? s.split(from).join(to) : s);

  function str(s, key) {
    let out = s;
    out = lit(out, realRoot, "<ROOT>");
    out = lit(out, root, "<ROOT>");
    out = out.replace(/127\.0\.0\.1:\d+/g, "127.0.0.1:<port>").replace(/localhost:\d+/g, "localhost:<port>");
    out = lit(out, token, "<box_token>");
    out = lit(out, boxId, "<box_id>");
    out = lit(out, hostname, "<host>");
    out = out.replace(/\bwhsec_[0-9a-f]+/g, "<whsec>");
    out = out.replace(/\b([a-z][a-z0-9-]*)-[0-9a-f]{10}\b(?=["\s/]|$)/g, (m, name) => (name.length < 24 ? `${name}-<slug>` : m)); // a project slug: <name>-<hash of its folder>
    out = out.replace(/\/(\d{13})\//g, "/<ts>/"); // an upload's folder is its millisecond timestamp
    for (const [kind, m] of maps) for (const [value, label] of m) if (typeof label === "string" && out.includes(value)) out = out.split(value).join(`<${kind}:${label}>`);
    out = out.replace(PREFIXED, (m, p) => place(p, m));
    out = out.replace(UUID, (m) => place("uuid", m));
    out = out.replace(HEX32, (m) => place("hex32", m));
    out = out.replace(ISO, "<iso>");
    if (key && ID_KEY.test(key)) {
      if (/^[0-9a-f]{8}$/.test(out)) return place("id8", out);
      if (/^[0-9a-f]{10}$/.test(out)) return place("id10", out);
    }
    return out;
  }

  function walk(v, key) {
    if (v === null || v === undefined) return v;
    if (typeof v === "string") return str(v, key);
    if (typeof v === "number") {
      if (key && DUR_KEY.test(key)) return "<dur>";
      if (v >= 1.5e12 && v < 4e12) return "<ts>";
      if (key && TIME_KEY.test(key) && v >= 1e9) return "<ts>";
      return v;
    }
    if (Array.isArray(v)) return v.map((x) => walk(x, key));
    if (typeof v === "object") {
      const o = {};
      for (const k of Object.keys(v)) o[str(k)] = walk(v[k], k);
      return o;
    }
    return v;
  }

  return { value: (v) => walk(v, undefined), str: (s) => str(s, undefined), alias };
}
