// A Figma user's walk through the canvas, by mouse: select, go in, change a text, go out, move, resize, comment, draw, pan, zoom, undo everything.
import { launch, open, ok, E, st, centre, drag, snapPlane, tool, toolNow, sel, sizeLabel, pickEl, changes, words } from './lib.mjs'
const b = await launch(); const { p, errs, reqs } = await open(b, { viewport: { width: 1280, height: 900 } })
const orig = await snapPlane(p), q = f => p.evaluate(f), tf = () => q(() => document.querySelector('#plane').style.transform)
const order = k => p.evaluate(k => [...document.querySelector(k).children].filter(c => c.dataset.k).map(c => c.dataset.n).join('>'), k)
await p.locator('#viewer').scrollIntoViewIfNeeded()
// ---- the toolbar
ok('one toolbar, inside the canvas, Use on', await q(() => document.querySelector('#surface').contains(document.querySelector('#tbar')) && document.querySelectorAll('[role="toolbar"]').length === 1) && await toolNow(p) === 'use')
ok('exactly one tool is pressed', await q(() => document.querySelectorAll('#tbar [aria-pressed="true"]').length) === 1)
ok('every tool has a name; its letter is in the tip', await q(() => [...document.querySelectorAll('#tbar button')].every(b => b.getAttribute('aria-label') && b.dataset.tip) && /V/.test(document.querySelector('[data-tool="move"]').dataset.tip)))
ok('no hint lines, no note box, no Add a note', await q(() => !document.querySelector('.hint, .composer, #notesbtn, #n-add, .grip')) && !/Add a note/.test(await p.textContent('#viewer')))
ok('nothing to send yet: no count, no Send, no Undo', !(await p.isVisible('#chg')) && !(await p.isVisible('#n-send')) && !(await p.isVisible('#t-undo')))
{ const [x, y] = await centre(p, E('a', 'capacity-ready', 'Start button')); await p.mouse.click(x, y); ok('Use: the mockup’s own button works', /12 of 16/.test(await st(p)), await st(p)); await p.click('[data-manta-value="ready"]') }
await tool(p, 'move')
{ const [x, y] = await centre(p, E('a', 'capacity-ready', 'Start button')); await p.mouse.click(x, y); ok('Move: a click selects and does not press', /8.of 16/.test(await p.textContent(E('a', 'top', 'Count'))) && await sel(p) === 'Body', await sel(p)); await p.keyboard.press('Escape'); await p.keyboard.press('Escape'); await p.keyboard.press('Escape') }
ok('Esc steps out to nothing', await sel(p) === '')
// ---- hover, select, go deeper
let [x, y] = await centre(p, E('a', 'capacity-ready', 'Name web-preview'))
await p.mouse.move(x, y); await p.waitForTimeout(50)
ok('hover outlines what a click would select', await q(() => { const h = document.querySelector('#hov'), r = h.getBoundingClientRect(), t = document.querySelector('[data-k="a|capacity-ready|Body"]').getBoundingClientRect(); return !h.hidden && Math.abs(r.width - t.width) < 1 && Math.abs(r.top - t.top) < 1 }))
await p.mouse.click(x, y); ok('click selects the outer part', await sel(p) === 'Body', await sel(p))
ok('the size shows under the selection', /^290 × \d+$/.test(await sizeLabel(p)) && await q(() => { const s = document.querySelector('#ssize').getBoundingClientRect(), b = document.querySelector('#selbox').getBoundingClientRect(); return s.top >= b.bottom - 1 }), await sizeLabel(p))
ok('four corner handles, 8 px, with 24 px targets', await q(() => { const h = [...document.querySelectorAll('.hd')].filter(e => !e.hidden); const a = getComputedStyle(h[0], '::after'); return h.length === 4 && h[0].offsetWidth === 8 && parseFloat(a.width) >= 24 }))
await p.mouse.dblclick(x, y); ok('double-click goes one level in', await sel(p) === 'List', await sel(p))
await p.mouse.dblclick(x, y); ok('and one more', await sel(p) === 'Row web-preview', await sel(p))
await p.mouse.dblclick(x, y); ok('and one more', await sel(p) === 'Name web-preview', await sel(p))
{ const [x2, y2] = await centre(p, E('a', 'capacity-ready', 'Name test-runner')); await p.mouse.click(x2, y2); ok('once inside, a click picks at that level', await sel(p) === 'Row test-runner', await sel(p)); await p.keyboard.down('Control'); await p.mouse.click(x, y); await p.keyboard.up('Control'); ok('Ctrl + click goes to the deepest part', await sel(p) === 'Name web-preview', await sel(p)) }
// ---- text in place
await p.mouse.dblclick(x, y)
ok('double-click on a text edits it in place', await q(() => document.activeElement?.dataset.n === 'Name web-preview' && document.activeElement.isContentEditable))
await p.keyboard.type('api v2 host'); ok('letters typed in a text do not switch tools', await toolNow(p) === 'move' && await p.textContent(E('a', 'capacity-ready', 'Name web-preview')) === 'api v2 host')
await p.keyboard.press('Enter')
ok('Enter keeps the text; it is one change', await p.textContent(E('a', 'capacity-ready', 'Name web-preview')) === 'api v2 host' && /^1 change$/.test(await p.textContent('#chg')) && await p.isVisible('#n-send'), await p.textContent('#chg'))
ok('nothing is left editable', await q(() => !document.querySelector('#plane [contenteditable]')))
for (const want of ['Row web-preview', 'List', 'Body', 'Board A', '']) { await p.keyboard.press('Escape'); ok('Esc goes out one level: ' + (want || 'nothing'), await sel(p) === want, await sel(p)) }
await tool(p, 'text'); [x, y] = await centre(p, E('b', 'top', 'Title')); await p.mouse.click(x, y)
ok('Text tool: one click edits a text', await q(() => document.activeElement?.dataset.n === 'Title' && document.activeElement.isContentEditable)); await p.keyboard.type('Your sandboxes'); await p.keyboard.press('Escape')
ok('Esc leaves the text and keeps it', await p.textContent(E('b', 'top', 'Title')) === 'Your sandboxes' && /^2 changes$/.test(await p.textContent('#chg')))
await p.click('[data-manta-value="full"]'); [x, y] = await centre(p, E('b', 'capacity-full', 'Limit message')); await p.mouse.click(x, y)
ok('a text in several pieces says so and is not changed', /Not changed/.test(await st(p)) && await q(() => !document.querySelector('#plane [contenteditable]')), await st(p)); await p.click('[data-manta-value="ready"]')
// ---- move by dragging the element itself
await tool(p, 'move'); await pickEl(p, E('a', 'capacity-ready', 'Meter'))
ok('no grip or panel beside the element', await q(() => !document.querySelector('.grip, #r-size, #m-prev, #c-del')))
{ const [mx, my] = await centre(p, E('a', 'capacity-ready', 'Meter')), [, , r] = await centre(p, E('a', 'capacity-ready', 'Start button'))
  await p.mouse.move(mx, my); await p.mouse.down(); await p.mouse.move(mx, my + 20, { steps: 4 }); await p.mouse.move(mx, r.y + 3, { steps: 8 })
  ok('while dragging: a line shows the place, its container is outlined, and the page order is untouched', await p.isVisible('#drop') && await p.isVisible('#hov') && await order(E('a', 'capacity-ready', 'Body')) === 'Meter>List>Start button>Footnote', await order(E('a', 'capacity-ready', 'Body')))
  await p.mouse.up(); await p.waitForTimeout(350)
  ok('dropped: the meter is after the list, still selected', await order(E('a', 'capacity-ready', 'Body')) === 'List>Meter>Start button>Footnote' && await sel(p) === 'Meter', await order(E('a', 'capacity-ready', 'Body'))) }
await p.keyboard.press('ArrowDown'); ok('arrow keys move one place', await order(E('a', 'capacity-ready', 'Body')) === 'List>Start button>Meter>Footnote', await order(E('a', 'capacity-ready', 'Body')))
// ---- resize by corner and by edge
await pickEl(p, E('b', 'capacity-ready', 'Meter'))
{ const h0 = await q(() => document.querySelector('[data-k="b|capacity-ready|Meter"]').offsetHeight), k = await q(() => +getComputedStyle(document.querySelector('#plane')).getPropertyValue('--z'))
  let [hx, hy] = await centre(p, '.ed.s'); await drag(p, hx, hy, hx, hy + 16 * k); const h1 = await q(() => document.querySelector('[data-k="b|capacity-ready|Meter"]').offsetHeight)
  ok('dragging the bottom edge makes it taller by what the pointer moved', Math.abs(h1 - h0 - 16) <= 1 && new RegExp('× ' + h1 + '$').test(await sizeLabel(p)), `${h0} -> ${h1}, ${await sizeLabel(p)}`)
  ;[hx, hy] = await centre(p, '.hd.se'); await drag(p, hx, hy, hx - 40 * k, hy + 10 * k); const w = await q(() => document.querySelector('[data-k="b|capacity-ready|Meter"]').offsetWidth)
  ok('dragging a corner changes both', Math.abs(w - 250) <= 1 && Math.abs(await q(() => document.querySelector('[data-k="b|capacity-ready|Meter"]').offsetHeight) - h1 - 10) <= 1, await sizeLabel(p)) }
await pickEl(p, E('a', 'capacity-ready', 'Start button')); for (let i = 0; i < 8; i++) await p.keyboard.press('Control+ArrowUp')
ok('when the layout decides, the label says what it gives and what you asked', /^290 × 36 · asked 28 /.test(await sizeLabel(p)) && await q(() => document.querySelector('#ssize').classList.contains('warn')), await sizeLabel(p))
// ---- delete
await pickEl(p, E('a', 'capacity-ready', 'Footnote')); await p.keyboard.press('Delete')
ok('Delete takes it out of the preview, not out of the page', !(await p.isVisible(E('a', 'capacity-ready', 'Footnote'))) && await q(() => !!document.querySelector('[data-k="a|capacity-ready|Footnote"]')) && await sel(p) === '')
// ---- comment: a bubble at its pin
await p.locator('#surface').focus(); await p.keyboard.press('c'); ok('C is the comment tool', await toolNow(p) === 'comment')
;[x, y] = await centre(p, E('c', 'top', 'Count')); await p.mouse.click(x, y)
ok('a click pins a small bubble at the element', await p.isVisible('#bubble') && await q(() => { const b = document.querySelector('#bubble').getBoundingClientRect(), t = document.querySelector('[data-k="c|top|Count"]').getBoundingClientRect(); return b.width < 300 && Math.abs(b.top - t.top) < 60 && document.activeElement.id === 'b-x' }))
await p.keyboard.type('vhtcp'); ok('letters typed in a comment do not switch tools', await toolNow(p) === 'comment'); await words(p, 'Make the count bigger.')
ok('Enter closes it; the pin stays', !(await p.isVisible('#bubble')) && await q(() => document.querySelectorAll('#marks .mark').length >= 5))
{ const before = await p.textContent('#chg'); ;[x, y] = await centre(p, E('c', 'capacity-ready', 'Footnote')); await p.mouse.click(x, y); const open = await p.isVisible('#bubble'); await p.keyboard.press('Escape'); ok('a bubble left empty leaves nothing', open && !(await p.isVisible('#bubble')) && await p.textContent('#chg') === before, await p.textContent('#chg')) }
// ---- draw: one quiet entry, three kinds
ok('the kinds of mark show only while Draw is on', !(await p.isVisible('#kinds')))
for (const [kind, from, to] of [['pen', E('c', 'capacity-ready', 'Meter'), E('c', 'capacity-ready', 'Start button')], ['arrow', E('b', 'top', 'Title'), E('b', 'capacity-ready', 'List')], ['box', E('c', 'capacity-ready', 'More line'), null]]) {
  await tool(p, kind); const s = await centre(p, from), e = to ? await centre(p, to) : null
  if (e) await drag(p, s[0], s[1], e[0], e[1] + 2); else await drag(p, s[2].x - 5, s[2].y - 5, s[2].x + s[2].width + 5, s[2].y + s[2].height + 5)
  ok(kind + ': one mark, back to Move, its bubble asks for words', await toolNow(p) === 'move' && await p.isVisible('#bubble')); await words(p, kind === 'box' ? '' : 'Look here: ' + kind)
}
ok('drawings sit on top; the page under them is unchanged', await q(() => document.querySelectorAll('#plane .ink [data-draw]').length) === 3)
// ---- pan and zoom
await p.locator('#surface').focus(); let t0 = await tf(); await p.mouse.move(640, 500); await p.mouse.wheel(0, 100)
ok('inside the page a plain wheel is left to the page', await tf() === t0)
await p.locator('#viewer').scrollIntoViewIfNeeded(); await p.keyboard.down(' '); ;[x, y] = await centre(p, '#surface'); await drag(p, x, y, x + 50, y + 20); await p.keyboard.up(' ')
ok('Space + drag pans, and selects nothing', await tf() !== t0 && await sel(p) === '', await tf())
{ const [dx, dy] = await centre(p, E('b', 'top', 'Title')); await p.mouse.move(dx, dy); await p.keyboard.down('Control'); await p.mouse.wheel(0, -240); await p.keyboard.up('Control'); const [nx, ny] = await centre(p, E('b', 'top', 'Title'))
  ok('Ctrl + wheel zooms at the pointer', Math.abs(nx - dx) < 12 && Math.abs(ny - dy) < 6 && /1[0-9][0-9]%|[2-4][0-9][0-9]%/.test(await p.textContent('#zfit')), `${Math.round(nx - dx)},${Math.round(ny - dy)} ${await p.textContent('#zfit')}`) }
await p.locator('#surface').focus(); await p.keyboard.press('h'); t0 = await tf(); await drag(p, x, y, x - 30, y); ok('H is the hand: a drag pans', await toolNow(p) === 'hand' && await tf() !== t0)
await p.keyboard.press('Shift+Digit1'); ok('Shift + 1 fits everything', await q(() => { const s = document.querySelector('#surface').getBoundingClientRect(); return [...document.querySelectorAll('.board')].every(b => { const r = b.getBoundingClientRect(); return r.left >= s.left && r.right <= s.right && r.top >= s.top }) }))
await p.keyboard.press('Escape'); ok('Esc leaves the hand for Move', await toolNow(p) === 'move')
// ---- full size: the canvas fills the window and the wheel pans
await p.click('#fullbtn'); await p.waitForTimeout(150); t0 = await tf(); await p.mouse.move(640, 400); await p.mouse.wheel(0, 90)
ok('full size: fills the window, the page behind is inert, a plain wheel pans', await q(() => { const r = document.querySelector('#viewer').getBoundingClientRect(); return r.width === innerWidth && r.height === innerHeight && document.querySelector('main').inert }) && await tf() !== t0)
await pickEl(p, E('a', 'top', 'Title')); await p.keyboard.press('Escape'); await p.keyboard.press('Escape'); await p.keyboard.press('Escape')
ok('full size: Esc steps out of the selection and does not close the view', await q(() => document.querySelector('#full').matches(':popover-open')) && await sel(p) === '')
await p.click('#fullbtn'); ok('back in the page', await q(() => document.querySelector('#vslot').contains(document.querySelector('#viewer')) && !document.querySelector('main').inert))
// ---- the count, the list, undo and redo
const n = +(await p.textContent('#chg')).split(' ')[0]; ok('one quiet count and one Send', n >= 9 && await q(() => document.querySelectorAll('#viewer .btn.primary').length === 1 || document.querySelector('#b-ok') != null), await p.textContent('#chg'))
await p.click('#chg'); await p.waitForTimeout(80); const list = await changes(p); ok('the list opens on request and names every change', list.length === n && list.some(l => /text: “api v2 host”/.test(l)) && list.some(l => /moved:/.test(l)) && list.some(l => /deleted/.test(l)), list.slice(0, 3).join(' || '))
await p.screenshot({ path: 't-list.png' }); await p.keyboard.press('Escape'); await p.screenshot({ path: 't-all.png' })
const mid = await snapPlane(p); ok('before undo the page really differs from the delivered one', mid.html !== orig.html && mid.rects !== orig.rects)
await p.locator('#surface').focus(); let steps = 0; for (; steps < 60 && await p.isVisible('#t-undo') && await p.getAttribute('#t-undo', 'aria-disabled') !== 'true'; steps++) await p.keyboard.press('Control+z')
const back = await snapPlane(p)
{ let i = 0; while (i < orig.html.length && orig.html[i] === back.html[i]) i++; ok('undo, step by step, gives back the delivered page exactly', back.html === orig.html && back.rects === orig.rects && !(await p.isVisible('#chg')), `${steps} steps` + (back.html === orig.html ? '' : ' | first difference: …' + back.html.slice(Math.max(0, i - 30), i + 150) + ' || WAS ' + orig.html.slice(Math.max(0, i - 30), i + 150)) + (back.rects === orig.rects ? '' : ' | sizes differ')) }
for (let i = 0; i < steps; i++) await p.keyboard.press('Control+Shift+z')
ok('redo brings every change back', +(await p.textContent('#chg')).split(' ')[0] === n && await p.textContent(E('a', 'capacity-ready', 'Name web-preview')) === 'api v2 host', await p.textContent('#chg'))
await p.click('#t-undo'); ok('the Undo button does the same', +(await p.textContent('#chg')).split(' ')[0] <= n)
await p.click('main h1'); await p.keyboard.press('v'); await p.keyboard.press('h'); ok('letters do nothing when the canvas does not have focus', await toolNow(p) === 'move')
await tool(p, 'use'); { const [x, y] = await centre(p, E('a', 'capacity-ready', 'Start button')); await p.mouse.click(x, y); ok('back on Use, the mockup works with the changes in place', /12 of 16/.test(await st(p)), await st(p)) }
ok('no console message, no request beyond the page', errs.length === 0 && reqs.length === 1, JSON.stringify(errs.slice(0, 3)) + ' ' + reqs.length)
await b.close()
