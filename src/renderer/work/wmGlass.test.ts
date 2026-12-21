// The glass top bar and composer (approved mockup B2: docs/superpowers/specs/work-modes/chrome/glass-bars.html version 2 on branch wm-chrome-blend). jsdom loads no stylesheet, so these read the CSS and
// the components' source and pin the declarations; what the browser does with them (the blur in the pixels, the glass absent at the ends and present mid-scroll, the contrast of the bar's text over busy
// content, native clicks, a window drag, Virtuoso's stick-to-bottom, the frame times) is `scripts/visual/wm-chrome-electron.cjs`, in the Electron the desktop ships.

import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { decl, must, parse } from "./cssRules";

const read = (rel: string) => readFileSync(resolve(process.cwd(), "src/renderer", rel), "utf8");
const glassRules = parse(read("work/wmGlass.css"));
const rule = (selector: string, media: string | null = null) => must(glassRules, selector, media);
const SUPPORTS = "@supports ((animation-timeline: scroll()) and (animation-range: 0% 100%))";

/** B2's table "B → B2: the layer stops": the blur, then where its band is solid until and gone at, in px from the glass edge (+ is outside the bar). */
const B2: Array<[blur: string, solid: number, gone: number]> = [
  ["blur(0.5px)", 28, 56],
  ["blur(1px)", 14, 40],
  ["blur(2px)", 4, 26],
  ["blur(4px)", -4, 14],
  ["blur(8px)", -12, 4],
  ["blur(16px) saturate(1.7)", -20, -2],
];
const px = (n: number) => `calc(var(--wm-e) ${n < 0 ? "-" : "+"} ${Math.abs(n)}px)`;

describe("the glass: six stacked blur layers and a tint, B2's stops", () => {
  it.each(B2.map((row, i) => [i + 1, ...row] as const))("layer %i blurs %s, solid until %i px and gone at %i px from the bar's edge", (n, blur, solid, gone) => {
    const layer = rule(`:root .wm-gl:nth-child(${n})`);
    expect(decl(layer, "backdrop-filter")).toBe(blur);
    expect(decl(layer, "mask-image")).toBe(`linear-gradient(var(--wm-to), #000 0, #000 ${px(solid)}, transparent ${px(gone)})`);
    // the layer's box ends at its own outer stop: no blur pass covers more than its band
    expect(decl(layer, "--wm-gl-h")).toBe(px(gone));
  });

  it("the seventh layer is the tint: the page's wash colour at 38 % in light and 42 % in dark, solid until 4 px under the bar's edge and gone 6 px past it", () => {
    const tint = rule(":root .wm-gl:nth-child(7)");
    expect(decl(tint, "background")).toBe("color-mix(in srgb, var(--wm-wash-page) calc(var(--wm-glass-tint) * 100%), transparent)");
    expect(decl(tint, "mask-image")).toBe(`linear-gradient(var(--wm-to), #000 0, #000 ${px(-4)}, transparent ${px(6)})`);
    expect(decl(tint, "--wm-gl-h")).toBe(px(6));
    expect(decl(rule(":root .wm-window"), "--wm-glass-tint")).toBe("0.38");
    expect(decl(rule(':root[data-theme="dark"] .wm-window'), "--wm-glass-tint")).toBe("0.42");
    expect(glassRules.filter((r) => r.media === null && /^:root \.wm-gl:nth-child\(\d+\)$/.test(r.selector))).toHaveLength(7);
  });

  it("the glass is as tall as the bar (or the dock) plus the widest band, 56 px, and the bottom one is the top one mirrored", () => {
    const glass = rule(":root .wm-glass");
    expect(decl(glass, "height")).toBe("calc(var(--wm-e) + 56px)");
    expect(decl(glass, "--wm-to")).toBe("to bottom");
    expect(decl(glass, "--wm-e")).toBe("var(--wm-h)");
    const bottom = rule(':root .wm-glass[data-edge="bottom"]');
    expect(decl(bottom, "--wm-to")).toBe("to top");
    expect(decl(bottom, "--wm-e")).toBe("var(--wm-dock-h, 0px)");
    expect(decl(bottom, "bottom")).toBe("0");
  });

  it("the layers are siblings that take no press, and the stack has no mask, filter, opacity or animation of its own (any of them makes a backdrop root: the layers inside would blur nothing)", () => {
    const glass = rule(":root .wm-glass");
    expect(decl(glass, "pointer-events")).toBe("none");
    for (const prop of ["opacity", "filter", "backdrop-filter", "mask", "mask-image", "clip-path", "mix-blend-mode", "will-change", "animation", "transform"]) expect(decl(glass, prop), prop).toBeUndefined();
    expect(decl(rule(":root .wm-gl"), "position")).toBe("absolute");
  });

  it("each layer is sized to its own band, from the edge it is anchored to (the top glass at its top, the composer's at its bottom), not to the whole glass", () => {
    const layer = rule(":root .wm-gl");
    expect(decl(layer, "height")).toBe("var(--wm-gl-h)");
    expect(decl(layer, "top")).toBe("0");
    expect(decl(layer, "inset")).toBeUndefined();
    const bottom = rule(':root .wm-glass[data-edge="bottom"] > .wm-gl');
    expect(decl(bottom, "top")).toBe("auto");
    expect(decl(bottom, "bottom")).toBe("0");
  });

  it("no edge highlight line on either bar: no 1 px line, border, shadow or pseudo-element on the glass or its layers", () => {
    for (const r of glassRules.filter((x) => /\.wm-gl\b|\.wm-glass\b/.test(x.selector))) {
      expect(r.selector, "no pseudo-element").not.toMatch(/::(before|after)/);
      for (const prop of ["border", "border-top", "border-bottom", "box-shadow", "outline"]) expect(decl(r, prop), `${r.selector} ${prop}`).toBeUndefined();
    }
    // the only line anywhere is the high-contrast one, which is the bar's own and replaces the glass
    const lines = glassRules.filter((r) => /border-(top|bottom)\s*:/.test(r.body));
    expect(lines.every((r) => r.media === "@media (prefers-contrast: more), (forced-colors: active)")).toBe(true);
  });
});

describe("the glass is there only when content is under it: scroll-driven, no script, per layer", () => {
  it("each layer starts at no opacity, so a scroller that does not scroll (no timeline) or a browser without scroll-driven animations draws no glass", () => {
    expect(decl(rule(":root .wm-gl"), "opacity")).toBe("0");
  });

  it("the top glass grows from nothing over the first 40 px of content under it; the bottom glass is gone over the last 40 px; both on the scroller's own named timeline, on each layer", () => {
    const top = rule(':root .wm-glass[data-edge="top"] > .wm-gl', SUPPORTS);
    expect(decl(top, "animation")).toBe("wm-glass-in linear both");
    expect(decl(top, "animation-timeline")).toBe("--wm-st");
    expect(decl(top, "animation-range")).toBe("0 40px");
    const bottom = rule(':root .wm-glass[data-edge="bottom"] > .wm-gl', SUPPORTS);
    expect(decl(bottom, "animation")).toBe("wm-glass-out linear both");
    expect(decl(bottom, "animation-timeline")).toBe("--wm-st");
    expect(decl(bottom, "animation-range")).toBe("calc(100% - 40px) 100%");
    expect(rule("@keyframes wm-glass-in").body.replace(/\s+/g, " ").trim()).toBe("from { opacity: 0; } to { opacity: 1; }");
    expect(rule("@keyframes wm-glass-out").body.replace(/\s+/g, " ").trim()).toBe("from { opacity: 1; } to { opacity: 0; }");
  });

  it("the timeline is the scroller's (a page's `.wm-scroll`, a conversation's transcript) and is lifted to the box that holds the scroller and the glass", () => {
    expect(decl(rule(":root .wm-screen > .wm-scroll"), "scroll-timeline")).toBe("--wm-st block");
    expect(decl(rule(":root .manta-transcript"), "scroll-timeline")).toBe("--wm-st block");
    expect(decl(rule(":root :is(.wm-screen, .manta-chat-panel)"), "timeline-scope")).toBe("--wm-st");
  });
});

describe("the content scrolls under the bars", () => {
  it("a page's scroller is the whole box with the bar's height as padding, and its own bar lies over that padding (a negative margin pulls the scroller up under it)", () => {
    const scroller = rule(":root .wm-screen > .wm-scroll");
    expect(decl(scroller, "padding-top")).toBe("var(--wm-h)");
    expect(decl(scroller, "scroll-padding-block")).toBe("calc(var(--wm-h) + 24px) 24px");
    const bar = rule(":root .wm-screen > .wm-top");
    expect(decl(bar, "margin-bottom")).toBe("calc(-1 * var(--wm-h))");
    expect(decl(bar, "z-index")).toBe("5");
    expect(decl(rule(":root .wm-glass"), "z-index")).toBe("4");
  });

  it("--wm-h is the bar's height: a page's own (measured; 52 px until it is), or --wm-under, which App sets on the panel area under a project's bar", () => {
    expect(decl(rule(":root :is(.wm-screen, .manta-chat-panel)"), "--wm-h")).toBe("max(var(--wm-under, 0px), var(--wm-top-h, 0px))");
    expect(decl(rule(":root .wm-screen:has(> .wm-top)"), "--wm-top-h")).toBe("var(--wm-bar)");
    expect(decl(rule(":root .wm-window"), "--wm-bar")).toBe("52px");
    expect(decl(rule(":root [data-under-bar]"), "--wm-under")).toBe("var(--wm-bar)");
    expect(read("App.tsx")).toMatch(/<div className="flex-1 relative" data-under-bar=\{wmProject\.view && wmSession == null && wmProject\.view\.tab !== "files" \? "" : undefined\}>/);
  });

  it("a project's bar lies over the panel under it on every tab but File explorer", () => {
    const bar = rule(":root .wm-top-project[data-overlay]");
    expect(decl(bar, "margin-bottom")).toBe("calc(-1 * var(--wm-bar))");
    expect(decl(bar, "z-index")).toBe("5");
    expect(read("work/ProjectTopBar.tsx")).toContain('data-overlay={tab !== "files" ? "" : undefined}');
  });

  it("the page's own scrollbar (10 px) stays clear of the bars and the glass: they end 12 px short of the right edge, and the bar's padding gives that room back", () => {
    expect(decl(rule(":root .wm-window"), "--wm-sbw")).toBe("12px");
    expect(decl(rule(":root .wm-screen > .wm-top"), "margin-right")).toBe("var(--wm-sbw)");
    expect(decl(rule(":root .wm-screen > .wm-top"), "padding-right")).toBe("calc(32px - var(--wm-sbw))");
    expect(decl(rule(":root .wm-glass"), "right")).toBe("var(--wm-sbw)");
  });

  it("a conversation's transcript fills the box; the header and the dock are over it, in the box's flow", () => {
    expect(decl(rule(":root .wm-chat-body"), "position")).toBe("absolute");
    expect(decl(rule(":root .wm-chat-body"), "inset")).toBe("0");
    expect(decl(rule(":root .wm-chat-top"), "z-index")).toBe("5");
    expect(decl(rule(":root .wm-chat-dock"), "z-index")).toBe("5");
    expect(decl(rule(":root .wm-chat-dock"), "margin-top")).toBe("auto");
    // under a project's bar the offer to connect GitHub and a routine's run bar sit below it: the top keeps the bar's height as padding
    expect(decl(rule(":root .wm-chat-top"), "padding-top")).toBe("var(--wm-under, 0px)");
    expect(decl(rule(":root .manta-transcript"), "scroll-padding-block")).toBe("calc(var(--wm-h) + 24px) calc(var(--wm-dock-h, 0px) + 24px)");
  });

  it("under a project's bar, the conversation's top is only padding and takes no press (it would lie over the bar's controls: later in the DOM, the same z-index)", () => {
    expect(decl(rule(":root [data-under-bar] .wm-chat-top"), "pointer-events")).toBe("none");
    expect(decl(rule(":root [data-under-bar] .wm-chat-top > *"), "pointer-events")).toBe("auto");
  });

  it("a side Explorer beside the conversation starts below the project's bar (it is a panel, not a page that scrolls under it)", () => {
    expect(read("explorer/ExplorerPanel.tsx")).toContain('style={{ overflow: "hidden", paddingTop: "var(--wm-under, 0px)" }}');
  });

  it("the transcript's first and last message are clear of the bar and the composer at the ends: the header and footer carry their heights as padding", () => {
    const t = read("Transcript.tsx");
    expect(t).toContain('paddingTop: "calc(var(--wm-h, 0px) + var(--sp-6))"');
    expect(t).toContain('paddingBottom: "calc(var(--wm-dock-h, 0px) + var(--sp-6))"');
    expect(t).not.toMatch(/marginBottom: "var\(--sp-2\)"/);
  });

  it("the jump button and the catch-up pill float above the dock", () => {
    expect(decl(rule(":root .wm-chat-body :is(.manta-jump-latest, .manta-catchup-pill)"), "bottom")).toBe("calc(var(--wm-dock-h, 0px) + var(--sp-4))");
  });
});

describe("the controls after the tabs sit on the tabs' own backing", () => {
  it("the meter and the menu get the same opaque group as the tabs: --sunk, 2 px padding, 9 px corners", () => {
    const controls = rule(":root :is(.wm-bar-controls, .wm-bar-controls-own)");
    const tabs = must(parse(read("work/wmProject.css")), ".wm-seg");
    expect(decl(controls, "background")).toBe(decl(tabs, "background"));
    expect(decl(controls, "padding")).toBe(decl(tabs, "padding"));
    expect(decl(controls, "border-radius")).toBe(decl(tabs, "border-radius"));
    expect(decl(controls, "background")).toBe("var(--sunk)");
    expect(read("SessionHeader.tsx")).toContain('inBar ? "wm-bar-controls" : "wm-bar-controls-own ml-auto flex items-center gap-2"');
  });
});

describe("the breadcrumb on glass is --tx2, separators included (--tx3 was 3.94:1 over frosted content in light)", () => {
  it("every crumb and separator of a bar that lies over content takes --tx2; a crumb button is accent on hover; the conversation's own header crumb too", () => {
    const bars = ":root :is(.wm-screen > .wm-top, .wm-top-project[data-overlay])";
    expect(decl(rule(`${bars} :is(.wm-crumb, .wm-crumb-btn, .wm-bar-sep, .wm-top-bar)`), "color")).toBe("var(--tx2)");
    expect(decl(rule(`${bars} :is(button.wm-crumb, .wm-crumb-btn):hover`), "color")).toBe("var(--accent)");
    expect(decl(rule(":root .wm-screen > .wm-top .wm-trail li + li::before"), "color")).toBe("var(--tx2)");
    expect(decl(rule(":root .wm-chat-top .wm-bar-crumb"), "color")).toBe("var(--tx2)");
    expect(read("SessionHeader.tsx")).toContain("wm-bar-crumb");
  });
});

describe("the lighter fallback: three blurs, off unless the window root says so", () => {
  const LITE = ":root .wm-glass-lite";
  it("hides the 0.5, 2 and 8 px layers and keeps 1 px (+10 → +44), 4 px (−6 → +18) and B2's own 16 px layer with saturate, over the same tint", () => {
    expect(decl(rule(`${LITE} .wm-gl:is(:nth-child(1), :nth-child(3), :nth-child(5))`), "display")).toBe("none");
    expect(decl(rule(`${LITE} .wm-gl:nth-child(2)`), "backdrop-filter")).toBe("blur(1px)");
    expect(decl(rule(`${LITE} .wm-gl:nth-child(2)`), "mask-image")).toBe(`linear-gradient(var(--wm-to), #000 0, #000 ${px(10)}, transparent ${px(44)})`);
    expect(decl(rule(`${LITE} .wm-gl:nth-child(2)`), "--wm-gl-h")).toBe(px(44));
    expect(decl(rule(`${LITE} .wm-gl:nth-child(4)`), "--wm-gl-h")).toBe(px(18));
    expect(decl(rule(`${LITE} .wm-gl:nth-child(4)`), "backdrop-filter")).toBe("blur(4px)");
    expect(decl(rule(`${LITE} .wm-gl:nth-child(4)`), "mask-image")).toBe(`linear-gradient(var(--wm-to), #000 0, #000 ${px(-6)}, transparent ${px(18)})`);
    // the 16 px layer and the tint are not overridden: they are B2's
    expect(glassRules.filter((r) => r.selector.startsWith(LITE) && /nth-child\((6|7)\)/.test(r.selector))).toEqual([]);
  });

  it("is off by default: nothing in the app sets the class, and there is no control for it", () => {
    for (const f of ["App.tsx", "work/WmGlass.tsx", "ChatPanel.tsx", "main.tsx"]) expect(read(f), f).not.toContain("wm-glass-lite");
  });
});

describe("the composer box keeps its solid fill; the bars keep their drag regions", () => {
  it("the box is the card colour and the dock paints nothing of its own (the glass is behind it)", () => {
    expect(decl(must(parse(read("work/workConversation.css")), ".wm-composer-box"), "background")).toBe("var(--card)");
    expect(decl(rule(":root .wm-chat-dock"), "background")).toBeUndefined();
    expect(decl(rule(":root .wm-chat-top"), "background")).toBeUndefined();
  });

  it("the glass is never a drag region or a drag stop: it declares no app region and takes no press, so the empty bar still drags and a control still takes a click", () => {
    expect(glassRules.filter((r) => /-webkit-app-region/.test(r.body))).toEqual([]);
  });
});

describe("high contrast and forced colours: a solid bar and a line, no glass", () => {
  const MEDIA = "@media (prefers-contrast: more), (forced-colors: active)";
  it("the glass is not drawn, the bars take a solid fill and a line under them, the dock a line over it", () => {
    expect(decl(rule(":root .wm-glass", MEDIA), "display")).toBe("none");
    const bars = rule(":root :is(.wm-screen > .wm-top, .wm-top-project[data-overlay], .wm-chat-top:not([data-under-bar] .wm-chat-top))", MEDIA);
    expect(decl(bars, "background")).toBe("var(--wm-solid)");
    expect(decl(bars, "border-bottom")).toBe("1px solid var(--wm-line)");
    const dock = rule(":root .wm-chat-dock", MEDIA);
    expect(decl(dock, "background")).toBe("var(--wm-solid)");
    expect(decl(dock, "border-top")).toBe("1px solid var(--wm-line)");
  });

  it("the colours are the system's in forced colours (Canvas, CanvasText) and the wash's page colour and a line token for more contrast", () => {
    expect(decl(rule(":root .wm-window", "@media (forced-colors: active)"), "--wm-solid")).toBe("Canvas");
    expect(decl(rule(":root .wm-window", "@media (forced-colors: active)"), "--wm-line")).toBe("CanvasText");
    expect(decl(rule(":root .wm-window", "@media (prefers-contrast: more)"), "--wm-solid")).toBe("var(--wm-wash-page)");
  });

  it("reduced transparency: no blur, the tint is solid", () => {
    expect(decl(rule(":root .wm-gl", "@media (prefers-reduced-transparency: reduce)"), "backdrop-filter")).toBe("none !important");
    expect(decl(rule(":root .wm-gl:nth-child(7)", "@media (prefers-reduced-transparency: reduce)"), "background")).toBe("var(--wm-wash-page)");
  });
});

describe("the stylesheet is imported, after the conversation's", () => {
  it("wmGlass.css comes last, so its rules for the conversation come after workConversation.css and index.css's", () => {
    const index = read("index.css");
    expect(index.indexOf('@import "./work/wmGlass.css";')).toBeGreaterThan(index.indexOf('@import "./work/workConversation.css";'));
  });
});
