// ULID generator with injectable clock and randomness. Monotonic: two ids made
// with the same (or an earlier) clock reading still sort strictly after each other.

const ALPHABET = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
export const ULID_RE = /^[0-9A-HJKMNP-TV-Z]{26}$/;

export function isUlid(s) {
  return typeof s === "string" && ULID_RE.test(s);
}

function encodeTime(ms) {
  let out = "";
  let n = ms;
  for (let i = 0; i < 10; i++) {
    out = ALPHABET[n % 32] + out;
    n = Math.floor(n / 32);
  }
  return out;
}

/**
 * Generator with its own monotonic state.
 * @param {{ now?: (() => number) | number, random?: () => number }} [opts]
 */
export function createUlid(opts = {}) {
  let lastTime = -1;
  /** @type {number[]} */
  let lastRand = [];
  return function next(o = {}) {
    const nowOpt = o.now ?? opts.now ?? Date.now;
    const random = o.random ?? opts.random ?? Math.random;
    let t = typeof nowOpt === "function" ? nowOpt() : nowOpt;
    if (!Number.isInteger(t) || t < 0 || t > 281474976710655) throw new RangeError(`ulid: bad time ${t}`);
    if (t <= lastTime) {
      // Same millisecond (or clock went back): keep the time part, bump the random part.
      t = lastTime;
      let i = 15;
      while (i >= 0) {
        if (lastRand[i] < 31) {
          lastRand[i]++;
          break;
        }
        lastRand[i] = 0;
        i--;
      }
      if (i < 0) throw new RangeError("ulid: random part overflow within one millisecond");
    } else {
      lastTime = t;
      lastRand = Array.from({ length: 16 }, () => Math.min(31, Math.floor(random() * 32)));
    }
    return encodeTime(t) + lastRand.map((x) => ALPHABET[x]).join("");
  };
}

const shared = createUlid();

/**
 * @param {{ now?: (() => number) | number, random?: () => number }} [opts]
 * @returns {string}
 */
export function ulid(opts = {}) {
  return shared(opts);
}
