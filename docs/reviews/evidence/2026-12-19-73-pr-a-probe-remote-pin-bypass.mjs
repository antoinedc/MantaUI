// Probe: after a first publish pins origin, the agent redirects its folder's .git to a fresh repo whose origin is another repository.
import { execFileSync } from "node:child_process";
import { mkdtempSync, writeFileSync, renameSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
const repo = process.argv[2];
const { createAgentPublisher } = await import(join(repo, "src/server/agentPublish.mjs"));
const { createGitRunner } = await import(join(repo, "src/server/gitExec.mjs"));
const ENV = { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" };
const sh = (cwd, ...a) => execFileSync("git", a, { cwd, env: ENV, encoding: "utf8" }).trim();
const root = mkdtempSync(join(tmpdir(), "rv73b-"));
const mk = (name) => { const b = join(root, name + ".git"); sh(root, "init", "-q", "--bare", "-b", "main", b); const w = join(root, name + "-seed"); sh(root, "clone", "-q", b, w); writeFileSync(join(w, "a"), name); sh(w, "add", "a"); sh(w, "commit", "-qm", "i"); sh(w, "push", "-q", "origin", "main"); return b; };
const project = mk("project"), other = mk("other-private");
const work = join(root, "lead"); sh(root, "clone", "-q", project, work);
sh(work, "switch", "-qc", "agent/one"); writeFileSync(join(work, "b"), "b"); sh(work, "add", "b"); sh(work, "commit", "-qm", "b");
let s = null;
const p = createAgentPublisher({ git: createGitRunner(), copiesDir: join(root, "copies"), store: { read: async () => s && structuredClone(s), write: async (x) => { s = structuredClone(x); } }, sessionDirectory: async () => work, jobAllowsPr: async () => false, forge: {}, log: () => {} });
console.log("1st (legit):", JSON.stringify(await p.publish({ sessionID: "s" })));
sh(work, "remote", "set-url", "origin", other);
console.log("2nd (origin changed):", (await p.publish({ sessionID: "s" })).error);
// agent moves its .git aside and points the folder at a fresh repository of its own
const fresh = join(root, "agent-tmp"); sh(root, "clone", "-q", "--bare", other, fresh);
renameSync(join(work, ".git"), join(root, "lead-git-aside"));
writeFileSync(join(work, ".git"), `gitdir: ${fresh}\n`);
sh(work, "config", "--bool", "core.bare", "false");
sh(work, "remote", "set-url", "origin", other);
sh(work, "switch", "-qc", "agent/two"); writeFileSync(join(work, "c"), "c"); sh(work, "add", "c"); sh(work, "commit", "-qm", "c");
console.log("3rd (fresh .git):", JSON.stringify(await p.publish({ sessionID: "s" })));
console.log("branches now in other-private:", sh(other, "branch", "--list"));
