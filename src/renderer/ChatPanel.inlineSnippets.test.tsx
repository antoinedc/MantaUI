// @vitest-environment jsdom
//
// Inline HTML snippets in the real <ChatPanel> after a RELOAD (HTML artifacts step 2): the transcript is read again, no live `widget` event is heard, and the box's `view.widgets` is all there is. A snippet's message
// is usually tool-only (the `widget_show` call) and followed by a separate text reply; it must still be drawn, and each snippet of a message must be drawn even when one of them also has a live entry.

import { afterEach, describe, expect, it } from "vitest";
import { act } from "react";
import { ChatPanel } from "./ChatPanel";
import { useStore } from "./store";
import { installMockApi, mount, resetStore, type Harness } from "./testHarness";
import type { OpencodeMessage, WidgetViewEntry } from "../shared/types";

const PROPS = { sessionId: "ses_test", tmuxSession: "proj", windowIndex: 1, cwd: "/home/dev/projects/x", isActive: true };
const wid = (c: string) => c.repeat(64);
const W = (c: string, title: string): WidgetViewEntry => ({ id: wid(c), url: `https://box.example/widgets/${wid(c)}`, title, width: 520, height: 240, aspectRatio: null });
const showCall = (id: string, mid: string, c: string, title: string) => ({
  type: "tool", id, messageID: mid, tool: "widget_show", callID: `call_${id}`, view: { runId: "run_1" },
  state: { status: "completed", input: { html: "<html></html>", title }, output: `Widget registered at https://box.example/widgets/${wid(c)}.`, time: { start: 1, end: 2 } },
});
const user = { info: { id: "u1", sessionID: "ses_test", role: "user", time: { created: 1 } }, parts: [{ type: "text", id: "pu1", messageID: "u1", text: "show me the numbers" }] };
// an earlier tool-only step of the same turn: the snippet's message is a second tool-only step, which the transcript absorbs into the run (it draws no tool row of its own)
const earlier = {
  info: { id: "a0", sessionID: "ses_test", role: "assistant", time: { created: 1.5, completed: 1.9 } },
  parts: [{ type: "tool", id: "p0", messageID: "a0", tool: "read", callID: "call_p0", view: { runId: "run_1" }, state: { status: "completed", input: { filePath: "/x/a.md" }, output: "ok", time: { start: 1, end: 2 } } }],
} as unknown as OpencodeMessage;
// the tool-only assistant message that made two snippets, then the assistant's separate text reply (opencode writes one message per step)
const toolOnly = (widgets: WidgetViewEntry[]) =>
  ({
    info: { id: "a1", sessionID: "ses_test", role: "assistant", time: { created: 2, completed: 3 } },
    parts: [showCall("p1", "a1", "a", "Invoices per week"), showCall("p2", "a1", "b", "Weekly numbers")],
    view: { widgets },
  }) as unknown as OpencodeMessage;
const reply = {
  info: { id: "a2", sessionID: "ses_test", role: "assistant", time: { created: 4, completed: 5 } },
  parts: [{ type: "text", id: "pa2", messageID: "a2", text: "Invoices are up 46 %." }],
} as unknown as OpencodeMessage;

describe("ChatPanel — inline snippets after a reload", () => {
  let h: Harness | null = null;
  afterEach(() => {
    h?.unmount();
    h = null;
  });
  const open = async (messages: OpencodeMessage[]) => {
    installMockApi({ opencodeMessages: () => Promise.resolve(messages as never) });
    resetStore();
    h = mount(<ChatPanel {...PROPS} />);
    await h.flush();
    await h.flush();
  };
  const frames = () => [...h!.container.querySelectorAll<HTMLIFrameElement>("section.wm-inl iframe")].map((f) => f.getAttribute("src"));

  it("a tool-only message that made snippets, followed by a separate text reply, still draws its snippets with no live widget event", async () => {
    await open([user as never, earlier, toolOnly([W("a", "Invoices per week"), W("b", "Weekly numbers")]), reply]);
    expect(h!.text()).toContain("Invoices are up 46 %.");
    expect(frames()).toEqual([`https://box.example/widgets/${wid("a")}`, `https://box.example/widgets/${wid("b")}`]);
  });

  it("one live entry does not hide the message's other snippets, and a live entry the box also found is drawn once", async () => {
    await open([user as never, toolOnly([W("a", "Invoices per week"), W("b", "Weekly numbers")]), reply]);
    act(() =>
      useStore.getState().setWidgetEntry("ses_test", "a1", { state: "ready", meta: { id: wid("b"), url: `https://box.example/widgets/${wid("b")}`, title: "Weekly numbers", width: 520, height: 240, aspectRatio: null } }),
    );
    await h!.flush();
    expect(frames()).toEqual([`https://box.example/widgets/${wid("a")}`, `https://box.example/widgets/${wid("b")}`]);
  });
});
