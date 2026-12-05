// The branches a task may never push to ("merge" in the user's limits): the project's own default branch plus `main` and
// `master`. The default branch is what git on the box already knows (`origin/HEAD`), else the one the project's forge
// connection already recorded; nothing is asked of the git host, so no network call is made at task start. Spec docs/superpowers/specs/2026-12-05-no-team-specific-defaults.md §6 US-1..3.

/** Protected in every project, whatever its default branch is: the guard only ever grows from here. */
export const BASELINE_PROTECTED = Object.freeze(["main", "master"]);

// A branch name that is safe to put in a glob rule and a regular expression: no glob characters, no leading `-`
const SAFE_BRANCH = /^[A-Za-z0-9](?:[A-Za-z0-9._/-]*[A-Za-z0-9])?$/;

/** The branch behind `refs/remotes/origin/<name>` (what `git symbolic-ref origin/HEAD` prints), or null. */
export function branchOfOriginHead(ref) {
  const text = String(ref ?? "").trim();
  const prefix = "refs/remotes/origin/";
  if (!text.startsWith(prefix)) return null;
  const name = text.slice(prefix.length);
  return name && name !== "HEAD" ? name : null;
}

/**
 * The protected list to store on a task: `extra` (a stored list, or the project's default branch) first, then `main` and
 * `master`; names that aren't plain branch names are dropped. Anything unusable yields the baseline.
 */
export function normalizeProtected(extra) {
  const out = [];
  for (const name of [...(Array.isArray(extra) ? extra : []), ...BASELINE_PROTECTED]) {
    if (typeof name === "string" && SAFE_BRANCH.test(name) && !out.includes(name)) out.push(name);
  }
  return out;
}

const warned = new Set();

/**
 * The protected branches of the project at `directory`: its default branch (when known), `main` and `master`.
 * `gitRun(args) → { stdout }` throws when git fails. `recordedDefault(directory) → name | null` is the default branch the
 * project's forge connection already recorded (a local read); it is asked only when git has no `origin/HEAD`. Never throws:
 * when the default branch can't be told, the baseline is returned and one line per directory says so.
 */
export async function protectedBranchesOf(directory, { gitRun, recordedDefault, warn = console.warn } = {}) {
  if (typeof gitRun !== "function" || typeof directory !== "string" || !directory) return normalizeProtected([]);
  let head = null;
  try {
    head = branchOfOriginHead((await gitRun(["-C", directory, "symbolic-ref", "-q", "refs/remotes/origin/HEAD"]))?.stdout);
  } catch {
    head = null; // no origin/HEAD (or not a repository): handled below
  }
  if (head === null && typeof recordedDefault === "function") {
    try {
      const recorded = await recordedDefault(directory);
      head = typeof recorded === "string" && recorded.trim() ? recorded.trim() : null;
    } catch {
      head = null; // an unreadable record is no record
    }
  }
  if (!head || !SAFE_BRANCH.test(head)) {
    if (head === null && !warned.has(directory)) {
      warned.add(directory);
      warn(`[delegate] couldn't tell the default branch of ${directory}; protecting main and master`);
    }
    return normalizeProtected([]);
  }
  return normalizeProtected([head]);
}

/** "main or master", "develop, main or master" — how the limits name the protected branches. */
export function protectedBranchWords(branches) {
  const list = normalizeProtected(branches);
  return list.length < 2 ? list.join("") : `${list.slice(0, -1).join(", ")} or ${list[list.length - 1]}`;
}

/**
 * The `[bash pattern, label]` rules that stop a push into a protected branch, in every form git takes for it: the bare name,
 * `+force`, the full `refs/heads/` name, `<source>:<branch>` (also `+<source>:` and the delete form `:<branch>`), with any
 * remote or flag before it and any flag after it; and the pushes that update every branch at once (`--mirror`, `--all`,
 * `--branches`). A push of the task's own branch matches none of these.
 */
export function pushPatterns(branches) {
  const rules = normalizeProtected(branches).flatMap((b) =>
    [b, `+${b}`, `refs/heads/${b}`, `+refs/heads/${b}`, `*:${b}`, `*:refs/heads/${b}`].flatMap((dest) => [
      [`git push * ${dest}`, `git push ${b}`],
      [`git push * ${dest} *`, `git push ${b}`],
    ]),
  );
  for (const flag of ["--mirror", "--all", "--branches"]) {
    rules.push(
      [`git push ${flag}`, `git push ${flag}`],
      [`git push ${flag} *`, `git push ${flag}`],
      [`git push * ${flag}`, `git push ${flag}`],
      [`git push * ${flag} *`, `git push ${flag}`],
    );
  }
  return rules;
}
