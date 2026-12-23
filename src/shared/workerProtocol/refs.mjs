// The branch positions beside a `latest` bundle (REFS_HEADER). They are needed when the bundle is not: a branch can move to a commit the
// machine already has, and then nothing is missing (204) but its copy would keep the old position.
//
//   <commit id>=<ref, percent-encoded>,…      e.g. 3f2a…=refs%2Fheads%2Fmain
const PAIR = /^([0-9a-f]{40}(?:[0-9a-f]{24})?)=(.+)$/;

/** @param {{ sha: string, ref: string }[]} refs full names, `refs/heads/…` */
export const formatRefs = (refs) => refs.map(({ sha, ref }) => `${sha}=${encodeURIComponent(ref)}`).join(",");

/** null: not usable. Only branches are ever named. */
export function parseRefs(text) {
  if (typeof text !== "string" || !text) return null;
  const out = [];
  for (const item of text.split(",")) {
    const m = PAIR.exec(item);
    let ref = null;
    try {
      ref = m && decodeURIComponent(m[2]);
    } catch {
      // not an encoding: refused below
    }
    if (!ref?.startsWith("refs/heads/")) return null;
    out.push({ sha: m[1], ref });
  }
  return out;
}
