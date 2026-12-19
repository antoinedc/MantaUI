// The owner's Ship push (forge:ship) without running what an agent wrote into the checkout's git settings (agent-isolation spec
// 2026-12-17, FR-009 / US-4; review #73 F4).
//
// A plain `git push` inside the checkout honours the repository's own `core.sshCommand`, `credential.helper`, `url.<x>.insteadOf` and
// `include.path`, which an agent in that checkout can write: the program would run as the owner, with the owner's credentials, at the
// moment the owner clicks Ship. A command-line `-c` can't switch those off without also switching off the owner's own global ones.
// So the push runs from a Manta-owned bare copy (settings only Manta writes; the owner's global settings still apply), the way an
// agent's publish does (agentPublish.mjs): the branch's tip is taken into the copy from the checkout, pushed from there, and the
// checkout gets the remote-tracking ref and upstream a plain `git push -u` would have left.
//
// Same signature as `gitPush` in local.mjs, which forge `shipPullRequest` takes as its `gitPush` dependency.

import { createHash } from "node:crypto";
import { realpath as fsRealpath } from "node:fs/promises";
import { join } from "node:path";
import { statePath } from "../shared/paths.mjs";
import { gitRun } from "./gitExec.mjs";
import { ensureBareCopy, isSafeRemoteUrl, REMOTE_CALL_CONFIG, scrubCredentials } from "./agentPublish.mjs";

const NET_TIMEOUT_MS = 120_000;
const NET_ENV = Object.freeze({ GIT_TERMINAL_PROMPT: "0" });

const lastLines = (e) => scrubCredentials(String(e?.message ?? e)).split("\n").map((l) => l.trim()).filter(Boolean).slice(-3).join(" ").slice(0, 400);

/**
 * `createShipPush({ git, copiesDir, realpath? })` → `shipPush({ cwd, branch, setUpstream? })`. `git(args, { timeoutMs?, env? })` is the
 * hardened runner (gitExec.mjs). Rejects with a message naming what git said (credentials in an address removed), as `gitPush` does.
 * `allowLocalRemotes` is the tests' switch: production never passes it.
 */
export function createShipPush({ git, copiesDir, realpath = fsRealpath, allowLocalRemotes = false } = {}) {
  if (!git || !copiesDir) throw new Error("createShipPush: git and copiesDir are required");
  const out = async (args, opts) => String((await git(args, opts))?.stdout ?? "").trim();
  return async function shipPush({ cwd, branch, setUpstream = false } = {}) {
    if (typeof cwd !== "string" || !cwd) throw new Error("git push: no folder");
    if (typeof branch !== "string" || !branch) throw new Error("git push: no branch");
    const commonDir = await realpath(await out(["-C", cwd, "rev-parse", "--path-format=absolute", "--git-common-dir"]));
    const remoteUrl = await out(["-C", cwd, "remote", "get-url", "origin"]);
    if (!isSafeRemoteUrl(remoteUrl, { allowLocal: allowLocalRemotes })) throw new Error("git push: this folder's origin is not an address Manta pushes to (a folder on this box, or an unusual transport)");
    const key = createHash("sha256").update(await realpath(cwd)).digest("hex").slice(0, 16);
    const copy = join(copiesDir, `ship-${key}.git`);
    await ensureBareCopy(git, { copiesDir, copy, commonDir, remoteUrl });
    const inCopy = (args, opts) => out(["--git-dir", copy, ...args], opts);
    const ref = `refs/agent/${branch}`;
    const sha = await (async () => {
      await inCopy(["fetch", "--no-tags", "--quiet", commonDir, `+refs/heads/${branch}:${ref}`]);
      return inCopy(["rev-parse", "--verify", ref]);
    })();
    try {
      // no `+`: the remote refuses anything that is not a fast-forward, as a plain push does
      await inCopy([...(allowLocalRemotes ? [] : REMOTE_CALL_CONFIG), "push", "--quiet", "origin", `${sha}:refs/heads/${branch}`], { timeoutMs: NET_TIMEOUT_MS, env: NET_ENV });
    } catch (e) {
      throw new Error(`git push: ${lastLines(e)}`);
    } finally {
      await inCopy(["update-ref", "-d", ref]).catch((e) => console.warn("[ship-push] couldn't drop the temporary ref:", e?.message ?? e));
    }
    // what `git push -u origin <branch>` leaves in the checkout
    await out(["-C", cwd, "update-ref", `refs/remotes/origin/${branch}`, sha]);
    if (setUpstream) {
      await out(["-C", cwd, "config", `branch.${branch}.remote`, "origin"]);
      await out(["-C", cwd, "config", `branch.${branch}.merge`, `refs/heads/${branch}`]);
    }
    return { stdout: "", stderr: "" };
  };
}

/** The box's Ship push: the hardened runner, copies beside the agents' publish copies. */
export const shipPush = createShipPush({ git: gitRun, copiesDir: statePath("agent-repos") });
