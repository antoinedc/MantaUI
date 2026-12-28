// Lowest text contrast on the page: using it, with a selection, a drawing's bubble and the list of changes open, and on the next version; light and dark.
import { launch, open, E, centre, drag, tool, pickEl, sizeKeys, words } from './lib.mjs'
const b = await launch(); let worst = 99
const audit = (p, label) => p.evaluate(label => {
  const cv = document.createElement('canvas').getContext('2d', { willReadFrequently: true })
  const rgba = c => { cv.clearRect(0, 0, 1, 1); cv.fillStyle = '#000'; cv.fillStyle = c; cv.fillRect(0, 0, 1, 1); const d = cv.getImageData(0, 0, 1, 1).data; return [d[0], d[1], d[2], d[3] / 255] }
  const over = (f, bg) => [0, 1, 2].map(i => f[i] * f[3] + bg[i] * (1 - f[3])).concat(1)
  const lum = c => { const [r, g, b] = c.map(v => { v /= 255; return v <= .03928 ? v / 12.92 : ((v + .055) / 1.055) ** 2.4 }); return .2126 * r + .7152 * g + .0722 * b }
  const bgOf = el => { const stack = []; for (let e = el; e; e = e.parentElement) { const s = getComputedStyle(e); if (s.backgroundImage !== 'none' && !/gradient\(.*transparent/.test(s.backgroundImage)) return null; const c = rgba(s.backgroundColor); if (c[3] > 0) { stack.push(c); if (c[3] === 1) break } } let bg = [255, 255, 255, 1]; const root = rgba(getComputedStyle(document.documentElement).backgroundColor); if (!stack.length || stack.at(-1)[3] < 1) bg = root[3] ? root : (matchMedia('(prefers-color-scheme: dark)').matches ? [0, 0, 0, 1] : bg); for (const c of stack.reverse()) bg = over(c, bg); return bg }
  const out = []
  for (const el of document.querySelectorAll('body *')) {
    if (![...el.childNodes].some(n => n.nodeType === 3 && n.textContent.trim())) continue
    const r = el.getBoundingClientRect(), s = getComputedStyle(el); if (!r.width || s.visibility === 'hidden' || el.closest('[hidden], svg') || el.disabled || el.closest('button:disabled')) continue
    const bg = bgOf(el); if (!bg) continue
    let fg = rgba(s.color); fg = over([fg[0], fg[1], fg[2], fg[3] * +s.opacity], bg)
    const a = lum(fg), c = lum(bg), ratio = (Math.max(a, c) + .05) / (Math.min(a, c) + .05)
    out.push([Math.round(ratio * 100) / 100, (el.className || el.tagName).toString().slice(0, 24), el.textContent.trim().slice(0, 30)])
  }
  out.sort((x, y) => x[0] - y[0]); return [label, ...out.slice(0, 4)]
}, label)
for (const scheme of ['light', 'dark']) {
  const { p } = await open(b, { colorScheme: scheme })
  const say = r => { worst = Math.min(worst, r[1][0]); console.log(JSON.stringify(r)) }
  say(await audit(p, scheme + ' using'))
  await tool(p, 'move'); await pickEl(p, E('a', 'capacity-ready', 'Row web-preview')); await sizeKeys(p, -16, 0); say(await audit(p, scheme + ' selected, the size label says what the layout gives'))
  await pickEl(p, E('a', 'capacity-ready', 'Meter')); await p.keyboard.press('ArrowDown')
  await tool(p, 'arrow'); const s = await centre(p, E('c', 'top', 'Count')), e = await centre(p, E('c', 'capacity-ready', 'Meter')); await drag(p, s[0], s[1], e[0], e[1])
  say(await audit(p, scheme + ' drawing, its bubble open')); await words(p, 'Look here'); await p.click('#chg'); await p.waitForTimeout(100); say(await audit(p, scheme + ' list of changes open')); await p.keyboard.press('Escape')
  await p.click('#n-send'); await p.waitForTimeout(1600); say(await audit(p, scheme + ' next version, answers open'))
}
console.log((worst >= 4.5 ? 'PASS ' : 'FAIL ') + 'lowest text contrast is ' + worst + ':1 (4.5 needed)')
await b.close()
