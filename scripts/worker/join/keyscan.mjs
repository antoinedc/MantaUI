// Is the model key on the machine? From the trial: the raw disk and every process's environment and memory are searched for strings of
// the key's shape, and their hashes compared HERE, so neither the key nor its hash is sent. A made-up key of the same shape is planted
// on the disk and in one process first: the search only counts if it finds that one.
import { createHash, randomBytes } from "node:crypto";

const SCAN = `import hashlib,json,os,re,sys
head,n=sys.argv[1].encode(),int(sys.argv[2])
rest=re.compile(rb'[A-Za-z0-9_-]{%d}'%(n-len(head)))
hits={}
def feed(name,data):
    i=data.find(head)
    while i>=0:
        if rest.match(data,i+len(head)): hits.setdefault(hashlib.sha256(data[i:i+n]).hexdigest(),set()).add(name)
        i=data.find(head,i+1)
os.system('sync'); size=0;tail=b''
with open('/dev/vda','rb',buffering=0) as f:
    while True:
        b=f.read(1<<24)
        if not b: break
        size+=len(b); feed('disk',tail+b); tail=b[-n:]
mem=procs=0
for pid in [p for p in os.listdir('/proc') if p.isdigit() and int(p)!=os.getpid()]:
    try:
        name=open(f'/proc/{pid}/comm').read().strip(); maps=open(f'/proc/{pid}/maps').read().splitlines(); f=open(f'/proc/{pid}/mem','rb',buffering=0)
    except Exception: continue
    procs+=1
    try: feed('env:'+name,open(f'/proc/{pid}/environ','rb').read())
    except Exception: pass
    for l in maps:
        a,p=l.split()[:2]
        if 'r' not in p or '[v' in l: continue
        s,e=[int(x,16) for x in a.split('-')]
        try: f.seek(s); d=f.read(e-s); mem+=len(d); feed('mem:'+name,d)
        except Exception: pass
print(json.dumps({'disk':size,'procs':procs,'mem':mem,'hits':{k:sorted(v) for k,v in hits.items()}}))`;

const hash = (s) => createHash("sha256").update(s).digest("hex");

/** `client`: the machines' Freestyle client; → { ok, line }. The planted value also stands in the environment of one sleeping process. */
export async function keyScan(client, vmId, key) {
  if (!/^[A-Za-z0-9_-]{20,}$/.test(key)) throw new Error("the key has a shape this search does not know");
  const head = key.slice(0, 3);
  const fake = head + randomBytes(64).toString("hex").slice(0, key.length - 3);
  await client.writeFile(vmId, "/tmp/scan.py", Buffer.from(SCAN));
  await client.exec(vmId, "cat > /root/planted; FAKE=$(cat /root/planted) nohup sleep 900 >/dev/null 2>&1 &", { stdin: fake });
  const o = JSON.parse(await client.exec(vmId, `sync; python3 /tmp/scan.py '${head}' ${key.length}; rm /root/planted /tmp/scan.py`, { timeoutMs: 600000 }));
  const found = o.hits[hash(key)];
  const control = o.hits[hash(fake)];
  const controlled = ["disk", "env:sleep", "mem:sleep"].every((w) => control?.includes(w));
  return {
    ok: controlled && !found,
    line: `disk ${(o.disk / 2 ** 30).toFixed(0)} GiB, ${o.procs} processes, ${(o.mem / 2 ** 30).toFixed(1)} GiB of memory; planted control ${control ? `found in ${control.join(", ")}` : "NOT FOUND"}; the key ${found ? `FOUND in ${found.join(", ")}` : "not found"}`,
  };
}
