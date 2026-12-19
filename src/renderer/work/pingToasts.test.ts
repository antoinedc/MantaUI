// P9 (UI build plan A9.2): which directives are pings, what a toast says and does, when a ping is suppressed by the project on screen, and the store the region draws (at most three, newest first).
import { afterEach, describe, expect, it } from "vitest";
import type { DesktopNotifyPayload } from "../../shared/types";
import { MAX_TOASTS } from "../Toast";
import { PING_TOAST_TTL_MS, announcement, currentPingToasts, dismissPingToast, isPing, pingToastOf, pushPingToast, resetPingToasts, suppressedByProject, type PingToast } from "./pingToasts";

const ping = (over: Partial<DesktopNotifyPayload> = {}): DesktopNotifyPayload => ({ kind: "decision", title: "Envie needs you", body: "Add a Report button or hide them?", sessionId: null, tag: "decision-envie", project: "envie", projectName: "Envie", target: { kind: "decision", key: "question:sq_1" }, ...over });
const toast = (id: string): PingToast => ({ id, kind: "artifact", title: id, body: "", action: "Open", target: null, project: null, ttl: PING_TOAST_TTL_MS });

afterEach(() => resetPingToasts());

describe("what is a ping", () => {
  it("is a decision, an artifact or a failure; the notify tool's directive is not", () => {
    for (const kind of ["decision", "artifact", "failure"]) expect(isPing({ kind })).toBe(true);
    for (const kind of ["notify", "permission", "question", "error", "done"]) expect(isPing({ kind })).toBe(false);
    expect(pingToastOf(ping({ kind: "notify" }))).toBeNull();
  });
});

describe("the toast of a ping", () => {
  it("a decision says Answer and stays until it is closed", () => {
    const t = pingToastOf(ping())!;
    expect(t).toMatchObject({ kind: "decision", title: "Envie needs you", body: "Add a Report button or hide them?", action: "Answer", ttl: null, project: "envie", target: { kind: "decision", key: "question:sq_1" } });
  });

  it("an artifact and a failure say Open and close after 8 seconds", () => {
    const a = pingToastOf(ping({ kind: "artifact", title: "Ready: TestFlight notes", tag: "artifact-r1", target: { kind: "artifact", id: "art_1" } }))!;
    const f = pingToastOf(ping({ kind: "failure", title: "Ronda: a check failed", tag: "failure-j1", target: { kind: "failure", itemId: "itm_1", number: 3, runId: "j1" } }))!;
    expect([a.action, a.ttl, f.action, f.ttl]).toEqual(["Open", 8000, "Open", 8000]);
    expect(PING_TOAST_TTL_MS).toBe(8000);
  });

  it("is told to a screen reader with its words and 'Actions available'", () => {
    expect(announcement(pingToastOf(ping())!)).toBe("Envie needs you. Add a Report button or hide them? Actions available");
  });
});

describe("suppression by the project on screen", () => {
  it("holds only while the window is in front and shows that very project", () => {
    expect(suppressedByProject({ project: "envie" }, "envie", true)).toBe(true);
    expect(suppressedByProject({ project: "envie" }, "envie", false)).toBe(false); // in the background: not looking
    expect(suppressedByProject({ project: "envie" }, "ronda", true)).toBe(false);
    expect(suppressedByProject({ project: "envie" }, null, true)).toBe(false);
    expect(suppressedByProject({ project: null }, "envie", true)).toBe(false); // a decision of no project
    expect(suppressedByProject({}, "envie", true)).toBe(false);
  });
});

describe("the store", () => {
  it("keeps at most three, newest first, dropping the oldest", () => {
    expect(MAX_TOASTS).toBe(3);
    for (const id of ["a", "b", "c", "d"]) pushPingToast(toast(id));
    expect(currentPingToasts().map((t) => t.id)).toEqual(["d", "c", "b"]);
  });

  it("the same ping again replaces its toast instead of stacking", () => {
    pushPingToast(toast("a"));
    pushPingToast(toast("b"));
    pushPingToast({ ...toast("a"), title: "newer" });
    expect(currentPingToasts().map((t) => [t.id, t.title])).toEqual([["a", "newer"], ["b", "b"]]);
  });

  it("dismissing removes one, and an unknown id changes nothing", () => {
    pushPingToast(toast("a"));
    pushPingToast(toast("b"));
    dismissPingToast("zzz");
    dismissPingToast("a");
    expect(currentPingToasts().map((t) => t.id)).toEqual(["b"]);
  });
});
