// Version rules: `protocol` is the major; the coordinator accepts a build range.
import { CLOSE } from "./constants.mjs";

const SEMVER = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/;

/** @returns {{major:number,minor:number,patch:number,pre:string[]}|null} */
export function parseSemver(s) {
  if (typeof s !== "string") return null;
  const m = SEMVER.exec(s);
  if (!m) return null;
  return { major: +m[1], minor: +m[2], patch: +m[3], pre: m[4] ? m[4].split(".") : [] };
}

/** Semver 2.0 precedence. Returns -1, 0 or 1; throws on a string that is not semver. */
export function compareSemver(a, b) {
  const x = parseSemver(a);
  const y = parseSemver(b);
  if (!x || !y) throw new TypeError(`compareSemver: not semver: ${!x ? a : b}`);
  for (const k of ["major", "minor", "patch"]) if (x[k] !== y[k]) return x[k] < y[k] ? -1 : 1;
  if (x.pre.length === 0 && y.pre.length === 0) return 0;
  if (x.pre.length === 0) return 1;
  if (y.pre.length === 0) return -1;
  for (let i = 0; i < Math.max(x.pre.length, y.pre.length); i++) {
    const p = x.pre[i];
    const q = y.pre[i];
    if (p === undefined) return -1;
    if (q === undefined) return 1;
    const pn = /^\d+$/.test(p);
    const qn = /^\d+$/.test(q);
    if (pn && qn) {
      if (+p !== +q) return +p < +q ? -1 : 1;
    } else if (pn !== qn) {
      return pn ? -1 : 1;
    } else if (p !== q) {
      return p < q ? -1 : 1;
    }
  }
  return 0;
}

/**
 * @param {object} hello  a `hello` frame or just its body
 * @param {{ accept: {min:string,max:string}, protocol: number }} opts
 * @returns {{ ok: true } | { ok: false, reason: "version", close: number }}
 */
export function checkHello(hello, { accept, protocol }) {
  const body = hello && hello.type === "hello" && hello.body ? hello.body : hello;
  const fail = { ok: false, reason: "version", close: CLOSE.version };
  if (!body || body.protocol !== protocol) return fail;
  if (!parseSemver(body.build) || !parseSemver(accept.min) || !parseSemver(accept.max)) return fail;
  if (compareSemver(body.build, accept.min) < 0 || compareSemver(body.build, accept.max) > 0) return fail;
  return { ok: true };
}
