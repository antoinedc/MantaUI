// The one top bar's layout rules (work/wmProject.css, "ONE bar on the Conversation and File explorer tabs"). jsdom loads no stylesheet, so these pin the declarations; what the browser does with them
// (the title cut first, the meter's number gone at 1024 px, nothing wrapping, nothing behind the bar) is `scripts/visual/wm-chrome-electron.cjs`, in the Electron the desktop ships.
//
// The order the person asked for as the bar narrows: the session title is cut with an ellipsis FIRST, then the meter's number collapses into the meter, and the tabs and the controls never wrap.

import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

const css = readFileSync(resolve(process.cwd(), "src/renderer/work/wmProject.css"), "utf8").replace(/\/\*[\s\S]*?\*\//g, "");

type Rule = { query: string | null; selector: string; body: string };

/** Every rule, with the `@container` / `@media` prelude it sits in (one level deep). */
function rules(): Rule[] {
  const out: Rule[] = [];
  const walk = (text: string, query: string | null) => {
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
      if (/^@(container|media)/.test(prelude)) walk(body, prelude);
      else out.push({ query, selector: prelude.replace(/\s+/g, " "), body });
      i = j;
    }
  };
  walk(css, null);
  return out;
}
const all = rules();
const rule = (selector: string, query: string | null = null) => {
  const r = all.find((x) => x.selector === selector && x.query === query);
  if (!r) throw new Error(`no ${query ?? ""} ${selector} rule`);
  return r;
};
const decl = (r: Rule, prop: string) => new RegExp(`(?:^|[;\\s])${prop}\\s*:\\s*([^;]+)`).exec(r.body)?.[1].trim();

describe("the one bar: what shrinks, in what order, and what never wraps", () => {
  it("the bar is a size container, so its own width (not the window's) says when the meter and the crumbs give way", () => {
    expect(decl(rule(".wm-top-project"), "container")).toBe("wm-bar / inline-size");
  });

  it("1. the session title is cut with an ellipsis and is what shrinks: far faster than the branch chip; the project's name and the controls keep their size", () => {
    const title = rule(".wm-top-lead .wm-bar-title");
    expect(decl(title, "flex")).toBe("0 1000 auto");
    expect(decl(title, "overflow")).toBe("hidden");
    expect(decl(title, "text-overflow")).toBe("ellipsis");
    expect(decl(title, "white-space")).toBe("nowrap");
    expect(decl(rule(".wm-top-lead > b"), "flex")).toBe("none"); // the project's name keeps its size (cut only past 16 characters); Chromium gave it a share of the shrinking even at 1 against the title's 1000
    expect(decl(rule(".wm-top-lead > b"), "max-width")).toBe("16ch");
    expect(decl(rule(".wm-top-lead > *, .wm-bar-slot > *"), "flex")).toBe("none"); // the chip, the separator, "Projects /": never shrunk
    expect(decl(rule(".wm-bar-controls"), "flex")).toBe("none");
    // the branch chip gives way after the title, and keeps a floor (it is never pushed out of the lead)
    expect(decl(rule(".wm-top-lead .wm-bar-branch"), "flex")).toBe("0 1 auto");
    expect(decl(rule(".wm-top-lead .wm-bar-branch"), "min-width")).toBe("3rem");
  });

  it("2. then the meter's number collapses into the meter (it is not removed: the tooltip and a screen reader keep it), at a wider bar than the one where the crumbs give way", () => {
    const widthOf = (r: Rule) => Number(/max-width:\s*(\d+)px/.exec(r.query ?? "")![1]);
    const number = all.find((r) => r.selector === ".manta-ctx-pct" && /^@container wm-bar/.test(r.query ?? ""))!;
    const crumbs = all.find((r) => r.selector === ".wm-top-project .wm-crumb" && /^@container wm-bar/.test(r.query ?? ""))!;
    expect(number).toBeTruthy();
    expect(crumbs).toBeTruthy();
    expect(widthOf(number)).toBeGreaterThan(widthOf(crumbs));
    expect(number.body).toContain("clip-path: inset(50%)"); // visually hidden, still in the accessibility tree
    expect(number.body).not.toMatch(/display:\s*none/);
    expect(decl(crumbs, "display")).toBe("none");
    // and at that width the room is made for the tabs: tighter tab padding, a shorter meter bar
    expect(all.some((r) => r.selector === ".wm-top-project .manta-ctx-bar" && r.query === crumbs.query && decl(r, "width") === "2.5rem")).toBe(true);
    expect(all.some((r) => r.selector === ".wm-top-project .wm-seg button" && r.query === crumbs.query && decl(r, "padding") === "4px 6px")).toBe(true);
  });

  it("3. the tabs and the controls never wrap: the bar and the controls are one line, the tabs scroll sideways before they would wrap", () => {
    for (const r of all) if (/\.wm-top-project$|\.wm-bar-controls$|\.wm-seg$/.test(r.selector)) expect(decl(r, "flex-wrap"), `${r.query ?? ""} ${r.selector}`).not.toBe("wrap");
    expect(decl(rule(".wm-bar-controls"), "display")).toBe("flex");
    expect(decl(rule(".wm-top-project .wm-seg"), "flex")).toBe("0 1 auto");
    expect(decl(rule(".wm-top-project .wm-seg"), "min-width")).toBe("0");
    expect(decl(rule(".wm-seg"), "overflow-x")).toBe("auto");
    expect(decl(rule(".wm-top-project", "@media (max-width: 760px)"), "flex-wrap")).toBe("nowrap");
  });

  it("the slots add no box of their own (what a header draws into them is a flex item of the bar), and the controls are never a drag handle", () => {
    expect(decl(rule(".wm-bar-slot"), "display")).toBe("contents");
    expect(decl(rule(".wm-bar-controls"), "-webkit-app-region")).toBe("no-drag");
  });
});

// "Projects /" in this bar can't be pressed, so it keeps the bar's grey; the accent is for the crumbs that are links (the Team, schedule and report pages share `.wm-crumb`).
describe("the breadcrumb's colour", () => {
  const team = readFileSync(resolve(process.cwd(), "src/renderer/work/wmTeam.css"), "utf8").replace(/\/\*[\s\S]*?\*\//g, "");
  const painted = [...team.matchAll(/([^{}]*\.wm-crumb\b[^{}]*)\{([^}]*)\}/g)].filter((m) => /(?:^|[;\s])color\s*:/.test(m[2])).map((m) => m[1].trim());

  it("only a crumb that is a link is painted accent", () => {
    expect(painted).toEqual([".wm-link.wm-crumb"]);
  });
});
