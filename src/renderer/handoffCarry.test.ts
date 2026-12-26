// @vitest-environment jsdom
import { beforeEach, describe, expect, it } from "vitest";
import { readPlanSaved, writePlanSaved } from "./chatShared";
import { readSessionAuto, writeSessionAuto } from "./modelPrefs";
import {
  copySessionPrefs,
  reconcileSessionPrefs,
} from "./handoffCarry";
import { installMockApi, type MockApi } from "./testHarness";

describe("prefs copy", () => {
  let api: MockApi;
  beforeEach(() => {
    localStorage.clear();
    ({ api } = installMockApi());
  });

  it("copies Auto and the plan toggle", () => {
    writeSessionAuto("ses_old", true);
    writePlanSaved("ses_old", true);
    copySessionPrefs("ses_old", "ses_new", { kind: "auto" });
    expect(readSessionAuto("ses_new")).toBe(true);
    expect(readPlanSaved("ses_new")).toBe(true);
  });

  it("copies a concrete model choice (with its fast variant) to the box record of the successor", () => {
    copySessionPrefs("ses_old", "ses_new", {
      kind: "model",
      model: { providerID: "anthropic", modelID: "claude-opus", variant: "fast" },
    });
    expect(api.calls.modelPrefsSet).toEqual([
      [{ sessionId: "ses_new", selection: { providerID: "anthropic", modelID: "claude-opus", variant: "fast" } }],
    ]);
    expect(readPlanSaved("ses_new")).toBe(false);
  });

  it("writes nothing for a server-default choice", () => {
    copySessionPrefs("ses_old", "ses_new", { kind: "server-default" });
    expect(api.calls.modelPrefsSet).toBeUndefined();
  });

  it("reconcile copies once, and never over a choice the successor already has", () => {
    writeSessionAuto("ses_old", true);
    reconcileSessionPrefs("ses_old", "ses_new");
    expect(readSessionAuto("ses_new")).toBe(true);

    // the user then turns Auto off on the successor — a second reconcile must not undo it
    writeSessionAuto("ses_new", false);
    reconcileSessionPrefs("ses_old", "ses_new");
    expect(readSessionAuto("ses_new")).toBe(false);

    // a successor that already has its own choice is left alone (and marked done)
    writeSessionAuto("ses_mine", true);
    writePlanSaved("ses_old", true);
    reconcileSessionPrefs("ses_old", "ses_mine");
    expect(readPlanSaved("ses_mine")).toBe(false);
    expect(localStorage.getItem("manta:handoff:prefs-copied:ses_mine")).toBe("1");
  });
});
