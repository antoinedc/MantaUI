// Check D: a real sandbox image, built by the product's own code (images.mjs → freestyle.mjs → provision.sh) on the real account,
// and a machine started from its snapshot. Run on the box, where the key already is; nothing of it goes to a test machine.
//   node d-image.mjs <key file> <freestyle SDK index.js> <scratch dir under the checkout>
// The sample home and every name in it are made up. Everything made on the account is named dev-mantaui-… and deleted at the end.
import { execFileSync } from "node:child_process";
import { copyFileSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { createFreestyleClient } from "../../../../src/coordinator/machines/client.mjs";
import { createFreestyleProvider } from "../../../../src/coordinator/machines/freestyle.mjs";
import { boxCommands, boxRights, createImages } from "../../../../src/coordinator/machines/images.mjs";
import { openState } from "../../../../src/coordinator/machines/state.mjs";

const [keyFile, sdk, scratch] = process.argv.slice(2).map((p) => resolve(p));
const ROOT = resolve(import.meta.dirname, "../../../..");
const home = join(scratch, "home");
const repo = join(home, "projects", "sample");
const sh = (command, args, options) => execFileSync(command, args, { encoding: "utf8", ...options }).trim();
let failed = 0;
const t0 = Date.now();
const say = (...a) => console.log(`[${Math.round((Date.now() - t0) / 1000)}s]`, ...a);
const check = (name, ok, detail = "") => {
  if (!ok) failed++;
  say(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
};

const npmInstall = (spec) => sh("npm", ["install", "-g", "--no-audit", "--no-fund", "--prefix", join(home, ".local"), spec]);
mkdirSync(repo, { recursive: true });
mkdirSync(join(home, ".local", "bin"), { recursive: true });
npmInstall("semver@7.6.3");
copyFileSync("/bin/echo", join(home, ".local", "bin", "myprogram"));
writeFileSync(join(repo, "a.txt"), "PROJECT-FILE\n");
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
const provider = createFreestyleProvider({ client, box: "dev-mantaui-parity", prefix: "dev-mantaui-", imageTtlSeconds: 7200, log: (l, m) => say(l, m) });
const buildImage = provider.buildImage;
const asked = [];
let refuseBuild = false;
provider.buildImage = async (args) => {
  asked.push(args);
  if (refuseBuild) throw new Error("a new image is asked for");
  const id = await buildImage(args);
  made.snapshots.push({ id, slug: args.image });
  say("snapshot made:", args.image);
  return id;
};
const state = openState(join(scratch, "machines.json"));
const images = createImages({
  provider,
  state,
  releaseRoot: () => ROOT,
  settings: () => ({ projects: { sample: { setup: "true" } }, dailyUsd: 20, home }),
  commands: boxCommands(home, () => []),
  // the box's user may use Docker and sudo: stated here, so the check doesn't depend on who runs it
  rights: async () => ({ docker: true, sudo: true }),
});

try {
  say("what boxRights reads for this box's own user:", JSON.stringify(await boxRights()));
  const source = { repoDir: repo, ref: "HEAD" };
  // (a detached HEAD is not the case here: main)
  const image = await images.ensure("sample", source);
  check("an image is built with the setup script", Boolean(image?.id), image?.slug);
  check("its commands were sent", Boolean(asked[0]?.files["commands.sh"]) && asked[0]?.programs.length === 1, `programs ${asked[0]?.programs.map((p) => p.name)}`);
  check("the same commands ask for no new image", (await images.ensure("sample", source)).id === image.id && asked.length === 1);

  const slug = `dev-mantaui-task-${Date.now()}`;
  const vm = await client.createVm({ slug, snapshotId: image.id, ttlSeconds: 3600, autoDeleteSeconds: 0, metadata: { owner: "manta", box: "dev-mantaui-parity", run: "check-d" }, firewall: { rules: [{ action: "allow", source: {}, destination: { public: true } }] } });
  // inside the worker's own service, so its user, groups, PATH and NoNewPrivileges are the ones a task gets
  const inside = [
    "#!/bin/bash",
    "exec >/tmp/check.out 2>&1",
    'echo "user=$(id -un) groups=$(id -nG)"',
    'echo "PATH=$PATH"',
    'echo "== npm"; command -v semver; semver -i minor 1.4.0; echo rc=$?',
    'echo "== program"; command -v myprogram; myprogram PROGRAM-RAN; echo rc=$?',
    'echo "== sudo"; sudo -n id -un; echo rc=$?',
    'echo "== docker"; docker run --rm hello-world 2>&1 | grep -m1 "Hello from Docker"; echo rc=${PIPESTATUS[0]}',
    `echo "== home"; readlink ${home}; cat ${home}/.local/bin/semver >/dev/null; echo rc=$?`,
    `echo "== project"; cat ${repo}/a.txt; echo rc=$?`,
    "echo == end",
    "",
  ].join("\n");
  await client.writeFile(vm.id, "/usr/local/bin/check.sh", Buffer.from(inside));
  await client.exec(vm.id, "chmod 755 /usr/local/bin/check.sh && mkdir -p /etc/systemd/system/manta-worker.service.d && printf '[Service]\\nExecStart=\\nExecStart=/usr/local/bin/check.sh\\nRestart=no\\nPrivateTmp=false\\n' > /etc/systemd/system/manta-worker.service.d/zz-check.conf && systemctl daemon-reload && systemctl start manta-worker");
  const out = await readWhenDone(vm.id);
  console.log(out);
  const part = (name) => new RegExp(`== ${name}\\n([\\s\\S]*?)(?=\\n== |$)`).exec(out)?.[1] ?? "";
  check("the npm command works", /1\.5\.0\nrc=0/.test(part("npm")));
  check("the copied program works", /PROGRAM-RAN\nrc=0/.test(part("program")));
  check("sudo works inside the worker's service", /^root\nrc=0/.test(part("sudo")));
  check("Docker works inside the worker's service", /Hello from Docker!.*\nrc=0/.test(part("docker")));
  check("the box's home path leads to the worker's home", /^\/home\/manta-worker\nrc=0/.test(part("home")));
  check("the box's project path leads to the checkout", /PROJECT-FILE\nrc=0/.test(part("project")));

  refuseBuild = true;
  npmInstall("nanoid@5.0.9");
  const again = await images.ensure("sample", source).then(
    () => "the old image is used",
    (e) => e.message,
  );
  check("a changed list of commands asks for a new image", again === "a new image is asked for" && /nanoid@5\.0\.9/.test(String(asked.at(-1).files["commands.sh"])), `${again}; ${asked.length} builds asked for`);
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

async function readWhenDone(vmId) {
  for (let i = 0; i < 60; i++) {
    await new Promise((r) => setTimeout(r, 5000));
    // (exec throws while the line isn't there yet)
    const out = await client.exec(vmId, "grep -q '^== end' /tmp/check.out && cat /tmp/check.out").catch(() => null);
    if (out) return out;
  }
  return client.exec(vmId, "cat /tmp/check.out; journalctl -u manta-worker -n 30 --no-pager");
}
