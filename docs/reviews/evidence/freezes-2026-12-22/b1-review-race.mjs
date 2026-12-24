// Random writes from a SECOND connection at every await of a pass: whenever the engine would reuse its list, a fresh read must equal it.
import {mkdtempSync,rmSync} from "node:fs"; import {tmpdir} from "node:os";
const {WT}=process.env, TMP=mkdtempSync(tmpdir()+"/b1-race-"); process.env.MANTA_STATE_HOME=TMP; // usage: WT=<worktree with node_modules> node --no-warnings b1-review-race.mjs
const {createRequestStore}=await import(`${WT}/src/server/requests/store.mjs`),{createRequestsEngine}=await import(`${WT}/src/server/requests/engine.mjs`);
let seed=1;const rnd=()=>(seed=(seed*48271)%2147483647)/2147483647,pick=a=>a[Math.floor(rnd()*a.length)];
let reused=0,rebuilt=0,writes=0,stale=0,packets=0;
for(let run=0;run<60;run++){const dir=mkdtempSync(TMP+"/r-"),path=dir+"/state.sqlite";let clock=1000;const now=()=>++clock;
 const s=createRequestStore({path,now}),o=createRequestStore({path,now});s.enroll({sessionId:"lead",projectSlug:"pilot-0123456789",enabled:true,sinceAt:0});
 let k=0;const reqs=[],unsure=[];
 const say=(st,intent)=>{const id=`m${k++}`,text=`Ask ${id}`;st.reserveHuman({sessionId:"lead",messageId:id,text,createdAt:10+k});st.delivered({sessionId:"lead",messageId:id,origin:"user"});const r=st.classify({sessionId:"lead",messageId:id,intents:[{span:{start:0,end:text.length,quote:text},...(intent.kind==="uncertain"?{}:{title:text}),...intent}]})[0];if(intent.kind==="new")reqs.push(r.requestId);if(intent.kind==="uncertain")unsure.push(r.intakeId);};
 const write=()=>{writes++;const x=rnd();if(x<.3&&reqs.length<18)say(o,{kind:"new"});else if(x<.6)say(o,{kind:"revise",requestId:pick(reqs)});else if(x<.75)say(o,{kind:"uncertain"});else if(unsure.length)say(o,{kind:"revise",requestId:pick(reqs),resolvesIntakeId:unsure.pop()});else o.successor("lead","next");};
 for(let i=0;i<4;i++)say(s,{kind:"new"});
 for(let i=0;i<8;i++)s.rememberCompleted("lead",`a${i}`,{messageId:`a${i}`,parts:[{partId:`a${i}:t`,text:`Answer ${i}`,completedAt:500}],createdAt:90,completedAt:500,observedAt:500});
 const rev=s.revision,list=s.attributionList;let kept=null,armed=false;const srt=v=>JSON.stringify({...v,rows:[...v.rows].sort((a,b)=>a.request.requestId.localeCompare(b.request.requestId))});
 s.attributionList=id=>{const v=list(id);kept={r:armed,j:srt(v)};rebuilt++;return v;};
 s.revision=()=>{const r=rev();if(kept&&kept.r===r){reused++;if(srt(list("lead"))!==kept.j)stale++;}armed=r;return r;};
 const e=createRequestsEngine({store:s,now,warn(){},classifySession:async()=>"led",oc:{listMessagesSince:async()=>({messages:[],records:[],hasMore:false}),getMessage:async()=>null},resolveWriter:async()=>{if(rnd()<.4)write();return{providerID:"f",modelID:"m"}},generate:async()=>{packets++;if(rnd()<.5)write();return JSON.stringify({v:1,answers:[],unassignedReceiptIds:[]})}});
 for(let i=0;i<3;i++){await e.observeRaw({type:"session.step.ended",data:{sessionID:"lead"}});await e.idle();if(rnd()<.5)write();}
 e.stop();s.close();o.close();rmSync(dir,{recursive:true});}
rmSync(TMP,{recursive:true});console.log({packets,writes,rebuilt,reused,stale});
