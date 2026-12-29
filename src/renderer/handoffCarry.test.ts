// @vitest-environment jsdom
import { beforeEach, describe, expect, it } from "vitest";
import { readPlanSaved, writePlanSaved } from "./chatShared";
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


  it("copies the plan toggle", () => {
    writePlanSaved("ses_old", true);
    copySessionPrefs("ses_old", "ses_new", { kind: "server-default" });
    expect(readPlanSaved("ses_new")).toBe(true);
  });

  it("reconcile copies once", () => {
    writePlanSaved("ses_old", true);
    reconcileSessionPrefs("ses_old", "ses_new");
    expect(readPlanSaved("ses_new")).toBe(true);

    // the user then turns plan off on the successor — a second reconcile must not undo it
    writePlanSaved("ses_new", false);
    reconcileSessionPrefs("ses_old", "ses_new");
    expect(readPlanSaved("ses_new")).toBe(false);
    expect(localStorage.getItem("manta:handoff:prefs-copied:ses_new")).toBe("1");
  });
});
