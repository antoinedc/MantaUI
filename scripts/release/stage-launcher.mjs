// stage-launcher.mjs — build the per-command launcher (launcher/, Go, static) into <stage>/vendor/opencode/, where
// src/server/secretsMove.mjs installs it from. Linux release tarballs only; needs Go on the pack host.

import { execFile } from "node:child_process";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";

const GOARCH = { x64: "amd64", arm64: "arm64" };

const run = (cmd, args, opts) =>
  new Promise((resolve, reject) => {
    execFile(cmd, args, opts, (err, _out, stderr) => (err ? reject(new Error(`building the launcher failed: ${stderr || err.message}`)) : resolve()));
  });

export async function stageLauncher(stageDir, arch, { sourceDir, exec = run } = {}) {
  const goarch = GOARCH[arch];
  if (!goarch) throw new Error(`no launcher for --arch ${arch}`);
  const dest = join(stageDir, "vendor", "opencode");
  await mkdir(dest, { recursive: true });
  await exec("go", ["build", "-trimpath", "-ldflags=-s -w", "-o", join(dest, "manta-lock"), "."], {
    cwd: sourceDir,
    env: { ...process.env, CGO_ENABLED: "0", GOOS: "linux", GOARCH: goarch },
  });
}
