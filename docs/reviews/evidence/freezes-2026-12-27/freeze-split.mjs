// per freeze: the main thread's CPU / CPU-queue / asleep time, before the profiler starts and while it starts
import fs from "node:fs";
const {default:o}=await import("./profiles.mjs");
const L=fs.readFileSync(process.argv[4],"utf8").trim().split("\n").map(l=>l.split(" ")).filter(a=>a.length>=12).map(a=>({t:+a[0],run:+a[1]/1e6,wait:+a[2]/1e6,st:a[4],maj:+a[5]}));
const val=(t,f)=>{let i=L.findIndex(x=>x.t>=t);if(i<=0)return null;const a=L[i-1],b=L[i];return a[f]+(b[f]-a[f])*(t-a.t)/(b.t-a.t)};
const S={a:[0,0,0,0,0],b:[0,0,0]};let n=0;
for(const x of o){const E=x.end-150,T0=(E-x.blocked-x.S)/1e3,P=x.start/1e3,Q=P+x.S/1e3;const v=[T0,P,Q].map(t=>[val(t,"run"),val(t,"wait"),val(t,"maj")]);if(v.flat().includes(null))continue;n++;
 const w=(P-T0)*1e3,r=v[1][0]-v[0][0],q=v[1][1]-v[0][1],mf=v[1][2]-v[0][2];const D=L.filter(s=>s.t>=T0&&s.t<P);const d=D.filter(s=>s.st=="D").length/(D.length||1);
 S.a[0]+=w;S.a[1]+=r;S.a[2]+=q;S.a[3]+=w-r-q;S.a[4]+=mf;const w2=x.S,r2=v[2][0]-v[1][0],q2=v[2][1]-v[1][1];S.b[0]+=w2;S.b[1]+=r2;S.b[2]+=q2;
 console.log(x.log.slice(11,19),x.first[0].split(" ")[0].padEnd(20),`before profiler ${w|0}ms: cpu ${(r/w*100)|0}% cpu-queue ${(q/w*100)|0}% asleep ${((w-r-q)/w*100)|0}% (D in ${(d*100)|0}% of samples, majflt ${mf|0}) | start ${w2}ms: cpu ${(r2/w2*100)|0}% queue ${(q2/w2*100)|0}%`)}
const p=(a,i)=>((a[i]/a[0])*100).toFixed(0)+"%";console.log("n",n,"BEFORE cpu",p(S.a,1),"cpu queue",p(S.a,2),"asleep(disk)",p(S.a,3),"majflt/freeze",(S.a[4]/n).toFixed(0),"| START cpu",p(S.b,1),"queue",p(S.b,2),"mean start",(S.b[0]/n)|0);
