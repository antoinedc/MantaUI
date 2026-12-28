// The same walk in the places it must hold: inside a real locked frame with the page policy, at 780 wide, in dark, and in a window without moveBefore (the app's own, Chromium 126).
import { launch, open, ok, E, st, centre, drag, snapPlane, diff, tool, toolNow, sel, pickEl, sizeKeys, changes, words, CSP, PAGE } from './lib.mjs'
import { readFileSync } from 'node:fs'
const b = await launch(), html = readFileSync(PAGE, 'utf8')
async function flow(label, p, errs) {
  const orig = await snapPlane(p), q = f => p.evaluate(f)
  // what was already promised: a failure is said, an unclear sentence presses nothing
  await p.click('[data-manta-value="paused"]'); await p.waitForTimeout(80); ok(label + ': Paused fails honestly', /not|nothing|Failed|didn’t|did not/i.test(await st(p)) && !/^Done/.test(await st(p)), (await st(p)).slice(0, 110))
  await p.click('#mic'); const say = await p.locator('#say button').allTextContents(); await p.click(`[data-say="${say.findIndex(t => /Don’t show the error/.test(t))}"]`); await p.waitForTimeout(80)
  ok(label + ': an unclear sentence presses nothing', await p.getAttribute('[data-manta-value="ready"]', 'aria-pressed') === 'true', (await st(p)).slice(0, 110))
  // one of each edit
  await tool(p, 'move')
  await pickEl(p, E('a', 'capacity-ready', 'Meter')); await sizeKeys(p, 0, 16); await p.keyboard.press('ArrowDown'); await p.waitForTimeout(350)
  await pickEl(p, E('b', 'capacity-ready', 'Row docs-build')); { const [x, y] = await centre(p, E('b', 'capacity-ready', 'Row docs-build')), [, , r] = await centre(p, E('b', 'capacity-ready', 'Row test-runner')); await p.mouse.move(x, y); await p.mouse.down(); await p.mouse.move(x, y - 8, { steps: 3 }); await p.mouse.move(x, r.y + 12, { steps: 8 }); await p.mouse.up(); await p.waitForTimeout(350) }
  ok(label + ': a dragged row lands where the line showed', await q(() => [...document.querySelector('[data-k="b|capacity-ready|List"]').children].map(e => e.dataset.n).join('>')) === 'Row web-preview>Row docs-build>Row test-runner>More line')
  { const [hx, hy] = await centre(p, '.hd.se'), k = await q(() => +getComputedStyle(document.querySelector('#plane')).getPropertyValue('--z') || 1); await drag(p, hx, hy, hx - 30 * k, hy + 12 * k); ok(label + ': a corner drag resizes by what the pointer moved', await q(() => { const e = document.querySelector('[data-k="b|capacity-ready|Row docs-build"]'); return Math.abs(e.offsetWidth - 260) <= 1 && Math.abs(e.offsetHeight - 50) <= 1 }), await p.textContent('#ssize')) }
  await pickEl(p, E('b', 'top', 'Title')); await p.keyboard.press('Enter'); await p.keyboard.type('Mine'); await p.keyboard.press('Enter')
  await pickEl(p, E('b', 'capacity-ready', 'Footnote')); await p.keyboard.press('Delete')
  await tool(p, 'pen'); { const [x, y] = await centre(p, E('c', 'capacity-ready', 'Meter')); await p.mouse.move(x - 40, y); await p.mouse.down(); for (let i = 0; i <= 20; i++) await p.mouse.move(x - 40 * Math.cos(i / 20 * 6.3), y - 14 * Math.sin(i / 20 * 6.3)); await p.mouse.up() } await p.waitForTimeout(80)
  ok(label + ': the pen draws with the library', (await p.locator('.ink [data-draw] path').count()) >= 1 && await p.isVisible('#bubble')); await words(p, 'This one')
  await tool(p, 'comment'); { const [x, y] = await centre(p, E('c', 'top', 'Count')); await p.mouse.click(x, y) } await words(p, 'Bigger')
  await tool(p, 'move'); await p.screenshot({ path: label + '-edit.png' })
  ok(label + ': six changes behind one Send', /^6 changes$/.test(await p.textContent('#chg')), await p.textContent('#chg'))
  const full = await snapPlane(p); let steps = 0
  for (; steps < 40 && await p.isVisible('#t-undo') && await p.getAttribute('#t-undo', 'aria-disabled') !== 'true'; steps++) await p.click('#t-undo')
  const back = await snapPlane(p); ok(label + `: undo all (${steps}) gives back the delivered page exactly`, !diff(orig, back), diff(orig, back))
  for (let i = 0; i < steps; i++) await p.click('#t-redo'); const again = await snapPlane(p); ok(label + ': redo all gives the same preview again', !diff(full, again), diff(full, again))
  await tool(p, 'use'); { const [x, y] = await centre(p, E('a', 'capacity-ready', 'Start button')); await p.mouse.click(x, y) } ok(label + ': the mockup still works after edits', /12 of 16/.test(await st(p)), await st(p))
  await p.click('#n-send'); await p.waitForTimeout(1600); const out = await changes(p)
  ok(label + ': v4 is checked, each answer against the page', /^v4 · 6 answers$/.test(await p.textContent('#chg')) && out.some(l => /Size built in v4/.test(l) && /Moved in v4/.test(l)) && out.some(l => /Text built in v4: it reads “Mine”/.test(l)) && out.some(l => /Deleted in v4/.test(l)) && out.filter(l => /Not checked/.test(l)).length === 2, out.map(l => l.slice(0, 60)).join(' || '))
  await p.keyboard.press('Escape')
  const o = await p.evaluate(() => ({ overflow: document.documentElement.scrollWidth - innerWidth, small: [...document.querySelectorAll('button, input, textarea, summary, a[href]')].filter(e => { const r = e.getBoundingClientRect(); return r.width > 0 && !e.closest('[hidden]') && !e.matches('.bname') && (r.width < 24 || r.height < 24) }).map(e => e.id || e.textContent.slice(0, 16)) }))
  ok(label + ': no sideways overflow, no small targets', o.overflow <= 0 && !o.small.length, JSON.stringify(o))
  ok(label + ': no console message', errs.length === 0, errs.join(' / ').slice(0, 300))
}
// 1. a real locked frame: the page inside <iframe sandbox="allow-scripts">, served with the page policy, as the box does
{
  const ctx = await b.newContext({ viewport: { width: 1440, height: 1000 } }), page = await ctx.newPage(), errs = [], reqs = []
  page.on('console', m => errs.push(m.type() + ': ' + m.text().slice(0, 200))); page.on('pageerror', e => errs.push('ERR ' + String(e).slice(0, 200)))
  await page.route('http://box.test/**', r => { const u = new URL(r.request().url()); if (u.pathname === '/') return r.fulfill({ contentType: 'text/html', body: '<!doctype html><body style="margin:0"><iframe sandbox="allow-scripts" src="/page" style="border:0;width:100vw;height:100vh"></iframe>' }); if (u.pathname === '/page') return r.fulfill({ contentType: 'text/html; charset=utf-8', headers: { 'content-security-policy': CSP }, body: html }); reqs.push(u.pathname); return r.abort() })
  page.on('request', r => { if (!r.url().startsWith('http://box.test/')) reqs.push(r.url()) })
  await page.goto('http://box.test/'); await page.waitForTimeout(500)
  const fr = page.frames().find(x => x.url().endsWith('/page'))
  // the frame answers for what is in the page; the window it sits in has the mouse and the keys
  const both = new Proxy(fr, { get: (t, k) => k === 'mouse' || k === 'keyboard' ? page[k] : k === 'screenshot' ? o => page.screenshot(o) : typeof t[k] === 'function' ? t[k].bind(t) : t[k] })
  ok('frame: locked (no storage, no origin)', await fr.evaluate(() => { try { localStorage.x = 1; return false } catch { return origin === 'null' } }))
  await fr.locator('#viewer').scrollIntoViewIfNeeded(); await fr.locator('#surface').evaluate(e => e.focus())
  await flow('frame', both, errs)
  ok('frame: no request left the frame', reqs.length === 0, reqs.join(','))
  await ctx.close()
}
// 2. 780 wide   3. dark   4. no moveBefore, as in the app's window today
for (const [label, opts] of [['w780', { viewport: { width: 780, height: 900 } }], ['dark', { viewport: { width: 1280, height: 900 }, colorScheme: 'dark' }], ['no-moveBefore', { viewport: { width: 1280, height: 900 }, init: () => { delete Element.prototype.moveBefore } }]]) {
  const { p, errs, ctx } = await open(b, opts); if (label === 'no-moveBefore') ok(label + ': the window really has no moveBefore', await p.evaluate(() => !('moveBefore' in Element.prototype)))
  await p.locator('#viewer').scrollIntoViewIfNeeded(); await flow(label, p, errs); await ctx.close()
}
await b.close()
