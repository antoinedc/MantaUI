// @vitest-environment jsdom
//
// The chip border rule (workPrimitives.css): a hovered or keyboard-focused chip borders itself in the colour of the status mark inside it, and in
// the accent without one. jsdom resolves neither `var()` nor `:hover`, so the colour a chip picks is read by matching the stylesheet's own selectors.

import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { mount, type Harness } from "./testHarness";
import { Chip, SplitChip } from "./Chip";
import { AttachmentStrip } from "./ComposerParts";
import { LineLink } from "./asks/LineLink";
import { FilterRow } from "./work/FilterRow";
import { StatusLogo, type LogoState } from "./work/StatusLogo";
import { MessageRow } from "./MessageRow";
import type { OpencodeMessage } from "../shared/types";
import type { AskLine } from "../shared/askTypes";

const read = (file: string) => readFileSync(resolve(process.cwd(), "src/renderer", file), "utf8").replace(/\/\*[\s\S]*?\*\//g, "");
const CSS = read("work/workPrimitives.css");
const RULES = [...CSS.matchAll(/([^{}@]+)\{([^{}]*)\}/g)].map(([, selector, body]) => ({ selector: selector.trim(), body }));

/** The status colour an element ends up with: its last matching `--c` declaration (the stylesheet lists them weakest first). */
const toneOf = (el: Element): string | undefined =>
  RULES.filter((r) => /--c:/.test(r.body) && el.matches(r.selector)).map((r) => /--c:\s*([^;}]+)/.exec(r.body)![1].trim()).pop();

let h: Harness | null = null;
afterEach(() => {
  h?.unmount();
  h = null;
});
const chips = () => [...h!.container.querySelectorAll(".wm-tone-chip")];

describe("the chip border rule", () => {
  it("draws the status colour on hover and keyboard focus, and the accent when there is no status", () => {
    const hover = RULES.filter((r) => /\.wm-tone-chip:hover/.test(r.selector));
    expect(hover).toHaveLength(1);
    expect(hover[0].selector).toBe(".wm-tone-chip:hover, .wm-tone-chip:focus-visible, .wm-tone-chip:has(:focus-visible)");
    expect(hover[0].body).toMatch(/border-color:\s*var\(--c, var\(--accent\)\)/);
  });

  it("draws a borderless chip's edge inside its own box, so nothing moves", () => {
    const host = RULES.find((r) => r.selector.startsWith(".wm-tone-chip-host:hover"))!;
    expect(host.selector).toBe(".wm-tone-chip-host:hover > *, .wm-tone-chip-host:focus-visible > *");
    expect(host.body).toMatch(/outline:\s*1px solid var\(--c, var\(--accent\)\)/);
    expect(host.body).toMatch(/outline-offset:\s*-1px/);
    expect(host.body).not.toMatch(/(^|;)\s*(border|border-width|padding|margin):/);
  });

  const EXPECTED: Record<LogoState, string> = {
    run: "var(--accent)",
    ok: "var(--ok)",
    you: "var(--accent)",
    wait: "var(--wait, var(--warn))",
    bad: "var(--danger)",
    queued: "var(--line2, var(--border))",
    idle: "var(--tx3)",
  };
  it.each(Object.entries(EXPECTED) as Array<[LogoState, string]>)("a chip with a %s mark takes the mark's colour", (state, colour) => {
    h = mount(
      <button type="button" className="wm-tone-chip">
        <StatusLogo state={state} />
      </button>,
    );
    expect(toneOf(h.container.querySelector(".wm-logo")!)).toBe(colour);
    expect(toneOf(chips()[0])).toBe(colour);
  });

  it.each([
    ["ok", "var(--ok)"],
    ["warn", "var(--warn)"],
    ["wait", "var(--wait, var(--warn))"],
    ["danger", "var(--danger)"],
    ["quiet", "var(--tx2)"],
  ])("a chip with a %s status and no mark takes that colour", (tone, colour) => {
    h = mount(<span className="wm-tone-chip" data-tone={tone} />);
    expect(toneOf(chips()[0])).toBe(colour);
  });

  it("a chip with no status inherits no colour from around it", () => {
    h = mount(<span className="wm-tone-chip">x</span>);
    expect(toneOf(chips()[0])).toBe("initial");
  });
});

describe("chips that follow the rule", () => {
  it("the Following chip", () => {
    const line = { id: "a", title: "Simple work", state: "waiting", dropped: false } as AskLine;
    h = mount(<LineLink line={line} prefix="Following" onOpen={() => {}} />);
    expect(chips()).toHaveLength(1);
    expect(toneOf(chips()[0])).toBe("var(--tx3)"); // Waiting's mark is the calm grey one
  });

  it("a resting Chip and SplitChip", () => {
    h = mount(<Chip>x</Chip>);
    expect(chips()).toHaveLength(1);
    h.unmount();
    h = mount(<SplitChip left="l" right="r" onLeftClick={() => {}} onRightClick={() => {}} />);
    expect(chips()).toEqual([h.container.firstElementChild]);
  });

  it("a Chip that is on or disabled keeps its own border, and a loading SplitChip offers none", () => {
    for (const el of [<Chip on>x</Chip>, <Chip disabled>x</Chip>, <Chip on disabled>x</Chip>, <SplitChip loading left="l" right="r" onLeftClick={() => {}} onRightClick={() => {}} />]) {
      h = mount(el);
      expect(chips()).toHaveLength(0);
      h.unmount();
      h = null;
    }
  });

  it("attachment chips, with a failed upload staying red", () => {
    h = mount(
      <AttachmentStrip
        attachments={[
          { id: "1", filename: "a.txt", status: "ready" },
          { id: "2", filename: "b.txt", status: "error" },
        ] as Parameters<typeof AttachmentStrip>[0]["attachments"]}
        onRemove={() => {}}
      />,
    );
    expect(chips().map(toneOf)).toEqual(["initial", "var(--danger)"]);
  });

  it("filter chips", () => {
    h = mount(<FilterRow label="Kind" chips={[{ value: "a", label: "A", on: false, count: 1 }]} onPick={() => {}} />);
    expect(chips()).toHaveLength(1);
  });

  it("sent-file chips", () => {
    const msg = {
      info: { id: "m", sessionID: "s", role: "user", time: { created: 1 } },
      parts: [{ id: "p", messageID: "m", type: "file", filename: "notes.txt", url: "file:///notes.txt" }],
    } as unknown as OpencodeMessage;
    h = mount(<MessageRow msg={msg} showThinking={false} turnDurationMs={null} turnTokens={null} verbSeedId={null} truncation={null} commandInfo={null} media={null} />);
    expect(chips().map((c) => c.textContent)).toEqual(["notes.txt"]);
  });
});
