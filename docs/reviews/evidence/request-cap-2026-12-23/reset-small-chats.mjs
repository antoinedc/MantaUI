import {DatabaseSync} from "node:sqlite"; import {copyFileSync} from "node:fs";
copyFileSync("copy.sqlite","reset.sqlite"); const d=new DatabaseSync("reset.sqlite"); d.exec("PRAGMA foreign_keys=OFF");
const small=d.prepare("SELECT e.id FROM enrollment e WHERE enabled=1 AND (SELECT count(*) FROM request r WHERE r.enrollment_id=e.id) BETWEEN 1 AND 20").all();
let m=0,a=0;
for(const {id} of small){
 for(const s of d.prepare("SELECT message_id FROM source WHERE enrollment_id=? AND state='delivered' ORDER BY created_at DESC LIMIT 10").all(id)){m++;d.prepare("UPDATE source SET classification=NULL,classification_hash=NULL WHERE message_id=?").run(s.message_id);d.prepare("DELETE FROM request_extraction WHERE kind='intent' AND source_id=?").run(s.message_id);}
 a+=Number(d.prepare("DELETE FROM request_extraction WHERE kind='answer' AND enrollment_id=?").run(id).changes);
 d.prepare("DELETE FROM request_answer_context WHERE session_id IN (SELECT session_id FROM session_scope WHERE enrollment_id=?)").run(id);
}
console.log({small:small.length,m,a});
// revision order in the live history: how often did an older message revise after a newer one
const rows=d.prepare("SELECT v.request_id,v.revision,(SELECT created_at FROM source WHERE message_id=json_extract(v.source_span,'$.userMessageId')) t FROM request_revision v ORDER BY request_id,revision").all();
let rev=0,back=0,prev=null;for(const r of rows){if(prev&&prev.request_id===r.request_id){rev++;if(r.t<prev.t)back++;}prev=r;}console.log({revisions:rev,olderAfterNewer:back});
console.log(d.prepare("SELECT kind,done,min(attempts,5) at,count(*) n FROM request_extraction GROUP BY 1,2,3").all());
