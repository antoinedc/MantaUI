// #112 FR-112-1: Manta's repository copies (publish, fetch, Ship push) live in their own top-level folder, outside the state
// folder, so the per-command layer can leave the state folder hidden and grant the copies read-only. The folder comes from the
// shared state-path helper so the test sandbox redirects it like the uploads folder.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync, statSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { agentReposRoot, statePath } from "../shared/paths.mjs";
import { ensureBareCopy } from "./agentPublish.mjs";
import { createGitRunner } from "./gitExec.mjs";
import { execFileSync } from "node:child_process";

const read = (f) => readFileSync(new URL(f, import.meta.url), "utf8");

test("#112: the box's copies folder is the sandboxed top-level folder, not a sub-folder of the state folder", () => {
  assert.ok(!agentReposRoot().startsWith(statePath() + "/"));
  for (const f of ["./index.mjs", "./shipPush.mjs"]) {
    const src = read(f);
    assert.ok(src.includes("agentReposRoot()"), `${f} takes the copies folder from agentReposRoot()`);
    assert.ok(!/statePath\(\s*["']agent-repos["']/.test(src), `${f} must not put the copies under the state folder`);
  }
});

test("#112 FR-112-1: the copies folder is created owner-only", async () => {
  const root = mkdtempSync(join(tmpdir(), "manta-repos-"));
  try {
    const project = join(root, "project");
    execFileSync("git", ["init", "-q", project]);
    const copiesDir = join(root, ".manta-agent-repos");
    await ensureBareCopy(createGitRunner(), { copiesDir, copy: join(copiesDir, "a.git"), commonDir: join(project, ".git"), remoteUrl: "https://example.com/r.git" });
    assert.equal(statSync(copiesDir).mode & 0o777, 0o700);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
