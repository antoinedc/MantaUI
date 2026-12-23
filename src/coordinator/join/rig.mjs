// The join tests' coordinator side: part C's endpoint and store over a rig repository, its tool host in front of a server that answers
// every allowed call, and `forge`, the server's own copy of the repository.
import assert from "node:assert/strict";
import { join } from "node:path";
import { startDaemon } from "../sessions/daemon.fixture.mjs";
import { createRig, git, until } from "../workers/rig.mjs";
import { createToolHost } from "../workers/tools.mjs";

export async function createJoinRig(t) {
  let tools;
  let forge;
  const served = [];
  const rig = await createRig(t, { accept: { min: "0.0.0", max: "99.0.0" }, forward: (c) => tools.callTool(c), fetchForge: async () => ({ repo: forge, branch: "main" }) });
  tools = createToolHost({ store: rig.store, forward: async (c) => (served.push(c), { status: 200, body: { ok: true } }) });
  forge = join(rig.dir, "forge");
  git(rig.dir, "clone", "--quiet", rig.repo, forge);
  const tick = setInterval(() => rig.core.tick(), 1000);
  t.after(() => clearInterval(tick));
  return { rig, forge, served };
}

const ALLOW = [{ action: "*", resource: "*", effect: "allow" }];
export const sid = (job) => `ses_${job.padEnd(26, "0")}`;

/** The machine `w1` of `rig`: a real daemon, once it is linked. */
export async function startWorker(rig, more) {
  rig.core.addWorker({ id: "w1", kind: "local" });
  const daemon = startDaemon({ dir: rig.dir, url: `http://127.0.0.1:${rig.port}`, code: rig.gateway.mintEnrol({ workerId: "w1" }).code, kind: "local", ...more });
  await until(() => rig.core.linkState("w1") === "online", 90000).catch((e) => Promise.reject(new Error(`${e.message}\n${daemon.log.join("")}`)));
  return daemon;
}

/** A task for the machine `w1` of `rig`, whose first message names the model's script. */
export function submitScript(rig, job, { ruleset = ALLOW, limits = {} } = {}) {
  rig.core.submit({
    jobId: job,
    attempt: 1,
    params: {
      kind: "job", convId: `conv-${job}`, projectId: "proj-1", credMode: "local",
      workdir: { source: "bundle", branch: `task/${job}`, baseSha: rig.baseSha, localPath: rig.repo, author: { name: "Owner", email: "owner@example.com" } },
      session: { id: sid(job), agent: "build", model: "anthropic/claude-haiku-4-5", ruleset, title: job, prompt: { messageId: `msg_first_${job}`, text: `SCRIPT[${job}] go` } },
      limits: { ceilingMs: 3600000, stallMs: 900000, ...limits },
    },
  });
  assert.ok(rig.core.offer(`${job}:1`, "w1"), "offered");
}
