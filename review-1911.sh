# Review-only probes for a disposable Freestyle copy of 61658d26 after npm ci
set -e
cat >>src/server/scheduleCancel.test.mjs <<'JS'
test('probe twins',async()=>{
const w=world([job('aa11aa11',{prompt:'same'}),job('bb22bb22',{prompt:'same',cron:'5 * * * *',recurring:false})]);w.engine.observeEvent(status('ses_1','busy'));await w.scheduler().tick();w.setMinute(10);await w.scheduler().tick();assert.ok((await deleteJob('aa11aa11',w.store)).deleted);boundary(w.engine,'ses_1');await wait();assert.equal(w.sent.length,1);
});
test('probe lock',async()=>{const {listJobs}=await import('./schedule.mjs');const s=makeStore();const js=await Promise.all(Array.from({length:20},(_,i)=>createJob({prompt:`test${i}`,sessionID:'x',cron:'* * * * *'},s)));const sent=[];const a=createScheduler({...s,now:()=>at(5),sendPrompt:async a=>sent.push(a.text)});await Promise.all([a.tick(),a.tick(),listJobs('x',s),...js.slice(0,10).map(j=>deleteJob(j.job.id,s))]);await a.tick();assert.equal((await listJobs('x',s)).length,10);for(let i=10;i<20;i++)assert.equal(sent.filter(t=>t===`test${i}`).length,1)});
JS
cat >>src/server/ctoConversation.test.mjs <<'JS'
for(const reboot of [false,true])test('probe CTO '+reboot,async()=>{
const {createScheduler,deleteJob,createJob}=await import('./schedule.mjs');let busy=true;const store=memoryStore('admission');const admissionOptions={store,isBusy:()=>busy};const t=compose({admissionOptions});const {sessionId}=await dispatch(t.handlers,'cto:conversation-open',[]);let jobs=[];const s={load:async()=>structuredClone(jobs),save:async j=>jobs=j};const {job}=await createJob({prompt:'check',cron:'* * * * *',sessionID:sessionId},s);await createScheduler({...s,sendPrompt:a=>t.pd.deliver(a)}).tick();await t.admission.tick();assert.equal(t.oc.sends.length,0);assert.ok((await deleteJob(job.id,s)).deleted);busy=false;const u=reboot?compose({bindingStore:t.bStore,admissionOptions}):t;await u.admission.tick();await waitFor(()=>u.oc.sends.length);console.log('CTO after cancel',reboot,u.oc.sends.length);assert.equal(u.oc.sends.length,0);
});
JS
node --import ./scripts/testSandbox.mjs --test --test-name-pattern=probe src/server/{scheduleCancel,ctoConversation}.test.mjs
