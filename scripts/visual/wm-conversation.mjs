#!/usr/bin/env node
/**
 * scripts/visual/wm-conversation.mjs — the work-modes conversation (P6, first PR) beside the round-9 mockup, light and dark (layer 3, judgement; not a gate).
 *
 *   npm run visual:wm-chat       (builds the renderer first; run it on a Freestyle VM, not on the dev box)
 *
 * Each pair is the app (`?demo&desktop&state=work-chat&ui=wm`: the mockup's Envie conversation as a demo transcript) and `docs/superpowers/specs/work-modes/r9/app.html`
 * driven to the same state, at 1300 × 900. Composites go to .visual-out/wm-chat-<id>-<scheme>.compare.png (app | mockup), the raw halves beside them.
 *
 *   chat, chat-open   the conversation, the "N steps" line closed and opened (`#chat`, option A)
 *   composer-*        the composer region in the states the demo can reach: idle, a / command, plan mode (`#composer`)
 *
 * Not captured here: the @ typeahead (the demo's file references answer null, so typing `@` crashes the demo composer: a gap of the demo, not of this change), a turn running, recording, a screenshot waiting, an attachment uploading. Their controls are
 * pinned by the parity test (src/renderer/work/composer.test.tsx), and the running logo by conversation.test.tsx.
 * Also records, per scheme, the geometry the checks in the PR description quote.
 */

import { chromium } from "playwright";
import { existsSync, mkdirSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { LAUNCH_OPTIONS, RENDERER_DIR, ROOT, preparePage, startStaticServer } from "./harness.mjs";
import { writeComposite } from "./composite.mjs";

const OUT_DIR = join(ROOT, ".visual-out");
const MOCKUP = "docs/superpowers/specs/work-modes/r9/app.html";
const VIEWPORT = { width: 1300, height: 900 };
const log = (m) => process.stdout.write(`[visual:wm-chat] ${m}\n`);

const appUrl = (base) => `${base}/app/index.html?demo&desktop&state=work-chat&ui=wm`;
/** The mockup is drawn light-dark() under a fixed `color-scheme: light`; follow the capture's scheme like its own toggle does. */
const mockupScheme = (page) =>
  page.evaluate(() => {
    document.documentElement.style.colorScheme = matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light";
  });

const typeInto = async (page, selector, text) => {
  const ta = page.locator(selector);
  await ta.click();
  await ta.fill(text);
};

const SPECS = [
  {
    id: "chat",
    app: { ready: '[data-testid="wm-steps"]', region: "body" },
    mock: { hash: "#chat", ready: "main#chat:not([hidden]) .steps", region: "main#chat" },
  },
  {
    id: "chat-open",
    app: { ready: '[data-testid="wm-steps"]', region: "body", actions: async (p) => p.locator('[data-testid="wm-steps"] button').first().click() },
    mock: { hash: "#chat", ready: "main#chat:not([hidden]) .steps", region: "main#chat", actions: async (p) => p.locator('main#chat .steps[data-r="1"]').click() },
  },
  {
    id: "composer-idle",
    app: { ready: ".manta-composer textarea", region: ".manta-composer" },
    mock: { hash: "#composer", ready: "main#composer:not([hidden]) #cmpStudy .box", region: "#cmpStudy" },
  },
  {
    id: "composer-slash",
    app: { ready: ".manta-composer textarea", region: ".manta-composer", actions: (p) => typeInto(p, ".manta-composer textarea", "/re") },
    mock: { hash: "#composer", ready: "main#composer:not([hidden]) #cmpStudy .box", region: "#cmpStudy", actions: (p) => p.click('#cstates [data-s="slash"]') },
  },
  {
    id: "composer-plan",
    app: { ready: ".manta-plan-toggle", region: ".manta-composer", actions: (p) => p.locator(".manta-plan-toggle").click() },
    mock: { hash: "#composer", ready: "main#composer:not([hidden]) #cmpStudy .box", region: "#cmpStudy", actions: (p) => p.click('#cstates [data-s="plan"]') },
  },
];

async function main() {
  if (!existsSync(join(RENDERER_DIR, "index.html"))) throw new Error(`no built renderer at ${RENDERER_DIR}: run \`npm run build\` first`);
  if (!existsSync(join(ROOT, MOCKUP))) throw new Error(`missing mockup ${MOCKUP}`);
  mkdirSync(OUT_DIR, { recursive: true });
  const { server, baseURL } = await startStaticServer({ "/app": RENDERER_DIR, "/": ROOT });
  const browser = await chromium.launch(LAUNCH_OPTIONS);
  try {
    for (const scheme of ["light", "dark"]) {
      for (const spec of SPECS) {
        const shoot = async (url, o, isMock) => {
          const context = await browser.newContext({ viewport: VIEWPORT, deviceScaleFactor: 1, reducedMotion: "reduce", colorScheme: scheme });
          const page = await context.newPage();
          const errors = [];
          page.on("pageerror", (e) => errors.push(String(e)));
          page.on("console", (m) => m.type() === "error" && errors.push(`console: ${m.text()}`));
          try {
            await preparePage(page, {
              url,
              readySelector: o.ready,
              actions: async (p) => {
                if (isMock) await mockupScheme(p);
                if (o.actions) await o.actions(p);
                await p.waitForTimeout(250);
              },
            });
            const loc = page.locator(o.region);
            return { png: await loc.screenshot(), box: await loc.boundingBox() };
          } catch (e) {
            throw new Error(`${e?.message ?? e}\n  page errors: ${errors.join(" | ") || "none"}`);
          } finally {
            await context.close();
          }
        };
        const app = await shoot(appUrl(baseURL), spec.app, false);
        const mock = await shoot(`${baseURL}/${MOCKUP}${spec.mock.hash}`, spec.mock, true);
        const stem = `wm-chat-${spec.id}-${scheme}`;
        await writeFile(join(OUT_DIR, `${stem}.app.png`), app.png);
        await writeFile(join(OUT_DIR, `${stem}.mockup.png`), mock.png);
        await writeComposite(app.png, mock.png, join(OUT_DIR, `${stem}.compare.png`));
        log(`${stem}: app ${Math.round(app.box.width)}×${Math.round(app.box.height)} · mockup ${Math.round(mock.box.width)}×${Math.round(mock.box.height)}  → .visual-out/${stem}.compare.png`);
      }
    }
  } finally {
    await browser.close();
    server.close();
  }
}

main().catch((e) => {
  process.stderr.write(`[visual:wm-chat] FAILED: ${e?.stack ?? e}\n`);
  process.exit(1);
});
