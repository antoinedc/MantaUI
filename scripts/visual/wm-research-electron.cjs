// scripts/visual/wm-research-electron.cjs — a research report's Read panel in the Electron the desktop ships (31, Chromium 126): HTML artifacts step 3 (research artifacts).
//
//   xvfb-run -a -s "-screen 0 1600x1000x24" <electron binary> --no-sandbox scripts/visual/wm-research-electron.cjs
//   (after `npm run build`; on a Freestyle VM as wm-pages-electron.cjs; needs xvfb + the libs of wm-chrome-electron.cjs's header)
//   CHECK_OUT=<dir>   where the screenshots go (default .visual-out)
//
// The app is the demo (`?demo&desktop&wmresearch`): Envie's Artifacts tab has a research report with its library entry. In light and dark it opens Read on it and shoots the panel (side, then expanded:
// `wm-research-read-{side,expanded,expanded-library,side-library}-{light,dark}.png`) and checks what only a real browser can say: the row says "Research · 6 sources", the markdown is rendered (a table, no executed or drawn raw HTML), the
// Research library block is there with its findings, quotes and links, and nothing overflows sideways. Exits 1 on a failed check.

const { app, BrowserWindow, nativeTheme } = require("electron");
const fs = require("node:fs");
const path = require("node:path");

app.commandLine.appendSwitch("no-sandbox");
app.disableHardwareAcceleration();
app.on("window-all-closed", () => {});

const ROOT = path.join(__dirname, "../..");
const OUT = process.env.CHECK_OUT || path.join(ROOT, ".visual-out");
fs.mkdirSync(OUT, { recursive: true });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let failed = 0;
const check = (name, ok, detail = "") => {
  if (!ok) failed += 1;
  process.stdout.write(`[wm-research-electron] ${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}\n`);
};
const watchdog = setTimeout(() => { process.stdout.write("[wm-research-electron] FAIL  watchdog: the run took more than 200 s\n"); app.exit(1); }, 200_000);

app.whenReady().then(async () => {
  for (const scheme of ["light", "dark"]) {
    nativeTheme.themeSource = scheme;
    const win = new BrowserWindow({ show: true, width: 1400, height: 900, webPreferences: { sandbox: false, contextIsolation: true } });
    const wc = win.webContents;
    await win.loadFile(path.join(ROOT, "out/renderer/index.html"), { search: "demo&desktop&wmresearch" });
    const js = (code) => wc.executeJavaScript(code);
    const until = async (code, what, ms = 10_000) => {
      const t0 = Date.now();
      while (Date.now() - t0 < ms) { if (await js(code)) return true; await sleep(100); }
      check(`(waiting) ${what}`, false, "timed out");
      return false;
    };
    const shot = async (name) => fs.writeFileSync(path.join(OUT, `wm-research-${name}-${scheme}.png`), (await wc.capturePage()).toPNG());
    await until(`!!document.querySelector('[data-testid="wm-project-card"][data-slug="envie"]')`, "Home has Envie's card");
    process.stdout.write(`[wm-research-electron] ${scheme}: Chromium ${await js("navigator.userAgent.match(/Chrome\\/([\\d.]+)/)[1]")}\n`);
    await js(`document.querySelector('[data-testid="wm-project-card"][data-slug="envie"]').click()`);
    await until(`!!document.querySelector('[data-testid="wm-project-bar"]')`, "the project page opens");
    await js(`[...document.querySelectorAll('[data-testid="wm-project-bar"] nav button')].find((b) => /^Artifacts$/.test(b.textContent)).click()`);
    await until(`!!document.querySelector('[data-screen="wm-artifacts-project"] [data-testid="wm-artifact"]')`, "the Artifacts tab lists rows");
    const row = `[data-testid="wm-artifact"][data-id="art_res1"]`;
    check(`${scheme}: the row says "Research · 6 sources"`, (await js(`document.querySelector('${row} .wm-tag-research')?.textContent`)) === "Research · 6 sources");
    await shot("row");
    await js(`[...document.querySelectorAll('${row} .wm-abtn')].find((b) => /Read/.test(b.textContent)).click()`);
    const dlg = `dialog[data-testid="wm-artifact-read"]`;
    await until(`!!document.querySelector('${dlg}[open] .wm-rlib')`, "Read opens with the research block");
    await sleep(500);
    await js(`document.activeElement && document.activeElement.blur && document.activeElement.blur()`);
    const facts = await js(`(() => {
      const d = document.querySelector('${dlg}');
      const body = d.querySelector('.wm-rd');
      const rl = d.querySelector('.wm-rlib');
      const sb = d.querySelector('.wm-sheet-body');
      return {
        table: !!body.querySelector('table'), th: body.querySelectorAll('th').length,
        strong: body.querySelector('strong')?.textContent,
        scriptEls: body.querySelectorAll('script, img').length, rawText: body.textContent.includes('<script>alert(1)</script>'),
        findings: rl.querySelectorAll('[data-testid="research-finding"]').length, quotes: rl.querySelectorAll('blockquote').length, links: [...rl.querySelectorAll('a')].map((a) => a.getAttribute('href')),
        entry: rl.querySelector('.wm-rlib-meta')?.textContent, topic: rl.querySelector('.wm-rlib-topic')?.textContent, used: rl.querySelector('[data-testid="research-used-by"]')?.textContent, buttons: rl.querySelectorAll('button').length,
        pre: getComputedStyle(sb).whiteSpace, pseudo: getComputedStyle(rl, '::before').content, h2Align: getComputedStyle(rl.querySelector('h2')).textAlign, overflowX: sb.scrollWidth > sb.clientWidth + 1, bodyFont: getComputedStyle(body).fontSize,
      };
    })()`);
    check(`${scheme}: the markdown is rendered (a table with 3 headings, bold text), not shown as pre-wrapped source`, facts.table && facts.th === 3 && facts.strong === "iframe sandboxed with scripts only" && facts.pre === "normal", JSON.stringify({ table: facts.table, th: facts.th, strong: facts.strong, pre: facts.pre }));
    check(`${scheme}: raw HTML in the report stays text (no <script> or <img> element, the tag is visible)`, facts.scriptEls === 0 && facts.rawText);
    check(`${scheme}: the library block has 4 findings, 4 quotes, 3 links, the topic, "Fresh6 sources · 2 days old · saved by @tech-lead" and, apart, "Used by Dev, Reviewer" (no button)`, facts.findings === 4 && facts.quotes === 4 && facts.links.length === 3 && facts.topic === "Rendering generated HTML safely in Electron" && facts.entry === "Fresh6 sources · 2 days old · saved by @tech-lead" && facts.used === "Used by Dev, Reviewer" && facts.buttons === 0, JSON.stringify(facts));
    check(`${scheme}: nothing scrolls sideways`, !facts.overflowX);
    check(`${scheme}: the block's class meets no other rule (no ::before rule, headings left-aligned)`, facts.pseudo === "none" && /^(start|left)$/.test(facts.h2Align), `${facts.pseudo} ${facts.h2Align}`);
    await shot("read-side");
    await js(`document.querySelector('${dlg} .wm-sheet-expand').click()`);
    await sleep(500);
    await shot("read-expanded");
    await js(`document.querySelector('${dlg} .wm-rlib-card').scrollIntoView({ block: 'end' })`);
    await sleep(300);
    await shot("read-expanded-library");
    await js(`document.querySelector('${dlg} .wm-sheet-expand').click()`);
    await sleep(400);
    await js(`document.querySelector('${dlg} .wm-rlib-card').scrollIntoView({ block: 'end' })`);
    await sleep(300);
    await shot("read-side-library");
    win.destroy();
  }
  clearTimeout(watchdog);
  app.exit(failed ? 1 : 0);
});
