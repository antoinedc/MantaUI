// Owner review of 7491df6c (#294): the real backlog with a model that fails its first tries like the live one.
// Paths are those of the review; adjust before a rerun. Usage: REV=0.141 NEW=0.251 node --import ./scripts/testSandbox.mjs sim.mjs <root> <fail rate> <seed>
// real backlog, model that fails like the live one. usage: sim.mjs <root> <failFirst> <seed>
import {DatabaseSync} from "node:sqlite"; import {copyFileSync,mkdtempSync,rmSync} from "node:fs"; import {join,resolve} from "node:path"; import {pathToFileURL} from "node:url";
const [root,pf,seed]=process.argv.slice(2);const FAIL=Number(pf);let x=Number(seed)||1;const rnd=()=>{x=(x*1103515245+12345)%2147483648;return x/2147483648;};
const load=(f)=>import(pathToFileURL(resolve(root,"src/server/requests",f)).href);const {createRequestsEngine}=await load("engine.mjs");const {createRequestStore}=await load("store.mjs");
const dir=mkdtempSync("/tmp/opencode/or294/sim-");const path=join(dir,"s.sqlite");copyFileSync("/tmp/opencode/or294/copy.sqlite",path);
const db=new DatabaseSync(path);db.exec("DELETE FROM request_unfinished; UPDATE request_extraction SET attempts=0,next_at=0 WHERE done=0");
let clock=Date.now();const now=()=>clock;const store=createRequestStore({path,now});
const maxRow=db.prepare("SELECT max(rowid) m FROM request_revision").get().m;
const big=db.prepare("SELECT e.id,(SELECT session_id FROM session_scope s WHERE s.enrollment_id=e.id LIMIT 1) sid FROM enrollment e WHERE enabled=1 AND (SELECT count(*) FROM request r WHERE r.enrollment_id=e.id)>20").all();
let calls=0,ansNoOwn=0,ans=0;const unreadAt=db.prepare("SELECT count(*) n FROM source WHERE enrollment_id=? AND state='delivered' AND classification IS NULL AND created_at<=? AND created_at>=?");
const eOf=new Map(big.map(b=>[b.sid,b.id]));const stats={failed:0,rev:0,nw:0};
const engine=createRequestsEngine({store,now,warn:()=>{},classifySession:async()=>"led",oc:{listMessagesSince:async()=>({messages:[],records:[],hasMore:false}),getMessage:async()=>null},resolveWriter:async()=>({providerID:"g",modelID:"n"}),
generate:async({instruction})=>{calls++;const p=JSON.parse(instruction.slice(instruction.indexOf("\nPACKET=")+8));
 if(!p.source.userMessageId){ans++;const e=eOf.get(p.source.sessionId);const start=store.attributionStart?.(p.source.sessionId)??0;const t=Math.max(...p.source.parts.map(q=>q.completedAt));
   // the message this answer follows (latest delivered before it finished) is still unread => its request can't be in the saved list
   const own=db.prepare("SELECT classification c FROM source WHERE enrollment_id=? AND state='delivered' AND created_at<=? ORDER BY created_at DESC LIMIT 1").get(e,t);if(own&&own.c===null)ansNoOwn++;return JSON.stringify({v:1,answers:[],unassignedReceiptIds:[]});}
 if(rnd()<FAIL){stats.failed++;throw new Error("timeout");}
 const span={start:0,end:p.source.text.length,quote:p.source.text},r=rnd();const base={reason:"r",resolvesIntakeId:null,span};
 if(r<REV&&p.candidates.length){stats.rev++;const c=p.candidates.map(c=>c.request.requestId);const order=db.prepare("SELECT id FROM request WHERE id IN ("+c.map(()=>"?").join()+") ORDER BY updated_at DESC").all(...c).map(q=>q.id);const pick=order[Math.min(order.length-1,Math.floor(-Math.log(1-rnd())*3))];return JSON.stringify({v:1,intents:[{...base,kind:"revise",title:"t",requestId:pick}]});}
 if(r<REV+NEW){stats.nw++;return JSON.stringify({v:1,intents:[{...base,kind:"new",title:"t",requestId:null}]});}
 return JSON.stringify({v:1,intents:[]});}});
const REV=Number(process.env.REV),NEW=Number(process.env.NEW);
const sess=store.sessions().filter(s=>big.some(b=>b.id===store.enrollment(s.sessionId).id)).map(s=>s.sessionId);for(const s of sess)eOf.set(s,store.enrollment(s).id);for(let k=0;k<8;k++){await Promise.all(sess.map(s=>engine.observeRaw({type:"session.step.ended",data:{sessionID:s}})));await engine.idle();clock+=400_000;}
const rows=db.prepare("SELECT v.rowid rid,v.request_id r,v.revision n,(SELECT created_at FROM source WHERE message_id=json_extract(v.source_span,'$.userMessageId')) t FROM request_revision v ORDER BY r,n").all();
let inv=0,prev=null;const cur=new Set();for(const r of rows){if(prev&&prev.r===r.r&&r.rid>maxRow&&r.t<prev.t){inv++;cur.add(r.r);}prev=r;}
const states=big.map(b=>store.enrollment(b.sid).tracking.state);
console.log(JSON.stringify({root:root.slice(-10),calls,...stats,olderTextOverNewer:inv,requests:cur.size,answers:ans,answersAskedBeforeTheirOwnMessageWasRead:ansNoOwn,unreadLeft:big.reduce((a,b)=>a+store.unclassified(b.sid).length,0),states}));
engine.stop();store.close();db.close();rmSync(dir,{recursive:true,force:true});process.exit(0);
