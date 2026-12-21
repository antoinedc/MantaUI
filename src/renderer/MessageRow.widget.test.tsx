// @vitest-environment jsdom
//
// HTML artifacts step 2: a chat snippet survives a reload because the BOX finds it in the transcript (`message.view.widgets`, kept as long as the conversation); the live entry (the session's `widget` event) still
// wins while it exists. Both draw the one inline HTML card, with no "sandboxed" line.

import { afterEach, describe, expect, it } from "vitest";
import { mount, installMockApi, type Harness } from "./testHarness";
import { MessageRow } from "./MessageRow";
import type { WidgetEntry } from "./chatUtils";
import type { OpencodeMessage, WidgetViewEntry } from "../shared/types";

const W = (id: string, title: string): WidgetViewEntry => ({ id, url: `https://box.example/widgets/${id}`, title, width: 520, height: 240, aspectRatio: null });

describe("MessageRow snippets", () => {
  let h: Harness | null = null;
  afterEach(() => {
    h?.unmount();
    h = null;
  });

  const render = (widget: WidgetEntry | null, view?: OpencodeMessage["view"], role = "assistant") => {
    installMockApi();
    const msg = {
      info: { id: "a1", sessionID: "s", role, time: { created: 1, completed: 2 } },
      parts: [{ id: "p1", messageID: "a1", type: "text", text: "Here" }],
      ...(view ? { view } : {}),
    } as unknown as OpencodeMessage;
    h = mount(<MessageRow msg={msg} showThinking={false} turnDurationMs={null} turnTokens={null} verbSeedId={null} truncation={null} commandInfo={null} widget={widget} />);
  };
  const frames = () => [...h!.container.querySelectorAll<HTMLIFrameElement>("section.wm-inl iframe")];

  it("a reloaded transcript draws each snippet the box found in it, as the inline card (sandbox=allow-scripts, src, no 'sandboxed' words)", () => {
    render(null, { widgets: [W("a".repeat(64), "Invoices per week"), W("b".repeat(64), "Weekly numbers")] });
    expect(frames().map((f) => f.getAttribute("src"))).toEqual([`https://box.example/widgets/${"a".repeat(64)}`, `https://box.example/widgets/${"b".repeat(64)}`]);
    expect(frames()[0].getAttribute("sandbox")).toBe("allow-scripts");
    expect(frames()[0].hasAttribute("srcdoc")).toBe(false);
    expect(h!.container.textContent).toContain("Invoices per week");
    expect(h!.container.textContent).not.toMatch(/sandbox|no network/i);
  });

  it("the live entry wins: the box's entries are not drawn on top of it", () => {
    const live: WidgetEntry = { state: "ready", meta: { id: "a".repeat(64), url: `https://box.example/widgets/${"a".repeat(64)}`, title: "Invoices per week", width: 520, height: 240, aspectRatio: null } };
    render(live, { widgets: [W("a".repeat(64), "Invoices per week")] });
    expect(frames()).toHaveLength(1);
  });

  it("a live entry for one snippet does not hide the message's other snippets; a live entry the box also found is drawn once; a live entry the box did not find is drawn too", () => {
    const live = (c: string): WidgetEntry => ({ state: "ready", meta: { id: c.repeat(64), url: `https://box.example/widgets/${c.repeat(64)}`, title: c, width: 520, height: 240, aspectRatio: null } });
    const both = [W("a".repeat(64), "A"), W("b".repeat(64), "B")];
    render(live("b"), { widgets: both });
    expect(frames().map((f) => f.getAttribute("src"))).toEqual(both.map((w) => w.url));
    h!.unmount();
    render(live("c"), { widgets: both });
    expect(frames().map((f) => f.getAttribute("src"))).toEqual([...both.map((w) => w.url), live("c").meta.url]);
  });

  it("a user message never draws a snippet; no view, no snippet", () => {
    render(null, { widgets: [W("a".repeat(64), "x")] }, "user");
    expect(frames()).toHaveLength(0);
    h!.unmount();
    render(null, undefined);
    expect(frames()).toHaveLength(0);
  });
});
