// Checks for the proposal page. Run one with: node docs/screens/visual-mockups/src/checks/<name>.mjs (needs the repo's dev dependencies and Chrome; CHROME=/path overrides).
// Each prints PASS or FAIL per line. Screenshots go to SHOTS, or the system temp folder.
import { tmpdir } from 'node:os'
const { chromium } = await import('@playwright/test').catch(() => import('playwright-core'))
process.chdir(process.env.SHOTS ?? tmpdir())
export const PAGE = new URL('../../proposal.html', import.meta.url)
export const FILE = PAGE.href
export const launch = () => chromium.launch({ executablePath: process.env.CHROME ?? '/usr/bin/google-chrome', args: ['--no-sandbox'] })
export async function open(b, opts = {}) {
  const ctx = await b.newContext({ viewport: { width: 1440, height: 950 }, ...opts }), p = await ctx.newPage(), errs = []
  p.on('console', m => errs.push(m.type() + ': ' + m.text().slice(0, 200))); p.on('pageerror', e => errs.push('ERR ' + String(e).slice(0, 300)))
  await p.goto(opts.url ?? FILE); await p.waitForTimeout(300); return { p, errs, ctx }
}
export const E = (board, region, name) => `[data-k="${board}|${region}|${name}"]`
export const st = p => p.textContent('#status')
export const centre = async (p, sel) => { const r = await p.locator(sel).boundingBox(); return [r.x + r.width / 2, r.y + r.height / 2, r] }
export async function drag(p, x0, y0, x1, y1, steps = 10) { await p.mouse.move(x0, y0); await p.mouse.down(); for (let i = 1; i <= steps; i++) await p.mouse.move(x0 + (x1 - x0) * i / steps, y0 + (y1 - y0) * i / steps); await p.mouse.up(); await p.waitForTimeout(60) }
export const snapPlane = p => p.evaluate(() => ({ html: document.querySelector('#plane').innerHTML.replaceAll(' tabindex="0"', ''), raw: document.querySelector('#plane').innerHTML, rects: [...document.querySelectorAll('#plane [data-k]')].map(e => [e.dataset.k, e.offsetLeft, e.offsetTop, e.offsetWidth, e.offsetHeight].join(',')).join(';') }))
