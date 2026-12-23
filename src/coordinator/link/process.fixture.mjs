// Test support: the coordinator's real process in a folder of its own, with the plugin of the test that starts it.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startCoordinator } from "./client.mjs";

/** `config(dir)`: what the test adds to the process's config. */
export function coordinatorProcess(t, { plugin, handlers = {}, config = () => ({}) }) {
  const dir = mkdtempSync(join(tmpdir(), "manta-coordinator-"));
  const coordinator = startCoordinator({
    config: { dbPath: join(dir, "c.sqlite"), api: "http://127.0.0.1:9", accept: { min: "1.0.0", max: "1.0.0" }, desired: { build: "1.0.0", sha256: "a".repeat(64), url: "x" }, plugin, ...config(dir) },
    handlers,
    fetchForge: async () => ({}),
    scanner: { snapshot: () => ({}) },
    log: () => {},
  });
  t.after(async () => (await coordinator.close(), rmSync(dir, { recursive: true, force: true })));
  return { dir, coordinator };
}
