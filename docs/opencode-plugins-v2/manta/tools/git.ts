// git_merge (V2 only) — a chat Manta leads merges THROUGH MANTA instead of with `gh pr merge` (src/server/agentMerge.mjs): the box applies
// the user's merge setting and waits for the repository's required checks (with none required, the checks on the commit).
// git_publish / git_fetch (V2 only; no V1 twin) — an agent publishes and fetches THROUGH MANTA instead of with `git push` / `git fetch`
// (agent-isolation spec 2026-12-17, US-7, FR-015, FR-016). Thin registrars over POST /api/agent/publish and /api/agent/fetch: the box does
// the git with the owner's credentials, from its own copy of the repository, under fixed branch rules. The calling session is the live
// call's own (messageID + callID), which the box verifies against the transcript; the model never names a session, or a branch to publish.

import { call } from "../lib/server.ts";
import { bool, input, oneOf, posInt, str } from "../lib/schema.ts";
import type { ToolDef } from "../lib/types.ts";

/** A refusal comes back as 200 `{ ok: false, error, message }`: the message says what to do next, so it is what the model reads. */
function failure(r: any, what: string): Error {
  return new Error(typeof r?.message === "string" && r.message ? r.message : r?.error || `${what} failed`);
}

export const tools: ToolDef[] = [
  {
    name: "git_merge",
    description: [
      "Merge a pull request (merge request) THROUGH MANTA. Use this instead of `gh pr merge` / `glab mr merge`. Manta applies the user's",
      "merge setting (it may ask the user first, or refuse) and never merges while a required check is pending, failed or not reported",
      "(a branch with none required goes by the checks reported on that commit: none may be running or failed);",
      "there is no way to skip one. It merges exactly the commit you name, and only in this chat's own repository (in Manta's own",
      "conversation: name the project). With whenChecksPass it returns at once and posts one message when it merged or couldn't; do",
      "what follows a merge (pull, deploy) only after it has merged. It never deletes a branch and never deploys.",
    ].join(" "),
    input: input(
      {
        number: posInt("The pull request's (merge request's) number."),
        commit: str("The head commit you checked: its id, at least 7 characters. A newer head is not merged."),
        whenChecksPass: bool("Wait for the checks, then merge. Default: merge now, or refuse while they haven't passed."),
        project: str("Only in Manta's own conversation: the id of the project whose pull request this is (agent_projects lists them)."),
        method: oneOf(["merge", "squash", "rebase"], "Default: merge. Use what the repository's own rules say."),
      },
      ["whenChecksPass", "project", "method"],
    ),
    async execute(args, context) {
      const r = await call("POST", "/api/agent/merge", {
        sessionID: context.sessionID,
        messageID: context.messageID,
        callID: context.callID,
        number: args.number,
        commit: args.commit,
        whenChecksPass: args.whenChecksPass,
        project: args.project,
        method: args.method,
      });
      if (r?.ok !== true) throw failure(r, "merge");
      return r.message;
    },
  },
  {
    name: "git_publish",
    description: [
      "Publish the work branch of THIS session's folder: Manta pushes it with the owner's credentials and opens (or finds) a DRAFT pull",
      "request against the default branch, and returns the link. Use this instead of `git push` and `gh pr create`. Commit your work first:",
      "only commits are published. The branch is the one this folder has checked out (you can't name another). Rules: never the default",
      "branch; only a branch that doesn't exist on the remote yet or that you published with this tool before; fast-forward only (never a",
      "force push, a tag or a deletion). When the work moved on the remote, `git_fetch`, rebase, then publish again. A job that may not open",
      "pull requests gets its branch pushed and is told so. A branch that changes CI configuration (.github/, .gitlab-ci.yml, .circleci/ and",
      "the like) is refused: CI runs a pushed branch's own configuration with the repository's secrets, so report the CI change you need to",
      "the user, who pushes it themselves. Merging is not done here (git_merge, in a chat Manta leads).",
    ].join(" "),
    input: input(
      {
        title: str("Pull request title. Default: the subject of the branch's last commit."),
        body: str("Pull request description. Default: empty."),
      },
      ["title", "body"],
    ),
    async execute(args, context) {
      const r = await call("POST", "/api/agent/publish", {
        sessionID: context.sessionID,
        messageID: context.messageID,
        callID: context.callID,
        title: args.title,
        body: args.body,
      });
      if (r?.ok !== true) throw failure(r, "publish");
      if (r.pr?.url) return `Pushed ${r.branch}. ${r.pr.draft === false ? "Pull request" : "Draft pull request"} #${r.pr.number}: ${r.pr.url}`;
      return r.message || `Pushed ${r.branch}.`;
    },
  },
  {
    name: "git_fetch",
    description: [
      "Fetch the remote through Manta: Manta fetches it with the owner's credentials into its own copy of this project's repository and",
      "returns that copy's path. Use this instead of `git fetch` against the remote. Then bring it into your repository from that path, which",
      "needs no credentials: git fetch <path> '+refs/heads/*:refs/remotes/origin/*', and rebase on refs/remotes/origin/<default branch>.",
      "To get another task's branch of this project, even one never pushed, name it in `branch`: it is then refs/remotes/origin/<branch>",
      "(or, when your repository already has it locally, that local branch).",
    ].join(" "),
    input: input({ branch: str("A branch of this project to get too, for example another task's.") }, ["branch"]),
    async execute(args, context) {
      const r = await call("POST", "/api/agent/fetch", {
        sessionID: context.sessionID,
        messageID: context.messageID,
        callID: context.callID,
        branch: args.branch,
      });
      if (r?.ok !== true) throw failure(r, "fetch");
      const updated: string[] = Array.isArray(r.updated) ? r.updated : [];
      return [
        updated.length ? `Manta fetched the remote. Updated in its copy: ${updated.join(", ")}.` : "Manta fetched the remote. Nothing new.",
        `Bring it into this repository with: git fetch ${r.copyPath} '+refs/heads/*:refs/remotes/origin/*'`,
        ...(r.note ? [r.note] : []),
      ].join("\n");
    },
  },
];
