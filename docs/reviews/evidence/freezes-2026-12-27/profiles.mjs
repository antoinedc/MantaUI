import fs from "node:fs";
const since=process.argv[3], until="z";
// monotonic->wall
const off=Date.now()-Number(process.hrtime.bigint())/1e6;
const re=/^(\S+) \S+ node\[(\d+)\].*main thread frozen ([\d.]+)s(?: \(starting the profiler cost (\d+)ms)?.*file=(\S+)/;
const out=[];
for(const l of fs.readFileSync(process.argv[2],"utf8").split("\n")){const m=l.match(re);if(!m||m[1]<since||m[1]>until)continue;
 let p;try{p=JSON.parse(fs.readFileSync(m[5]))}catch{continue}
 const blocked=+m[5].match(/-(\d+)ms/)[1],S=+(m[4]??0);
 const by=new Map(p.nodes.map(x=>[x.id,x]));for(const x of p.nodes)for(const c of x.children??[])by.get(c).parent=x;
 const st=id=>{const s=[];for(let x=by.get(id);x&&x.callFrame.functionName!=="(root)";x=x.parent)s.push(`${x.callFrame.functionName||"(anon)"} ${x.callFrame.url.replace(/.*src\//,"").replace(/.*node_modules\//,"nm/")}:${x.callFrame.lineNumber+1}`);return s};
 let t=p.startTime;const smp=[];p.samples.forEach((id,i)=>{t+=p.timeDeltas[i];smp.push([t,id])});
 out.push({log:m[1],pid:m[2],blocked,S,start:p.startTime/1e3+off,end:p.endTime/1e3+off,first:st(p.samples[0]),smp:smp.map(([t,id])=>[t/1e3+off,id]),st,file:m[5]});
}
export default out;
