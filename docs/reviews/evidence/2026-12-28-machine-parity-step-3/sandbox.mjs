// A real sandbox for step 3: an image built by the product's own code (images.mjs → freestyle.mjs → provision.sh) on the real
// account, a machine started from it, and `whole.sh sandbox` run on that machine, whose own service is then the worker. Run on
// the box, as step 2's d-image.mjs; nothing of the box's goes to the machine but this checkout.
//   node sandbox.mjs <key file> <freestyle SDK index.js> <scratch dir>
// The box home the image is built for is made up (/home/nina). Everything made on the account is named dev-mantaui-… and deleted
// at the end.
import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { createFreestyleClient } from "../../../../src/coordinator/machines/client.mjs";
import { createFreestyleProvider } from "../../../../src/coordinator/machines/freestyle.mjs";
import { createImages } from "../../../../src/coordinator/machines/images.mjs";
import { openState } from "../../../../src/coordinator/machines/state.mjs";

const [keyFile, sdk, scratch] = process.argv.slice(2).map((p) => resolve(p));
const ROOT = resolve(import.meta.dirname, "../../../..");
const repo = join(scratch, "projects", "sample");
const sh = (command, args, options) => execFileSync(command, args, { encoding: "utf8", ...options }).trim();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let failed = 0;
const t0 = Date.now();
const say = (...a) => console.log(`[${Math.round((Date.now() - t0) / 1000)}s]`, ...a);
const check = (name, ok, detail = "") => {
  if (!ok) failed++;
  say(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
};

mkdirSync(repo, { recursive: true });
writeFileSync(join(repo, "a.txt"), "a\n");
for (const args of [["init", "-q", "-b", "main"], ["add", "a.txt"], ["-c", "user.name=Sample", "-c", "user.email=sample@example.com", "commit", "-qm", "first"]]) sh("git", ["-C", repo, ...args]);

const client = createFreestyleClient({ keyFile: () => keyFile, load: () => import(sdk) });
const made = { vms: [], snapshots: [] };
const createVm = client.createVm;
client.createVm = async (args) => {
  const vm = await createVm({ ...args, metadata: { ...args.metadata, purpose: "dev-build", project: "mantaui" } });
  made.vms.push({ id: vm.id, slug: args.slug });
  say("machine started:", args.slug);
  return vm;
};
// Manta's pause also cuts the machine's open connections (`ss -K`). The test's box runs on the same machine, so its own links
// would be cut with them: that part is left out.
const exec = client.exec;
client.exec = (id, command, options) => exec(id, command.replace(" && ss -K -tn state established >/dev/null", ""), options);
const provider = createFreestyleProvider({ client, box: "dev-mantaui-secrets", prefix: "dev-mantaui-", imageTtlSeconds: 14400, log: (l, m) => say(l, m) });
const buildImage = provider.buildImage;
provider.buildImage = async (args) => {
  const id = await buildImage(args);
  made.snapshots.push({ id, slug: args.image });
  say("snapshot made:", args.image);
  return id;
};
const images = createImages({
  provider,
  state: openState(join(scratch, "machines.json")),
  releaseRoot: () => ROOT,
  settings: () => ({ projects: { sample: { setup: "true" } }, dailyUsd: 20, home: "/home/nina" }),
  commands: () => ({ npm: [], programs: [], notSent: [] }),
  rights: async () => ({ docker: false, sudo: false }),
});

try {
  const image = await images.ensure("sample", { repoDir: repo, ref: "HEAD" });
  check("an image is built from this branch", Boolean(image?.id), image?.slug);
  const vm = await client.createVm({ slug: `dev-mantaui-task-${Date.now()}`, snapshotId: image.id, ttlSeconds: 10800, autoDeleteSeconds: 0, metadata: { owner: "manta", box: "dev-mantaui-secrets", run: "secrets" }, firewall: { rules: [{ action: "allow", source: {}, destination: { public: true } }] } });
  const run = async (command, timeoutMs = 120_000) => {
    try {
      return String(await client.exec(vm.id, command, { timeoutMs }));
    } catch (e) {
      return `(exec failed: ${e.message})`;
    }
  };

  // a, b: first, the service as the image installed it, started as a task's enrolment starts it
  const first = await run("systemctl start manta-worker; sleep 5; echo active=$(systemctl is-active manta-worker) restarts=$(systemctl show -p NRestarts --value manta-worker); pid=$(systemctl show -p MainPID --value manta-worker); echo fs=$(nsenter -t $pid -m findmnt -no FSTYPE /home/manta-worker/.manta-secrets); echo folder=$(stat -c '%U %a' /run/manta-secrets-manta-worker); echo boxhome=$(readlink /home/nina); journalctl -u manta-worker -n 5 --no-pager");
  console.log(first);
  check("a: the worker service starts on a sandbox from the image", /active=active restarts=0/.test(first));
  check("b: its secrets folder is in memory, the worker's alone", /fs=tmpfs/.test(first) && /folder=manta-worker 700/.test(first));
  await run("systemctl stop manta-worker; rm -rf /home/manta-worker/.manta-worker");

  // the harness, on the machine
  const tgz = join(scratch, "src.tgz");
  sh("sh", ["-c", `cd "$1" && git ls-files -z --cached --others --exclude-standard | tar --null -T - -czf "$2"`, "sh", ROOT, tgz]);
  const bytes = readFileSync(tgz);
  await run("mkdir -p /work /root/parts");
  for (let i = 0, n = 0; i < bytes.length; i += 16 * 1048576, n++) await client.writeFile(vm.id, `/root/parts/${String(n).padStart(3, "0")}`, bytes.subarray(i, i + 16 * 1048576));
  rmSync(tgz);
  await client.writeFile(vm.id, "/root/job.sh", Buffer.from("cd /work && . scripts/fs-run-prepare.sh && touch /root/run.sh && bash docs/reviews/evidence/2026-12-28-machine-parity-step-3/whole.sh sandbox\necho JOB-ENDED\n"));
  console.log(await run("cat /root/parts/* | tar -xzf - -C /work && rm -rf /root/parts && (setsid nohup bash /root/job.sh > /root/job.log 2>&1 < /dev/null &); echo launched"));

  const waitFor = async (test, seconds) => {
    for (let i = 0; i < seconds / 10; i++) {
      const out = await run(`if ${test}; then echo YES; elif grep -q JOB-ENDED /root/job.log; then echo ENDED; fi`);
      if (/YES/.test(out)) return true;
      if (/ENDED/.test(out)) return false;
      await sleep(10_000);
    }
    return false;
  };
  const files = "find /run/manta-secrets-manta-worker -type f | wc -l";
  /** Manta's own pause (the product's `rest`), then the machine started again. What starts the worker is the next wake. */
  const pause = async (n) => {
    say(`files before pause ${n}:`, await run(files));
    await provider.rest(vm.id, { forMs: 3600_000, ageMs: Date.now() - t0, expiring: () => {}, unsure: (e) => say("unsure:", e.message) });
    say("machine:", (await client.getVm(vm.id))?.state);
    await sleep(20_000);
    await client.startVm(vm.id);
    // (what the running engine sees of the folder while the worker is stopped: `held`)
    const after = await run(`sleep 3; echo active=$(systemctl is-active manta-worker); echo files=$(${files}); echo held=$(for p in $(pgrep -u manta-worker); do nsenter -t $p -m find /home/manta-worker/.manta-secrets -type f 2>/dev/null; done | sort -u | wc -l)`);
    check(`f: after Manta's pause ${n} no secret file is on the machine`, /files=0\b/.test(after) && /held=0\b/.test(after), after.replace(/\n/g, " "));
    await run(`touch /root/resumed-${n}`);
  };
  for (const n of [1, 2]) {
    if (!(await waitFor(`test -f /root/pause-${n}`, 1500))) break;
    await pause(n);
  }
  await waitFor("grep -q JOB-ENDED /root/job.log", 900);
  const log = await run("grep -v '^npm ' /root/job.log | tail -c 60000");
  console.log("---- on the machine\n" + log);
  check("the scenario on the machine passed", /all passed/.test(log));
} catch (e) {
  failed++;
  console.log("STOPPED", e?.stack ?? e);
} finally {
  for (const vm of made.vms) await client.deleteVm(vm.id).then(() => say("machine deleted:", vm.slug), (e) => say("machine already gone or not deleted:", vm.slug, e.message));
  for (const s of made.snapshots) await client.deleteSnapshot(s.id).then(() => say("snapshot deleted:", s.slug), (e) => say("snapshot NOT deleted:", s.slug, e.message));
  rmSync(scratch, { recursive: true, force: true });
  say(failed ? `${failed} FAILED` : "all passed");
  process.exit(failed ? 1 : 0);
}
