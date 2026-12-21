// @vitest-environment jsdom
//

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { act } from "react";
import { installMockApi, mountSessionHeader, resetStore, type Harness } from "./testHarness";
import { useStore } from "./store";
import * as store from "./explorer/explorerStore";

let h: Harness | null = null;
beforeEach(() => {
  localStorage.clear();
  store.resetExplorerStore();
  installMockApi();
  resetStore();
  act(() => {
    useStore.setState({
      projects: [
        {
          tmuxSession: "p",
          defaultCwd: "/home/u/proj",
          attached: false,
          windows: [{ index: 0, name: "w", active: true, paneCurrentPath: "/home/u/proj", opencodeSessionId: "ses_a" }],
        },
      ] as never,
    });
  });
});
afterEach(() => {
  h?.unmount();
  h = null;
});

const labels = () => [...h!.container.querySelectorAll("button")].map((b) => b.getAttribute("aria-label"));

// The header no longer carries an Explorer toggle or an Artifacts toggle: the project's File explorer and Artifacts tabs are
// the way in (⌘E and a path link in the transcript still open the side Explorer).
describe("SessionHeader — no Explorer or Artifacts toggle", () => {
  it("a chat session's header has neither icon, even when a host still hands it the old toggle props", () => {
    h = mountSessionHeader({ sessionId: "ses_a", artifactsOpen: false, onToggleArtifacts: () => {} } as never);
    expect(h.container.querySelector(".manta-explorer-toggle")).toBeNull();
    expect(labels()).not.toContain("Show file explorer");
    expect(labels()).not.toContain("Hide file explorer");
    expect(labels()).not.toContain("Show artifacts");
    expect(labels()).not.toContain("Hide artifacts");
  });

  it("still carries the session menu", () => {
    h = mountSessionHeader({ sessionId: "ses_a" });
    expect(labels()).toContain("Session actions");
  });
});
