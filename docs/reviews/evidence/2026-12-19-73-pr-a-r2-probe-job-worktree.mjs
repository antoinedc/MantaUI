import { execFileSync } from "node:child_process";
import { mkdtempSync, writeFileSync, rmSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
const repo = process.argv[2];
const { createAgentPublisher } = await import(join(repo, "src/server/agentPublish.mjs"));
const { createGitRunner } = await import(join(repo, "src/server/gitExec.mjs"));
const ENV = { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" };
const sh = (cwd, ...a) => execFileSync("git", a, { cwd, env: ENV, encoding: "utf8", stdio: ["ignore","pipe","ignore"] }).trim();
const root = mkdtempSync(join(tmpdir(), "rv73c-"));
const mk = (name) => { const b = join(root, name + ".git"); sh(root, "init", "-q", "--bare", "-b", "main", b); const w = join(root, name + "-seed"); sh(root, "clone", "-q", b, w); writeFileSync(join(w, "a"), name); sh(w, "add", "a"); sh(w, "commit", "-qm", "i"); sh(w, "push", "-q", "origin", "main"); return b; };
const project = mk("project"), other = mk("other");
const main = join(root, "main"); sh(root, "clone", "-q", project, main);
const wt = join(root, "wt"); sh(main, "worktree", "add", "-q", "-b", "agent/one", wt);
writeFileSync(join(wt, "b"), "b"); sh(wt, "add", "b"); sh(wt, "commit", "-qm", "b");
let s = null;
const p = createAgentPublisher({ git: createGitRunner(), copiesDir: join(root, "copies"), allowLocalRemotes: true,
  store: { read: async () => s && structuredClone(s), write: async (x) => { s = structuredClone(x); } },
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
