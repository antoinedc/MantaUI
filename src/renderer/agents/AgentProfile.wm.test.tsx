// @vitest-environment jsdom
//
// The new shell's agent page (UI build plan row 20, A7.1, A7.2, mockup `#agent`): today's tabs, with Conversations called Past conversations (read-only: nothing starts or continues one), no "Chat", and
// **Update <name>…**, which types "Update <slug> to " into Manta's conversation. Off (no `wm`), the page is today's, and the existing AgentProfile tests say so.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act } from "react";
import type { AgentInfo, AgentProfile as Profile } from "../../shared/types";
import { resetPackageAgentsForTest } from "../packageAgents";
import { useStore } from "../store";
import { installMockApi, mount, resetStore, type Harness, type MockApi } from "../testHarness";
import { AgentProfile } from "./AgentProfile";
import { profileTabs } from "./agentsView";
import { buttonIn, clickEl } from "./agentsTestFixtures";

const typeIn = vi.hoisted(() => vi.fn<(lead: string, text: string) => Promise<void>>());
vi.mock("../work/updateAgent", async (importOriginal) => ({ ...(await importOriginal<typeof import("../work/updateAgent")>()), openMantaWith: typeIn }));

const NOW = 1_800_000_000_000;
const DAY = 86_400_000;

const info = (over: Partial<AgentInfo> = {}): AgentInfo => ({ slug: "dev", name: "Dev", description: "Writes and fixes code in the current project.", isolation: "worktree", model: null, color: "#2f6bd8", builtIn: true, role: "specialist", useWhen: "Code is the work", notFor: "Copy", notice: null, ...over });
const profile = (over: Partial<Profile> = {}): Profile => ({ info: info(), seats: [], lastChangedAt: NOW, builtBy: "architect", refresh: { enabled: false, routineId: null, day: 12 }, instructions: "You are Dev.", research: [], ...over }) as Profile;

const CONV = { id: "ses_1", slug: "dev", title: "#202 merge round", createdAt: 1, updatedAt: NOW - DAY, parts: 1, earlierIds: [], projects: [] };

describe("AgentProfile in the new shell", () => {
  let h: Harness | null = null;
  let api: MockApi;
  const onBack = vi.fn();

  beforeEach(() => {
    resetStore({ jobs: {}, drafts: [], projects: [], activeProjectName: null });
    resetPackageAgentsForTest();
    onBack.mockClear();
    typeIn.mockReset().mockResolvedValue(undefined);
  });
  afterEach(() => {
    h?.unmount();
    h = null;
  });

  async function open(overrides: Record<string, unknown> = {}, { slug = "dev", absent = [] as string[], wm = true } = {}) {
    ({ api } = installMockApi(
      {
        agentsProfile: () => Promise.resolve(profile()),
        agentsHistory: () => Promise.resolve([]),
        agentsFleet: () => Promise.resolve({ asOf: NOW, projects: [], rows: [], week: { tasks: 0 }, recap: { since: null, lines: [] } }),
        agentsProjects: () => Promise.resolve([]),
        agentsList: () => Promise.resolve([info()]),
        agentsApprovedModels: () => Promise.resolve([]),
        agentsAutonomyGet: () => Promise.resolve({ mode: "balanced", overrides: {}, effective: { learn_preference: "tell" } }),
        agentsConversations: () => Promise.resolve({ conversations: [CONV] }),
        ...overrides,
      },
      { absent },
    ));
    h = mount(<AgentProfile slug={slug} wm={wm} onBack={onBack} />);
    await h.flush();
    await h.flush();
  }
  const q = (sel: string) => h!.container.querySelector<HTMLElement>(sel);
  const qa = (sel: string) => [...h!.container.querySelectorAll<HTMLElement>(sel)];
  const btn = (text: string) => buttonIn(h!.container, text);
  const click = (el: Element | null | undefined) => clickEl(h!, el);
  const tab = (name: string) => qa('[role="tab"]').find((t) => (t.textContent ?? "").startsWith(name))!;

  it("the top bar says Team / Dev, and Team goes back to the Team page", async () => {
    await open();
    expect(q('[data-testid="agents-crumbs"]')!.textContent).toBe("Team/Dev");
    await click(btn("Team"));
    expect(onBack).toHaveBeenCalledTimes(1);
  });

  it("keeps today's tabs, with Conversations called Past conversations", async () => {
    await open();
    expect(qa('[role="tab"]').map((t) => t.textContent)).toEqual(["Overview", "Past conversations 1", "Skills", "Seats 0", "History", "Research", "Settings"]);
    expect(profileTabs({ info: { role: "specialist" } }, { wm: false }).map((t) => t.label)).toContain("Conversations"); // today's page keeps its name
  });

  it("has no Chat button and no New conversation, whether or not the agent has a conversation", async () => {
    await open();
    expect(btn("Chat")).toBeUndefined();
    expect(h!.container.textContent).not.toMatch(/Chat with|New conversation/);
    h!.unmount();
    await open({ agentsConversations: () => Promise.resolve({ conversations: [] }) });
    expect(btn("Chat")).toBeUndefined();
  });

  describe("A7.1 Update <name>…", () => {
    it("types 'Update dev to ' into Manta's conversation and does nothing else", async () => {
      await open();
      await click(btn("Update Dev…"));
      expect(typeIn).toHaveBeenCalledTimes(1);
      expect(typeIn).toHaveBeenCalledWith("manta", "Update dev to ");
      expect(Object.keys(api.calls).filter((k) => /send|clearchat|openchat/i.test(k))).toEqual([]);
    });

    it("says why on the page when Manta's conversation can't be opened", async () => {
      typeIn.mockRejectedValue(new Error("opencode is not running"));
      await open();
      await click(btn("Update Dev…"));
      expect(q('[data-testid="profile-action-error"]')!.textContent).toBe("Couldn’t open Manta: opencode is not running.");
      expect(q('[data-testid="profile-action-error"]')!.getAttribute("role")).toBe("alert");
    });

    it("the Architect has it too; Manta (the lead) does not, you are already talking to it", async () => {
      await open({ agentsProfile: () => Promise.resolve(profile({ info: info({ slug: "architect", name: "Architect", role: "architect" }) })) }, { slug: "architect" });
      await click(btn("Update Architect…"));
      expect(typeIn).toHaveBeenCalledWith("manta", "Update architect to ");
      h!.unmount();
      await open({ agentsProfile: () => Promise.resolve(profile({ info: info({ slug: "manta", name: "Manta", role: "lead", isolation: "none" }) })) }, { slug: "manta" });
      expect(btn("Update")).toBeUndefined();
    });

    it("E1: with no way to open Manta's conversation there is no Update button", async () => {
      await open({}, { absent: ["agentsOpenChat"] });
      expect(btn("Update")).toBeUndefined();
    });
  });

  describe("A7.2 Past conversations are read-only", () => {
    it("lists them with no way to open, continue or start one", async () => {
      await open({ agentsOpenChat: () => Promise.resolve({ tmuxSession: "manta-agents", windowIndex: 3 }), agentsClearChat: () => Promise.resolve({ sessionId: "s", windowIndex: 1 }) });
      await click(tab("Past conversations"));
      const row = q('[data-testid="conversation-row"]')!;
      expect(row.textContent).toContain("#202 merge round");
      expect(row.querySelector("button")).toBeNull(); // the title is not a button
      const tabPanel = q('[data-testid="agent-conversations-tab"]')!;
      expect(tabPanel.querySelectorAll("button")).toHaveLength(0);
      await click(row);
      await click(row.querySelector("td"));
      expect(api.calls.agentsOpenChat ?? []).toEqual([]);
      expect(api.calls.agentsClearChat ?? []).toEqual([]);
      expect(useStore.getState().drafts).toHaveLength(0);
    });
  });

  it("without `wm` the page is today's: Chat, New conversation for Manta, and 'Conversations'", async () => {
    await open({}, { wm: false });
    expect(btn("Chat")).toBeTruthy();
    expect(tab("Conversations")).toBeTruthy();
    expect(btn("Update")).toBeUndefined();
    await act(async () => {});
  });
});
