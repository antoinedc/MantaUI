// Unsigned Linux directory-package smoke, isolated user-data only. Does not
// publish, install on the founder's machine, or connect to a real box.
import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { _electron } from "playwright";
import { extractFile, listPackage } from "@electron/asar";

const root = await mkdtemp(join(tmpdir(), "manta-package-smoke-"));
let application;
try {
  await mkdir(join(root, "config"));
  application = await _electron.launch({ executablePath: resolve("dist/desktop/linux-unpacked/manta-ui"), args: ["--no-sandbox", `--user-data-dir=${join(root, "user-data")}`], env: { ...process.env, HOME: root, XDG_CONFIG_HOME: join(root, "config"), MANTA_STATE_HOME: join(root, "state") } });
  const page = await application.firstWindow();
  const errors = []; page.on("pageerror", (error) => errors.push(error.message));
  await page.waitForFunction(() => document.getElementById("root")?.childElementCount > 0);
  const facts = await application.evaluate(({ app }) => ({ packaged: app.isPackaged, userData: app.getPath("userData") }));
  const asar = resolve("dist/desktop/linux-unpacked/resources/app.asar");
  const preload = extractFile(asar, "out/preload/index.mjs").toString();
  const main = extractFile(asar, "out/main/index.js").toString();
  assert.equal(facts.packaged, true);
  assert(preload.includes("requests:download") && preload.includes("requests:viewer-active"));
  assert(main.includes("requests:download") && main.includes("will-frame-navigate"));
  assert(!listPackage(asar).some((path) => path.includes("/out/request-client")));
  assert(facts.userData.startsWith(root));
  assert.equal(await page.evaluate(() => typeof window.__mantaPreload.downloadRequestFile), "function");
  assert.deepEqual(errors, []);
  await mkdir("out/package", { recursive: true });
  await page.screenshot({ path: "out/package/linux-smoke.png", animations: "disabled" });
  console.log("PASS unsigned Linux directory package: real packaged main/renderer/preload load, request IPC/viewer guard included, test fixture excluded, isolated onboarding renders");
} finally { await application?.close(); await rm(root, { recursive: true, force: true }); }
