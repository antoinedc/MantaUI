// The demo's work-modes reads (UI build plan E3, P0 "Demo data"): every new read has a demo answer, the answers agree with each other (the sidebar's counts are the
// Home cards' and the Ready list's), and the two writes behave like the box's: idempotent, and they publish the hint a screen refetches on.

import { describe, expect, it, vi } from "vitest";
import { explicitMethods } from "./demoApi.js";
import { demoWorkApi } from "./demoWork.js";
import { statusSentence } from "../../shared/workWords.mjs";
import { historyViews } from "../work/taskPanelView.js";

const NEW_READS = ["workCounts", "workHome", "workProject", "workActivity", "workItem", "workRunAgain", "workResume", "workDrop", "workLooked", "needsContext", "artifactsReady", "artifactsAll", "artifactsGet", "artifactsSeen", "artifactsDismiss", "artifactsSharePage", "artifactsFeedbackTarget", "artifactsSendFeedback", "artifactsPageChanges", "artifactsPageChangesWrite", "artifactsPageChangesSent", "artifactsPageChangesChecked", "onPageChanges", "onWorkChanged", "onArtifactsChanged", "onNeedsContext"] as const;

describe("demoWork", () => {
  it("E3 the demo transport answers every new read and hint by name (no Proxy null)", () => {
    for (const name of NEW_READS) expect(typeof (explicitMethods as Record<string, unknown>)[name], name).toBe("function");
    expect(Object.keys(demoWorkApi).sort()).toEqual([...NEW_READS].sort());
  });

  it("the sidebar's counts, the Home cards and the Ready list tell one story", async () => {
    const [counts, home, ready] = await Promise.all([demoWorkApi.workCounts(), demoWorkApi.workHome(), demoWorkApi.artifactsReady()]);
    expect(Object.keys(counts.projects).sort()).toEqual(home.projects.map((p) => p.slug).sort());
    expect(counts.box.ready).toBe(ready.counts.total);
    expect(counts.box.needs).toBe(home.box.needs);
    for (const p of home.projects) {
      expect(counts.projects[p.slug].status).toBe(p.status);
      expect(counts.projects[p.slug].needs).toBe(p.facts.needs);
      expect(counts.projects[p.slug].ready).toBe(p.facts.ready);
    }
    expect(ready.rows.every((r) => r.ready)).toBe(true);
  });

  it("Envie is the mockup's state: two decisions, two ready artifacts, five running, and its status sentence", async () => {
    const home = await demoWorkApi.workHome();
    const envie = home.projects.find((p) => p.slug === "envie")!;
    expect([envie.status, envie.facts.needs, envie.facts.ready, envie.facts.running]).toEqual(["needs-you", 2, 2, 5]);
    expect(statusSentence(envie.facts)).toContain("16 tasks are waiting for the Codex plan");
    const project = await demoWorkApi.workProject({ project: "envie" });
    expect(project.now).toHaveLength(5);
    expect(project.earlier?.counts).toEqual({ shipped: 4, checks: 2, decisions: 2, failed: 1, failedThenPassed: 1 });
    await expect(demoWorkApi.workProject({ project: "nope" })).rejects.toThrow("Project not found");
  });

  it("Show all pages through the activity feed with no row twice", async () => {
    const seen: number[] = [];
    let cursor: string | null = null;
    do {
      const page: Awaited<ReturnType<typeof demoWorkApi.workActivity>> = await demoWorkApi.workActivity({ project: "envie", limit: 3, cursor });
      seen.push(...page.rows.map((r) => r.at));
      cursor = page.nextCursor;
    } while (cursor);
    expect(new Set(seen).size).toBe(seen.length);
    expect(seen.length).toBeGreaterThan(3);
    expect([...seen].sort((a, b) => b - a)).toEqual(seen);
  });

  it("the task panel answers by number, with its history, and refuses an unknown task", async () => {
    const item = await demoWorkApi.workItem({ item: "#212", project: "envie" });
    expect(item.item.number).toBe(212);
    expect(item.header.pill).toBe("running");
    expect(item.header.startedFrom?.messageId).toBeTruthy();
    expect(item.history.length).toBeGreaterThan(0);
    await expect(demoWorkApi.workItem({ item: 999 })).rejects.toThrow("Task not found");
  });

  it("seen and dismiss are idempotent, take the row out of Ready, and publish artifacts.changed for its project", async () => {
    const heard = vi.fn();
    const off = demoWorkApi.onArtifactsChanged(heard);
    const before = (await demoWorkApi.artifactsReady({ project: "ronda" })).rows;
    expect(before.map((r) => r.id)).toContain("art_r1");
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(1_000_000);
    const first = await demoWorkApi.artifactsSeen({ id: "art_r1" });
    vi.setSystemTime(2_000_000); // a later press of the same action: the first time stays
    const again = await demoWorkApi.artifactsSeen({ id: "art_r1" });
    vi.useRealTimers();
    expect(first.row.seenAt).toBeTruthy();
    expect(again.row.seenAt).toBe(first.row.seenAt);
    expect((await demoWorkApi.artifactsReady({ project: "ronda" })).rows.map((r) => r.id)).not.toContain("art_r1");
    expect(heard).toHaveBeenCalledWith({ project: "ronda" });
    const dismissed = await demoWorkApi.artifactsDismiss({ id: "art_a2" });
    expect(dismissed.row.dismissedAt).toBeTruthy();
    expect((await demoWorkApi.artifactsReady()).rows.map((r) => r.id)).not.toContain("art_a2");
    off();
    heard.mockClear();
    await demoWorkApi.artifactsSeen({ id: "art_a1" });
    expect(heard).not.toHaveBeenCalled();
    await expect(demoWorkApi.artifactsSeen({ id: "art_nope" })).rejects.toThrow("Artifact not found");
  });

  it("the global list filters by project and kind, pages by cursor, and counts its chips", async () => {
    const all = await demoWorkApi.artifactsAll({ limit: 100 });
    expect(all.rows).toHaveLength(10);
    expect(all.counts.byProject.envie).toBe(5);
    const files = await demoWorkApi.artifactsAll({ kinds: ["file"] });
    expect(files.rows.every((r) => r.kind === "file")).toBe(true);
    const envieLinks = await demoWorkApi.artifactsAll({ projects: ["envie"], kinds: ["link"] });
    expect(envieLinks.rows.map((r) => r.id).sort()).toEqual(["art_a3", "art_a5"]);
    const first = await demoWorkApi.artifactsAll({ limit: 4 });
    const next = await demoWorkApi.artifactsAll({ limit: 4, before: first.nextCursor });
    expect(first.rows.map((r) => r.id).some((id) => next.rows.some((r) => r.id === id))).toBe(false);
  });

  it("an artifact's context is the engine's block, an expired link says so, and a decision's context has the question's own options", async () => {
    const a1 = await demoWorkApi.artifactsGet({ id: "art_a1" });
    expect(a1.body).toContain("What changed");
    expect(a1.context?.state).toBe("written");
    expect(a1.context?.text).toMatchObject({ what: expect.any(String), whatToDo: expect.any(String) });
    const expired = await demoWorkApi.artifactsGet({ id: "art_a5" });
    expect(expired.availability).toBe("expired");
    expect(expired.context).toMatchObject({ state: "fallback", text: { agentOwn: expect.any(String) } });
    expect((await demoWorkApi.artifactsGet({ id: "art_m3" })).context).toBeNull(); // nothing was raised for it
    const q = await demoWorkApi.needsContext({ key: "q:item:itm_13:1" });
    expect(q.state).toBe("written");
    expect((q.text as { options: Array<{ label: string }> }).options.map((o) => o.label)).toEqual(["Report button now", "Hide them for now"]);
    // a key it has no row for reads as "not written yet", like the box (the panel then shows the agent's own words)
    expect(await demoWorkApi.needsContext({ key: "q:item:nope:1" })).toEqual({ state: "pending", text: null, sources: [], writtenAt: null, stale: false });
  });

  it("a task's history is newest first, like the box's, so only its newest run is the one still going", async () => {
    for (const n of [235, 236]) {
      const { history } = await demoWorkApi.workItem({ item: n });
      const times = history.map((h) => h.at);
      expect(times, `#${n}`).toEqual([...times].sort((a, b) => b - a));
    }
    // #235's first run (the spec) ended: its dot is not the one that breathes
    const item = await demoWorkApi.workItem({ item: 235 });
    const views = historyViews(item, Date.now(), new Map());
    expect(views.map((v) => [v.label, v.logo])).toEqual([["Spec", "ok"], ["Spec", "ok"], ["Build", "run"]]);
  });
});
