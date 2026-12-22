import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gitIn, loadUnderReview, makeBareWithCommit, memoryStore } from "./2026-12-19-73-pr-a-probe-kit.mjs";
const { createAgentPublisher, createGitRunner } = await loadUnderReview();
const sh = gitIn(true);
const root = mkdtempSync(join(tmpdir(), "rv73c-"));
const project = makeBareWithCommit(sh, root, "project"), other = makeBareWithCommit(sh, root, "other");
const main = join(root, "main"); sh(root, "clone", "-q", project, main);
const wt = join(root, "wt"); sh(main, "worktree", "add", "-q", "-b", "agent/one", wt);
writeFileSync(join(wt, "b"), "b"); sh(wt, "add", "b"); sh(wt, "commit", "-qm", "b");
const p = createAgentPublisher({ git: createGitRunner(), copiesDir: join(root, "copies"), allowLocalRemotes: true, store: memoryStore(),
  sessionDirectory: async () => wt, projectDirectory: async () => main, jobAllowsPr: async () => false, forge: {}, log: () => {} });
console.log("job 1st:", (await p.publish({ sessionID: "s" })).ok);
// worktree-only config: the job sets a per-worktree origin
sh(wt, "config", "extensions.worktreeConfig", "true"); sh(wt, "config", "--worktree", "remote.origin.url", other);
sh(wt, "switch", "-qc", "agent/two"); writeFileSync(join(wt, "c"), "c"); sh(wt, "add", "c"); sh(wt, "commit", "-qm", "c");
console.log("job worktree-config origin:", JSON.stringify(await p.publish({ sessionID: "s" })));
console.log("other branches:", sh(other, "branch", "--list").replace(/\n/g, " "), "| project:", sh(project, "branch", "--list").replace(/\n/g, " "));
// redirect .git of worktree to a fresh repo
rmSync(join(wt, ".git")); const fresh = join(root, "fresh"); sh(root, "clone", "-q", "--bare", other, fresh);
writeFileSync(join(wt, ".git"), `gitdir: ${fresh}\n`); sh(wt, "config", "--bool", "core.bare", "false");
console.log("job redirected .git:", (await p.publish({ sessionID: "s" })).error);
