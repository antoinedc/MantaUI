import assert from 'node:assert/strict';
import {mkdir} from 'node:fs/promises';
const {chromium}=await import(process.env.PLAYWRIGHT_MODULE);
await mkdir('out',{recursive:true});
const b=await chromium.launch({args:['--no-sandbox']});
try{for(const width of [390,1280]){
 const p=await b.newPage({viewport:{width,height:900}});const errors=[];p.on('pageerror',e=>errors.push(String(e)));
 await p.goto(new URL('mockup-v5.html',import.meta.url).href);
 assert(await p.getByRole('link',{name:'Try the repair timeline'}).isVisible());
 await p.getByRole('link',{name:'Try the repair timeline'}).click();await p.getByRole('heading',{name:'Repair timeline',exact:true}).waitFor();await p.getByRole('button',{name:'Back to Alder'}).click();await p.locator('.feature.focus').waitFor();
 await p.locator('[data-visit="2"]').click(); if(width===390)await p.locator('#theme').click();
 for(const state of ['auto','outage','owner']){
  await p.locator('#scenario').selectOption(state);
  assert.equal(await p.locator('#decision').count(),Number(state==='owner'));
  assert.equal(await p.evaluate(()=>document.documentElement.scrollWidth>innerWidth),false);
  if(state==='auto'){
   assert.match(await p.locator('main h2').first().innerText(),/Both affected builders can open previews again/);
   assert.equal(await p.locator('#scenario option:checked').innerText(),'Normal return');
   const timeline=p.getByText('Booking review in progress',{exact:true});assert(await timeline.isVisible());
   assert.equal(await p.locator('.secondary ol').isVisible(),false);
   assert.doesNotMatch(await p.locator('main h2,main summary,#scenario option').allTextContents().then(x=>x.join(' ')),/reassign|replacement|reviewer|13:2[567]/i);
   await timeline.press('Enter');assert.match(await p.locator('.secondary ol').innerText(),/13:27 · The replacement accepted/);await timeline.press('Enter');
   for(const name of ['Duplicate “Saved” message · fixed','Recurring watch · healthy · next 14:00']){const row=p.getByText(name,{exact:true});await row.click();assert(await row.evaluate(e=>e.parentElement.open));await row.click();}
  }else if(state==='outage'){assert.match(await p.locator('.update').innerText(),/release is on hold[\s\S]*retry at 13:45/);}
  await p.screenshot({path:`out/${width}-${state}.png`,fullPage:true});
 }
 const url=p.url();let moves=0;p.on('framenavigated',()=>moves++);
 const save=p.getByRole('button',{name:'Save rule and resume review'});await save.click();assert(await p.locator('#rule-error').innerText());
 await p.getByLabel('Only the owner',{exact:true}).check();let expected='Only the owner may approve quotes.';
 if(width===390){expected='Managers up to £100; owner above that.';await p.getByLabel('Or write your own rule').fill(expected);assert.equal(await p.locator(':checked[type=radio]').count(),0);}
 await save.press('Enter');assert.equal(await p.locator('#saved-rule').innerText(),'Rule saved: '+expected);assert(await p.locator('#resumed').evaluate(e=>e===document.activeElement));
 await p.locator('#scenario').selectOption('auto');await p.locator('#scenario').selectOption('owner');assert(await p.locator('#resumed').isVisible());assert.equal(p.url(),url);assert.equal(moves,0);assert.deepEqual(errors,[]);await p.close();
}console.log('PASS: all cases, empty, guided and custom answers, focused confirmation, retained state, no navigation or overflow, 390/1280px');}finally{await b.close();}
