// @vitest-environment jsdom
//
// The visible part of a conversation: the transcript runs under the header and the composer, so a jump that centres a message in the whole panel can leave it behind the composer. `centreOffset` is what Virtuoso's
// scrollToIndex adds to centre it in what is left. The Electron check (scripts/visual/wm-chrome-electron.cjs, `jumpBehindComposer`) is the real jump.

import { readFileSync } from "node:fs";
import { afterEach, describe, expect, it } from "vitest";
import { centreOffset, coveredInsets } from "./visibleArea";

const panel = (vars: Record<string, string>) => {
  const p = document.createElement("div");
  p.className = "manta-chat-panel";
  for (const [k, v] of Object.entries(vars)) p.style.setProperty(k, v);
  const s = document.createElement("div");
  p.append(s);
  document.body.append(p);
  return s;
};

describe("what covers a conversation's transcript", () => {
  afterEach(() => void (document.body.innerHTML = ""));

  it("is the header's height above and the composer's below", () => {
    const s = panel({ "--wm-top-h": "52px", "--wm-dock-h": "300px" });
    expect(coveredInsets(s)).toEqual({ top: 52, bottom: 300 });
  });

  it("under a project's bar the bar's height (--wm-under) covers the top when the header is not drawn", () => {
    const s = panel({ "--wm-under": "52px", "--wm-top-h": "0px", "--wm-dock-h": "131px" });
    expect(coveredInsets(s).top).toBe(52);
  });

  it("is nothing outside a conversation", () => {
    expect(coveredInsets(null)).toEqual({ top: 0, bottom: 0 });
    expect(coveredInsets(document.createElement("div"))).toEqual({ top: 0, bottom: 0 });
  });
});

describe("the offset that centres a jump in what is visible", () => {
  afterEach(() => void (document.body.innerHTML = ""));

  it("moves the target up by half of what the composer covers beyond the header: (dock − top) / 2", () => {
    // a 52 px header and a 400 px composer: the visible middle is 174 px above the panel's middle
    expect(centreOffset(panel({ "--wm-top-h": "52px", "--wm-dock-h": "400px" }))).toBe(174);
  });

  it("is zero where nothing is covered, and negative where the header covers more than the composer", () => {
    expect(centreOffset(null)).toBe(0);
    expect(centreOffset(panel({ "--wm-top-h": "100px", "--wm-dock-h": "0px" }))).toBe(-50);
  });

  it("ChatPanel hands it to Virtuoso when a message is jumped to", () => {
    // jsdom has no layout: the pixels are the Electron check's
    const src = readFileSync("src/renderer/ChatPanel.tsx", "utf8");
    expect(src).toContain('scrollToIndex({ index: idx, align: "center", behavior, offset: centreOffset(scrollerElRef.current) })');
  });
});
