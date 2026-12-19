#!/usr/bin/env node
/**
 * scripts/visual/wm-settings.mjs — work modes P10, layer 3 (judgement): every Settings section of the app, beside the same section of the round-9 mockup
 * (docs/superpowers/specs/work-modes/r9/app.html, `#settings`, round 8), light and dark.
 *
 *   npm run visual:wm-settings            (builds the renderer first; run it on a Freestyle VM, not on the dev box)
 *   node scripts/visual/wm-settings.mjs --only accounts,models   (a subset, no build)
 *
 * The app side is the demo (`?demo&desktop&ui=wm`: the switch is on, the demo box answers `work-reads-1`), Settings opened by the same
 * `manta-open-settings` event the app's own "Manage models…" links use. Composites go to .visual-out/wm-settings-<section>-<scheme>.compare.png
 * (app left, mockup right). A second pass captures the app with the switch OFF (no `ui=wm`) to .visual-out/wm-settings-<section>-<scheme>.off.png, so the
 * "off = today" claim can be diffed against a build of main.
 */

import { chromium } from "playwright";
import { existsSync, mkdirSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { LAUNCH_OPTIONS, RENDERER_DIR, ROOT, preparePage, startStaticServer } from "./harness.mjs";
import { writeComposite } from "./composite.mjs";

const OUT_DIR = join(ROOT, ".visual-out");
const MOCKUP = "docs/superpowers/specs/work-modes/r9/app.html";
const VIEWPORT = { width: 1300, height: 1250 };
const SETTINGS = '[role="dialog"][aria-labelledby="settings-title"]';

/** The mockup's section ids are the app's section ids (general, box, accounts, models, background, sessions, knowledge, research, files, extensions, secrets, voice). */
const SECTIONS = ["general", "box", "accounts", "models", "background", "sessions", "knowledge", "research", "files", "extensions", "secrets", "voice"];

const log = (m) => process.stdout.write(`[visual:wm-settings] ${m}\n`);
const results = [];
const check = (name, ok, detail = "") => {
  results.push({ name, ok });
  log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
};

/** What only a real cascade can say about the panel on screen: the one row pattern's geometry, the cards, and that the switch off is untouched. */
const measure = (page) =>
  page.evaluate(() => {
    const root = document.querySelector('[role="dialog"][aria-labelledby="settings-title"]');
    const panel = root.querySelector('[role="tabpanel"]');
    const rows = Array.from(root.querySelectorAll(".wm-srow"));
    const sideways = []; // a row whose control is not to the right of its label
    for (const r of rows) {
      const lab = r.querySelector(".wm-slab")?.getBoundingClientRect();
      const ctl = r.querySelector(".wm-sctl");
      const c = ctl?.getBoundingClientRect();
      if (lab && c && c.width > 0 && c.left < lab.right - 1) sideways.push(r.querySelector(".wm-sname")?.textContent?.trim());
    }
    const cards = Array.from(root.querySelectorAll(".wm-card"));
    return {
      wmSet: root.classList.contains("wm-set"),
      rows: rows.length,
      sideways,
      cards: cards.length,
      cardRadius: cards[0] ? getComputedStyle(cards[0]).borderRadius : null,
      cardBg: cards[0] ? getComputedStyle(cards[0]).backgroundColor : null,
      overflowing: cards.filter((c) => c.scrollWidth > c.clientWidth + 1).length,
      h1: root.querySelector(".wm-set-h1")?.textContent ?? null,
      panelBg: getComputedStyle(root).backgroundColor,
      tabSelectedBg: getComputedStyle(root.querySelector('[role="tab"][aria-selected="true"]')).backgroundColor,
      // the Background work link scrolls to this: it has to be a box (display: contents has none)
      anchorDisplay: root.querySelector("#background-work") ? getComputedStyle(root.querySelector("#background-work")).display : null,
      pageOverflowX: document.documentElement.scrollWidth > window.innerWidth,
      inPanelOverflow: panel ? panel.scrollWidth > panel.clientWidth + 1 : false,
    };
  });

const only = (() => {
  const i = process.argv.indexOf("--only");
  return i >= 0 ? process.argv[i + 1].split(",") : null;
})();

/**
 * What the demo box does not have: connected subscriptions with usage and seats, a custom endpoint that needs prices, and a background-work budget. Installed on
 * `window.api` as the demo installs it (an init script wraps the value the app defines, so every read of the page sees the fixture from boot; the same data the
 * mockup draws, in the shapes the real reads answer). Nothing of this is in the app: the fixture is the capture's own.
 */
function installAccountsFixture(now) {
  const H = 3600_000;
  const define = Object.defineProperty;
  Object.defineProperty = function (o, k, d) {
    if (o === window && k === "api" && d && "value" in d && d.value) d = { ...d, value: wrap(d.value) };
    return define.call(this, o, k, d);
  };
  const wrap = (real) => {
  const win = (kind, label, pct, tone, resetsAt) => ({ kind, label, pct, tone, resetsAt });
  const claudeWins = [win("session", "5-hour window", 42, "under", now + 3 * H), win("weekly", "This week", 61, "under", now + 62 * H)];
  const seat = (id, label, email, live, pcts) => ({
    id, label, email, status: "ok", live, load: pcts[0], fetchedAt: now, conversations: live ? 5 : 3,
    windows: [win("session", "5-hour window", pcts[0], "under", now + 3 * H), win("weekly", "This week", pcts[1], "under", now + 62 * H)],
  });
  const claudeView = {
    provider: "claude", mode: "auto", activeSeatId: null, routingActive: true, nextSeatId: "s2",
    accounts: [
      { id: "a1", label: "Work login", orgName: null, plan: "Max 20x", seats: [seat("s1", "Work login", "dev@envie.example", true, [42, 61])] },
      { id: "a2", label: "Personal login", orgName: null, plan: "Max 20x", seats: [seat("s2", "Personal login", "me@example.com", false, [18, 33])] },
    ],
  };
  const overrides = {
    getServerVersion: async () => ({ ...(await real.getServerVersion()), capabilities: ["transcript-runs-1", "work-reads-1", "needs-context-1", "accounts-copy-1"] }),
    apiVersion: async () => ({ ...(await real.getServerVersion()), capabilities: ["transcript-runs-1", "work-reads-1", "needs-context-1", "accounts-copy-1"] }),
    opencodeProviderAuth: async () => ({
      action: "status",
      providers: [
        { id: "anthropic", label: "Anthropic", plan: "Claude subscription · Max 20x", console: null, docs: "", connected: true },
        { id: "openai", label: "OpenAI", plan: "ChatGPT Pro · Codex plan", console: null, docs: "", connected: true },
        { id: "google", label: "Google", plan: "Gemini", console: null, docs: "", connected: false },
      ],
    }),
    opencodeGetProviders: async () => [{ id: "voskaai", name: "VoskaAI", baseURL: "https://api.voska.example/v1", hasApiKey: true, enabledModels: ["voska-large", "voska-small", "voska-mini"] }],
    accountHealth: async () => ({ providers: {}, endpoints: {} }),
    accountsRowStates: async () => ({
      rows: {
        anthropic: { text: "In use", tone: "ok", control: "disconnect", registerLine: null },
        openai: { text: "At its limit until Mon 21 Dec 23:02", tone: "warn", control: "disconnect", registerLine: null },
        google: { text: "Not connected", tone: "quiet", control: "connect", registerLine: null },
        voskaai: { text: "Auto needs prices for 2 models", tone: "quiet", control: "none", registerLine: "Last probe passed 12 min ago" },
      },
    }),
    usageList: async () => [
      { provider: "claude", providerIDs: ["anthropic"], planLabel: "Max 20x", windows: claudeWins, fetchedAt: now },
      { provider: "codex", providerIDs: ["openai"], planLabel: "Pro", windows: [win("weekly", "This week", 100, "over", now + 40 * H)], fetchedAt: now },
    ],
    // the Extensions section reads these; the demo answers null, which that section does not take
    opencodeReferences: async () => [{ name: "docs", path: "../docs", description: "Product docs" }],
    pluginsRegistry: async () => [{ name: "deploy-check", description: "Checks a deploy", valid: true, stepCount: 3, timeoutMs: 60000, inputs: [] }],
    forgeRulesList: async () => [{ repoKey: "acme/envie", valid: true, ruleCount: 2 }],
    forgeStatus: async () => ({ connected: true, valid: true, login: "dev" }),
    accountsList: async () => ({ providers: [claudeView] }),
    backgroundStatus: async () => ({
      level: "normal", dailyCapUsd: 20, runWhenBusy: true,
      payg: { providers: ["VoskaAI"], usdToday: 7.4, usdMonth: 112.5 },
      plans: [{ adapter: "claude", planLabel: "Max 20x", fallback: false, windows: [], paused: null }],
      waitingBatch: [], byWork: [],
    }),
  };
    return new Proxy(real, { get: (t, p) => (Object.hasOwn(overrides, p) ? overrides[p] : t[p]) });
  };
}

async function shootApp(browser, baseURL, { scheme, section, on }) {
  const context = await browser.newContext({ viewport: VIEWPORT, deviceScaleFactor: 1, reducedMotion: "reduce", colorScheme: scheme });
  await context.addInitScript(installAccountsFixture, Date.now());
  const page = await context.newPage();
  const errors = [];
  page.on("pageerror", (e) => errors.push(String(e)));
  page.on("console", (m) => m.type() === "error" && errors.push(`console: ${m.text().slice(0, 300)}`));
  try {
    await preparePage(page, {
      url: `${baseURL}/app/index.html?demo&desktop${on ? "&ui=wm" : ""}`,
      readySelector: "#root *",
      finalSelector: SETTINGS,
      actions: async (p) => {
        // the demo box has answered its capability list (so the switch is on) before Settings is asked for
        await p.evaluate(async (s) => {
          await window.api.apiVersion?.();
          await new Promise((r) => setTimeout(r, 400));
          
          window.dispatchEvent(new CustomEvent("manta-open-settings", { detail: { section: s } }));
        }, section);
      },
    });
    await page.waitForSelector(`#tab-${section}[aria-selected="true"]`, { timeout: 10_000 });
    await page.waitForFunction(() => !document.querySelector('[aria-label^="Loading"]'), null, { timeout: 15_000 }).catch(() => {});
    if (on) await page.waitForSelector('html[data-ui="wm"]', { state: "attached" });
    const m = await measure(page);
    const tag = `${section}/${scheme}/${on ? "on" : "off"}`;
    if (on) {
      check(`${tag}: the window is the work-modes Settings and names the section`, m.wmSet && m.h1 !== null);
      check(`${tag}: every row has its control to the right of its label`, m.sideways.length === 0, m.sideways.join(", "));
      check(`${tag}: a card has the 12px hairline frame`, m.cards === 0 || m.cardRadius === "12px", `${m.cards} cards, radius ${m.cardRadius}`);
      if (section === "background") check(`${tag}: the Background work anchor is a real box`, m.anchorDisplay !== null && m.anchorDisplay !== "contents", String(m.anchorDisplay));
      check(`${tag}: nothing overflows its card or the panel sideways`, m.overflowing === 0 && !m.inPanelOverflow, `${m.overflowing} cards`);
    } else {
      check(`${tag}: switch off, no work-modes hook is on the window`, !m.wmSet && m.rows === 0 && m.cards === 0);
    }
    const png = await page.locator(SETTINGS).screenshot();
    if (errors.length) log(`page errors on ${section}/${scheme}: ${errors.join(" | ")}`);
    return png;
  } catch (e) {
    log(`${section}/${scheme}/${on ? "on" : "off"} failed; page errors: ${errors.join(" | ") || "none"}`);
    throw e;
  } finally {
    await context.close();
  }
}

async function shootMockup(browser, baseURL, { scheme, section }) {
  const context = await browser.newContext({ viewport: VIEWPORT, deviceScaleFactor: 1, reducedMotion: "reduce", colorScheme: scheme });
  const page = await context.newPage();
  try {
    await preparePage(page, {
      url: `${baseURL}/${MOCKUP}#settings`,
      readySelector: "main.screen:not([hidden])",
      finalSelector: "main.screen:not([hidden])",
      actions: async (p) => {
        await p.evaluate((s) => {
          document.documentElement.style.colorScheme = matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light";
          window.setSec(s);
        }, section);
      },
    });
    return await page.screenshot();
  } finally {
    await context.close();
  }
}

/** A modal opened from Settings ("Reset all settings…"): with the switch on its panel is the card surface with the 12px hairline frame; off it is today's. */
async function modalCheck(browser, baseURL, on) {
  const context = await browser.newContext({ viewport: VIEWPORT, reducedMotion: "reduce", colorScheme: "light" });
  const page = await context.newPage();
  try {
    await preparePage(page, {
      url: `${baseURL}/app/index.html?demo&desktop${on ? "&ui=wm" : ""}`,
      readySelector: "#root *",
      finalSelector: SETTINGS,
      actions: async (p) => {
        await p.evaluate(async () => {
          await window.api.apiVersion?.();
          await new Promise((r) => setTimeout(r, 400));
          window.dispatchEvent(new CustomEvent("manta-open-settings", { detail: { section: "general" } }));
        });
      },
    });
    await page.getByRole("button", { name: "Reset all settings…" }).click();
    const panel = page.locator('[role="dialog"][aria-label="Reset all settings?"]');
    await panel.waitFor({ state: "visible" });
    // the panel fades in (the modal's own tween): measure and shoot it settled
    await page.waitForFunction(() => getComputedStyle(document.querySelector('[role="dialog"][aria-label="Reset all settings?"]')).opacity === "1");
    const r = await page.evaluate(() => {
      const p = document.querySelector('[role="dialog"][aria-label="Reset all settings?"]');
      const cs = getComputedStyle(p);
      const probe = document.createElement("div");
      probe.style.background = "var(--card)";
      document.body.append(probe);
      const card = getComputedStyle(probe).backgroundColor;
      probe.remove();
      return { bg: cs.backgroundColor, card, radius: cs.borderRadius, shadow: cs.boxShadow !== "none" };
    });
    if (on) check("modal (switch on): the panel is the card surface with a 12px frame and a shadow", r.bg === r.card && r.radius === "12px" && r.shadow, JSON.stringify(r));
    else check("modal (switch off): the panel is today's (not the card surface)", r.bg !== r.card, JSON.stringify(r));
    await page.screenshot({ path: join(OUT_DIR, `wm-settings-modal-${on ? "on" : "off"}.png`) });
  } finally {
    await context.close();
  }
}

/** The upgrade screen (a full-screen gate; the demo's `upgrade-failed` state): with the switch on its heading is the approved 22px, off it is today's. */
async function gateCheck(browser, baseURL, on, scheme) {
  const context = await browser.newContext({ viewport: { width: 1300, height: 900 }, reducedMotion: "reduce", colorScheme: scheme });
  const page = await context.newPage();
  try {
    await preparePage(page, {
      url: `${baseURL}/app/index.html?demo&desktop&state=upgrade-failed${on ? "&ui=wm" : ""}`,
      readySelector: '[data-testid="upgrade-gate"]',
      finalSelector: '[data-testid="upgrade-gate"] h2',
    });
    if (on) await page.waitForSelector('html[data-ui="wm"]', { state: "attached", timeout: 10_000 });
    const r = await page.evaluate(() => {
      const h2 = document.querySelector('[data-testid="upgrade-gate"] h2');
      const cs = getComputedStyle(h2);
      return { size: cs.fontSize, weight: cs.fontWeight, bg: getComputedStyle(document.querySelector('[data-testid="upgrade-gate"]')).backgroundColor };
    });
    if (on) check(`upgrade screen (${scheme}, switch on): the heading is 22px at the approved weight`, r.size === "22px" && r.weight === "620", JSON.stringify(r));
    else check(`upgrade screen (${scheme}, switch off): the heading is today's`, r.size !== "22px", JSON.stringify(r));
    await page.screenshot({ path: join(OUT_DIR, `wm-settings-upgrade-${scheme}-${on ? "on" : "off"}.png`) });
  } finally {
    await context.close();
  }
}

async function main() {
  if (!existsSync(join(RENDERER_DIR, "index.html"))) throw new Error(`no built renderer at ${RENDERER_DIR}: run \`npm run build\` first`);
  mkdirSync(OUT_DIR, { recursive: true });
  const { server, baseURL } = await startStaticServer({ "/app": RENDERER_DIR, "/": ROOT });
  const browser = await chromium.launch(LAUNCH_OPTIONS);
  try {
    for (const scheme of ["light", "dark"]) {
      for (const section of SECTIONS) {
        if (only && !only.includes(section)) continue;
        const stem = `wm-settings-${section}-${scheme}`;
        const app = await shootApp(browser, baseURL, { scheme, section, on: true });
        const mock = await shootMockup(browser, baseURL, { scheme, section });
        await writeFile(join(OUT_DIR, `${stem}.app.png`), app);
        await writeFile(join(OUT_DIR, `${stem}.mockup.png`), mock);
        await writeComposite(app, mock, join(OUT_DIR, `${stem}.compare.png`));
        const off = await shootApp(browser, baseURL, { scheme, section, on: false });
        await writeFile(join(OUT_DIR, `${stem}.off.png`), off);
        log(`${stem} → .visual-out/${stem}.compare.png`);
      }
    }
    await modalCheck(browser, baseURL, true);
    await modalCheck(browser, baseURL, false);
    for (const scheme of ["light", "dark"]) for (const on of [true, false]) await gateCheck(browser, baseURL, on, scheme);
  } finally {
    await browser.close();
    server.close();
  }
  const failed = results.filter((r) => !r.ok);
  log(`${results.length - failed.length}/${results.length} checks passed`);
  if (failed.length) {
    for (const f of failed) log(`FAILED: ${f.name}`);
    process.exit(1);
  }
}

main().catch((e) => {
  process.stderr.write(`[visual:wm-settings] FAILED: ${e?.stack ?? e}\n`);
  process.exit(1);
});
