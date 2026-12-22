// The window chrome (approved mockup D, v4: docs/superpowers/specs/work-modes/chrome/d-b-colours-a-layout.html on branch wm-chrome-blend): one gradient wash behind the whole window, a
// sidebar and top bar that paint nothing, a sidebar scrollbar that shows only on hover or keyboard focus, a page that dissolves under a transparent top bar, the update row restyled, and the
// bar as a drag region. jsdom loads no stylesheet, so these read the CSS source: they pin the declarations. What the browser does with them (computed scrollbar colour, the pixels behind the
// bar, the drag regions) is `scripts/visual/wm-chrome-electron.cjs`, in the Electron the desktop ships.

import { readFileSync, readdirSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { contrastRatio, parseThemeVars } from "../../shared/contrast.mjs";

const read = (rel: string) => readFileSync(resolve(process.cwd(), "src/renderer", rel), "utf8");
const chrome = read("work/wmChrome.css");
const shell = read("work/wmShell.css");
const tokens = read("tokens.css");

type Rule = { media: string | null; selector: string; body: string };

/** Every rule of a stylesheet (one level of @media / @supports nesting; @keyframes and @property are kept as one rule each, selector = their prelude). */
function parse(source: string): Rule[] {
  const css = source.replace(/\/\*[\s\S]*?\*\//g, "");
  const out: Rule[] = [];
  const walk = (text: string, media: string | null) => {
    let i = 0;
    while (i < text.length) {
      const open = text.indexOf("{", i);
      if (open < 0) break;
      const prelude = text.slice(i, open).trim();
      let depth = 1;
      let j = open + 1;
      while (j < text.length && depth > 0) {
        if (text[j] === "{") depth += 1;
        else if (text[j] === "}") depth -= 1;
        j += 1;
      }
      const body = text.slice(open + 1, j - 1);
      if (/^@(media|supports)/.test(prelude)) walk(body, prelude);
      else out.push({ media, selector: prelude.replace(/\s+/g, " "), body });
      i = j;
    }
  };
  walk(css, null);
  return out;
}

const decl = (rule: Rule | undefined, prop: string): string | undefined => {
  if (!rule) return undefined;
  const m = new RegExp(`(?:^|[;\\s])${prop.replace(/[-]/g, "\\-")}\\s*:\\s*([^;]+)`).exec(rule.body);
  return m?.[1].trim();
};

const chromeRules = parse(chrome);
const shellRules = parse(shell);
const find = (rules: Rule[], selector: string, media: string | null = null) => rules.find((r) => r.selector === selector && r.media === media);
const must = (rules: Rule[], selector: string, media: string | null = null): Rule => {
  const r = find(rules, selector, media);
  if (!r) throw new Error(`no ${media ? `${media} ` : ""}${selector} rule`);
  return r;
};

describe("B's colours: one wash, and nothing else paints", () => {
  it("the window root carries option C's wash: a cyan glow over the middle of the page, a small violet glow at the far top right, and the side-to-page ramp (260 px to 1000 px) over the page colour", () => {
    const root = must(chromeRules, ":root .wm-window");
    expect(decl(root, "background-color")).toBe("var(--wm-wash-page)");
    expect(decl(root, "background-image")).toBe("var(--wm-wash-image)");
    const image = decl(root, "--wm-wash-image") ?? "";
    expect(image).toMatch(/radial-gradient\(640px 360px at 760px -90px, color-mix\(in srgb, var\(--brand-2\) var\(--wm-glow\), transparent\), transparent 75%\)/);
    expect(image).toMatch(/radial-gradient\(560px 340px at 1260px -60px, color-mix\(in srgb, #8B7CF6 var\(--wm-glow-2\), transparent\), transparent 75%\)/);
    expect(image).toMatch(/linear-gradient\(100deg, var\(--wm-wash-side\) 0, var\(--wm-wash-side\) 260px, var\(--wm-wash-page\) 1000px\)/);
    // the violet glow is the second layer, to the right of the cyan one
    expect(image.indexOf("at 760px")).toBeLessThan(image.indexOf("at 1260px"));
    expect(decl(root, "background-repeat")).toBe("no-repeat");
  });

  it("the new-session draft layer paints the same wash, fixed to the window, so it lines up with the root's (no flat fill, no edge at the sidebar)", () => {
    const layer = must(chromeRules, ":root .wm-draft-layer");
    expect(decl(layer, "background-color")).toBe("var(--wm-wash-page)");
    expect(decl(layer, "background-image")).toBe("var(--wm-wash-image)");
    expect(decl(layer, "background-attachment")).toBe("fixed");
    expect(read("App.tsx")).toMatch(/className="wm-draft-layer absolute inset-0 z-30"/);
  });

  it("the wash has its own colours: #E8F1F8 to #F6F8FB (cool grey) in light, #13212E to #0E1319 in dark; --sunk and --canvas are not what it paints with", () => {
    const light = must(chromeRules, ":root .wm-window");
    expect(decl(light, "--wm-wash-side")).toBe("#E8F1F8");
    expect(decl(light, "--wm-wash-page")).toBe("#F6F8FB");
    const dark = must(chromeRules, ':root[data-theme="dark"] .wm-window');
    expect(decl(dark, "--wm-wash-side")).toBe("#13212E");
    expect(decl(dark, "--wm-wash-page")).toBe("#0E1319");
    expect(light.body).not.toMatch(/background[^;]*var\(--(sunk|canvas)\)/);
  });

  it("the cyan glow is 18 % in light and 24 % in dark, the violet one 5 % and 8 % (it was 12 % and 18 %)", () => {
    const light = must(chromeRules, ":root .wm-window");
    const dark = must(chromeRules, ':root[data-theme="dark"] .wm-window');
    expect(decl(light, "--wm-glow")).toBe("18%");
    expect(decl(light, "--wm-glow-2")).toBe("5%");
    expect(decl(dark, "--wm-glow")).toBe("24%");
    expect(decl(dark, "--wm-glow-2")).toBe("8%");
  });

  it("the sidebar paints nothing: no fill and no border (the shell's old fill is gone)", () => {
    expect(find(shellRules, ':root [data-testid="sidebar"]')).toBeUndefined();
    const side = must(chromeRules, ':root [data-testid="sidebar"]');
    expect(decl(side, "background")).toBe("none");
    expect(decl(side, "border-width")).toBe("0");
  });

  it("the page, the top bar and the narrow bar paint nothing: no fill, no blur, no border, no hairline", () => {
    const screen = must(shellRules, ".wm-screen");
    expect(screen.body).not.toMatch(/background/);
    const top = must(shellRules, ".wm-top");
    expect(top.body).not.toMatch(/background|backdrop-filter/);
    expect(find(shellRules, ".wm-top::after")).toBeUndefined();
    const narrow = must(shellRules, ".wm-narrow-bar");
    expect(narrow.body).not.toMatch(/background|border/);
  });

  it("the conversation page paints nothing either, so the wash shows behind it", () => {
    expect(decl(must(chromeRules, ":root .manta-chat-panel"), "background")).toBe("none");
  });

  it("high contrast and forced colours keep a line where the sidebar ends", () => {
    expect(decl(must(chromeRules, ':root [data-testid="sidebar"]', "@media (prefers-contrast: more)"), "box-shadow")).toBe("inset -1px 0 0 var(--line2)");
    expect(decl(must(chromeRules, ':root [data-testid="sidebar"]', "@media (forced-colors: active)"), "border-right")).toBe("1px solid CanvasText");
  });
});

describe("the sidebar's scrollbar: hidden at rest, there on hover and keyboard focus", () => {
  const side = () => must(chromeRules, ":root .wm-side");

  it("is transparent at rest, full width (`auto`), with its space kept so rows never shift", () => {
    expect(decl(side(), "scrollbar-color")).toBe("transparent transparent");
    expect(decl(side(), "scrollbar-width")).toBe("auto");
    expect(decl(side(), "scrollbar-gutter")).toBe("stable");
  });

  it("shows the thumb on hover and when a control inside has keyboard focus", () => {
    const shown = must(chromeRules, ":root .wm-side:hover, :root .wm-side:has(:focus-visible)");
    expect(decl(shown, "scrollbar-color")).toBe("var(--wm-thumb) transparent");
    expect(decl(side(), "--wm-thumb")).toBe("var(--border-strong)");
  });

  it("never animates scrollbar-color (it flickers in WebKit)", () => {
    expect(chrome).not.toMatch(/transition[^;]*scrollbar-color/);
  });

  it("fades the list at the edge that has more, driven by its own scroll, and keeps the bar out of the mask", () => {
    const mask = decl(side(), "mask") ?? "";
    expect(mask).toMatch(/var\(--wm-fs\)/);
    expect(mask).toMatch(/var\(--wm-fe\)/);
    expect(mask).toMatch(/calc\(100% - var\(--wm-sbw\)\)/);
    expect(decl(side(), "animation-timeline")).toMatch(/scroll\(self block\)/);
    expect(decl(side(), "scroll-padding-block")).toBe("28px");
    expect(chrome).toMatch(/@property --wm-fs\s*\{[^}]*syntax:\s*"<length>"/);
    expect(chrome).toMatch(/@property --wm-fe\s*\{[^}]*syntax:\s*"<length>"/);
  });

  it("high contrast draws a visible thumb at rest; forced colours leave the system's own bar", () => {
    expect(decl(must(chromeRules, ":root .wm-side", "@media (prefers-contrast: more)"), "scrollbar-color")).toBe("var(--tx2) transparent");
    expect(decl(must(chromeRules, ":root .wm-side", "@media (forced-colors: active)"), "scrollbar-color")).toBe("auto");
  });
});

describe("the top bar: transparent, a drag region, clear of the traffic lights", () => {
  it("drags the window; its buttons, links and fields do not", () => {
    expect(decl(must(shellRules, ".wm-top"), "-webkit-app-region")).toBe("drag");
    expect(decl(must(shellRules, ".wm-narrow-bar"), "-webkit-app-region")).toBe("drag");
    const no = must(chromeRules, ":root :is(.wm-top, .wm-narrow-bar) :is(button, a, input, select, textarea, summary, [role=\"button\"], .wm-seg)");
    expect(decl(no, "-webkit-app-region")).toBe("no-drag");
  });

  it("everything that opens over the header is no-drag for itself (drag regions ignore stacking: a panel's Expand and Close under the bar's `drag` would take no press)", () => {
    const rule = chromeRules.find((r) => decl(r, "-webkit-app-region") === "no-drag" && /\bdialog\b/.test(r.selector) && /\[popover\]/.test(r.selector));
    expect(rule, "a no-drag rule for the overlay surfaces").toBeDefined();
    const listed = rule!.selector.replace(/^:root :is\(/, "").replace(/\)$/, "").split(/,\s*/);
    // the native dialog (Sheet, ConfirmDialog, the narrow drawer), the popover attribute (ContextMenu, StatusPill, toasts), the roles of the portalled chat surfaces, the full-window overlays
    for (const s of ["dialog", "[popover]", '[role="dialog"]', '[role="alertdialog"]', '[role="menu"]', '[role="listbox"]', '[role="tooltip"]', '[aria-modal="true"]', ".manta-artifact-preview", ".manta-palette-overlay"]) {
      expect(listed, s).toContain(s);
    }
  });

  it("leaves room for the macOS traffic lights when the sidebar is hidden (wide and narrow)", () => {
    expect(decl(must(shellRules, ".wm-top"), "padding")).toBe("0 32px 0 max(32px, var(--pane-inset-x, 0px))");
    expect(decl(must(shellRules, ".wm-top", "@media (max-width: 760px)"), "padding")).toBe("0 12px 0 max(12px, var(--pane-inset-x, 0px))");
    expect(decl(must(shellRules, ".wm-narrow-bar"), "padding")).toBe("0 12px 0 max(12px, var(--pane-inset-x, 0px))");
  });
});

describe("the page dissolves under the bar, only once it has scrolled", () => {
  // the page's scroller and a conversation's transcript dissolve the same way
  const scroll = () => must(chromeRules, ":root :is(.wm-scroll, .manta-transcript)");

  it("the scroller sits below the bar and is the one thing that scrolls", () => {
    const page = must(chromeRules, ":root .wm-scroll");
    expect(decl(page, "overflow")).toBe("auto");
    expect(decl(page, "flex")).toBe("1 1 auto");
    expect(decl(must(shellRules, ".wm-screen"), "overflow")).toBe("clip");
  });

  // one height for both edges: the band under a conversation's last message down to the composer box, written as what makes it up (the tail's top and bottom padding and the gap under the transcript)
  const transcript = () => must(chromeRules, ":root .manta-transcript");

  it("both fades are one shared height, defined once: the band between the last message and the composer box", () => {
    expect(decl(must(chromeRules, ":root"), "--wm-fade-h")).toBe("calc(var(--block-gap) + var(--sp-6) + var(--sp-2))");
    expect(chrome.match(/--wm-fade-h\s*:/g)).toHaveLength(1);
    // the band's three parts are what the transcript's own layout uses (Transcript.tsx): the tail's padding and the margin under the scroller
    const src = read("Transcript.tsx");
    expect(src).toMatch(/paddingTop: "var\(--block-gap\)",\s*paddingBottom: "var\(--sp-6\)"/);
    expect(src).toContain('style={{ marginBottom: "var(--sp-2)" }}');
    expect(chrome).toMatch(/@keyframes wm-top-fade\s*\{\s*to\s*\{\s*--wm-tf:\s*var\(--wm-fade-h\)/);
    expect(chrome).toMatch(/@keyframes wm-bottom-fade\s*\{\s*from\s*\{\s*--wm-bf:\s*var\(--wm-fade-h\);?\s*\}\s*to\s*\{\s*--wm-bf:\s*0px/);
  });

  it("the top fade keeps its curve, over --wm-tf: transparent for the first eighth, fully back at --wm-tf", () => {
    const m = decl(scroll(), "--wm-m") ?? "";
    expect(m).toContain("transparent calc(var(--wm-tf) * .125), rgb(0 0 0 / .12) calc(var(--wm-tf) * .375), rgb(0 0 0 / .5) calc(var(--wm-tf) * .6875), #000 var(--wm-tf)");
    expect(decl(scroll(), "scroll-padding-block-start")).toBe("var(--wm-fade-h)");
  });

  it("the bottom fade is the top one mirrored, over --wm-bf", () => {
    const m = decl(scroll(), "--wm-m") ?? "";
    expect(m).toContain("#000 calc(100% - var(--wm-bf)), rgb(0 0 0 / .5) calc(100% - var(--wm-bf) * .6875), rgb(0 0 0 / .12) calc(100% - var(--wm-bf) * .375), transparent calc(100% - var(--wm-bf) * .125)");
  });

  it("--wm-tf is 0 at the top of a page and --wm-bf is 0 unless a transcript has more below: 0 at the end of a conversation, and where nothing scrolls", () => {
    for (const p of ["--wm-tf", "--wm-bf"]) expect(chrome).toMatch(new RegExp(`@property ${p}\\s*\\{[^}]*syntax:\\s*"<length>";[^}]*inherits:\\s*false;[^}]*initial-value:\\s*0px`));
    // a page: the top fade only
    expect(decl(scroll(), "animation")).toBe("wm-top-fade linear both");
    expect(decl(scroll(), "animation-timeline")).toBe("scroll(self block)");
    expect(decl(scroll(), "animation-range")).toBe("0 var(--wm-fade-h)");
    // a transcript: both; the bottom one runs down to 0 over the last --wm-fade-h of scrolling (an inactive timeline, nothing to scroll, leaves the initial 0)
    expect(decl(transcript(), "animation")).toBe("wm-top-fade linear both, wm-bottom-fade linear both");
    expect(decl(transcript(), "animation-timeline")).toBe("scroll(self block), scroll(self block)");
    expect(decl(transcript(), "animation-range")).toBe("0 var(--wm-fade-h), calc(100% - var(--wm-fade-h)) 100%");
    expect(decl(transcript(), "scroll-padding-block-end")).toBe("var(--wm-fade-h)");
  });

  it("the mask leaves the page's own scrollbar out (12 px at the right)", () => {
    expect(decl(scroll(), "mask")).toBe("linear-gradient(#000, #000) right / 12px 100% no-repeat, var(--wm-m) left / calc(100% - 12px) 100% no-repeat");
  });
});

describe("the conversation: the lead's chat, an agent's and a project's", () => {
  const css = (rel: string) => readFileSync(resolve(process.cwd(), "src/renderer", rel), "utf8");
  const allCss = (dir: string): string[] =>
    readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? allCss(resolve(dir, e.name)) : e.name.endsWith(".css") ? [resolve(dir, e.name)] : []));
  const PAINTS = /^(background|background-color|background-image|backdrop-filter)$/;
  /** every declaration of a paint property, in any stylesheet but wmChrome.css, on a rule whose selector names `sel` */
  const paintsOf = (sel: string) =>
    allCss(resolve(process.cwd(), "src/renderer"))
      .filter((f) => !f.endsWith("work/wmChrome.css"))
      .flatMap((f) =>
        parse(readFileSync(f, "utf8"))
          .filter((r) => r.selector.includes(sel))
          .flatMap((r) => [...r.body.matchAll(/(?:^|[;\s])([a-z-]+)\s*:\s*([^;]+)/g)].filter((m) => PAINTS.test(m[1]) && m[2].trim() !== "none").map((m) => `${f.split("src/renderer/")[1]}: ${r.selector} { ${m[1]}: ${m[2].trim()} }`)),
      );

  it("no stylesheet gives the conversation a fill of its own (a later file on equal specificity beats wmChrome.css's `none`: the lead's chat was a second panel beside the sidebar, with a hard edge)", () => {
    expect(paintsOf(".manta-chat-panel")).toEqual([]);
  });

  it("the conversation's other states paint nothing either: the previous session, \"Couldn't load session\" and \"Connecting to session…\" were flat `bg-bg` fills (a hard edge at the sidebar)", () => {
    const src = read("ChatPanel.tsx");
    for (const marker of ["Couldn't load session", "Connecting to session…"]) {
      const at = src.indexOf(marker);
      expect(at, marker).toBeGreaterThan(0);
      const root = src.slice(src.lastIndexOf('<div className="h-full w-full', at), at);
      expect(root.split("\n")[0], marker).not.toMatch(/\bbg-/);
    }
    const prev = src.indexOf("pvShown = handoff.previousView");
    expect(src.slice(prev, src.indexOf("\n", src.indexOf('<div className="h-full w-full', prev)))).not.toMatch(/\bbg-/);
  });

  it("the Explorer paints no fill when it is the project's File explorer page (it covered the wash with a flat panel colour, and its \"Transcript\" rail a flat strip at the sidebar's edge); beside the conversation it keeps its own surface", () => {
    const src = css("explorer/ExplorerPanel.tsx");
    expect(src).toMatch(/className=\{`manta-explorer flex h-full min-w-0\$\{inBar \? "" : " bg-bg-elev"\}`\}/);
    const rail = src.slice(src.indexOf('className="manta-explorer-rail'), src.indexOf("aria-label=\"Back to transcript\""));
    expect(rail).not.toMatch(/\bbg-bg\b/);
  });

  it("its header paints nothing: no fill, no blur and no hairline (the top bars of every page are bare)", () => {
    expect(paintsOf(".manta-session-header")).toEqual([]);
    expect(css("work/workConversation.css")).not.toMatch(/\.manta-session-header::(after|before)/);
  });

  it("the transcript is the scroller under that header and dissolves under it, like a page: it carries the class the mask is on", () => {
    expect(must(chromeRules, ":root :is(.wm-scroll, .manta-transcript)").selector).toContain(".manta-transcript");
    expect(css("Transcript.tsx")).toMatch(/<Virtuoso<[^>]*>\s+ref=\{virtuosoRef\}\s+className="manta-transcript /);
  });
});

describe("the conversations' bars are 40 px, and the fade starts inside their empty lower edge", () => {
  const conversation = parse(read("work/workConversation.css"));
  const project = parse(read("work/wmProject.css"));
  const transcript = ":root .manta-transcript-region > .manta-transcript";

  it("the conversation header and the project bar are 40 px; the other pages' top bar stays 52 px", () => {
    expect(decl(must(conversation, ":root .manta-session-header"), "height")).toBe("40px");
    expect(decl(must(project, ".wm-top-project"), "height")).toBe("40px");
    expect(decl(must(shellRules, ".wm-top"), "height")).toBe("52px");
    // the project bar's height wins over `.wm-top`'s by order, at equal specificity
    const index = read("index.css");
    expect(index.indexOf("./work/wmProject.css")).toBeGreaterThan(index.indexOf("./work/wmShell.css"));
  });

  it("a transcript reaches 10 px up under the bar, and the bar is above it, so the bar's buttons and tabs keep their bottom pixels", () => {
    expect(decl(must(chromeRules, transcript), "margin-top")).toBe("-10px");
    expect(decl(must(chromeRules, ":root :is(.manta-session-header, .wm-top-project)"), "z-index")).toBe("1");
    expect(read("ChatPanel.tsx")).toContain('className="manta-transcript-region relative flex-1 min-h-0 flex flex-col"');
    // both bars are positioned, so z-index applies
    expect(decl(must(conversation, ":root .manta-session-header"), "position")).toBe("relative");
    expect(decl(must(project, ".wm-top-project"), "position")).toBe("relative");
  });

  it("no overlap when the connect offer or a routine's run bar sits between the bar and the transcript", () => {
    const off = must(chromeRules, ":root .manta-chat-panel > :is(.manta-connect-offer, .manta-routines-runbar) ~ .manta-transcript-region > .manta-transcript");
    expect(decl(off, "margin-top")).toBe("0");
    expect(read("RoutineRunParts.tsx")).toContain('className="manta-routines-runbar ');
  });

  it("the fade above the composer and the shared fade height are unchanged", () => {
    expect(decl(must(chromeRules, ":root"), "--wm-fade-h")).toBe("calc(var(--block-gap) + var(--sp-6) + var(--sp-2))");
  });
});

describe("every page of the shell has its scroller", () => {
  it("a component that draws a `.wm-screen` draws a `.wm-scroll` under it (a page without one would scroll the whole screen, bar included)", () => {
    const dirs = ["work", "agents"].map((d) => resolve(process.cwd(), "src/renderer", d));
    const files = dirs.flatMap((d) => readdirSync(d).filter((f) => f.endsWith(".tsx") && !f.includes(".test.")).map((f) => resolve(d, f)));
    const pages = files.filter((f) => /className="wm-screen[ "]/.test(readFileSync(f, "utf8")));
    expect(pages.length).toBeGreaterThanOrEqual(10);
    for (const f of pages) {
      const src = readFileSync(f, "utf8");
      const screens = src.match(/className="wm-screen[ "]/g)!.length;
      const scrolls = src.match(/className="wm-scroll"/g)?.length ?? 0;
      expect(scrolls, f).toBe(screens);
    }
  });
});

describe("the update row", () => {
  const bar = () => must(chromeRules, ":root .wm-ubar");

  it("the ordinary and the failed row paint no background and no border (the window's wash runs through), with a dot for the tone", () => {
    expect(decl(bar(), "--wm-tone")).toBe("var(--accent)");
    for (const sel of [":root .wm-ubar", ':root .wm-ubar[data-tone="danger"]', ':root .wm-ubar:not([data-tone="must"])']) expect(must(chromeRules, sel).body, sel).not.toMatch(/background|border(?!-radius)|box-shadow/);
    // no other rule, in any theme, fills the row
    const fills = chromeRules.filter((r) => /\.wm-ubar(\[[^\]]*\]|:not\([^)]*\))*$/.test(r.selector) && /background/.test(r.body)).map((r) => r.selector);
    expect(fills).toEqual([':root .wm-ubar[data-tone="must"]']);
    expect(decl(must(chromeRules, ":root .wm-ubar::before"), "background")).toBe("var(--wm-tone)");
  });

  it("its message starts at the top bar's left edge (32px): the dot hangs in the margin before it, and clears the traffic lights when the sidebar is hidden", () => {
    expect(decl(must(shellRules, ".wm-top"), "padding")).toBe("0 32px 0 max(32px, var(--pane-inset-x, 0px))");
    expect(decl(must(chromeRules, ':root .wm-ubar:not([data-tone="must"])'), "padding-left")).toBe("max(32px, calc(var(--banner-inset-x, 0px) + 14px))");
    // the dot is 6px and the row's gap 8px: 14px before the text
    expect(decl(must(chromeRules, ':root .wm-ubar:not([data-tone="must"])::before'), "margin-left")).toBe("-14px");
  });

  it("failed has a red dot and red button text", () => {
    expect(decl(must(chromeRules, ':root .wm-ubar[data-tone="danger"]'), "--wm-tone")).toBe("var(--danger)");
    expect(decl(must(chromeRules, ':root .wm-ubar[data-tone="danger"] .wm-ubar-btn'), "color")).toBe("var(--danger)");
  });

  it("must update is loud: a solid accent fill, white text, a ! mark and a white button", () => {
    const loud = must(chromeRules, ':root .wm-ubar[data-tone="must"]');
    expect(decl(loud, "background")).toBe("var(--accent)");
    expect(decl(loud, "color")).toBe("var(--on-accent)");
    expect(decl(must(chromeRules, ':root .wm-ubar[data-tone="must"]::before'), "content")).toBe('"!" / ""');
    const btn = must(chromeRules, ':root .wm-ubar[data-tone="must"] .wm-ubar-btn');
    expect(decl(btn, "background")).toBe("var(--on-accent)");
    expect(decl(btn, "color")).toBe("var(--accent)");
  });

  it("clears the traffic lights when it is the window's top edge over a hidden sidebar, and the Windows caption buttons", () => {
    expect(decl(bar(), "padding")).toBe("6px calc(32px + var(--titlebar-inset-right, 0px)) 6px max(32px, var(--banner-inset-x, 0px))");
  });

  it("forced colours: it keeps a line under it and a visible dot", () => {
    expect(decl(must(chromeRules, ":root .wm-ubar", "@media (forced-colors: active)"), "border-bottom")).toBe("1px solid CanvasText");
    expect(decl(must(chromeRules, ":root .wm-ubar::before", "@media (forced-colors: active)"), "background")).toBe("CanvasText");
  });
});

describe("the update row's contrast, in both themes (the old button was accent on 20 % accent: 3.8:1 in light)", () => {
  it("the action reads at 4.5:1: ink on the card, the product's secondary button", () => {
    const btn = must(chromeRules, ":root .wm-ubar-btn");
    expect(decl(btn, "background")).toBe("var(--card)");
    expect(decl(btn, "color")).toBe("var(--tx1)");
    for (const theme of ["light", "dark"] as const) {
      const v = parseThemeVars(theme, tokens);
      expect(contrastRatio(v.tx1, v.card), theme).toBeGreaterThanOrEqual(4.5);
    }
  });

  it("failed: the action's red text on the card clears 4.5:1; the message stays in body ink", () => {
    const btn = must(chromeRules, ':root .wm-ubar[data-tone="danger"] .wm-ubar-btn');
    expect(decl(btn, "color")).toBe("var(--danger)");
    for (const theme of ["light", "dark"] as const) {
      const v = parseThemeVars(theme, tokens);
      expect(contrastRatio(v.danger, v.card), theme).toBeGreaterThanOrEqual(4.5);
    }
  });

  it("must update: the text on the accent fill, and the accent text on the white button, clear 4.5:1", () => {
    for (const theme of ["light", "dark"] as const) {
      const v = parseThemeVars(theme, tokens);
      expect(contrastRatio(v["on-accent"], v.accent), theme).toBeGreaterThanOrEqual(4.5);
    }
  });
});

describe("the instruct box over the timeline", () => {
  it("is stacked above the timeline's icons, which scroll under it", () => {
    const project = parse(read("work/wmProject.css"));
    const z = (selector: string) => Number(/z-index:\s*(\d+)/.exec(find(project, selector)!.body)?.[1] ?? 0);
    expect(z(".wm-bar")).toBeGreaterThan(z(".wm-dotbg"));
  });
});
