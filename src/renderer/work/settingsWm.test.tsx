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
const rules = [...CSS.matchAll(/(?:^|\})\s*([^{}@]+?)\s*\{/g)].map((m) => m[1].trim());
const parts = rules.flatMap((r) => r.split(",").map((p) => p.trim()));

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

  it("sets no colour literal: every colour is a token, so the approved palette decides", () => {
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
  const matching = (needle: RegExp) => parts.filter((p) => needle.test(p)).map(own);
  const found = (sel: string) => document.body.querySelector(sel);

  it("the modal panel, its overlay and its heading", async () => {
    installMockApi();
    h = mount(<ConfirmModal open title="Remove this server?" body="x" confirmLabel="Remove" onConfirm={() => {}} onCancel={() => {}} />);
    await h.flush();
    const sels = matching(/bg-bg-elev|bg-black|\[role="dialog"\]\[aria-modal="true"\] h[23]/);
    expect(sels.length).toBeGreaterThanOrEqual(3);
    for (const s of sels) expect(found(s), s).toBeTruthy();
  });

  it("the full-screen gates: the upgrade screen and onboarding share one frame", async () => {
    installMockApi();
    const view = { kind: "upgrade-box", updating: false, restarting: false, progress: null, error: null } as never;
    h = mount(<UpgradeGate view={view} onUpgradeBox={() => {}} onRetry={() => {}} onRollback={() => {}} />);
    await h.flush();
    const sels = matching(/\.fixed\.inset-0\.z-50/);
    expect(sels.length).toBeGreaterThanOrEqual(3);
    for (const s of sels) expect(found(s), `upgrade: ${s}`).toBeTruthy();
    h.unmount();
    h = mount(<Onboarding onDone={() => {}} />);
    await h.flush();
    for (const s of sels.filter((x) => !/tracking-tight/.test(x))) expect(found(s), `onboarding: ${s}`).toBeTruthy();
  });
});
