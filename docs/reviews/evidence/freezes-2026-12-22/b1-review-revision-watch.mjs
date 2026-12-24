// Preload: after every commit on any connection, what attribution reads of ANY conversation may only differ if meta.revision moved.
import { DatabaseSync } from "node:sqlite"; import { appendFileSync } from "node:fs";
const P=DatabaseSync.prototype,prep=P.prepare,ex=P.exec,last=new WeakMap(); let checks=0,moved=0;
const LOG="/work/out/watch.log";
const FP=["SELECT id,enrollment_id,project_slug,revision,objective,source_span,source_session,created_at,updated_at FROM request ORDER BY id","SELECT * FROM request_revision ORDER BY request_id,revision","SELECT id,enrollment_id,message_id,start,end,quote,request_id,request_revision,resolver_span FROM request_clarification ORDER BY id","SELECT * FROM session_scope ORDER BY session_id","SELECT message_id,created_at FROM source ORDER BY message_id"];
let busy=false;
function check(db,why){ if(busy)return; busy=true; try{ let rev,fp; try{ rev=Number(prep.call(db,"SELECT revision FROM meta WHERE id=1").get().revision); fp=JSON.stringify(FP.map(s=>prep.call(db,s).all())); }catch{return;}
 const o=last.get(db); checks++; if(o&&o.fp!==fp){moved++; if(o.rev===rev) appendFileSync(LOG,"VIOLATION "+why.slice(0,140).replace(/\n/g," ")+" | "+new Error().stack.split("\n").filter(l=>/src\/server/.test(l)).slice(0,3).join(" ; ")+"\n");} last.set(db,{rev,fp}); }finally{busy=false;} }
P.exec=function(s){const r=ex.call(this,s); if(!busy&&/COMMIT/.test(s)) check(this,"COMMIT"); return r;};
P.prepare=function(sql){const st=prep.call(this,sql); if(busy||!/^\s*(INSERT|UPDATE|DELETE|REPLACE)/i.test(sql))return st; const db=this,run=st.run.bind(st); st.run=(...a)=>{const r=run(...a); if(!db.isTransaction) check(db,sql); return r;}; return st;};
process.on("exit",()=>appendFileSync(LOG,`${process.argv[1]?.split("/").pop()} checks=${checks} moved=${moved}\n`));
