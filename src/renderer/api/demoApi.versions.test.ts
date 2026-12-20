// @vitest-environment jsdom
// The demo's version pair per state. The wire major is 1 (DEFAULT_COMPATIBILITY_MATRIX), so a 0.0.13 pair reads "incompatible" and raises the blocking bar, which hides the update row.
// The three update-row states must show their own row, so they run on an aligned pair.

import { afterEach, describe, expect, it, vi } from "vitest";
import { isCompatible } from "../../shared/compatibility.mjs";
import { chooseUpdateSkewVariant } from "../chatUtils";

async function versions(state: string) {
  vi.resetModules();
  window.history.pushState({}, "", `/?demo&desktop&state=${state}`);
  const { demoApi } = await import("./demoApi.js");
  const client = (await demoApi.getClientVersion!()) as { version: string };
  const server = (await demoApi.getServerVersion!()) as { version: string; minClient: string };
  return { client: client.version, server: server.version, minClient: server.minClient };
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
});
