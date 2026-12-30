// A follow-up in the folder a fetch took the files from is never given them to apply, also when the fetch could not account for
// everything the task left: the folder is as new as the save, or newer.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { KNOWS } from "../../shared/workerProtocol/knows.mjs";
import { createGit } from "../../worker/git.mjs";
import { createBox, LOGIN, until } from "./rig.mjs";

const run = (dir, ...args) => execFileSync("git", ["-C", dir, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
const record = (box) => Object.values(JSON.parse(readFileSync(join(box.dir, "machines.json"), "utf8")).machines)[0];
const paused = (box) => until(() => box.vms()[0]?.state === "paused" && record(box).state === "paused" && !record(box).fetching);

test("the task's branch is gone, the files are saved all the same: a follow-up in that folder keeps its later edit", { timeout: 90_000 }, async (t) => {
  const box = await createBox(t);
  box.knows = [...KNOWS];
  await box.ready();
  await box.submit();
  box.finishGit = { uncommitted: { count: 1, paths: ["left.bin"] } };
  await (await box.worker()).end("j1", 1);
  await until(() => box.results.length === 1);
  await paused(box);
  await until(() => box.sql("select count(*) as n from result where delivered = 0")[0].n === 0);
  box.finishGit = null;

  // the machine's disk: another branch at the task's base, the task's own branch deleted, a file in no commit
  const folder = join(box.dir, "sandbox", box.vms()[0].id);
  mkdirSync(join(box.dir, "sandbox"), { recursive: true });
  execFileSync("git", ["clone", "-q", box.repo, folder]);
  run(folder, "checkout", "-q", "-b", "other", box.baseSha);
  writeFileSync(join(folder, "left.bin"), "saved");

  await box.sweep();
  await until(() => box.machineLog().some((l) => l.op === "fetch"));
  await until(() => !record(box).fetching);
  await paused(box);
  const sha = run(box.repo, "for-each-ref", "--format=%(objectname)", "refs/manta/kept/j1");
  assert.equal(execFileSync("git", ["-C", box.repo, "show", `${sha}:left.bin`], { encoding: "utf8" }), "saved");
  assert.ok(record(box).keep && record(box).deleteAt - Date.now() > 6 * 86_400_000, "the machine keeps its 7 days");

  const params = box.params("j1", 2);
  params.workdir.kept = { sha, head: box.baseSha }; // as the server offers it
  assert.equal((await box.link.submit({ jobId: "j1", attempt: 2, params, login: LOGIN })).ok, true);
  const worker = await box.worker();
  const given = () => [...worker.tasks.values()].find((a) => a.attempt === 2 && a.params);
  await until(given);

  writeFileSync(join(folder, "left.bin"), "later");
  run(folder, "fetch", "-q", box.repo, "refs/manta/kept/j1"); // what the worker's download of the save would bring
  const git = createGit({ repo: folder, api: async () => assert.fail("nothing is fetched"), tmp: join(box.dir, "tmp") });
  const out = await git.checkout({ jobId: "j1", attempt: 2, workdir: given().params.workdir });
  assert.equal(readFileSync(join(folder, "left.bin"), "utf8"), "later");
  assert.equal(out.restored, undefined);
});
