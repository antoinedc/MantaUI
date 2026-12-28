import { launch, open, E, st, centre, drag, snapPlane } from './lib.mjs'
const b = await launch(); const { p, errs } = await open(b)
const ok = (name, cond, extra = '') => console.log((cond ? 'PASS ' : 'FAIL ') + name + (extra ? ' | ' + extra : ''))
const notes = () => p.evaluate(() => [...document.querySelectorAll('#n-body .ni')].map(e => e.innerText.replace(/\s+/g, ' ')))
const orig = await snapPlane(p)
await p.click('#notesbtn')
ok('tools shown, Select on', await p.isVisible('#tools') && await p.getAttribute('[data-tool="select"]', 'aria-pressed') === 'true')
ok('undo disabled with a reason', await p.isDisabled('#t-undo') && (await p.getAttribute('#t-undo', 'title')).length > 0)
// ---- resize by handle, then undo = exact original
await p.click(E('a', 'capacity-ready', 'Start button'))
ok('click selects, does not press', /8.of 16/.test(await p.textContent(E('a', 'top', 'Count'))) && /Note on Start button/.test(await p.textContent('#c-title')))
let [hx, hy] = await centre(p, '#h-e'); await drag(p, hx, hy, hx - 80, hy)
const w1 = await p.evaluate(k => document.querySelector(k).offsetWidth, E('a', 'capacity-ready', 'Start button'))
ok('resize by handle', w1 < 290 && w1 > 180, 'width ' + w1 + ' | ' + await p.textContent('#c-w'))
await p.click('#t-undo'); const u1 = await snapPlane(p)
ok('undo resize restores the exact original', u1.html === orig.html && u1.rects === orig.rects, [u1.html === orig.html, u1.rects === orig.rects].join())
await p.click('#t-redo'); ok('redo brings it back', await p.evaluate(k => document.querySelector(k).offsetWidth, E('a', 'capacity-ready', 'Start button')) === w1)
await p.click('#w-less'); await p.focus('#h-s'); await p.keyboard.press('ArrowDown')
ok('buttons and keyboard resize', /→/.test(await p.textContent('#c-w')) && /→/.test(await p.textContent('#c-h')), await p.textContent('#c-w') + ' / ' + await p.textContent('#c-h'))
// ---- move by buttons
await p.click(E('a', 'capacity-ready', 'Meter')); await p.click('#m-next')
ok('Move down: into the list', /first in List/.test(await p.textContent('#c-place')), await p.textContent('#c-place'))
await p.click('#m-prev'); ok('Move up: back home drops the move', !(await p.isVisible('#c-unmove')), await p.textContent('#c-place'))
await p.click('#m-prev'); await p.click('#m-prev')
ok('Move up twice: into the title row', /in Title row/.test(await p.textContent('#c-place')) && /Move left/.test(await p.textContent('#m-prev')), await p.textContent('#c-place') + ' | ' + await p.textContent('#m-prev'))
// ---- move by dragging the grip: Start button above the list
// close the note box first: Playwright scrolls the page to reach a target the box covers, and the drag below needs the list in view
await p.keyboard.press('Escape'); await p.evaluate(() => document.querySelector('#viewer').scrollIntoView()); await p.click(E('a', 'capacity-ready', 'Start button')); await p.waitForTimeout(300)
let [gx, gy] = await centre(p, '#grip'); const [, ly, lr] = await centre(p, E('a', 'capacity-ready', 'List'))
await p.mouse.move(gx, gy); await p.mouse.down(); for (let i = 1; i <= 12; i++) await p.mouse.move(gx + 60, gy + (lr.y + 3 - gy) * i / 12)
const dropShown = await p.isVisible('#drop'); await p.screenshot({ path: 'm-drag.png' }); await p.mouse.up(); await p.waitForTimeout(300)
ok('drag by the grip: a line shows the place, then it lands before the list', dropShown && /before List|after Meter|first in Body/.test(await p.textContent('#c-place')), await p.textContent('#c-place') + ' | ' + await st(p))
ok('the Start button is the same element, not a copy', await p.evaluate(() => document.querySelectorAll('[data-k="a|capacity-ready|Start button"]').length) === 1)
// drag cancelled by Esc
;[gx, gy] = await centre(p, '#grip'); const before = await snapPlane(p)
await p.mouse.move(gx, gy); await p.mouse.down(); await p.mouse.move(gx + 30, gy + 120, { steps: 6 }); await p.keyboard.press('Escape'); await p.mouse.up(); await p.waitForTimeout(250)
const afterEsc = await snapPlane(p); ok('Esc cancels a drag', afterEsc.html === before.html, await st(p))
// a drag on the body of an element pans, never moves it
const [sx, sy] = await centre(p, E('b', 'capacity-ready', 'List')); const t0 = await p.$eval('#plane', e => e.style.transform); await drag(p, sx, sy, sx + 50, sy + 20)
ok('dragging an element body moves the boards, not the element', (await p.$eval('#plane', e => e.style.transform)) !== t0 && (await snapPlane(p)).html === before.html); await p.click('#zfit')
// ---- text
await p.click(E('a', 'top', 'Title')); await p.fill('#c-txt', 'Running sandboxes')
ok('text changes in place', (await p.textContent(E('a', 'top', 'Title'))) === 'Running sandboxes')
await p.fill('#c-txt', ''); ok('empty text is refused with a reason', (await p.textContent(E('a', 'top', 'Title'))) === 'Sandboxes' && /can’t be empty/.test(await p.textContent('#c-msg')))
await p.fill('#c-txt', 'Running sandboxes'); await p.keyboard.press('Enter')
await p.click(E('a', 'capacity-ready', 'Row web-preview')); ok('no text field where there is no single text', !(await p.isVisible('#c-txt')) && await p.isVisible('#c-notext'), await p.textContent('#c-notext'))
// ---- delete
await p.click(E('a', 'capacity-ready', 'Footnote')); await p.click('#c-del')
ok('delete hides it in the preview', !(await p.isVisible(E('a', 'capacity-ready', 'Footnote'))) && /Put it back/.test(await p.textContent('#c-del')), await st(p))
await p.click('#c-del'); ok('put it back', await p.isVisible(E('a', 'capacity-ready', 'Footnote'))); await p.click('#c-del')
// ---- select what it sits in
await p.click(E('b', 'capacity-ready', 'Row docs-build')); await p.click('#c-outer'); ok('select what it sits in', /Note on List/.test(await p.textContent('#c-title')))
// ---- drawings
await p.click('[data-tool="arrow"]'); const startB = await centre(p, E('b', 'capacity-ready', 'Start button')), meterB = await centre(p, E('b', 'capacity-ready', 'Meter')); await drag(p, startB[0], startB[1], meterB[0], meterB[1])
ok('arrow: one mark, back to Select, says what it points at', await p.getAttribute('[data-tool="select"]', 'aria-pressed') === 'true' && /arrow from Start button to Meter/.test(await p.textContent('#c-msg')), (await p.textContent('#c-msg')).slice(0, 80))
ok('drawing did not press the button', /8 of 16/.test(await p.textContent(E('b', 'capacity-ready', 'Meter'))))
await p.fill('#c-text', 'Put the button up here.')
await p.click('[data-tool="box"]'); const rowC = await centre(p, E('c', 'capacity-ready', 'List')); await drag(p, rowC[2].x - 6, rowC[2].y - 6, rowC[2].x + rowC[2].width + 6, rowC[2].y + rowC[2].height + 6)
ok('box around the list', /box around List/.test(await p.textContent('#c-msg')), (await p.textContent('#c-msg')).slice(0, 60))
await p.click('[data-tool="pen"]'); const pill = await centre(p, E('a', 'top', 'Count')); await p.mouse.move(pill[0] - 50, pill[1]); await p.mouse.down(); for (let i = 0; i <= 24; i++) { const a = i / 24 * Math.PI * 2; await p.mouse.move(pill[0] - 50 * Math.cos(a), pill[1] - 18 * Math.sin(a)) } await p.mouse.up(); await p.waitForTimeout(60)
ok('pen loop over the count', /pen mark (over|on) Count/.test(await p.textContent('#c-msg')), (await p.textContent('#c-msg')).slice(0, 60))
await p.click('[data-tool="pen"]'); await p.mouse.click(pill[0], pill[1] + 200); ok('a click with a draw tool draws nothing and says so', /Nothing drawn/.test(await st(p)), await st(p)); await p.keyboard.press('Escape')
// move a drawing
await p.screenshot({ path: 'm-ink.png' })
const shape = await p.locator('[data-board="c"] .ink [data-draw] .line').boundingBox(); const tr0 = await p.getAttribute('[data-board="c"] .ink [data-draw]', 'transform')
await drag(p, shape.x + shape.width / 2, shape.y + 1, shape.x + shape.width / 2, shape.y + 61)
ok('a drawing moves freely', (await p.getAttribute('[data-board="c"] .ink [data-draw]', 'transform')) !== tr0, await st(p))
// ---- board
await p.click('[data-board="c"] .bname'); ok('a board’s name selects the board', /Note on Board C/.test(await p.textContent('#c-title')) && /Move left/.test(await p.textContent('#m-prev')))
await p.click('#m-prev'); ok('board moved left', (await p.evaluate(() => [...document.querySelectorAll('.board')].map(b => b.dataset.board).join(''))) === 'acb', await p.textContent('#c-place'))
await p.keyboard.press('Escape')
console.log('notes:'); for (const n of await notes()) console.log('  ' + n.slice(0, 210))
await p.screenshot({ path: 'm-all.png' })
// ---- undo everything, redo everything
const full = await snapPlane(p); let steps = 0
while (!(await p.isDisabled('#t-undo'))) { await p.click('#t-undo'); steps++ }
const back = await snapPlane(p)
ok(`undo all (${steps} steps) restores the exact original markup and positions`, back.html === orig.html && back.rects === orig.rects, [back.html === orig.html, back.rects === orig.rects].join()); if (back.html !== orig.html) { let i = 0; while (back.html[i] === orig.html[i]) i++; console.log('   was', orig.html.slice(i - 60, i + 100)); console.log('   now', back.html.slice(i - 60, i + 100)) }
while (!(await p.isDisabled('#t-redo'))) await p.click('#t-redo')
const again = await snapPlane(p); ok('redo all gives the same page again', again.html === full.html && again.rects === full.rects)
await p.keyboard.press('Control+z'); await p.keyboard.press('Control+Shift+z'); ok('Ctrl+Z and Ctrl+Shift+Z', (await snapPlane(p)).html === full.html)
// ---- using the mockup still works after editing
await p.click('#notesbtn'); ok('Done leaves the tools', !(await p.isVisible('#tools')) && await p.isVisible('#voice'))
await p.click(E('a', 'capacity-ready', 'Start button')); ok('the moved, resized Start button still starts a sandbox', /12 of 16/.test(await st(p)) && /12/.test(await p.textContent(E('a', 'top', 'Count'))), await st(p))
ok('the changed title kept your words through the mockup’s own redraw', (await p.textContent(E('a', 'top', 'Title'))) === 'Running sandboxes')
await p.click('[data-manta-value="full"]'); await p.waitForTimeout(50); ok('switching screens still works and is confirmed', /Done\. “Sandbox limit reached” is showing/.test(await st(p)), await st(p))
ok('drawings stay with their screen', (await p.locator('.ink [data-draw]').count()) === 0)
await p.click('[data-say="1"]'); ok('voice line still works', /Usual case/.test(await st(p)) && (await p.locator('.ink [data-draw]').count()) === 3, await st(p))
console.log('errors', errs)
await p.screenshot({ path: 'm-done.png', fullPage: false })
await b.close()
