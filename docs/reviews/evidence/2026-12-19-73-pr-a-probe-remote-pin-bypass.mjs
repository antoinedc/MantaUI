// Probe: after a first publish pins origin, the agent redirects its folder's .git to a fresh repo whose origin is another repository.
import { mkdtempSync, writeFileSync, renameSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gitIn, loadUnderReview, makeBareWithCommit, memoryStore } from "./2026-12-19-73-pr-a-probe-kit.mjs";
const { createAgentPublisher, createGitRunner } = await loadUnderReview();
const sh = gitIn();
const root = mkdtempSync(join(tmpdir(), "rv73b-"));
const project = makeBareWithCommit(sh, root, "project"), other = makeBareWithCommit(sh, root, "other-private");
const work = join(root, "lead"); sh(root, "clone", "-q", project, work);
sh(work, "switch", "-qc", "agent/one"); writeFileSync(join(work, "b"), "b"); sh(work, "add", "b"); sh(work, "commit", "-qm", "b");
const p = createAgentPublisher({ git: createGitRunner(), copiesDir: join(root, "copies"), store: memoryStore(), sessionDirectory: async () => work, jobAllowsPr: async () => false, forge: {}, log: () => {} });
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
