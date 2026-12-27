import { DatabaseSync } from "node:sqlite";import {homedir} from "node:os";import fs from "node:fs";
const path=homedir()+"/.manta/requests/state.sqlite";
// pages read from the file by a fresh connection = pread64 calls' bytes (rchar), independent of whether the OS had them cached
const rch=()=>+fs.readFileSync("/proc/self/io","utf8").match(/^rchar: (\d+)/m)[1];
const cpu=()=>{const u=process.cpuUsage();return (u.user+u.system)/1e3};
const T=(name,sql)=>{const d=new DatabaseSync(path,{readOnly:true});d.exec("PRAGMA query_only=1");const plan=d.prepare("EXPLAIN QUERY PLAN "+sql).all().map(r=>r.detail).join(" | ");const i=rch(),c=cpu(),t=performance.now();const rows=d.prepare(sql).all();const w=performance.now()-t,b=rch()-i;d.close();console.log(`${name}: rows=${rows.length} pages=${(b/4096)|0} (${(b/1e6).toFixed(1)}MB) cpu=${(cpu()-c)|0}ms wall=${w|0}ms\n     ${plan.slice(0,420)}`);return rows};
const EX=o=>`EXISTS (SELECT 1 FROM item_label il WHERE il.item_id=d.item_id AND il.label_id=d.label_id AND il.round=d.round AND il.removed_at IS NULL)`;
const settle=`EXISTS (SELECT 1 FROM item_event e WHERE e.item_id=d.item_id AND e.kind='handler-owed' AND json_extract(e.data,'$.dispatchId')=d.id) AND NOT EXISTS (SELECT 1 FROM item_event e WHERE e.item_id=d.item_id AND e.kind='handler-settled' AND json_extract(e.data,'$.dispatchId')=d.id)`;
const str=`EXISTS (SELECT 1 FROM item_event e WHERE e.item_id=d.item_id AND e.kind='work-ended' AND json_extract(e.data,'$.jobId')=d.job_id AND json_extract(e.data,'$.status')='failed') AND NOT EXISTS (SELECT 1 FROM item_event e WHERE e.item_id=d.item_id AND e.kind='end-checked' AND json_extract(e.data,'$.dispatchId')=d.id AND json_extract(e.data,'$.jobId')=d.job_id)`;
const OLD=x=>`SELECT ${x} FROM dispatch d JOIN item i ON i.id=d.item_id WHERE d.state='ended' AND d.handler<>'manta' AND i.held IS NULL AND i.state_category IN ('open','active') AND ${EX()}`;
const NEW=x=>`SELECT ${x} FROM item i CROSS JOIN dispatch d ON d.item_id=i.id WHERE i.state_category IN ('open','active') AND i.held IS NULL AND +d.state='ended' AND d.handler<>'manta' AND ${EX()}`;
const G=s=>s.replace("state_category IN ('open','active')","state_category IN ('open','active','done','dropped')").replace("i.held IS NULL AND","").replace("AND i.held IS NULL","").replace("AND il.removed_at IS NULL","");
T("settle old",OLD("d.id AS id")+" AND "+settle);T("settle new",NEW("d.id AS id")+" AND "+settle);
T("stranded old",OLD("d.*")+" AND "+str);T("stranded new",NEW("d.*")+" AND "+str);
const key=r=>JSON.stringify(r);
// same rows on relaxed filters (closed items, removed labels included), so the comparison isn't 0 = 0
for(const [n,c] of [["settle",settle],["stranded",str],["owed only",settle.split(" AND NOT")[0]],["failed only",str.split(" AND NOT")[0]]]){const a=T("  relaxed old "+n,G(OLD("d.id")+" AND "+c)).map(key).sort(),b=T("  relaxed new "+n,G(NEW("d.id")+" AND "+c)).map(key).sort();console.log("   SAME",a.length,b.length,key(a)===key(b))}
T("launch look-up","SELECT r.source_span FROM operation o JOIN request r ON r.id = o.request_id WHERE o.child_session_id = 'x' ORDER BY r.created_at LIMIT 1");
T("report look-up","SELECT data FROM request_delivery WHERE kind='job' ORDER BY rowid");
T("report look-up new","SELECT data FROM request_delivery WHERE kind='job' AND json_extract(data,'$.childSessionId')='x' ORDER BY rowid"); // full read until the release that adds its index
