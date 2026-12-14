// schema.mjs — JSON schemas inferred from recorded bodies, and the validator that replays them (ajv, already a dependency).
//
// The inferred schema states what a client can rely on: every key that was present is `required`, every leaf has its type, arrays
// carry the merged shape of their elements. It does NOT pin values (that is the `exact` mode's job) and it allows extra keys
// (a coordinator may add fields; removing or retyping one is the break).

import Ajv from "ajv";

const typeOf = (v) => (v === null ? "null" : Array.isArray(v) ? "array" : typeof v);

/** Merge two schemas describing the same position (used for array elements and for several recordings of one surface). */
export function mergeSchemas(a, b) {
  if (!a) return b;
  if (!b) return a;
  const ta = [].concat(a.type ?? []);
  const tb = [].concat(b.type ?? []);
  const types = [...new Set([...ta, ...tb])].sort();
  const out = { type: types.length === 1 ? types[0] : types };
  if (a.properties || b.properties) {
    const keys = new Set([...Object.keys(a.properties ?? {}), ...Object.keys(b.properties ?? {})]);
    out.properties = {};
    for (const k of [...keys].sort()) out.properties[k] = mergeSchemas(a.properties?.[k], b.properties?.[k]);
    // required = present in BOTH (a key one recording lacked is optional)
    const ra = new Set(a.required ?? []);
    const rb = new Set(b.required ?? []);
    out.required = [...ra].filter((k) => rb.has(k) && (!a.properties || k in a.properties) && (!b.properties || k in b.properties)).sort();
    // an object that was absent on one side contributes nothing to `required`
    if (!a.properties) out.required = [...rb].sort();
    if (!b.properties) out.required = [...ra].sort();
  }
  if (a.items || b.items) out.items = mergeSchemas(a.items, b.items);
  return out;
}

/** The schema of a (raw or normalised) JSON value. */
export function inferSchema(v) {
  const t = typeOf(v);
  if (t === "object") {
    const keys = Object.keys(v).filter((k) => v[k] !== undefined).sort();
    return { type: "object", properties: Object.fromEntries(keys.map((k) => [k, inferSchema(v[k])])), required: keys };
  }
  if (t === "array") {
    let items = null;
    for (const x of v) items = mergeSchemas(items, inferSchema(x));
    return items ? { type: "array", items } : { type: "array" };
  }
  return { type: t };
}

const ajv = new Ajv({ allErrors: true, strict: false });
const cache = new WeakMap();

/** @returns {string[]} readable problems ([] when `value` satisfies `schema`) */
export function validateAgainst(schema, value) {
  let fn = cache.get(schema);
  if (!fn) cache.set(schema, (fn = ajv.compile(schema)));
  if (fn(value)) return [];
  return (fn.errors ?? []).slice(0, 12).map((e) => {
    // ajv 8 reports `instancePath` ("/a/0/b"), ajv 6 `dataPath` (".a[0].b"): both are accepted
    const dp = e.dataPath ? e.dataPath.replace(/\['?([^\]']+)'?\]/g, "/$1").replace(/\./g, "/") : "";
    const where = (e.instancePath ?? dp) || "(body)";
    if (e.keyword === "required") return `${where}: missing field "${e.params.missingProperty}"`;
    if (e.keyword === "type") return `${where}: expected ${[].concat(e.params.type).join("|")}, got ${typeOf(valueAt(value, where))}`;
    return `${where}: ${e.message}`;
  });
}

function valueAt(v, pointer) {
  if (!pointer || pointer === "(body)") return v;
  let cur = v;
  for (const part of pointer.split("/").slice(1)) cur = cur?.[part.replace(/~1/g, "/").replace(/~0/g, "~")];
  return cur;
}
