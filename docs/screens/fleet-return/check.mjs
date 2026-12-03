// Targeted standalone-prototype check. Run on a disposable Freestyle VM only.
// PLAYWRIGHT_MODULE points to an installed Playwright module; no app build needed.
import assert from 'node:assert/strict';
import { mkdir } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
const { chromium } = await import(process.env.PLAYWRIGHT_MODULE || 'playwright');
await mkdir('out', { recursive: true });
const browser = await chromium.launch({ args: ['--no-sandbox'] });
const page = await browser.newPage({ viewport: { width: 1280, height: 1000 } });
const errors=[];
page.on('pageerror', e=>errors.push(String(e)));
await page.goto(pathToFileURL(`${process.cwd()}/docs/screens/fleet-return/mockup.html`).href);
await page.getByRole('heading', {name:'Alder',exact:true}).waitFor();
assert.equal(await page.locator('.quiet details[open]').count(),0);
assert.match(await page.locator('main').innerText(),/Two builders still cannot open/);
await page.screenshot({path:'out/visit-1-light.png',fullPage:true});
await page.getByRole('link',{name:'Try the repair timeline'}).click();
await page.getByRole('heading',{name:'Repair timeline',exact:true}).waitFor();
await page.getByRole('button',{name:'Choose Birch'}).click();
assert.equal(await page.getByRole('button',{name:'Booked in this demo'}).isDisabled(),true);
await page.getByRole('button',{name:'Back to Alder'}).click();
await page.getByRole('heading',{name:'Alder',exact:true}).waitFor();
await page.getByRole('button',{name:'Visit 2'}).click();
assert.match(await page.locator('main').innerText(),/no reviewer is running/);
assert.equal(await page.locator('.quiet details[open]').count(),0);
await page.screenshot({path:'out/visit-2-light.png',fullPage:true});
await page.getByRole('button',{name:'Dark appearance'}).click();
await page.screenshot({path:'out/visit-2-dark.png',fullPage:true});
await page.getByRole('button',{name:'Visit 1'}).click();
await page.screenshot({path:'out/visit-1-dark.png',fullPage:true});
await page.getByText('Recurring watch · healthy',{exact:false}).click();
assert.equal(await page.locator('.quiet details[open]').count(),1);
await page.getByRole('button',{name:'Ask about Alder'}).click();
await page.getByLabel('Your question').waitFor();
await page.getByLabel('Your question').fill('Keep this question on error.');
await page.getByLabel('Simulate reply error').check();
await page.getByRole('button',{name:'Show simulated reply'}).click();
assert.match(await page.getByRole('status').innerText(),/Your question is kept/);
assert.equal(await page.getByLabel('Your question').inputValue(),'Keep this question on error.');
await page.getByLabel('Simulate reply error').uncheck();
await page.getByRole('button',{name:'Show simulated reply'}).click();
assert.match(await page.getByRole('status').innerText(),/09:30/);
await page.getByRole('button',{name:'Back to Alder'}).click();
await page.getByRole('heading',{name:'Alder',exact:true}).waitFor();
for(const state of ['loading','empty','partial','error','ready']){
 await page.getByLabel('Data state').selectOption(state);
 if(state==='error'){
  assert.match(await page.getByRole('alert').innerText(),/Couldn’t refresh/);
  await page.getByRole('button',{name:'Try again'}).click();
 }
}
for(const width of [1440,1024,760,390]){
 await page.setViewportSize({width,height:1000});
 assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth>innerWidth),false,`overflow at ${width}`);
}
await page.screenshot({path:'out/narrow-dark.png',fullPage:true});
await page.emulateMedia({reducedMotion:'reduce'});
assert.equal(await page.locator('.pulse').first().evaluate(e=>getComputedStyle(e).animationName),'none');
assert.deepEqual(errors,[]);
console.log('PASS: both visits, artifact/book/back, disclosures, Ask/error/retry/input retention, data states, 4 widths, reduced motion; no page errors.');
await browser.close();
