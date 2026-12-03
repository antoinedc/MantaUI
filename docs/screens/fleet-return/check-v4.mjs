import assert from 'node:assert/strict';
import {mkdir} from 'node:fs/promises';
const {chromium}=await import(process.env.PLAYWRIGHT_MODULE);
await mkdir('out',{recursive:true});
const b=await chromium.launch({args:['--no-sandbox']});
try{for(const width of [390,1280]){
 const p=await b.newPage({viewport:{width,height:900}});const errors=[];p.on('pageerror',e=>errors.push(String(e)));
 await p.goto(new URL('mockup-v4.html',import.meta.url).href);
 assert(await p.getByRole('link',{name:'Try the repair timeline'}).isVisible());
 await p.locator('[data-visit="2"]').click(); if(width===390)await p.locator('#theme').click();
 for(const state of ['auto','outage','owner']){
  await p.locator('#scenario').selectOption(state);
  assert.equal(await p.locator('#decision').count(),Number(state==='owner'));
  assert.equal(await p.evaluate(()=>document.documentElement.scrollWidth>innerWidth),false);
  await p.screenshot({path:`out/${width}-${state}.png`,fullPage:true});
 }
 const url=p.url();let moves=0;p.on('framenavigated',()=>moves++);
 const save=p.getByRole('button',{name:'Save rule and resume review'});await save.click();assert(await p.locator('#rule-error').innerText());
 await p.getByLabel('Only the owner',{exact:true}).check();let expected='Only the owner may approve quotes.';
 if(width===390){expected='Managers up to £100; owner above that.';await p.getByLabel('Or write your own rule').fill(expected);assert.equal(await p.locator(':checked[type=radio]').count(),0);}
 await save.press('Enter');assert.equal(await p.locator('#saved-rule').innerText(),'Rule saved: '+expected);assert(await p.locator('#resumed').evaluate(e=>e===document.activeElement));
 await p.locator('#scenario').selectOption('auto');await p.locator('#scenario').selectOption('owner');assert(await p.locator('#resumed').isVisible());assert.equal(p.url(),url);assert.equal(moves,0);assert.deepEqual(errors,[]);await p.close();
}console.log('PASS: all cases, empty, guided and custom answers, focused confirmation, retained state, no navigation or overflow, 390/1280px');}finally{await b.close();}
