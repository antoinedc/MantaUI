// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { act } from "react";
import type { NeedsYou, NeedsYouItemWait } from "../../shared/types";
import { installMockApi, mount, type Harness } from "../testHarness";
import { NeedsSection } from "./NeedsSection";

const accounts = vi.hoisted(() => vi.fn());
vi.mock("../accountsData", async (original) => ({ ...(await original<object>()), openAccountsSettings: accounts }));

const wait = (count: number, options: string[], values: string[], question: string): NeedsYouItemWait => ({
  itemId: null, number: null, project: null, title: question, reason: "failure", text: "", since: 1, waitId: "fq_1", holdSeq: 1, question, options, optionValues: values, recommended: options[0], next: { kind: "apply" },
  failure: { cause: "x", tasks: [{ itemId: null, number: null, title: "A", project: "p" }], taskCount: count, projects: ["p"], effects: options.map(() => "e") },
});
const section = (w: NeedsYouItemWait) => (
  <NeedsSection needs={{ data: { itemWaits: [w], questions: [], changes: [], reviews: [], count: 1 } as NeedsYou, error: null, reload: vi.fn() } as never} projectName={() => null} leadName="Manta" onOpenNeed={() => {}} />
);

describe("the failure question's card", () => {
  let h: Harness | null = null;
  afterEach(() => h?.unmount());
  const radios = () => [...h!.container.querySelectorAll<HTMLInputElement>('input[type="radio"]')];
  const primary = () => h!.container.querySelector<HTMLButtonElement>(".wm-ask-f button")!;

  it("keeps the choice when another task joins", async () => {
    installMockApi({});
    h = mount(section(wait(7, ["One", "Two"], ["a", "b"], "7 tasks?")));
    await act(async () => radios()[1].click());
    await act(async () => h!.rerender(section(wait(8, ["One", "Two"], ["a", "b"], "8 tasks?"))));
    expect(h.container.textContent).toContain("8 tasks?");
    expect(radios()[1].checked).toBe(true);
  });
  it("opens today's sign-in for “Sign in again” and stays", async () => {
    installMockApi({});
    h = mount(section(wait(2, ["Sign in again"], ["sign-in"], "Claude is signed out, so 2 tasks can't run. Sign in again?")));
    await act(async () => primary().click());
    expect(accounts).toHaveBeenCalledWith("claude");
    expect(primary().disabled).toBe(false);
  });
});
