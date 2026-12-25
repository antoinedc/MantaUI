// What a server of the user's own needs once, after the release is in /opt/manta-releases/current: our users, the state folder and
// the units. Run as root by the install step (not one of `manta-workspace`'s verbs); running it again brings it to this release.
import { chmod, mkdir, readFile, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { join } from "node:path";
import { PATHS, run, writeAtomic } from "./workspace.mjs";

const UNITS = new URL("./units/", import.meta.url);
const FIRST_PORT = 8790;

const free = (port) =>
  new Promise((resolve) => {
    const server = createServer().once("error", () => resolve(false));
    server.listen(port, "127.0.0.1", () => server.close(() => resolve(true)));
  });

async function proxyPort(file) {
  try {
    return JSON.parse(await readFile(file, "utf8")).proxyPort; // kept: running workspaces have it
  } catch (e) {
    if (e.code !== "ENOENT") throw e;
  }
  // below the workspaces' own ports, which start at 8800
  for (let port = FIRST_PORT; port < 8800; port++) if (await free(port)) return port;
  throw new Error("no free local port for the login proxy");
}

export async function install({ paths = PATHS } = {}) {
  if (process.getuid() !== 0) throw new Error("install must run as root");
  for (const [dir, mode] of [["", 0o711], ["homes", 0o711], ["workspaces", 0o700], ["images", 0o700], ["tmp", 0o700]]) {
    await mkdir(join(paths.state, dir), { recursive: true });
    await chmod(join(paths.state, dir), mode);
  }
  const config = join(paths.state, "config.json");
  const port = await proxyPort(config);
  await writeAtomic(config, JSON.stringify({ proxyPort: port })); // a cut must not leave half a file
  if ((await run("getent", ["passwd", "manta-login"], { ok: [0, 2] })).status !== 0) await run("useradd", ["--system", "--user-group", "--no-create-home", "--shell", "/usr/sbin/nologin", "manta-login"]);

  const put = async (name, source) => writeFile(join(paths.units, name), (await readFile(source, "utf8")).replaceAll("@PORT@", String(port)).replaceAll("@RELEASES@", paths.releases), { mode: 0o644 });
  await mkdir(join(paths.units, "manta-ws@.service.d"), { recursive: true });
  // the service of a Freestyle machine, as it is; the walls are added beside it
  await put("manta-ws@.service", new URL("../snapshot/manta-worker.service", import.meta.url));
  await put("manta-ws@.service.d/walls.conf", new URL("walls.conf", UNITS));
  for (const unit of ["manta-ws@.socket", "mantaworkspaces.slice", "manta-login.socket", "manta-login.service", "manta-expire.service", "manta-expire.timer"]) await put(unit, new URL(unit, UNITS));
  await run("systemctl", ["daemon-reload"]);
  await run("systemctl", ["enable", "--quiet", "--now", "manta-login.socket", "manta-expire.timer"]);
  await run("systemctl", ["try-restart", "manta-login.service"]); // a running proxy takes the new release
  return { proxyPort: port };
}

if (process.argv[1] && process.argv[1].endsWith("install.mjs")) {
  install().then(
    (r) => console.log(JSON.stringify({ ok: true, ...r })),
    (e) => {
      console.error(e.message);
      process.exitCode = 1;
    },
  );
}
