#!/usr/bin/env node
/**
 * scripts/visual/wm-conversation.mjs — the work-modes conversation (P6) beside the round-9 mockup, light and dark (layer 3, judgement; not a gate).
 *
 *   npm run visual:wm-chat       (builds the renderer first; run it on a Freestyle VM, not on the dev box)
 *
 * Each pair is the app (`?demo&desktop&state=work-chat`: the mockup's Envie conversation as a demo transcript) and `docs/superpowers/specs/work-modes/r9/app.html`
 * driven to the same state, at 1300 × 900. Composites go to .visual-out/wm-chat-<id>-<scheme>.compare.png (app | mockup), the raw halves beside them.
 *
 *   chat, chat-open   the conversation as Envie's project page opens it (so `#n` links, status lines and the artifact card are live), the "N steps" line closed and opened (`#chat`, option A)
 *   chat-tasks        the first status line expanded: the task's number, agent and model (`.st.exp`, `.stbody`)
 *   chat-hl           "Show where it started": the task panel's button pressed, the message ringed (`.me.hl`)
 *   composer-*        the composer region in the states the demo can reach: idle and a / command (`#composer`)
 *
 * Not captured here: the @ typeahead (the demo's file references answer null, so typing `@` crashes the demo composer: a gap of the demo, not of this change), plan mode (the demo box has no `plan` agent, so the chip is not drawn), a turn running, recording, a screenshot waiting, an attachment uploading. Their controls are
 * pinned by the parity test (src/renderer/work/composer.test.tsx), and the running logo by conversation.test.tsx.
 * Also records, per scheme, the geometry the checks in the PR description quote.
 */

import { MOCKUP_R9, appUrl, main, mockupScheme, reporter, shootPage, withBrowser, writePair } from "./wmPairs.mjs";

const MOCKUP = MOCKUP_R9;
const VIEWPORT = { width: 1300, height: 900 };
const { log } = reporter("wm-chat");

const chatUrl = (base) => appUrl(base, "&state=work-chat");

/** What the project's page does when its Conversation tab is chosen, so the conversation knows its project: the rail's Envie, then the tab. */
const openChat = async (page) => {
  await page.waitForSelector('[data-testid="wm-rail-project"][data-slug="envie"]', { state: "visible", timeout: 30_000 });
  await page.locator('[data-testid="wm-rail-project"][data-slug="envie"]').click();
  await page.waitForSelector('[data-screen="wm-project"]', { state: "visible" });
  await page.locator('[data-testid="wm-project-bar"] nav button', { hasText: "Conversation" }).click();
  await page.waitForSelector('[data-testid="wm-steps"]', { state: "visible", timeout: 30_000 });
  await page.waitForSelector(".wm-st", { state: "visible", timeout: 30_000 }); // the tasks' pills (the job store has been read)
  await page.mouse.move(0, 0);
};
const APP_CHAT = { union: ['[data-testid="wm-project-bar"]', ".manta-chat-panel"] };
const TALL = { width: 1300, height: 1500 };
const READY = '[data-testid="wm-rail-project"]';

const typeInto = async (page, selector, text) => {
  const ta = page.locator(selector);
  await ta.click();
  await ta.fill(text);
};

const SPECS = [
  {
    id: "chat",
    viewport: TALL,
    app: { ready: READY, actions: openChat, region: APP_CHAT },
    mock: { hash: "#chat", ready: "main#chat:not([hidden]) .steps", region: "main#chat" },
  },
  {
    id: "chat-open",
    viewport: TALL,
    app: { ready: READY, actions: async (p) => { await openChat(p); await p.locator('[data-testid="wm-steps"] button').first().click(); }, region: APP_CHAT },
    mock: { hash: "#chat", ready: "main#chat:not([hidden]) .steps", region: "main#chat", actions: async (p) => p.locator('main#chat .steps[data-r="1"]').click() },
  },
  {
    id: "chat-tasks",
    viewport: TALL,
    app: { ready: READY, actions: async (p) => { await openChat(p); await p.locator(".wm-st").first().click(); await p.waitForSelector(".wm-st-body", { state: "visible" }); }, region: APP_CHAT },
    mock: { hash: "#chat", ready: "main#chat:not([hidden]) .st", region: "main#chat", actions: async (p) => p.locator('main#chat .st.exp[data-st="2"]').click() },
  },
  {
    id: "chat-hl",
    viewport: TALL,
    app: {
      ready: READY,
      actions: async (p) => {
        await openChat(p);
        await p.locator("button.wm-ref", { hasText: "#210" }).first().click(); // the task panel
        await p.locator("dialog[data-testid='wm-task-panel'][open] button", { hasText: "Show where it started" }).click();
        await p.waitForSelector(".wm-message-hl", { state: "attached", timeout: 5_000 });
      },
      region: APP_CHAT,
    },
    mock: { hash: "#chat", ready: "main#chat:not([hidden]) .steps", region: "main#chat", actions: async (p) => p.evaluate(() => document.getElementById("m0941").classList.add("hl")) },
  },
  {
    id: "composer-idle",
    app: { ready: READY, actions: openChat, region: ".manta-composer" },
    mock: { hash: "#composer", ready: "main#composer:not([hidden]) #cmpStudy .box", region: "#cmpStudy" },
  },
  {
    id: "composer-slash",
    app: { ready: READY, region: ".manta-composer", actions: async (p) => { await openChat(p); await typeInto(p, ".manta-composer textarea", "/re"); } },
    mock: { hash: "#composer", ready: "main#composer:not([hidden]) #cmpStudy .box", region: "#cmpStudy", actions: (p) => p.click('#cstates [data-s="slash"]') },
  },
];

main("wm-chat", () =>
  withBrowser(MOCKUP, async (browser, baseURL) => {
    for (const scheme of ["light", "dark"]) {
      for (const spec of SPECS) {
        const viewport = spec.viewport ?? VIEWPORT;
        const app = await shootPage(browser, { url: chatUrl(baseURL), viewport, scheme, ready: spec.app.ready, actions: spec.app.actions, region: spec.app.region });
        const mock = await shootPage(browser, { url: `${baseURL}/${MOCKUP}${spec.mock.hash}`, viewport, scheme, ready: spec.mock.ready, before: mockupScheme, actions: spec.mock.actions, region: spec.mock.region });
        await writePair(log, `wm-chat-${spec.id}-${scheme}`, app, mock);
      }
    }
  }),
);
