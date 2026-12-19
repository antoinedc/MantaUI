// @vitest-environment jsdom
//
// A6.2: `#n` in Manta's replies is a button to the task panel only when `n` is a task of this project; the box says so (`work:item` with the project), the renderer never guesses. Through a real
// <Transcript> with the switch on, so the context, the markdown pass and the anchor all run. Expected: the plan's A6.2 and the task panel's contract (`openWorkItem`, taskPanelStore.ts).

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act } from "react";
import { Transcript } from "../Transcript";
import { mount, resetStore, type Harness } from "../testHarness";
import { resetGroupExpansion } from "../toolGroupExpansion";
import { asst, text, user } from "./stepsFixtures";
import { clearSwitch, installWithSwitch, openAsProject, projectApi, resetTranscriptMotion, transcriptProps } from "./conversationTestSupport";
import { resetTaskRefsForTest } from "./chatRefs";
import { closeWorkItem, useWorkItemRef } from "./taskPanelStore";

const ITEM = (n: number) => ({ item: { id: `itm_${n}`, number: n, title: `Task ${n}`, state: "open", priority: "normal" }, header: { pill: "next" }, history: [], artifacts: [], runs: [] });
/** The box: #210 and #211 are tasks of the project; any other number is "not found" there. */
const workItem = vi.fn(async (input: { item: number; project?: string }) => {
  if ([210, 211].includes(input.item) && input.project === "envie") return ITEM(input.item);
  throw new Error("Task not found");
});

let h: Harness | null = null;
let shown: ReturnType<typeof useWorkItemRef> = null;
function Watch() {
  shown = useWorkItemRef();
  return null;
}
beforeEach(() => {
  resetStore();
  resetGroupExpansion();
  resetTranscriptMotion();
  resetTaskRefsForTest();
  workItem.mockClear();
  closeWorkItem();
});
afterEach(() => {
  h?.unmount();
  h = null;
  clearSwitch();
});

const reply = (body: string) => [user("u1", "what happened?"), asst("a1", [text("a1", body)])];
const refs = () => [...h!.container.querySelectorAll<HTMLButtonElement>("button.wm-ref")];
const settle = async () => {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
  await h!.flush();
};

describe("A6.2 #n in a reply", () => {
  it("is a button only for a number that is a task of this project, and the others stay the text they were", async () => {
    await installWithSwitch(true, { ...projectApi("envie"), workItem });
    await openAsProject("envie");
    h = mount(
      <>
        <Watch />
        <Transcript {...transcriptProps(reply("Shipped #210, and #999 is something else. Also #211."))} />
      </>,
    );
    await settle();
    expect(refs().map((b) => b.textContent)).toEqual(["#210", "#211"]);
    expect(h.text()).toContain("#999"); // still there, as text
    expect(workItem).toHaveBeenCalledWith({ item: 999, project: "envie" }); // the box was asked, with the project

    // pressing it opens the task panel on that task (P2's `openWorkItem`)
    act(() => refs()[0].click());
    expect(shown).toMatchObject({ item: 210, number: 210, project: "envie" });
  });

  it("leaves a number in code, and one with no digits after it, alone", async () => {
    await installWithSwitch(true, { ...projectApi("envie"), workItem });
    await openAsProject("envie");
    h = mount(<Transcript {...transcriptProps(reply("Run `git show #210` then see C# and a#210 and &#210; ok."))} />);
    await settle();
    expect(refs()).toHaveLength(0);
    expect(workItem).not.toHaveBeenCalled();
  });

  it("leaves a number after “PR” or “issue” as text (a forge's numbers, not tasks), and still links the others", async () => {
    await installWithSwitch(true, { ...projectApi("envie"), workItem });
    await openAsProject("envie");
    h = mount(<Transcript {...transcriptProps(reply("See PR #210, issue #211, pull request #210 and PRs #211. Task #210 is the real one."))} />);
    await settle();
    expect(refs().map((b) => b.textContent)).toEqual(["#210"]); // only the last
    expect(h.text()).toContain("See PR #210, issue #211, pull request #210 and PRs #211. Task #210");
  });

  it("makes no link, and asks the box nothing, in a conversation that is not a project's", async () => {
    await installWithSwitch(true, { ...projectApi("envie"), workItem });
    await openAsProject("envie", "someone-else"); // the project's own conversation is another session
    h = mount(<Transcript {...transcriptProps(reply("Shipped #210."))} />);
    await settle();
    expect(refs()).toHaveLength(0);
    expect(h.text()).toContain("Shipped #210.");
    expect(workItem).not.toHaveBeenCalled();
  });

  it("is plain text with the switch off, whatever the box would say", async () => {
    await installWithSwitch(false, { ...projectApi("envie"), workItem });
    await openAsProject("envie");
    h = mount(<Transcript {...transcriptProps(reply("Shipped #210."))} />);
    await settle();
    expect(refs()).toHaveLength(0);
    expect(workItem).not.toHaveBeenCalled();
  });

  it("stays text, and says why in the console, when the read itself fails", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    await installWithSwitch(true, { ...projectApi("envie"), workItem: () => Promise.reject(new Error("box unreachable")) });
    await openAsProject("envie");
    h = mount(<Transcript {...transcriptProps(reply("Shipped #210."))} />);
    await settle();
    expect(refs()).toHaveLength(0);
    expect(h.text()).toContain("Shipped #210.");
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("#210"));
    warn.mockRestore();
  });

  it("a number that was no task becomes a link when the box says this project's work changed", async () => {
    let known = false;
    const hints: Array<(p: { projects: string[]; version: number }) => void> = [];
    await installWithSwitch(true, {
      ...projectApi("envie"),
      workItem: async (input: { item: number }) => {
        if (input.item === 300 && known) return ITEM(300);
        throw new Error("Task not found");
      },
      onWorkChanged: (cb: (p: { projects: string[]; version: number }) => void) => {
        hints.push(cb);
        return () => {};
      },
    });
    await openAsProject("envie");
    h = mount(<Transcript {...transcriptProps(reply("I filed #300."))} />);
    await settle();
    expect(refs()).toHaveLength(0);
    known = true; // the box files it
    act(() => hints.forEach((cb) => cb({ projects: ["envie"], version: 2 })));
    await settle();
    expect(refs().map((b) => b.textContent)).toEqual(["#300"]);
  });
});
