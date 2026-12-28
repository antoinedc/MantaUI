// locked frame with the page policy; 780 wide; dark desktop; the earlier checks
import { launch, open, E, st, centre, drag, snapPlane, PAGE } from './lib.mjs'
import { readFileSync } from 'node:fs'
const b = await launch()
const ok = (name, cond, extra = '') => console.log((cond ? 'PASS ' : 'FAIL ') + name + (extra ? ' | ' + extra : ''))
const CSP = "sandbox allow-scripts; default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; font-src data:; connect-src 'none'; form-action 'none'"
const html = readFileSync(PAGE, 'utf8')
async function flow(label, target, page, errs) {
  const p = target
  const orig = await snapPlane(p)
  // earlier checks
  await p.click('[data-manta-value="paused"]'); await page.waitForTimeout(80); ok(label + ': Paused fails honestly', /not|nothing|Failed|didn’t|did not/i.test(await st(p)) && !/^Done/.test(await st(p)), (await st(p)).slice(0, 110))
  const say = await p.locator('#say button').allTextContents(); const iUn = say.findIndex(t => /Don’t show the error/.test(t))
  await p.click(`[data-say="${iUn}"]`); await page.waitForTimeout(80); ok(label + ': unclear request presses nothing', (await p.getAttribute('[data-manta-value="ready"]', 'aria-pressed')) === 'true', (await st(p)).slice(0, 110))
  await p.click('#notesbtn'); await page.waitForTimeout(200)
  await p.click(E('a', 'capacity-ready', 'Meter')); await p.click('#h-more'); await p.click('#m-next')
  await p.click(E('b', 'top', 'Title')); await p.fill('#c-txt', 'Mine')
  await p.click(E('b', 'capacity-ready', 'Footnote')); await p.click('#c-del')
  await p.click('[data-tool="pen"]'); { const [x, y] = await centre(p, E('c', 'capacity-ready', 'Meter')); await page.mouse.move(x - 40, y); await page.mouse.down(); for (let i = 0; i <= 20; i++) await page.mouse.move(x - 40 * Math.cos(i / 20 * 6.3), y - 14 * Math.sin(i / 20 * 6.3)); await page.mouse.up() } await page.waitForTimeout(80)
  ok(label + ': pen draws with the library', (await p.locator('.ink [data-draw] path').count()) >= 1 && /Pen mark/.test(await st(p)), (await st(p)).slice(0, 60))
  await p.click('[data-tool="arrow"]'); { const s = await centre(p, E('c', 'top', 'Count')), e = await centre(p, E('c', 'capacity-ready', 'Start button')); await drag(page, s[0], s[1], e[0], e[1]) }
  await p.click('[data-tool="box"]'); { const s = await centre(p, E('a', 'capacity-ready', 'Footnote')); await drag(page, s[2].x - 4, s[2].y - 4, s[2].x + s[2].width + 4, s[2].y + s[2].height + 4) }
  await page.keyboard.press('Escape')
  await page.screenshot({ path: label + '-edit.png' })
  const full = await snapPlane(p); let steps = 0
  while (!(await p.isDisabled('#t-undo'))) { await p.click('#t-undo'); steps++ }
  const back = await snapPlane(p); ok(label + `: undo all (${steps}) = exact original`, back.html === orig.html && back.rects === orig.rects)
  while (!(await p.isDisabled('#t-redo'))) await p.click('#t-redo'); const again = await snapPlane(p); ok(label + ': redo all', again.html === full.html && again.rects === full.rects)
  await p.click('#notesbtn'); await p.click(E('a', 'capacity-ready', 'Start button')); ok(label + ': mockup still works after edits', /12 of 16/.test(await st(p)), await st(p))
  await p.click('#n-send'); await page.waitForTimeout(1500); ok(label + ': v4 checked', /v4 arrived/.test(await p.textContent('#n-sent')), await p.textContent('#n-sent'))
  const o = await p.evaluate(() => ({ overflow: document.documentElement.scrollWidth - innerWidth, small: [...document.querySelectorAll('button, input, textarea, summary, a[href]')].filter(e => { const r = e.getBoundingClientRect(); return r.width > 0 && !e.closest('[hidden]') && !e.matches('.bname') && (r.width < 24 || r.height < 24) }).map(e => e.id || e.textContent.slice(0, 16)) }))
  ok(label + ': no overflow, no small targets', o.overflow <= 0 && !o.small.length, JSON.stringify(o))
  ok(label + ': no console message', errs.length === 0, errs.join(' / ').slice(0, 300))
}
// 1. locked frame
{
  const ctx = await b.newContext({ viewport: { width: 1440, height: 1000 } }), page = await ctx.newPage(), errs = [], reqs = []
  page.on('console', m => errs.push(m.type() + ': ' + m.text().slice(0, 200))); page.on('pageerror', e => errs.push('ERR ' + String(e).slice(0, 200)))
  await page.route('http://box.test/**', r => { const u = new URL(r.request().url()); if (u.pathname === '/') return r.fulfill({ contentType: 'text/html', body: '<!doctype html><body style="margin:0"><iframe sandbox="allow-scripts" src="/page" style="border:0;width:100vw;height:100vh"></iframe>' }); if (u.pathname === '/page') return r.fulfill({ contentType: 'text/html; charset=utf-8', headers: { 'content-security-policy': CSP }, body: html }); reqs.push(u.pathname); return r.abort() })
  page.on('request', r => { if (!r.url().startsWith('http://box.test/')) reqs.push(r.url()) })
  await page.goto('http://box.test/'); await page.waitForTimeout(500)
  const f = page.frameLocator('iframe'); const fr = page.frames().find(x => x.url().endsWith('/page'))
  ok('frame: locked (no storage, opaque origin)', await fr.evaluate(() => { try { localStorage.x = 1; return false } catch { return origin === 'null' } }))
  await fr.locator('#viewer').scrollIntoViewIfNeeded()
  await flow('frame', fr, page, errs)
  ok('frame: no request left the frame', reqs.length === 0, reqs.join(','))
  await ctx.close()
}
// 2. 780 wide, 3. dark desktop
for (const [label, opts] of [['w780', { viewport: { width: 780, height: 900 } }], ['dark', { colorScheme: 'dark' }]]) { const { p, errs, ctx } = await open(b, opts); await p.locator('#viewer').scrollIntoViewIfNeeded(); await flow(label, p, p, errs); await ctx.close() }
await b.close()
