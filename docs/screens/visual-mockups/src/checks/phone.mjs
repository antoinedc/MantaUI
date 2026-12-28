// phone: 390 wide, touch; then 780; dark; also overflow and target sizes
import { launch, open, E, st, centre, snapPlane } from './lib.mjs'
const b = await launch()
const ok = (name, cond, extra = '') => console.log((cond ? 'PASS ' : 'FAIL ') + name + (extra ? ' | ' + extra : ''))
const audit = p => p.evaluate(() => {
  const vis = e => { const r = e.getBoundingClientRect(), c = getComputedStyle(e); return r.width > 0 && r.height > 0 && c.visibility !== 'hidden' && !e.closest('[hidden]') }
  const small = [...document.querySelectorAll('button, a[href], input, textarea, summary')].filter(vis).filter(e => { const r = e.getBoundingClientRect(); return r.width < 24 || r.height < 24 }).map(e => (e.id || e.textContent.trim().slice(0, 20)) + ' ' + Math.round(e.getBoundingClientRect().width) + 'x' + Math.round(e.getBoundingClientRect().height))
  return { overflow: document.documentElement.scrollWidth - innerWidth, small }
})
for (const [label, opts] of [['phone light', { viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true, deviceScaleFactor: 2 }], ['phone dark', { viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true, deviceScaleFactor: 2, colorScheme: 'dark' }]]) {
  const { p, errs, ctx } = await open(b, opts); const tag = label.replace(' ', '-')
  const orig = await snapPlane(p)
  let a = await audit(p); ok(label + ': no sideways overflow, no small targets (using)', a.overflow <= 0 && !a.small.length, JSON.stringify(a))
  await p.locator('#notesbtn').scrollIntoViewIfNeeded(); await p.tap('#notesbtn'); await p.waitForTimeout(300)
  await p.screenshot({ path: tag + '-1.png' })
  ok(label + ': tools shown, grip not offered', await p.isVisible('#tools'))
  await p.tap(E('a', 'capacity-ready', 'Start button')); await p.waitForTimeout(300)
  ok(label + ': tap selects', /Note on Start button/.test(await p.textContent('#c-title')) && !(await p.isVisible('#grip')))
  a = await audit(p); ok(label + ': no overflow, no small targets (note box open)', a.overflow <= 0 && !a.small.length, JSON.stringify(a))
  await p.screenshot({ path: tag + '-2.png' })
  // the composer must not cover the selected element
  const cover = await p.evaluate(k => { const e = document.querySelector(k).getBoundingClientRect(), c = document.querySelector('#composer').getBoundingClientRect(); return { elBottom: Math.round(e.bottom), elTop: Math.round(e.top), boxTop: Math.round(c.top), boxH: Math.round(c.height), vh: innerHeight } }, E('a', 'capacity-ready', 'Start button'))
  ok(label + ': selected element in sight above the note box', cover.elBottom <= cover.boxTop + 2 && cover.elTop >= 0, JSON.stringify(cover))
  await p.tap('#w-less'); await p.tap('#h-more'); ok(label + ': resize with − / +', /→/.test(await p.textContent('#c-w')) && /→/.test(await p.textContent('#c-h')), await p.textContent('#c-w') + ' ' + await p.textContent('#c-h'))
  // resize by dragging a 44 px handle with a finger
  const hb = await p.locator('#h-e').boundingBox(); ok(label + ': handle is 44 px', Math.round(hb.width) >= 44 && Math.round(hb.height) >= 44, hb.width + 'x' + hb.height)
  const cdp = await ctx.newCDPSession(p)
  const touch = async (type, x, y) => cdp.send('Input.dispatchTouchEvent', { type, touchPoints: type === 'touchEnd' ? [] : [{ x, y, id: 1 }] })
  const swipe = async (x0, y0, x1, y1) => { await touch('touchStart', x0, y0); for (let i = 1; i <= 8; i++) { await touch('touchMove', x0 + (x1 - x0) * i / 8, y0 + (y1 - y0) * i / 8); await p.waitForTimeout(16) } await touch('touchEnd'); await p.waitForTimeout(250) }
  const w0 = await p.textContent('#c-w'); await swipe(hb.x + 22, hb.y + 22, hb.x - 18, hb.y + 22)
  ok(label + ': finger drag on a handle resizes', (await p.textContent('#c-w')) !== w0, w0 + ' => ' + await p.textContent('#c-w'))
  await p.tap('#m-prev'); ok(label + ': Move up', /Now/.test(await p.textContent('#c-place')) && await p.isVisible('#c-unmove'), await p.textContent('#c-place'))
  await p.evaluate(k => { const r = document.querySelector(k).getBoundingClientRect(); scrollBy(0, r.top - 230) }, E('a', 'top', 'Title')); await p.waitForTimeout(150); { const r = await p.locator(E('a', 'top', 'Title')).boundingBox(); await p.touchscreen.tap(r.x + r.width / 2, r.y + r.height / 2) } await p.waitForTimeout(200); await p.fill('#c-txt', 'Yours'); ok(label + ': text', (await p.textContent(E('a', 'top', 'Title'))) === 'Yours')
  await p.tap('#c-close'); await p.waitForTimeout(200)
  // a swipe on the boards scrolls the page while Select is on
  const sb = await p.locator('#surface').boundingBox(); const y0 = await p.evaluate(() => scrollY)
  await swipe(sb.x + sb.width / 2, sb.y + sb.height * .7, sb.x + sb.width / 2, sb.y + sb.height * .7 - 120)
  const y1 = await p.evaluate(() => scrollY); ok(label + ': swipe on the boards scrolls the page (Select)', y1 - y0 > 60, `${y0} -> ${y1}`)
  await p.evaluate(y => scrollTo(0, y), y0); await p.waitForTimeout(100)
  // with a draw tool armed the same swipe draws, the page stays; then it scrolls again
  await p.tap('[data-tool="pen"]'); await p.evaluate(() => document.querySelector('[data-board="a"] .scr').scrollIntoView({ block: 'center' })); await p.waitForTimeout(150); const sb2 = await p.locator('[data-board="a"] .scr').boundingBox(); const y2 = await p.evaluate(() => scrollY)
  await p.evaluate(() => { window.__y0 = scrollY; window.__dy = 0; addEventListener('pointermove', () => { window.__dy = Math.max(window.__dy, Math.abs(scrollY - window.__y0)) }, true) })
  await swipe(sb2.x + 40, sb2.y + 60, sb2.x + 200, sb2.y + 150)
  ok(label + ': swipe with Pen draws one mark and the page stays', (await p.locator('.ink [data-draw]').count()) === 1 && (await p.evaluate(() => window.__dy)) < 3 && await p.getAttribute('[data-tool="select"]', 'aria-pressed') === 'true', await st(p))
  await p.screenshot({ path: tag + '-3.png' })
  await p.tap('#c-close'); await p.waitForTimeout(150); const y3 = await p.evaluate(() => scrollY)
  const sb3 = await p.locator('#surface').boundingBox(); await swipe(sb3.x + sb3.width / 2, sb3.y + sb3.height * .7, sb3.x + sb3.width / 2, sb3.y + sb3.height * .7 - 120)
  ok(label + ': after the mark the page scrolls again', (await p.evaluate(() => scrollY)) - y3 > 60)
  // undo everything
  let steps = 0; while (!(await p.isDisabled('#t-undo'))) { { const r = await p.locator('#t-undo').boundingBox(); if (r.y < 0 || r.y > 800) throw new Error('Undo out of reach at y ' + r.y); await p.touchscreen.tap(r.x + r.width / 2, r.y + r.height / 2) }; steps++ }
  const back = await snapPlane(p); ok(label + `: undo all (${steps}) restores the exact original`, back.html === orig.html && back.rects === orig.rects)
  while (!(await p.isDisabled('#t-redo'))) await p.tap('#t-redo')
  await p.locator('#notesbtn').scrollIntoViewIfNeeded(); await p.tap('#notesbtn'); await p.waitForTimeout(200)
  await p.tap(E('a', 'capacity-ready', 'Start button')); ok(label + ': the edited Start button still starts a sandbox', /12 of 16/.test(await st(p)), await st(p))
  await p.tap('#n-send'); await p.waitForTimeout(1500); ok(label + ': v4', /v4 arrived/.test(await p.textContent('#n-sent')), await p.textContent('#n-sent'))
  a = await audit(p); ok(label + ': no overflow, no small targets (v4)', a.overflow <= 0 && !a.small.length, JSON.stringify(a))
  await p.locator('#notes').scrollIntoViewIfNeeded(); await p.screenshot({ path: tag + '-4.png' })
  console.log(label, 'errors', errs); await ctx.close()
}
await b.close()
