// node probe.mjs <checkout> <copy.sqlite> <mode>. mode: instant | real (each call takes 30 ms) | fail43 (43% of message questions fail)
// Longest time the thread is not given back, per pass; "control" = same clock with no engine work.
import {copyFileSync,rmSync} from "node:fs";import {resolve} from "node:path";import {pathToFileURL} from "node:url";import {DatabaseSync} from "node:sqlite";
const [root,copy,mode]=process.argv.slice(2);const L=(f)=>import(pathToFileURL(resolve(root,"src/server/requests",f)).href);
const {createRequestsEngine}=await L("engine.mjs"),{createRequestStore}=await L("store.mjs");
const p=`${process.env.TMPDIR??"/tmp"}/w-${mode}-${process.pid}.sqlite`;copyFileSync(copy,p);const db=new DatabaseSync(p);db.exec("DELETE FROM request_unfinished; UPDATE request_extraction SET attempts=0,next_at=0 WHERE done=0");
let seed=7,calls=0;const roll=()=>(seed=(seed*1103515245+12345)%2147483648)/2147483648;
const store=createRequestStore({path:p});
const engine=createRequestsEngine({store,warn(){},classifySession:async()=>"led",oc:{listMessagesSince:async()=>({messages:[],records:[],hasMore:false}),getMessage:async()=>null},resolveWriter:async()=>({providerID:"g",modelID:"n"}),
 generate:async({instruction})=>{calls++;if(mode!=="instant")await new Promise(r=>setTimeout(r,30));const k=JSON.parse(instruction.slice(instruction.indexOf("\nPACKET=")+8)).source.userMessageId;if(k&&mode==="fail43"&&roll()<.43)throw new Error("timeout");return k?'{"v":1,"intents":[]}':'{"v":1,"answers":[],"unassignedReceiptIds":[]}';}});
const sess=db.prepare("SELECT s.session_id sid,s.enrollment_id e,(SELECT count(*) FROM request r WHERE r.enrollment_id=s.enrollment_id) n FROM session_scope s JOIN enrollment e ON e.id=s.enrollment_id WHERE enabled=1 ORDER BY n DESC").all().filter(s=>s.n>20||s.n===19);
const measure=async(f)=>{let last=performance.now(),block=0,over=0;const iv=setInterval(()=>{const n=performance.now();const d=n-last-1;block=Math.max(block,d);if(d>50)over++;last=n;},1);await new Promise(r=>setTimeout(r,20));block=over=0;last=performance.now();const c=process.cpuUsage(),t=performance.now();await f();await new Promise(r=>setTimeout(r,5));clearInterval(iv);const u=process.cpuUsage(c);return{block:Math.round(block),over,ms:Math.round(performance.now()-t),cpu:Math.round((u.user+u.system)/1000)};};
const pass=(s)=>measure(async()=>{await engine.observeRaw({type:"session.step.ended",data:{sessionID:s.sid}});await engine.idle();});
for(const s of sess){calls=0;const a=await pass(s),ac=calls;const idle=[],ctl=[];for(let i=0;i<12;i++){idle.push(await pass(s));ctl.push(await measure(()=>new Promise(r=>setTimeout(r,100))));}
 const left=store.unclassified(s.sid).length,so=(x)=>x.map(y=>y.block).sort((q,w)=>q-w).join(",");
 console.log(`${mode} requests ${s.n} | first: block ${a.block} ms, >50ms ${a.over}x, ${a.ms} ms, calls ${ac} | unread ${left} | next 12 blocks ${so(idle)} | cpu/pass ${idle.map(x=>x.cpu).sort((q,w)=>q-w)[6]} | control ${so(ctl)}`);}
engine.stop();store.close();db.close();for(const x of["","-wal","-shm"])rmSync(p+x,{force:true});process.exit(0);
