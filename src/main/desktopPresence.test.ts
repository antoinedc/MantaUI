import { describe, expect, it, vi } from "vitest";

// desktopPresence.ts imports `electron` at module scope; only the pure body
// builder is exercised here.
vi.mock("electron", () => ({ powerMonitor: { on: vi.fn(), getSystemIdleTime: () => 0 } }));

import { buildPresenceBody, cleanProject } from "./desktopPresence";

describe("buildPresenceBody", () => {
  it("includes the timezone when known", () => {
    expect(buildPresenceBody({ idleSeconds: 12, lockedSeconds: null, timeZone: "Europe/Paris" })).toEqual({
      idleSeconds: 12,
      lockedSeconds: null,
      timeZone: "Europe/Paris",
    });
  });

  it("omits the timezone when empty, null or undefined", () => {
    for (const timeZone of ["", null, undefined]) {
      const body = buildPresenceBody({ idleSeconds: 1, lockedSeconds: 30, timeZone });
      expect(body).toEqual({ idleSeconds: 1, lockedSeconds: 30 });
      expect("timeZone" in body).toBe(false);
    }
  });
});

describe("buildPresenceBody: the project on screen (work modes S3/P9)", () => {
  it("carries the project when one is on screen", () => {
    expect(buildPresenceBody({ idleSeconds: 3, lockedSeconds: null, project: "envie" })).toEqual({ idleSeconds: 3, lockedSeconds: null, project: "envie" });
  });

  it("leaves it out when there is none, or when it isn't a slug", () => {
    for (const project of [null, undefined, "", "Envie", "../x", "a b"]) {
      const body = buildPresenceBody({ idleSeconds: 3, lockedSeconds: null, project });
      expect("project" in body).toBe(false);
    }
  });

  it("cleanProject accepts a registry slug and nothing else", () => {
    expect(cleanProject("envie-2")).toBe("envie-2");
    expect(cleanProject(7)).toBeNull();
    expect(cleanProject(null)).toBeNull();
  });
});
