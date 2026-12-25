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
// The push also runs the publish's secret check on every commit it would send (pushSecretScan.mjs). The owner, unlike an agent, may
// push anyway: `pushAnywaySha` names the tip they were warned about, so any later commit is checked again. Only forge:ship (the
// owner's Create PR button) reaches this; an agent's publish has no such parameter.
//
// Same signature as `gitPush` in local.mjs (plus `pushAnywaySha`), which forge `shipPullRequest` takes as its `gitPush` dependency.

import { createHash } from "node:crypto";
import { realpath as fsRealpath } from "node:fs/promises";
import { join } from "node:path";
import { agentReposRoot } from "../shared/paths.mjs";
import { gitRun } from "./gitExec.mjs";
import { ensureBareCopy, isSafeRemoteUrl, parseRemoteRefs, REMOTE_CALL_CONFIG, scrubCredentials } from "./agentPublish.mjs";
import { createSecretScanner } from "./knowledge/secretScan.mjs";
import { findSecretsInNewCommits, MAX_FINDINGS, SecretCheckError } from "./pushSecretScan.mjs";

const NET_TIMEOUT_MS = 120_000;
const NET_ENV = Object.freeze({ GIT_TERMINAL_PROMPT: "0" });

const lastLines = (e) => scrubCredentials(String(e?.message ?? e)).split("\n").map((l) => l.trim()).filter(Boolean).slice(-3).join(" ").slice(0, 400);

/**
 * The push stopped by the secret check: nothing was sent. `secretCheck` is what the owner is shown and what they may approve:
 * `{ error: "secret_found" | "secret_check_failed", sha, title, detail }`, never a secret's value.
 */
export class ShipSecretStop extends Error {
  constructor(secretCheck) {
    super(secretCheck.title);
    this.secretCheck = secretCheck;
  }
}

function foundStop(sha, findings) {
  const lines = findings.map((f) => `• ${f.rule}: ${f.path}, commit ${f.commit.slice(0, 10)}`);
  if (findings.length >= MAX_FINDINGS) lines.push("• …there may be more: the check stopped here.");
  return new ShipSecretStop({
    error: "secret_found",
    sha,
    title: "Possible secret in this push",
    detail: `Nothing was pushed. These look like secrets in commits that would be sent:\n${lines.join("\n")}\nEvery commit is pushed, so deleting it in a later commit doesn't remove it.`,
  });
}

const checkFailedStop = (sha, reason) =>
  new ShipSecretStop({ error: "secret_check_failed", sha, title: "Couldn't check for secrets", detail: `Nothing was pushed. Manta couldn't check the new commits for secrets: ${reason}.` });

/**
 * `createShipPush({ git, copiesDir, realpath?, scanner? })` → `shipPush({ cwd, branch, setUpstream?, pushAnywaySha? })`. `git(args, { timeoutMs?, env? })` is the
 * hardened runner (gitExec.mjs). Rejects with a message naming what git said (credentials in an address removed), as `gitPush` does, or with
 * `ShipSecretStop` when the secret check stops the push.
 * `allowLocalRemotes` is the tests' switch: production never passes it.
 */
export function createShipPush({ git, copiesDir, realpath = fsRealpath, scanner = createSecretScanner(), allowLocalRemotes = false } = {}) {
  if (!git || !copiesDir) throw new Error("createShipPush: git and copiesDir are required");
  const out = async (args, opts) => String((await git(args, opts))?.stdout ?? "").trim();
  return async function shipPush({ cwd, branch, setUpstream = false, pushAnywaySha } = {}) {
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
    const inRemote = (args) => inCopy([...(allowLocalRemotes ? [] : REMOTE_CALL_CONFIG), ...args], { timeoutMs: NET_TIMEOUT_MS, env: NET_ENV });
    const pushError = (e) => new Error(`git push: ${lastLines(e)}`);
    try {
      if (pushAnywaySha !== sha) await checkForSecrets({ inCopy, inRemote, pushError, sha, branch });
      // no `+`: the remote refuses anything that is not a fast-forward, as a plain push does
      await inRemote(["push", "--quiet", "origin", `${sha}:refs/heads/${branch}`]).catch((e) => {
        throw pushError(e);
      });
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

  /** Throws `ShipSecretStop` unless every commit the push of `sha` would send was read and holds no secret. */
  async function checkForSecrets({ inCopy, inRemote, pushError, sha, branch }) {
    // a remote that can't be reached is the push's own failure: there is nothing to approve
    const { defaultBranch, heads } = parseRemoteRefs(
      await inRemote(["ls-remote", "--symref", "origin", "HEAD", "refs/heads/*"]).catch((e) => {
        throw pushError(e);
      }),
      branch,
    );
    let findings;
    try {
      // so what the default branch already has isn't read as new when this checkout is behind it
      if (defaultBranch) {
        await inRemote(["fetch", "--no-tags", "--quiet", "origin", `+refs/heads/${defaultBranch}:refs/remotes/origin/${defaultBranch}`]).catch(() => {
          throw new SecretCheckError("git couldn't fetch the remote's default branch");
        });
      }
      findings = await findSecretsInNewCommits({ git: inCopy, sha, remoteShas: heads, scanner });
    } catch (e) {
      // only SecretCheckError's message is safe to show or log: other errors can hold what git read
      if (!(e instanceof SecretCheckError)) console.warn("[ship-push] the secret check failed:", e?.name);
      throw checkFailedStop(sha, e instanceof SecretCheckError ? e.message : "the check failed unexpectedly");
    }
    if (findings.length) throw foundStop(sha, findings);
  }
}

/** The box's Ship push: the hardened runner, copies beside the agents' publish copies. */
export const shipPush = createShipPush({ git: gitRun, copiesDir: agentReposRoot() });
