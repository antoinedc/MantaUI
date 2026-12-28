// Checks for the proposal page. Run one with: node docs/screens/visual-mockups/src/checks/<name>.mjs (needs the repo's dev dependencies and Chrome; CHROME=/path overrides).
// Each prints PASS or FAIL per line. Screenshots go to SHOTS, or the system temp folder.
// Every check loads the page the way the box serves it: in a locked frame (sandbox, no network), unless it asks for { plain: true }.
import { tmpdir } from 'node:os'
import { readFileSync } from 'node:fs'
const { chromium } = await import('@playwright/test').catch(() => import('playwright-core'))
process.chdir(process.env.SHOTS ?? tmpdir())
export const PAGE = new URL('../../proposal.html', import.meta.url)
export const FILE = PAGE.href
export const CSP = "sandbox allow-scripts; default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; font-src data:; connect-src 'none'; form-action 'none'"
export const launch = () => chromium.launch({ executablePath: process.env.CHROME ?? '/usr/bin/google-chrome', args: ['--no-sandbox'] })
export async function open(b, opts = {}) {
  const { plain, init, ...rest } = opts
  const ctx = await b.newContext({ viewport: { width: 1440, height: 950 }, ...rest }), p = await ctx.newPage(), errs = [], reqs = []
  p.on('console', m => errs.push(m.type() + ': ' + m.text().slice(0, 200))); p.on('pageerror', e => errs.push('ERR ' + String(e).slice(0, 300))); p.on('request', r => reqs.push(r.url()))
  if (init) await p.addInitScript(init)
  if (!plain) await p.route('http://box.test/', r => r.fulfill({ contentType: 'text/html', headers: { 'content-security-policy': CSP }, body: readFileSync(PAGE, 'utf8') }))
  await p.goto(plain ? FILE : 'http://box.test/'); await p.waitForTimeout(300); return { p, errs, ctx, reqs }
}
export const ok = (name, cond, extra = '') => console.log((cond ? 'PASS ' : 'FAIL ') + name + (extra ? ' | ' + extra : ''))
export const E = (board, region, name) => `[data-k="${board}|${region}|${name}"]`
export const st = p => p.textContent('#status')
export const centre = async (p, sel) => { const r = await p.locator(sel).first().boundingBox(); return [r.x + r.width / 2, r.y + r.height / 2, r] }
export async function drag(p, x0, y0, x1, y1, steps = 10) { await p.mouse.move(x0, y0); await p.mouse.down(); for (let i = 1; i <= steps; i++) await p.mouse.move(x0 + (x1 - x0) * i / steps, y0 + (y1 - y0) * i / steps); await p.mouse.up(); await p.waitForTimeout(60) }
// The delivered boards, as text (everything inside the canvas plane; where you have panned or zoomed to is not part of the page): every element with its attributes in name order (the mockup's own switch re-adds "hidden", which only changes the order they are written in), plus every named part's place and size.
export const snapPlane = p => p.evaluate(() => { const ser = n => n.nodeType === 3 ? n.data : n.nodeType !== 1 ? '' : '<' + n.localName + [...n.attributes].map(a => ` ${a.name}="${a.value}"`).sort().join('') + '>' + [...n.childNodes].map(ser).join('') + '</' + n.localName + '>'; return { html: [...document.querySelector('#plane').childNodes].map(ser).join(''), rects: [...document.querySelectorAll('#plane [data-k]')].map(e => [e.dataset.k, e.offsetLeft, e.offsetTop, e.offsetWidth, e.offsetHeight].join(',')).join(';') } })
/** '' when two snapshots are the same; otherwise where they first differ. */
export const diff = (a, b) => { if (a.html === b.html && a.rects === b.rects) return ''; let i = 0; while (i < a.html.length && a.html[i] === b.html[i]) i++; if (a.html !== b.html) return 'markup differs: …' + b.html.slice(Math.max(0, i - 40), i + 120) + ' || was …' + a.html.slice(Math.max(0, i - 40), i + 120); const x = a.rects.split(';'), y = b.rects.split(';'); return 'sizes differ: ' + y.filter((r, j) => r !== x[j]).slice(0, 3).join(' ; ') + ' || was ' + x.filter((r, j) => r !== y[j]).slice(0, 3).join(' ; ') }
// ---- what a person does in the new canvas
export const tool = async (p, t) => { if (['pen', 'arrow', 'box'].includes(t)) { await p.click('#tbar [data-tool="draw"]'); await p.click(`#kinds [data-kind="${t}"]`) } else await p.click(`#tbar [data-tool="${t}"]`) }
export const toolNow = p => p.getAttribute('#viewer', 'data-tool')
export const sel = p => p.evaluate(() => document.querySelector('#selbox').hidden ? '' : document.querySelector('#sname').textContent)
export const sizeLabel = p => p.textContent('#ssize')
/** Selects exactly this named part the way a person can: Ctrl + click goes to the deepest part, Shift + Enter steps out to it. */
export async function pickEl(p, selector) {
  const k = await p.locator(selector).first().getAttribute('data-k'), [x, y] = await centre(p, selector), now = () => p.evaluate(() => { const s = document.querySelector('#selbox'); return s.hidden ? '' : s.dataset.key })
  await p.keyboard.down('Control'); await p.mouse.click(x, y); await p.keyboard.up('Control')
  for (let i = 0; i < 6 && await now() !== k; i++) await p.keyboard.press('Shift+Enter')
  if (await now() !== k) throw new Error('could not select ' + selector + ', got ' + await now())
}
/** Resize what is selected by keys: Ctrl + arrows, 10 px with Shift. */
export async function sizeKeys(p, dw, dh) {
  for (const [d, neg, pos] of [[dw, 'ArrowLeft', 'ArrowRight'], [dh, 'ArrowUp', 'ArrowDown']]) { const k = d < 0 ? neg : pos; let n = Math.abs(d); for (; n >= 10; n -= 10) await p.keyboard.press('Control+Shift+' + k); for (; n > 0; n--) await p.keyboard.press('Control+' + k) }
}
export const changes = p => p.evaluate(() => [...document.querySelectorAll('#n-body .ni')].map(e => e.innerText.replace(/\s+/g, ' ')))
export const words = async (p, text) => { await p.fill('#b-x', text); await p.keyboard.press('Enter') }
