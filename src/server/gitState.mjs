// What a folder is to git, as a fact: a repository with a commit, a repository with no commit yet, or no repository at all.
//
// Work in a folder of the last two kinds can't get a checkout of its own (there is no commit to make one from), so it runs in the
// folder itself; a folder of the first kind keeps the git machinery. Only these three answers are facts about the folder: any
// other git failure (a timeout, a dubious-ownership refusal, a missing git) says nothing about it and is thrown, never read as
// "no repository" — a wrong answer here would start work in a user's own checkout.

export const HAS_COMMIT = "commit";
export const NO_COMMIT = "no-commit";
export const NO_REPOSITORY = "no-repository";

/** The exit status of a failed git call, from either runner shape (an execFile error, or `gitExec`'s "git exited N: …"). */
function exitCodeOf(e) {
  if (typeof e?.code === "number") return e.code;
  const m = /git exited (\d+)\b/.exec(String(e?.message ?? ""));
  return m ? Number(m[1]) : null;
}

/**
 * @param {(args: string[]) => Promise<unknown>} runGit runs git IN the folder (the caller binds the directory) and rejects when git fails
 * @returns {Promise<"commit"|"no-commit"|"no-repository">}
 */
export async function checkoutState(runGit) {
  try {
    // --quiet: exit 1 and no output when HEAD names no commit; anything else that goes wrong exits otherwise
    await runGit(["rev-parse", "--verify", "--quiet", "HEAD^{commit}"]);
    return HAS_COMMIT;
  } catch (e) {
    if (/not a git repository/i.test(`${e?.stderr ?? ""}\n${e?.message ?? ""}`)) return NO_REPOSITORY;
    if (exitCodeOf(e) === 1) return NO_COMMIT;
    throw e;
  }
}

/** Does `state` leave a folder with nothing to make a separate checkout from? */
export const hasNothingToBranchFrom = (state) => state === NO_COMMIT || state === NO_REPOSITORY;

/**
 * Is HEAD's commit held by a branch, remote branch or tag? When it isn't, removing the worktree leaves its commits on nothing.
 * @param {(args: string[]) => Promise<{stdout?: string}>} runGit runs git IN the worktree and rejects when git fails
 */
export async function headIsReferenced(runGit) {
  const out = await runGit(["for-each-ref", "--contains", "HEAD", "--count=1", "--format=%(refname)", "refs/heads", "refs/remotes", "refs/tags"]);
  return String(out?.stdout ?? "").trim() !== "";
}
