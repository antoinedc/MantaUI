// diff.mjs — a readable difference between two JSON values (recorded vs actual).

const kind = (v) => (v === null ? "null" : Array.isArray(v) ? "array" : typeof v);
const show = (v) => {
  const s = JSON.stringify(v);
  return s === undefined ? "undefined" : s.length > 160 ? `${s.slice(0, 157)}…` : s;
};

/** @returns {{path:string, expected:string, actual:string}[]} first `limit` differences */
export function diffJson(expected, actual, { limit = 20 } = {}) {
  const out = [];
  const walk = (e, a, path) => {
    if (out.length >= limit) return;
    if (kind(e) !== kind(a)) return void out.push({ path: path || "(body)", expected: show(e), actual: show(a) });
    if (kind(e) === "array") {
      if (e.length !== a.length) out.push({ path: `${path}.length`, expected: String(e.length), actual: String(a.length) });
      for (let i = 0; i < Math.min(e.length, a.length); i++) walk(e[i], a[i], `${path}[${i}]`);
      return;
    }
    if (kind(e) === "object") {
      for (const k of Object.keys(e)) {
        if (!(k in a)) out.push({ path: `${path}.${k}`, expected: show(e[k]), actual: "(missing)" });
        else walk(e[k], a[k], `${path}.${k}`);
      }
      for (const k of Object.keys(a)) if (!(k in e)) out.push({ path: `${path}.${k}`, expected: "(absent)", actual: show(a[k]) });
      return;
    }
    if (e !== a) out.push({ path: path || "(body)", expected: show(e), actual: show(a) });
  };
  walk(expected, actual, "");
  return out.slice(0, limit);
}

export const formatDiff = (d) => d.map((x) => `    ${x.path}\n      recorded: ${x.expected}\n      actual:   ${x.actual}`).join("\n");
