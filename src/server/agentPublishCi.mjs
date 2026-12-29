// agentPublishCi.mjs — which CI configuration a commit about to be pushed changes (#113), read without trusting the object store (#540).
//
// Manta's copy borrows the objects of the project's repository, which the agent can write, and git doesn't re-hash what it reads: an
// object rewritten under its old name would make the comparison see whatever the agent wants. So every object the answer rests on is
// read here and hashed against its name, starting from two names that can't be faked: the default branch's tip as the remote gave it,
// and the commit being pushed (the forge stores a pushed object under the hash of its real content). `rev-list` only says where to
// look; what it says is checked. Any mismatch throws, and the caller doesn't push.

import { createHash } from "node:crypto";

const TREE_MODE = 0o040000;

/** `names` → Map name → { type, body }, each body proven to be the content its name is the hash of. */
async function readObjects(git, names) {
  const { stdout } = await git(["cat-file", "--batch"], { input: names.map((n) => `${n}\n`).join(""), raw: true });
  const objects = new Map();
  let at = 0;
  for (const name of names) {
    const eol = stdout.indexOf(10, at);
    const [, type, size] = stdout.toString("latin1", at, eol).split(" ");
    if (eol < 0 || size === undefined) throw new Error(`object ${name} is missing from the repository's store`);
    const body = stdout.subarray(eol + 1, eol + 1 + Number(size));
    const hash = createHash(name.length === 64 ? "sha256" : "sha1").update(`${type} ${body.length}\0`).update(body).digest("hex");
    if (hash !== name) throw new Error(`object ${name} in the repository's store doesn't match its name (it is damaged or was rewritten)`);
    objects.set(name, { type, body });
    at = eol + 1 + Number(size) + 1;
  }
  return objects;
}

function commitOf(objects, name) {
  const object = objects.get(name);
  if (object?.type !== "commit") throw new Error(`${name} is not a commit of the default branch's line or the one being pushed`);
  const header = object.body.toString("latin1").split("\n\n", 1)[0].split("\n");
  const values = (key) => header.filter((l) => l.startsWith(`${key} `)).map((l) => l.slice(key.length + 1));
  return { tree: values("tree")[0], parents: values("parent") };
}

/** A tree's entries: Map name (its bytes, as latin1) → { mode, name of the object }. */
async function readTree(git, name) {
  const { type, body } = (await readObjects(git, [name])).get(name);
  if (type !== "tree") throw new Error(`${name} is not a tree`);
  const entries = new Map();
  for (let at = 0; at < body.length; ) {
    const space = body.indexOf(32, at);
    const nul = body.indexOf(0, space);
    const end = nul + 1 + name.length / 2;
    const entry = body.toString("latin1", space + 1, nul);
    if (entries.has(entry)) throw new Error(`tree ${name} lists a name twice`);
    entries.set(entry, { mode: parseInt(body.toString("latin1", at, space), 8), oid: body.toString("hex", nul + 1, end) });
    at = end;
  }
  return entries;
}

/** The files and links that differ between two entries of the same path (either may be absent), as `diff-tree -r` lists them. */
async function changedUnder(git, path, before, after) {
  if (before?.mode === after?.mode && before?.oid === after?.oid) return [];
  const isFile = (e) => e && e.mode !== TREE_MODE;
  const found = isFile(before) || isFile(after) ? [path] : [];
  const children = async (e) => (e?.mode === TREE_MODE ? readTree(git, e.oid) : new Map());
  const [a, b] = [await children(before), await children(after)];
  for (const name of new Set([...a.keys(), ...b.keys()])) found.push(...(await changedUnder(git, `${path}/${name}`, a.get(name), b.get(name))));
  return found;
}

/**
 * The paths under `ciPaths` (names at the root) in which `sha` differs from the newest commit of `tip`'s first-parent line that it
 * contains (not any merge base: a merged side branch can hold a workflow it added and removed again), or from `tip` itself when it
 * contains none. `git` runs in Manta's copy; `tip` is the ref Manta just fetched the default branch into.
 */
export async function changedCiPaths(git, { sha, tip, ciPaths }) {
  const text = async (args) => (await git(args)).stdout.trim();
  const tipName = await text(["rev-parse", "--verify", tip]);
  // the default branch's first-parent commits that `sha` lacks; the first parent of the oldest is the one to compare against.
  // No commit-graph: the copy would read the one in the shared objects, which the agent writes
  const lacked = (await text(["-c", "core.commitGraph=false", "rev-list", "--first-parent", "--parents", tipName, `^${sha}`])).split("\n").filter(Boolean).map((l) => l.split(" "));
  const base = lacked.at(-1)?.[1] ?? tipName;

  const objects = await readObjects(git, [...new Set([sha, ...lacked.map(([name]) => name), base])]);
  // `base` really is on the default branch's line: follow the parents from the tip down to it
  for (let name = tipName; name !== base; name = commitOf(objects, name).parents[0]);
  const [before, after] = [await readTree(git, commitOf(objects, base).tree), await readTree(git, commitOf(objects, sha).tree)];

  const changed = [];
  for (const path of ciPaths) {
    const [a, b] = [before.get(path), after.get(path)];
    const found = await changedUnder(git, path, a, b);
    // a folder can differ without any file differing (an empty folder inside): that is still a difference
    changed.push(...(found.length || (a?.mode === b?.mode && a?.oid === b?.oid) ? found : [path]));
  }
  return changed.sort().map((p) => Buffer.from(p, "latin1").toString("utf8"));
}
