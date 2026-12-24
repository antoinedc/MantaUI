// pushSecretScan.mjs — the secret check of everything a publish is about to send (agentPublish.mjs, #521).
//
// EVERY commit the remote doesn't have is read on its own, not the branch's final files: a secret committed and deleted again is still
// pushed. Only what a commit ADDS is scanned (its message, and the lines that are new against all its parents), so a value the remote
// already has doesn't stop a later edit beside it. Binary files are not read. The scanner is the knowledge one (secretlint's preset plus
// the values saved in Manta's secrets), and it fails closed: a check that can't run throws `SecretCheckError`.

import { REDACTED } from "./knowledge/secretScan.mjs";

export const MAX_FINDINGS = 20; // enough to act on; the check stops there
// Attributes (`-diff`, `binary`) would make diff-tree print "Binary files differ" instead of a file's lines, so none are read: not the
// `.gitattributes` of the repository's HEAD (git >= 2.43 reads it in a bare copy), taken from the empty tree instead, nor the user's file.
const NO_ATTRIBUTES = ["-c", "attr.tree=4b825dc642cb6eb9a060e54bf8d69288fbee4904", "-c", "core.attributesFile=/dev/null"];

/** Its message is safe to show: it never carries what git read (git's own error text can hold a commit's content). */
export class SecretCheckError extends Error {}

/** `[{ path, text }]`: per file, the lines a `diff-tree -p` (plain or combined) adds against every parent. */
function addedByFile(patch) {
  const files = [];
  let file = null;
  let columns = 0; // the hunk's parent count; 0 outside a hunk
  for (const line of patch.split("\n")) {
    if (line.startsWith("diff ")) {
      files.push((file = { path: line.replace(/^diff (--git a\/.* b\/|--cc |--combined )/, ""), lines: [] }));
      columns = 0;
    } else if (line.startsWith("@@")) columns = line.indexOf(" ") - 1;
    else if (columns && line.startsWith("+".repeat(columns))) file.lines.push(line.slice(columns));
  }
  return files.filter((f) => f.lines.length).map((f) => ({ path: f.path, text: f.lines.join("\n") }));
}

const ruleName = (hit) => (hit.source === "store" ? "a value saved in Manta's secrets" : String(hit.ruleId).replace(/^.*secretlint-rule-/, ""));

/**
 * The secrets in the commits reachable from `sha` and from none of `remoteShas`: `[{ commit, path, rule }]`, never the value.
 * `git(args) → stdout` runs in the repository that holds the commits; `scanner` is `createSecretScanner()`.
 */
export async function findSecretsInNewCommits({ git, sha, remoteShas, scanner }) {
  const read = async (args) => {
    try {
      // no commit-graph: the objects are shared with a repository the agent writes, and it could hide commits there
      return await git(["-c", "core.commitGraph=false", "-c", "core.quotePath=false", ...NO_ATTRIBUTES, ...args]);
    } catch (e) {
      // e.message is not passed on or logged: it can hold the content git had printed so far
      throw new SecretCheckError(/MAXBUFFER/.test(String(e?.message)) ? "a commit's changes are too large to check" : "git couldn't read the new commits");
    }
  };
  const snapshot = scanner.snapshot();
  const findings = [];
  const found = new Set(); // the secrets themselves, only to keep them out of the paths shown
  const check = async (commit, path, text) => {
    const result = await snapshot.scan(text);
    if (result.unavailable) throw new SecretCheckError("the secret scanner is unavailable");
    for (const { range } of result.hits) if (range[1] > range[0]) found.add(text.slice(...range));
    for (const rule of new Set(result.hits.map(ruleName))) findings.push({ commit, path, rule });
    await new Promise((resolve) => setImmediate(resolve)); // scanning is CPU work on the server's main thread: let others run
  };

  // a remote commit this repository doesn't have is ignored: it can't be in the history being pushed
  const commits = (await read(["rev-list", "--reverse", "--ignore-missing", sha, "--not", ...remoteShas])).split("\n").filter(Boolean);
  for (const commit of commits) {
    const raw = await read(["cat-file", "commit", commit]);
    await check(commit, "(commit message)", raw.slice(raw.indexOf("\n\n") + 2));
    // plumbing: the user's diff settings don't apply; `-c` shows a merge's own changes (lines new against every parent)
    const patch = await read(["diff-tree", "-p", "--root", "-r", "-c", "-U0", "--no-commit-id", "--no-renames", "--no-ext-diff", "--no-textconv", "--no-color", commit]);
    for (const { path, text } of addedByFile(patch)) await check(commit, path, text);
    if (findings.length >= MAX_FINDINGS) break;
  }
  // a file can be named after the secret in it
  const withoutSecrets = async (path) => {
    const known = [...found].sort((a, b) => b.length - a.length).reduce((p, value) => p.replaceAll(value, REDACTED), path);
    const { text, unavailable } = await snapshot.redact(known);
    if (unavailable) throw new SecretCheckError("the secret scanner is unavailable");
    return text;
  };
  return Promise.all(findings.slice(0, MAX_FINDINGS).map(async (f) => ({ ...f, path: await withoutSecrets(f.path) })));
}
