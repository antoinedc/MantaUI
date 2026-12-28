// The proposal page under the product's own note script (src/server/pinScript.mjs) and its own reader of marked spots. Run with MANTA_STATE_HOME set to an empty temp folder.
import { launch, PAGE } from './lib.mjs'
import { readFileSync } from 'node:fs'
const ROOT = new URL('../../../', PAGE)
const { PIN_SCRIPT } = await import(new URL('src/server/pinScript.mjs', ROOT)), { feedbackSpots } = await import(new URL('src/server/work/pageStore.mjs', ROOT))
const ok = (name, cond, extra = '') => console.log((cond ? 'PASS ' : 'FAIL ') + name + (extra ? ' | ' + extra : ''))
const html = readFileSync(PAGE, 'utf8'), spots = feedbackSpots(html)
ok('the box reads exactly the two open decisions, each with its question', spots.map(s => s.id).join() === 'decide-first-tool,decide-plain-pages' && spots.every(s => s.ask), JSON.stringify(spots.map(s => s.id)))
const b = await launch(), ctx = await b.newContext({ viewport: { width: 1440, height: 950 } }), page = await ctx.newPage(), errs = []
page.on('console', m => errs.push(m.text().slice(0, 200))); page.on('pageerror', e => errs.push(String(e).slice(0, 200)))
const CSP = "sandbox allow-scripts; default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; font-src data:; connect-src 'none'; form-action 'none'"
await page.route('http://box.test/**', r => { const u = new URL(r.request().url()); if (u.pathname === '/') return r.fulfill({ contentType: 'text/html', body: '<!doctype html><body style="margin:0"><iframe sandbox="allow-scripts" src="/page" style="border:0;width:100vw;height:100vh"></iframe><script>window.got=[];addEventListener("message",e=>got.push(e.data))</script>' }); return r.fulfill({ contentType: 'text/html; charset=utf-8', headers: { 'content-security-policy': CSP }, body: html.replace('</body>', PIN_SCRIPT + '</body>') }) })
await page.goto('http://box.test/'); await page.waitForTimeout(500)
const fr = page.frames().find(x => x.url().endsWith('/page'))
const send = pins => page.evaluate(p => { window.got.length = 0; document.querySelector('iframe').contentWindow.postMessage({ mantaPins: p }, '*') }, pins)
const marks = spots.map((s, i) => ({ key: 'k' + i, n: i + 1, state: 'draft', label: s.id, anchor: { id: s.id, path: '', quote: '' } }))
await send({ mode: false, show: true, marks }); await page.waitForTimeout(300)
const placed = await page.evaluate(() => window.got.find(m => m?.placed)?.placed.results)
ok('both are placed by their id', Array.isArray(placed) && placed.length === spots.length && spots.length === 2 && placed.every(r => JSON.stringify(r).includes('id')), JSON.stringify(placed).slice(0, 260))
// the real Add a note is on: a click on the mockup's own control must not change the mockup
await fr.locator('#viewer').scrollIntoViewIfNeeded(); const before = await fr.textContent('#status')
await send({ mode: true, show: true, marks }); await page.waitForTimeout(200)
await fr.locator('[data-manta-value="full"]').click({ force: true }); await page.waitForTimeout(200)
const pin = await page.evaluate(() => window.got.find(m => m?.pin))
ok('with the real Add a note on, a click on the mockup’s control presses nothing and becomes a pin', (await fr.getAttribute('[data-manta-value="ready"]', 'aria-pressed')) === 'true' && (await fr.textContent('#status')) === before && !!pin, JSON.stringify(pin ?? null).slice(0, 200))
await send({ mode: false, show: true, marks }); await page.waitForTimeout(200)
await fr.locator('[data-manta-value="full"]').click(); await page.waitForTimeout(200)
ok('with it off, the same click works', /Sandbox limit reached/.test(await fr.textContent('#status')), (await fr.textContent('#status')).slice(0, 80))
ok('no console message', errs.length === 0, errs.join(' / '))
await b.close()
