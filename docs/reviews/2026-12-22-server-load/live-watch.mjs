// read-only: which stores are rewritten (inotify), and the main thread's cpu every 100 ms, for N s
import {watch,readFileSync,writeFileSync} from 'node:fs';import {execSync} from 'node:child_process';
const S=+process.argv[2],P=execSync("pgrep -f 'bui-server/src/server/index.mjs' | head -1").toString().trim(),H=process.env.HOME+'/.manta';
const ev=[],cpu=[];for(const d of [H,H+'/requests',H+'/agents',H+'/work',H+'/topics'])try{watch(d,(t,f)=>{if(f)ev.push([Date.now(),t,(d===H?'':d.split('/').pop()+'/')+f])})}catch{}
const rd=()=>{const a=readFileSync(`/proc/${P}/task/${P}/stat`,'utf8').split(') ')[1].split(' ');cpu.push([Date.now(),+a[11],+a[12],+readFileSync(`/proc/${P}/task/${P}/schedstat`,'utf8').split(' ')[0]])};
const t=setInterval(rd,100);setTimeout(()=>{clearInterval(t);writeFileSync('/tmp/opencode/lms/watch.json',JSON.stringify({ev,cpu}));process.exit(0)},S*1000);
