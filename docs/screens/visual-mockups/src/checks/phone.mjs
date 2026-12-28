// A phone, by finger: 390 wide, touch, light and dark. The boards stack and the page scrolls; Use, Move, Text and Comment are offered.
import { launch, open, ok, E, st, snapPlane, diff, sel, sizeLabel, changes } from './lib.mjs'
const b = await launch()
const audit = p => p.evaluate(() => {
  const vis = e => { const r = e.getBoundingClientRect(), c = getComputedStyle(e); return r.width > 0 && r.height > 0 && c.visibility !== 'hidden' && !e.closest('[hidden]') }
  const small = [...document.querySelectorAll('button, a[href], input, textarea, summary')].filter(vis).filter(e => { const r = e.getBoundingClientRect(); return r.width < 24 || r.height < 24 }).map(e => (e.id || e.textContent.trim().slice(0, 20)) + ' ' + Math.round(e.getBoundingClientRect().width) + 'x' + Math.round(e.getBoundingClientRect().height))
  return { overflow: document.documentElement.scrollWidth - innerWidth, small }
})
for (const [label, opts] of [['phone light', {}], ['phone dark', { colorScheme: 'dark' }]]) {
  const { p, errs, ctx } = await open(b, { viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true, deviceScaleFactor: 2, ...opts }), tag = label.replace(' ', '-')
  const orig = await snapPlane(p), cdp = await ctx.newCDPSession(p), q = (f, a) => p.evaluate(f, a)
  const touch = (type, x, y) => cdp.send('Input.dispatchTouchEvent', { type, touchPoints: type === 'touchEnd' ? [] : [{ x, y, id: 1 }] })
  const swipe = async (x0, y0, x1, y1) => { await touch('touchStart', x0, y0); for (let i = 1; i <= 10; i++) { await touch('touchMove', x0 + (x1 - x0) * i / 10, y0 + (y1 - y0) * i / 10); await p.waitForTimeout(16) } await touch('touchEnd'); await p.waitForTimeout(400) }
  const mid = async s => { await p.locator(s).first().evaluate(e => e.scrollIntoView({ block: 'center' })); await p.waitForTimeout(120); const r = await p.locator(s).first().boundingBox(); return [r.x + r.width / 2, r.y + r.height / 2, r] }
  const tapAt = async s => { const [x, y] = await mid(s); await p.touchscreen.tap(x, y); await p.waitForTimeout(350) }
  const inSight = s => q(s => { const r = document.querySelector(s).getBoundingClientRect(); return r.top >= 0 && r.bottom <= innerHeight && r.left >= 0 && r.right <= innerWidth }, s)
  let a = await audit(p); ok(label + ': no sideways overflow, no small targets (using)', a.overflow <= 0 && !a.small.length, JSON.stringify(a))
  await p.locator('#viewer').scrollIntoViewIfNeeded()
  const tools = await q(() => [...document.querySelectorAll('#tbar button')].filter(b => b.getClientRects().length).map(b => [b.dataset.tool, Math.round(b.getBoundingClientRect().width), Math.round(b.getBoundingClientRect().height)]))
  ok(label + ': four tools, each a 44 px target; no hand, draw, zoom or full size', tools.map(t => t[0]).join() === 'use,move,text,comment' && tools.every(t => t[1] >= 44 && t[2] >= 44) && !(await p.isVisible('#fullbtn')) && !(await p.isVisible('#zfit')), JSON.stringify(tools))
  ok(label + ': the boards stack, one above the other', await q(() => { const r = [...document.querySelectorAll('.board')].map(b => b.getBoundingClientRect()); return r[1].top >= r[0].bottom && r[2].top >= r[1].bottom }))
  await tapAt(E('a', 'capacity-ready', 'Start button')); ok(label + ': Use: a tap presses the mockup’s button', /12 of 16/.test(await st(p)), await st(p)); await p.tap('[data-manta-value="ready"]')
  // ---- Move: tap selects, the next tap goes one level in, a tap on a selected text edits it
  await p.tap('#tbar [data-tool="move"]'); const seen = []
  for (let i = 0; i < 4; i++) { await tapAt(E('a', 'capacity-ready', 'Name web-preview')); seen.push(await sel(p)) }
  ok(label + ': going in does not start typing by itself', await q(() => !document.querySelector('#plane [contenteditable]'))); await tapAt(E('a', 'capacity-ready', 'Name web-preview'))
  ok(label + ': tap selects the outer part, each further tap goes one level in', seen.join(' > ') === 'Body > List > Row web-preview > Name web-preview', seen.join(' > '))
  ok(label + ': a tap on the selected text edits it in place', await q(() => document.activeElement?.dataset.n === 'Name web-preview' && document.activeElement.isContentEditable))
  await p.keyboard.type('api'); await p.screenshot({ path: tag + '-1.png', caret: 'initial' });   // the default hides the caret by writing a style on the page, which is not ours to leave behind
  await p.tap('#tbar [data-tool="move"]')
  ok(label + ': a tap on the toolbar keeps the text', await p.textContent(E('a', 'capacity-ready', 'Name web-preview')) === 'api' && /^1 change$/.test(await p.textContent('#chg')), await p.textContent('#chg'))
  ok(label + ': the toolbar stays in sight while the boards scroll', await inSight('#tbar'))
  // ---- a swipe scrolls the page; a drag that starts on the selected element moves it
  { const y0 = await q(() => scrollY); await swipe(195, 600, 195, 420); const dy = await q(() => scrollY) - y0; ok(label + ': with Move on, a swipe still scrolls the page', dy > 60, String(dy)); ok(label + ': and leaves the selection alone', await sel(p) === 'Name web-preview', await sel(p)) }
  await tapAt(E('a', 'capacity-ready', 'Name test-runner'))
  ok(label + ': once inside, a tap picks at that level', await sel(p) === 'Row test-runner', await sel(p))
  const order = () => q(() => [...document.querySelector('[data-k="a|capacity-ready|List"]').children].map(e => e.dataset.n).join('>'))
  { const [x, y] = await mid(E('a', 'capacity-ready', 'Row test-runner')), y0 = await q(() => scrollY); await swipe(x + 60, y, x + 60, y + 62)
    ok(label + ': a finger drag moves the selected element, and the page stays', await order() === 'Row web-preview>Row docs-build>Row test-runner>More line' && await q(() => scrollY) === y0, await order()) }
  // ---- resize by finger
  { const h = await q(() => { const e = document.querySelector('.hd.se'), r = e.getBoundingClientRect(), t = getComputedStyle(e, '::after'); return [r.left + r.width / 2, r.top + r.height / 2, parseFloat(t.width), parseFloat(t.height)] })
    ok(label + ': a handle is a 44 px target for a finger', h[2] >= 44 && h[3] >= 44, `${h[2]} × ${h[3]}`)
    const s0 = await sizeLabel(p); await swipe(h[0] + 8, h[1] + 8, h[0] - 40, h[1] + 26); ok(label + ': a finger drag on a corner resizes', await sizeLabel(p) !== s0 && /^24\d × 5\d/.test(await sizeLabel(p)), s0 + ' => ' + await sizeLabel(p)) }
  // ---- Text and Comment
  await p.tap('#tbar [data-tool="text"]'); await tapAt(E('b', 'top', 'Title'))
  ok(label + ': Text: one tap edits a text', await q(() => document.activeElement?.dataset.n === 'Title' && document.activeElement.isContentEditable)); await p.keyboard.type('Yours')
  await p.tap('#tbar [data-tool="comment"]'); ok(label + ': switching tools keeps the text', await p.textContent(E('b', 'top', 'Title')) === 'Yours')
  await tapAt(E('b', 'capacity-ready', 'Footnote'))
  ok(label + ': Comment: a tap opens a bubble, in sight, clear of the toolbar', await p.isVisible('#bubble') && await inSight('#bubble') && await q(() => { const b = document.querySelector('#bubble').getBoundingClientRect(), t = document.querySelector('#tbar').getBoundingClientRect(); return b.bottom <= t.top || b.top >= t.bottom || b.right <= t.left || b.left >= t.right }), JSON.stringify(await p.locator('#bubble').boundingBox()))
  await p.keyboard.type('Say when it stops'); await p.screenshot({ path: tag + '-2.png' }); a = await audit(p); ok(label + ': no overflow, no small targets (bubble open)', a.overflow <= 0 && !a.small.length, JSON.stringify(a)); await p.tap('#b-ok')
  ok(label + ': four changes, one Send', /^4 changes$/.test(await p.textContent('#chg')) && await p.isVisible('#n-send'), await p.textContent('#chg'))
  await p.tap('#chg'); await p.waitForTimeout(150); ok(label + ': the list of changes fits the screen', (await changes(p)).length === 4 && await q(() => { const r = document.querySelector('#chg-pop').getBoundingClientRect(); return r.left >= 0 && r.right <= innerWidth })); await p.screenshot({ path: tag + '-3.png' }); await p.tap('#chg')
  // ---- undo everything by finger
  let steps = 0; for (; steps < 30 && await p.isVisible('#t-undo') && await p.getAttribute('#t-undo', 'aria-disabled') !== 'true'; steps++) await p.tap('#t-undo')
  const back = await snapPlane(p); ok(label + `: Undo ×${steps} gives back the delivered page exactly`, !diff(orig, back), diff(orig, back))
  for (let i = 0; i < steps; i++) await p.tap('#t-redo')
  await p.tap('#tbar [data-tool="use"]'); await tapAt(E('a', 'capacity-ready', 'Start button')); ok(label + ': back on Use, the mockup works with the changes in place', /12 of 16/.test(await st(p)), await st(p))
  await p.tap('#n-send'); await p.waitForTimeout(1600); ok(label + ': v4 arrives with its answers', /^v4 · 4 answers$/.test(await p.textContent('#chg')), await p.textContent('#chg'))
  a = await audit(p); ok(label + ': no overflow, no small targets (v4)', a.overflow <= 0 && !a.small.length, JSON.stringify(a)); await p.screenshot({ path: tag + '-4.png' })
  ok(label + ': no console message', errs.length === 0, JSON.stringify(errs.slice(0, 3))); await ctx.close()
}
await b.close()
