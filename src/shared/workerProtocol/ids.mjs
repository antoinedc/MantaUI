// ULID generator with injectable clock and randomness (default: the kernel's, never `Math.random`: machines started from one
// memory snapshot share the state of a user-space generator and would mint the same ids). Monotonic: two ids made
// with the same (or an earlier) clock reading still sort strictly after each other.

import { randomFillSync } from "node:crypto";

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

const strong = () => randomFillSync(new Uint32Array(1))[0] / 4294967296;

/**
 * Generator with its own monotonic state. `salt` (a worker passes its credential's hash) is mixed into every id, so two machines
 * cloned from one snapshot can't collide even while OpenSSL's own generator still has the cloned state.
 * @param {{ now?: (() => number) | number, random?: () => number, salt?: Uint8Array }} [opts]
 */
export function createUlid(opts = {}) {
  let lastTime = -1;
  /** @type {number[]} */
  let lastRand = [];
  return function next(o = {}) {
    const nowOpt = o.now ?? opts.now ?? Date.now;
    const random = o.random ?? opts.random ?? strong;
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
      lastRand = Array.from({ length: 16 }, (_, i) => Math.min(31, Math.floor(random() * 32)) ^ ((opts.salt?.[i % opts.salt.length] ?? 0) & 31));
    }
    return encodeTime(t) + lastRand.map((x) => ALPHABET[x]).join("");
  };
}

/**
 * The conversation id of a subagent's session. Derived, so a worker can't choose one: it only ever names something under a conversation it
 * holds. Every subagent hangs under the root conversation, however deep it was started; ids the coordinator makes have no "/".
 */
export const childConvId = (parentConvId, sessionId) => `${parentConvId.split("/")[0]}/${sessionId}`;

const shared = createUlid();

/**
 * @param {{ now?: (() => number) | number, random?: () => number }} [opts]
 * @returns {string}
 */
export function ulid(opts = {}) {
  return shared(opts);
}
