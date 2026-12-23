// node attr.mjs <profile>: every busy sample in exactly one bucket; async file-read work goes to the parse it leads to (next known parse within 250 ms)
import fs from 'fs';const p=JSON.parse(fs.readFileSync(process.argv[2]));const N=new Map(p.nodes.map(n=>[n.id,n]));const par=new Map();for(const n of p.nodes)for(const c of n.children||[])par.set(c,n.id);
const C=new Map();const st=id=>{if(C.has(id))return C.get(id);const s=[];let x=id;while(x){const c=N.get(x).callFrame;s.push(c.functionName+'@'+c.url.replace(/.*\/src\/server\//,'').replace(/.*node_modules\//,'nm/'));x=par.get(x)}C.set(id,s);return s};
const has=(s,r)=>s.some(z=>r.test(z));
const rules=[
['task file, strict re-read: parse',s=>has(s,/^loadJobsStrict@/)],
['launch attempts: project actions, dispatcher, launch',s=>has(s,/@projectActions\.mjs|^(launchRow|trackerLaunch|startJobV2|dispatchDue|launchable|claimRow|release|applyLimits)@/)||has(s,/@filePath\.mjs|@knowledge\/secretScan/)],
['handoff-successor scan',s=>has(s,/^isSuccessor@/)],
['agent changes file: parse',s=>has(s,/^readStore@agents\.mjs/)],
['task questions file: parse',s=>has(s,/^readStore@taskQuestions/)],
['tracker overview for Needs you',s=>has(s,/^fleetView@/)&&has(s,/^needsYou@|^readTrackerView@/)],
['tracker overview for the task list',s=>has(s,/^fleetView@/)],
['tracker, other',s=>has(s,/@tracker\//)],
['topic summaries',s=>has(s,/@topics\//)],
['session tree, rest',s=>has(s,/@sessionStatus\.mjs/)],
['agent folders re-scan (yaml, skills)',s=>has(s,/^(scan|scanFolder|skillsOf|skillHeaderOf|parseAgentMd|readOptional)@agents|nm\/yaml/)],
['agents, other (task list, Needs you, conversations)',s=>has(s,/@agents\.mjs|@fleetView|@work\//)],
['request tracking store',s=>has(s,/@requests\//)],
['routines',s=>has(s,/@routines\.mjs/)],
['task engine, other',s=>has(s,/@delegate\.mjs|@jobViews/)],
['opencode requests and event stream',s=>has(s,/@opencode(Client)?\.mjs|@streamInterp|nm\/@opencode/)],
['answers to apps (rpc, zlib, events)',s=>has(s,/@rpc\.mjs|@events\.mjs|node:zlib/)],
['garbage collection',s=>/garbage/.test(s[0])],
['profiler / native, no owner',s=>/^\(program\)/.test(s[0])],
];
const T=new Map();const seq=[];let tot=0,t=0;for(let i=0;i<p.samples.length;i++){const d=(p.timeDeltas[i+1]??0)/1e3;const s=st(p.samples[i]);tot+=d;let k;if(/^\(idle\)/.test(s[0]))k=null;else{const r=rules.find(([,f])=>f(s));k=r?r[0]:(has(s,/^write@node:string_decoder|^readFileHandle@/)?'?read':has(s,/@.*server|\.mjs/)?'other server code':'?native async')}seq.push([t,d,k]);t+=d}
const parse={'task file, strict re-read: parse':'task file, strict re-read: read + decode','agent changes file: parse':'agent changes file: read + decode','task questions file: parse':'task questions file: read + decode'};
let next=null;for(let i=seq.length-1;i>=0;i--){const q=seq[i];if(parse[q[2]])next={k:parse[q[2]],t:q[0]};if(q[2]==='?read')q[2]=next&&next.t-q[0]<250?next.k:'other file reads'}
for(const [,d,k] of seq)if(k)T.set(k,(T.get(k)||0)+d);
let sum=0;for(const [k,v] of [...T].sort((a,b)=>b[1]-a[1])){sum+=v;console.log((v/tot*100).toFixed(2).padStart(6),k)}console.log((sum/tot*100).toFixed(1),'busy total');
