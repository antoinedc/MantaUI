// Read-only. How recently active the chosen request was among those offered; placeholders per chat size; unread backlog.
// Usage: node recency.mjs <state.sqlite>
import {DatabaseSync} from "node:sqlite";
const d=new DatabaseSync(process.argv[2],{readOnly:true});
const all=(s,...a)=>d.prepare(s).all(...a);
// activity events per request
const ev=new Map();const add=(r,t)=>{if(!t)return;(ev.get(r)??ev.set(r,[]).get(r)).push(t)};
const reqs=all("SELECT id,enrollment_id e,created_at FROM request");
for(const r of reqs)add(r.id,r.created_at);
for(const r of all("SELECT rr.request_id id,s.created_at t FROM request_revision rr JOIN source s ON s.message_id=json_extract(rr.source_span,'$.userMessageId')"))add(r.id,r.t);
const ans=all("SELECT request_id id,json_extract(data,'$.recordedAt') t FROM request_answer");for(const a of ans)add(a.id,a.t);
const noAtt=new Map([...ev].map(([k,v])=>[k,[...v]]));
const att=all("SELECT a.request_id id,a.started_at t,o.agent,r.enrollment_id e FROM attempt a JOIN request r ON r.id=a.request_id JOIN operation o ON o.id=a.operation_id WHERE a.started_at IS NOT NULL ORDER BY a.started_at");
for(const a of att)add(a.id,a.t);
const last=(m,id,T)=>Math.max(-1,...(m.get(id)??[]).filter(t=>t<T));
const rank=(m,ids,pick,T)=>{const p=last(m,pick,T);return 1+ids.filter(x=>x!==pick&&last(m,x,T)>p).length};
const show=(n,r)=>{const f=k=>r.filter(x=>x>k).length;console.log(n,"n",r.length,"missed at K=3/5/8/10/15/20:",[3,5,8,10,15,20].map(k=>`${f(k)} (${(100*f(k)/r.length).toFixed(1)}%)`).join(" "))};
for(const kind of ["intent","answer"])for(const min of [1,11,15]){const A=[],B=[];
 for(const x of all("SELECT input,output FROM request_extraction WHERE kind=? AND output IS NOT NULL",kind)){const i=JSON.parse(x.input),o=JSON.parse(x.output);
  const c=(i.candidates??i.requests).map(q=>q.request.requestId);if(c.length<min)continue;
  const T=kind==="intent"?i.source.createdAt:Math.max(...i.source.parts.map(p=>p.completedAt));
  for(const p of kind==="intent"?o.intents.filter(y=>y.requestId).map(y=>y.requestId):o.answers.map(y=>y.request.requestId)){A.push(rank(ev,c,p,T));B.push(rank(noAtt,c,p,T))}}
 show(`${kind} offered>=${min} activity incl launches`,A);show(`${kind} offered>=${min} without launches   `,B)}
// independent: launches in chats, request rank among ALL chat requests at launch time
const byE=new Map();for(const r of reqs)(byE.get(r.e)??byE.set(r.e,[]).get(r.e)).push(r);
const L=[],L2=[];for(const a of att){const ids=byE.get(a.e).filter(r=>r.created_at<a.t).map(r=>r.id);if(ids.length<=20)continue;L.push(rank(ev,ids,a.id,a.t-1));}
show("launches in >20-request chats",L);
console.log("implicit by chat size",all("SELECT CASE WHEN n>20 THEN '>20' ELSE '<=20' END b,sum(n) reqs,sum(i) impl FROM (SELECT count(*) n,sum(coalesce(l.implicit,0)) i FROM request r LEFT JOIN request_label l ON l.request_id=r.id GROUP BY r.enrollment_id) GROUP BY 1"));
console.log("unfinished rows",all("SELECT count(*) n,count(distinct session_id) s FROM request_unfinished"));
const t=all("SELECT avg(length(text)) a FROM source")[0];
console.log("classified kinds",all("SELECT json_extract(j.value,'$.kind') k,count(*) n FROM source s,json_each(s.classification) j WHERE s.classification IS NOT NULL GROUP BY 1"),"empty",all("SELECT count(*) n FROM source WHERE classification='[]'"));
// window backlog
for(const W of [20,50]){let n=0,ch=0;for(const e of all("SELECT DISTINCT enrollment_id e FROM source")){const k=all("SELECT classification c FROM source WHERE enrollment_id=? AND state='delivered' ORDER BY created_at DESC,message_id DESC LIMIT ?",e.e,W).filter(x=>x.c===null).length;if(k){n+=k;ch++}}console.log("window",W,"unread",n,"chats",ch)}
// answers never asked within last 100 completed per session
let un=0,by=[];for(const s of all("SELECT s.session_id s,s.enrollment_id e FROM session_scope s")){const c=all("SELECT message_id m FROM request_completed WHERE session_id=? ORDER BY rowid DESC LIMIT 100",s.s);let k=0;for(const x of c)if(!d.prepare("SELECT 1 FROM request_extraction WHERE enrollment_id=? AND kind='answer' AND source_id=? LIMIT 1").get(s.e,x.m))k++;if(k>10)by.push([s.e.slice(-6),k]);un+=k}
console.log("completed-window never asked",un,JSON.stringify(by));
console.log("big unread text",all("SELECT substr(enrollment_id,-6) e,length(text) n,datetime(created_at/1000,'unixepoch') t FROM source WHERE classification IS NULL AND state='delivered' ORDER BY 2 DESC LIMIT 4"));
