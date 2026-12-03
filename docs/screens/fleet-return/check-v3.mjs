// Run on Freestyle; measure the same border box with identical browser settings.
import assert from 'node:assert/strict';
import {mkdir} from 'node:fs/promises';
const {chromium}=await import(process.env.PLAYWRIGHT_MODULE);
await mkdir('out',{recursive:true});
const browser=await chromium.launch({args:['--no-sandbox']});
try {
 const p=await browser.newPage(); const errors=[];p.on('pageerror',e=>errors.push(String(e)));
 for(const width of [1280,390]){
  await p.setViewportSize({width,height:900});const heights=[];
  for(const version of [2,3]){
   await p.goto(new URL(`mockup-v${version}.html`,import.meta.url).href);
   heights.push((await p.locator('.feature.focus').boundingBox()).height);
  }
  console.log(width,'Visit 1 height V2 → V3:',...heights);assert(heights[1]<heights[0]);
  for(const visit of [1,2]){
   await p.locator(`[data-visit="${visit}"]`).click();
   assert.equal(await p.locator('details[open]').count(),0);
   assert.equal(await p.evaluate(()=>document.documentElement.scrollWidth>innerWidth),false);
   for(const theme of ['light','dark']){
    if(await p.locator('html').getAttribute('data-theme')!==theme)await p.locator('#theme').click();
    await p.screenshot({path:`out/${width}-${visit}-${theme}.png`,fullPage:true});
   }
   await p.locator('details summary').first().press('Enter');assert(await p.locator('.task-list').isVisible());
   if(visit===2){await p.getByText('Repair mockup · unchanged',{exact:true}).click();}
   await p.getByRole('link',{name:'Try the repair timeline'}).click();await p.getByRole('heading',{name:'Repair timeline',exact:true}).waitFor();
   await p.getByRole('button',{name:'Back to Alder'}).click();await p.locator('.feature.focus').waitFor();
  }
  await p.getByRole('button',{name:'Ask Manta about the review'}).click();await p.getByLabel('Your question').waitFor();
 }
 assert.deepEqual(errors,[]);console.log('PASS');
}finally{await browser.close();}
