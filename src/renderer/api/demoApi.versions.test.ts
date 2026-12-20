// @vitest-environment jsdom
// The demo's version pair per state. The wire major is 1 (DEFAULT_COMPATIBILITY_MATRIX), so a 0.0.13 pair reads "incompatible" and raises the blocking bar, which hides the update row.
// The three update-row states must show their own row, so they run on an aligned pair.

import { afterEach, describe, expect, it, vi } from "vitest";
import { isCompatible } from "../../shared/compatibility.mjs";
import { chooseUpdateSkewVariant } from "../chatUtils";
import { compareVersions } from "../../shared/versionCompare.mjs";

async function versions(state: string) {
  vi.resetModules();
  window.history.pushState({}, "", `/?demo&desktop&state=${state}`);
  const { demoApi } = await import("./demoApi.js");
  const client = (await demoApi.getClientVersion!()) as { version: string };
  const server = (await demoApi.getServerVersion!()) as { version: string; minClient: string };
  return { client: client.version, server: server.version, minClient: server.minClient };
}

async function updateApi(state: string, extra = "") {
  vi.resetModules();
  window.history.pushState({}, "", `/?demo&desktop&state=${state}${extra}`);
  // wrapped: the demo api is a Proxy that answers every name, `then` included, so an async function can't return it bare
  return { api: (await import("./demoApi.js")).demoApi };
}

afterEach(() => window.history.pushState({}, "", "/"));

describe("demo versions: the update-row states raise no wire-contract bar", () => {
  for (const state of ["update-available", "update-failed", "version-skew"]) {
    it(`${state}: client and box are compatible`, async () => {
      const v = await versions(state);
      expect(isCompatible({ desktopVersion: v.client, boxVersion: v.server })).toBe("match");
    });
  }

  it("version-skew: the client is below the box's minClient (the loud, mandatory row)", async () => {
    const v = await versions("version-skew");
    expect(chooseUpdateSkewVariant(v.client, v.minClient)).toBe("outdated");
  });

  it("update-available and update-failed: no skew", async () => {
    for (const state of ["update-available", "update-failed"]) {
      const v = await versions(state);
      expect(chooseUpdateSkewVariant(v.client, v.minClient)).not.toBe("outdated");
    }
  });

  it("the incompatible state still is (a box on another major)", async () => {
    const v = await versions("incompatible");
    expect(isCompatible({ desktopVersion: v.client, boxVersion: v.server })).toBe("incompatible");
  });

  it("update-available: the box says a release is out as the window opens (the row's trigger), newer than the box", async () => {
    const { api } = await updateApi("update-available");
    const got = await new Promise<{ version: string }>((ok) => api.onServerUpdateAvailable!(ok));
    const v = await versions("update-available");
    expect(compareVersions(got.version, v.server)).toBeGreaterThan(0);
    expect(await api.serverUpdateCheck!()).toMatchObject({ available: true, version: got.version });
  });

  it("&wmtools: over any state, two of the box's tools have an update and the box itself none (\"2 updates available · Claude Code, Codex\"), on an aligned version pair", async () => {
    const { api } = await updateApi("work-chat", "&wmtools");
    const check = (await api.serverUpdateCheck!()) as { available: boolean; targets: { id: string; label: string; available: boolean; manual: boolean }[] };
    expect(check.available).toBe(false);
    expect(check.targets.map((t) => [t.id, t.label, t.available, t.manual])).toEqual([["claude", "Claude Code", true, false], ["codex", "Codex", true, false]]);
    await new Promise<{ version: string }>((ok) => api.onServerUpdateAvailable!(ok));
    const client = ((await api.getClientVersion!()) as { version: string }).version;
    const server = ((await api.getServerVersion!()) as { version: string }).version;
    expect(isCompatible({ desktopVersion: client, boxVersion: server })).toBe("match");
  });

  it("the other states answer no update check (the Proxy's null: couldn't check)", async () => {
    expect(await (await updateApi("full")).api.serverUpdateCheck!()).toBeNull();
  });
});
