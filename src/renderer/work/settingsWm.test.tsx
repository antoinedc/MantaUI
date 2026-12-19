// @vitest-environment jsdom
//
// Work modes P10, the stylesheet (A10.1 with the switch off, "modals, onboarding and the upgrade screen restyled"). jsdom applies no CSS, so two things can be proved
// here: (1) with the switch off nothing in settingsWm.css can match, because every selector starts with the switch's attribute; (2) every selector that restyles an
// EXISTING surface (the modal panel, its overlay, the full-screen gates) still matches the markup that surface renders, so a retuned class in a component fails here
// instead of silently dropping the restyle. What the rules look like is judged in the browser (scripts/visual/wm-settings.mjs).

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { installMockApi, mount, type Harness } from "../testHarness";
import { ConfirmModal } from "../ConfirmModal";
import { UpgradeGate } from "../UpgradeGate";
import { Onboarding } from "../Onboarding";

const CSS = readFileSync(join(process.cwd(), "src/renderer/work/settingsWm.css"), "utf8").replace(/\/\*[\s\S]*?\*\//g, "");
const PREFIX = ':root[data-ui="wm"]';
// a rule follows the start, a closing brace, or the opening brace of an at-rule block (@media): all three, so no rule is skipped
const rules = [...CSS.matchAll(/(?:^|[{}])\s*([^{}@]+?)\s*\{/g)].map((m) => m[1].trim());
/** A rule's selector list split at its top-level commas (a comma inside :is( … ) belongs to that pseudo-class). */
const splitList = (list: string): string[] => {
  const out: string[] = [];
  let depth = 0;
  let from = 0;
  for (let i = 0; i < list.length; i++) {
    if (list[i] === "(") depth++;
    else if (list[i] === ")") depth--;
    else if (list[i] === "," && depth === 0) {
      out.push(list.slice(from, i).trim());
      from = i + 1;
    }
  }
  out.push(list.slice(from).trim());
  return out;
};
const parts = rules.flatMap(splitList);

describe("settingsWm.css with the switch off", () => {
  it("has rules, and every selector of every rule starts with <html data-ui=\"wm\">, so none can match without the switch", () => {
    expect(parts.length).toBeGreaterThan(40);
    for (const p of parts) expect(p.startsWith(PREFIX), p).toBe(true);
  });

  it("is imported for every window, after the palette", () => {
    const index = readFileSync(join(process.cwd(), "src/renderer/index.css"), "utf8");
    expect(index.indexOf('@import "./tokens-wm.css";')).toBeGreaterThan(-1);
    expect(index.indexOf('@import "./work/settingsWm.css";')).toBeGreaterThan(index.indexOf('@import "./tokens-wm.css";'));
  });

  it("sets no hex colour: every colour is a token, so the approved palette decides", () => {
    const body = CSS.replace(/rgb\(\s*(?:16 40 80|13 20 35)\s*\/[^)]*\)/g, ""); // the two shadow / scrim tints, which the mockup also writes as literals
    expect(body).not.toMatch(/#[0-9a-fA-F]{3,8}\b/);
  });
});

describe("the restyle of existing surfaces still finds its markup", () => {
  let h: Harness | null = null;
  afterEach(() => {
    h?.unmount();
    h = null;
  });
  const own = (p: string) => p.slice(PREFIX.length).trim();
  const found = (sel: string) => document.body.querySelector(sel);

  it("the modal panel, its overlay, the headings, and the full-screen gates all find their markup", async () => {
    const matched = new Set<string>();
    const collect = () => {
      for (const sel of parts.map(own)) if (found(sel)) matched.add(sel);
    };
    installMockApi();
    h = mount(<ConfirmModal open title="Remove this server?" body="x" confirmLabel="Remove" onConfirm={() => {}} onCancel={() => {}} />);
    await h.flush();
    collect();
    h.unmount();
    const view = { kind: "upgrade-box", updating: false, restarting: false, progress: null, error: null } as never;
    h = mount(<UpgradeGate view={view} onUpgradeBox={() => {}} onRetry={() => {}} onRollback={() => {}} />);
    await h.flush();
    collect();
    h.unmount();
    h = mount(<Onboarding onDone={() => {}} />);
    await h.flush();
    collect();
    // every selector that is not about Settings' own markup (`.wm-*`) has to match something one of those surfaces renders
    const existing = parts.map(own).filter((p) => !/\.wm-/.test(p));
    expect(existing.length).toBeGreaterThanOrEqual(6);
    for (const sel of existing) expect(matched.has(sel), sel).toBe(true);
  });
});
