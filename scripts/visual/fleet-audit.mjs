#!/usr/bin/env node
/**
 * scripts/visual/fleet-audit.mjs — before/after captures of the Fleet page on the SYNTHETIC audit box
 * (docs/superpowers/specs/2026-12-05-fleet-layout-and-chat-cleanup.md §8).
 *
 * Boots the built demo renderer on `?demo&state=agents&scenario=audit` (10 projects, 2 decisions, 3 running tasks), answers the request
 * reads from the same synthetic fixture the acceptance tests use (50 requests over 4 scopes, 12 of the first 20 in the Box scope; or 500
 * with --requests 500), and captures the Fleet pane wide and narrow, light and dark. It also prints, as JSON, what is on the page:
 * how many blocks of each kind, where the decisions sit, and the page height — the numbers the before/after comparison is made of.
 * Nothing is read from a live box; no request leaves this machine (the made-up host below only ever resolves to the local static server, and every request call
 * is answered here).
 *
 *   npm run build && node scripts/visual/fleet-audit.mjs --out .visual-out/fleet-audit --label after [--requests 50]
 */

import { chromium } from "playwright";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { LAUNCH_OPTIONS, RENDERER_DIR, ROOT, preparePage, startStaticServer } from "./harness.mjs";
import { AUDIT_CAPABILITIES, HISTORICAL_MARKER, auditRequestRead, auditRequests } from "../../src/renderer/agents/fleetAudit.fixture.mjs";

const args = process.argv.slice(2);
const flag = (name, fallback) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 && args[i + 1] ? args[i + 1] : fallback;
};
const OUT = resolve(flag("out", join(ROOT, ".visual-out", "fleet-audit")));
const LABEL = flag("label", "run");
const REQUESTS = Number(flag("requests", "50"));
// The request client finds its box from the page's own origin when that is not a loopback name (serverBase()); the demo page is served from a
// made-up host name that Chromium maps to the local static server, so no localStorage pairing is needed (and none would keep the demo shell).
const HOST = "audit.test";
const VIEWPORTS = [
  { id: "wide", width: 1440, height: 1500 },
  { id: "narrow", width: 700, height: 2400 },
];

mkdirSync(OUT, { recursive: true });
// The demo pins the renderer's clock to the fixture anchor (main.tsx: pinDemoClock(DEMO_T0)); the request rows are drawn against the same instant.
const T0 = Number(readFileSync(join(ROOT, "src/renderer/api/demoFixture.ts"), "utf8").match(/DEMO_T0 = ([\d_]+)/)?.[1]?.replaceAll("_", ""));
if (!Number.isFinite(T0)) throw new Error("couldn't read DEMO_T0 from demoFixture.ts");
const rows = auditRequests({ requests: REQUESTS, now: T0 });

/** Answers every call the page makes to the pretend box; refuses anything it doesn't know so nothing is silently invented. */
async function answerBox(route) {
  const url = new URL(route.request().url());
  const channel = decodeURIComponent(url.pathname.replace(/^\/rpc\//, ""));
  const input = JSON.parse(route.request().postData() ?? "{}").args?.[0] ?? {};
  const result =
    channel === "requests:capabilities" ? AUDIT_CAPABILITIES
    : channel === "requests:list" ? auditRequestRead(rows, { limit: input.limit ?? 20, now: T0 })
    : null;
  if (!result) return route.fulfill({ status: 404, contentType: "application/json", body: JSON.stringify({ error: `unknown rpc channel ${channel}` }) });
  return route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ result }) });
}

/** What is on the page, measured in the browser. */
const measure = () => {
  const column = document.querySelector('[data-testid="fleet-column"]');
  const text = column?.textContent ?? "";
  const first = (sel) => document.querySelector(sel);
  const top = (el) => (el ? Math.round(el.getBoundingClientRect().top - column.getBoundingClientRect().top + column.scrollTop) : null);
  const decisions = first('[data-testid="fleet-decisions"]') ?? first('[data-testid="fleet-needs-card"]');
  const firstProject = first('[data-testid="fleet-project"]');
  const requestBlocks = column ? column.querySelectorAll("article, .request-card, .request-row").length : 0;
  return {
    projectBlocks: document.querySelectorAll('[data-testid="fleet-project"]').length,
    quietRows: document.querySelectorAll('[data-testid="fleet-quiet-row"]').length,
    outcomeParagraphs: document.querySelectorAll('[data-testid="fleet-outcome"]').length,
    requestBlocks,
    requestSectionHeading: [...(column?.querySelectorAll("h2") ?? [])].some((h) => h.textContent === "Requests"),
    historicalAskVisible: text.includes("__MARKER__"),
    decisionsTop: top(decisions),
    firstProjectTop: top(firstProject),
    decisionsBeforeFirstProject: decisions && firstProject ? !!(decisions.compareDocumentPosition(firstProject) & Node.DOCUMENT_POSITION_FOLLOWING) : null,
    contentHeight: column ? Math.round(column.scrollHeight) : null,
    twoColumns: firstProject ? [...firstProject.querySelectorAll('[data-testid="fleet-summary"], [data-testid="fleet-working"]')].map((el) => Math.round(el.getBoundingClientRect().left)) : [],
  };
};

const { server, baseURL } = await startStaticServer({ "/app": RENDERER_DIR, "/": ROOT });
const pageOrigin = baseURL.replace("127.0.0.1", HOST);
const browser = await chromium.launch({ ...LAUNCH_OPTIONS, args: [...LAUNCH_OPTIONS.args, `--host-resolver-rules=MAP ${HOST} 127.0.0.1`] });
const report = { label: LABEL, requests: REQUESTS, shots: [] };
try {
  for (const scheme of ["light", "dark"]) {
    for (const vp of VIEWPORTS) {
      const context = await browser.newContext({ viewport: { width: vp.width, height: vp.height }, colorScheme: scheme });
      const page = await context.newPage();
      // what the desktop's preload advertises for the private viewer, so a result link that can work is drawn
      // (a Proxy: the app calls other bridges the demo never has; a subscription (on…) answers an unsubscribe function, everything else a resolved promise)
      await page.addInitScript(() => {
        // The desktop app runs from a secure origin; this plain-http stand-in is not one, so crypto.randomUUID (which the page before the redesign calls) is missing: supply it.
        if (!crypto.randomUUID) crypto.randomUUID = () => "10000000-1000-4000-8000-100000000000".replace(/[018]/g, (c) => (Number(c) ^ (crypto.getRandomValues(new Uint8Array(1))[0] & (15 >> (Number(c) / 4)))).toString(16));
        const bridge = { requestViewerGuard: true };
        window.__mantaPreload = new Proxy(bridge, { get: (t, k) => (k in t ? t[k] : typeof k === "string" && k.startsWith("on") ? () => () => {} : () => Promise.resolve()) });
      });
      await page.route("**/rpc/requests%3A*", answerBox);
      page.on("pageerror", (e) => process.stderr.write(`[pageerror] ${e.message}\n`));
      try {
      await preparePage(page, {
        url: `${pageOrigin}/app/index.html?demo&state=agents&scenario=audit&desktop`,
        readySelector: '[data-screen="session"]',
        finalSelector: '[data-testid="fleet-column"]',
        actions: async (p) => {
          await p.locator('[data-testid="agents-nav-fleet"]').click();
          await p.waitForSelector('[data-testid="fleet-column"]', { state: "visible" });
          await p.waitForSelector('[data-testid="fleet-project"], [data-testid="fleet-group"]', { state: "visible" });
          // the request read is answered asynchronously: wait until it has landed (cards before, outcome sentences after) or settled empty
          await p.waitForFunction(() => document.querySelector(".request-card, [data-testid=\"fleet-outcome\"]") || document.querySelector('[data-testid="fleet-quiet-row"]'), null, { timeout: 15_000 });
          await p.mouse.move(0, 0);
        },
      });
      } catch (e) {
        // leave what the page looked like, so a failed capture can be read instead of guessed at
        await page.screenshot({ path: join(OUT, `debug-${LABEL}-${vp.id}-${scheme}.png`) }).catch(() => {});
        writeFileSync(join(OUT, `debug-${LABEL}-${vp.id}-${scheme}.txt`), await page.evaluate(() => document.body.innerText).catch(() => ""));
        throw e;
      }
      const metrics = await page.evaluate(`(${measure.toString().replace("__MARKER__", HISTORICAL_MARKER)})()`);
      const file = `${LABEL}-${REQUESTS}-${vp.id}-${scheme}.png`;
      await page.locator(".manta-agents-fleet").screenshot({ path: join(OUT, file) });
      // the same page at its full height (what a person scrolls through), capped so a page that grows with history still produces one file
      await page.setViewportSize({ width: vp.width, height: Math.min(Math.max(vp.height, (metrics.contentHeight ?? 0) + 160), 14_000) });
      await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
      await page.locator(".manta-agents-fleet").screenshot({ path: join(OUT, file.replace(".png", "-full.png")) });
      report.shots.push({ file, viewport: vp.id, scheme, metrics });
      await context.close();
    }
  }
} finally {
  await browser.close();
  server.close();
}
writeFileSync(join(OUT, `${LABEL}-${REQUESTS}.json`), JSON.stringify(report, null, 2));
process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
