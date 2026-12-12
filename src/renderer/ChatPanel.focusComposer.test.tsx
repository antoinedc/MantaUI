// @vitest-environment jsdom
//
// ⌘T on a workspace with one conversation opens it and asks for the cursor in its message box (live feedback, phase 3). When that conversation is already the
// active panel nothing re-runs the focus-on-activation effect, so the panel listens for the request itself — for its own session only.

import { afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { act } from "react";
import { ChatPanel } from "./ChatPanel";
import { FOCUS_COMPOSER_EVENT } from "./composerFocus";
import { installDialogPolyfill, installMockApi, mount, resetStore, type Harness } from "./testHarness";
import { useStore } from "./store";

describe("ChatPanel — focus the composer on request", () => {
  beforeAll(installDialogPolyfill);
  let h: Harness | null = null;
  beforeEach(() => localStorage.clear());
  afterEach(() => {
    h?.unmount();
    h = null;
    document.body.innerHTML = "";
  });

  const textarea = () => h!.container.querySelector("textarea") as HTMLTextAreaElement;
  const request = async (sessionId: string) => {
    await act(async () => {
      window.dispatchEvent(new CustomEvent(FOCUS_COMPOSER_EVENT, { detail: { sessionId } }));
      await new Promise((r) => setTimeout(r, 50)); // the focus waits one animation frame
    });
  };

  async function open() {
    installMockApi({ opencodeMessages: () => Promise.resolve([]) });
    resetStore({ jobs: {}, jobSkew: {} } as never);
    act(() => {
      useStore.setState({ projects: [{ tmuxSession: "envie", defaultCwd: "/x", attached: false, windows: [{ index: 0, name: "Envie", active: true, paneCurrentPath: "/x", opencodeSessionId: "ses_env" }] }] as never });
    });
    h = mount(<ChatPanel sessionId="ses_env" tmuxSession="envie" windowIndex={0} cwd="/x" isActive projectName="envie" winName="Envie" artifactsOpen={false} onToggleArtifacts={() => {}} />);
    await h.flush();
    await h.flush();
    await h.flush();
    // the user clicked elsewhere in the app
    act(() => (document.activeElement as HTMLElement | null)?.blur());
  }

  it("puts the cursor in this panel's message box when its session is named", async () => {
    await open();
    expect(document.activeElement).not.toBe(textarea());
    await request("ses_env");
    expect(document.activeElement).toBe(textarea());
  });

  it("ignores a request for another conversation", async () => {
    await open();
    await request("ses_other");
    expect(document.activeElement).not.toBe(textarea());
  });
});
