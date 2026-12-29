// A real sandbox for the skill checks: an image built by the product's own code (skills.mjs → images.mjs → freestyle.mjs →
// provision.sh) on the real account from the made-up home, a machine started from it, and `whole.sh sandbox` run on that machine.
// From the 2026-12-29-machine-handoff one. Nothing of this box's goes to the machine but the checkout and the made-up home.
//   node sandbox.mjs <key file> <scratch dir>
// Everything made on the account is named dev-mantaui-… and deleted at the end.
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { createFreestyleClient } from "../../../../src/coordinator/machines/client.mjs";
import { createFreestyleProvider } from "../../../../src/coordinator/machines/freestyle.mjs";
import { createImages } from "../../../../src/coordinator/machines/images.mjs";
import { openState } from "../../../../src/coordinator/machines/state.mjs";
import { LISTING, makeHome } from "./makehome.mjs";

const [keyFile, scratch] = process.argv.slice(2).map((p) => resolve(p));
const ROOT = resolve(import.meta.dirname, "../../../..");
// (main has no skills snapshot: the comparison run builds its image without one)
const createSkills = existsSync(join(ROOT, "src/coordinator/workers/skills.mjs")) ? (await import(join(ROOT, "src/coordinator/workers/skills.mjs"))).createSkills : null;
const repo = join(scratch, "projects", "sample");
const home = join(scratch, "home");
const sh = (command, args, options) => execFileSync(command, args, { encoding: "utf8", maxBuffer: 1 << 26, ...options }).trim();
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

const client = createFreestyleClient({ keyFile: () => keyFile });
const made = { vms: [], snapshots: [] };
const createVm = client.createVm;
client.createVm = async (args) => {
  const vm = await createVm({ ...args, metadata: { ...args.metadata, purpose: "dev-build", project: "mantaui" } });
  made.vms.push({ id: vm.id, slug: args.slug });
  say("machine started:", args.slug);
  return vm;
};
// Manta's pause also cuts the machine's open connections: the test's box runs on the same machine, so that part is left out
const exec = client.exec;
client.exec = (id, command, options) => exec(id, command.replace(" && ss -K -tn state established >/dev/null", ""), options);
const provider = createFreestyleProvider({ client, box: "dev-mantaui-skills", prefix: "dev-mantaui-", imageTtlSeconds: 14400, log: (l, m) => say(l, m) });
const buildImage = provider.buildImage;
let builtMs = 0;
provider.buildImage = async (args) => {
  const from = Date.now();
  const id = await buildImage(args);
  builtMs = Date.now() - from;
  made.snapshots.push({ id, slug: args.image });
  say("snapshot made:", args.image, `in ${builtMs} ms`);
  return id;
};

try {
  makeHome(home, join(scratch, "outside"));
  const list = () => sh("bash", ["-c", LISTING, "sh", home]).split("\n").filter((l) => !/mk-keys|mk-token-1\/login\.md/.test(l));
  let skills = null;
  if (createSkills) {
    skills = createSkills({ home, dir: join(scratch, "snapshot"), secretValues: () => [], log: (l, m) => say(l, m) });
    let from = Date.now();
    const snapshot = await skills.current();
    say(`first snapshot of the made-up home: ${Date.now() - from} ms; left out: ${snapshot.left.map((l) => `${l.path} (${l.reason})`).join(", ")}`);
    from = Date.now();
    await skills.current();
    say(`the next one, nothing changed: ${Date.now() - from} ms`);
    const whole = join(scratch, "whole.bundle");
    await skills.bundle(snapshot.commit, null, whole);
    say(`the whole snapshot: ${readFileSync(whole).length} bytes`);
    rmSync(whole);
  }

  const images = createImages({
    provider,
    skills,
    state: openState(join(scratch, "machines.json")),
    releaseRoot: () => ROOT,
    settings: () => ({ projects: { sample: { setup: "true" } }, dailyUsd: 20, home: "/home/maria" }),
    rights: async () => ({ docker: false, sudo: false }),
  });
  const image = await images.ensure("sample", { repoDir: repo, ref: "HEAD" });
  check("an image with the skills is built from this branch", Boolean(image?.id), image?.slug);
  const vm = await client.createVm({ slug: `dev-mantaui-skills-task-${Date.now()}`, snapshotId: image.id, ttlSeconds: 10800, autoDeleteSeconds: 0, metadata: { owner: "manta", box: "dev-mantaui-skills", run: "whole" }, firewall: { rules: [{ action: "allow", source: {}, destination: { public: true } }] } });
  const run = async (command, timeoutMs = 120_000) => {
    try {
      return String(await client.exec(vm.id, command, { timeoutMs }));
    } catch (e) {
      return `(exec failed: ${e.message})`;
    }
  };

  if (skills) {
  // what the product's image holds, before anything else touches the machine
  await client.writeFile(vm.id, "/root/listing.sh", Buffer.from(LISTING));
  const there = (await run("bash /root/listing.sh /home/manta-worker")).split("\n").filter(Boolean);
  const want = list();
  check("1 (the image's own copy): the three folders on the sandbox equal the box's", JSON.stringify(there) === JSON.stringify(want), `box ${want.length}, sandbox ${there.length}; first difference: ${want.find((l) => !there.includes(l)) ?? there.find((l) => !want.includes(l)) ?? "none"}`);
  await client.writeFile(vm.id, "/var/tmp/timing.mjs", readFileSync(join(import.meta.dirname, "timing.mjs")));
  const timed = await run("runuser -u manta-worker -- env HOME=/home/manta-worker /usr/local/bin/node /var/tmp/timing.mjs");
  console.log(timed);
  check("4: at most 1 s on a fresh machine from the image", [...timed.matchAll(/(\d+) ms/g)].length === 2 && [...timed.matchAll(/(\d+) ms/g)].every((m) => Number(m[1]) <= 1000));
  console.log("the skills in the image:", await run("cd /home/manta-worker && du -sk .manta-skills .config/opencode/skills .agents/skills .claude/skills; du -sck .manta-skills .config/opencode/skills .agents/skills .claude/skills | tail -1; df -k --output=used / | tail -1"));
  console.log("row 7, tools on the sandbox:", await run("for c in docker gh rg jq sqlite3 ffmpeg go psql xvfb-run google-chrome; do if command -v $c >/dev/null; then echo \"$c: there\"; else echo \"$c: MISSING\"; fi; done"));
  }

  const tgz = join(scratch, "src.tgz");
  sh("sh", ["-c", `cd "$1" && git ls-files -z --cached --others --exclude-standard | tar --null -T - -czf "$2"`, "sh", ROOT, tgz]);
  const bytes = readFileSync(tgz);
  await run("mkdir -p /work /root/parts");
  for (let i = 0, n = 0; i < bytes.length; i += 16 * 1048576, n++) await client.writeFile(vm.id, `/root/parts/${String(n).padStart(3, "0")}`, bytes.subarray(i, i + 16 * 1048576));
  rmSync(tgz);
  await client.writeFile(vm.id, "/root/job.sh", Buffer.from(`cd /work && . scripts/fs-run-prepare.sh && touch /root/run.sh && TAIL=${process.env.TAIL ?? ""} bash docs/reviews/evidence/2026-12-29-machine-skills/whole.sh sandbox\necho JOB-ENDED\n`));
  console.log(await run("cat /root/parts/* | tar -xzf - -C /work && rm -rf /root/parts && (setsid nohup bash /root/job.sh > /root/job.log 2>&1 < /dev/null &); echo launched"));
  let quiet = 0;
  for (let i = 0; i < 300; i++) {
    const out = await run("grep -q JOB-ENDED /root/job.log && echo ENDED || echo going", 30_000);
    if (/ENDED/.test(out)) break;
    quiet = /exec failed/.test(out) ? quiet + 1 : 0;
    if (quiet >= 10) break;
    await sleep(10_000);
  }
  const log = await run("grep -v '^npm ' /root/job.log | grep -E 'PASS|FAIL|STALL|passed|STOPPED' | tail -c 20000");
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
