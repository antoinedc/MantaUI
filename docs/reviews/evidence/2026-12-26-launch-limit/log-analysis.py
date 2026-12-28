import re,datetime as D,csv,statistics as S,bisect
p=lambda s:D.datetime.strptime('2026 '+s,'%Y %b %d %H:%M:%S')
load=[]
for l in open('/tmp/opencode/launch-limit/server-load.txt'):
  x=re.search(r'^(\S+ \d+ \S+).*loopP99=(\d+)ms loopMax=(\d+)ms',l)
  if x: load.append((p(x[1]),int(x[2]),int(x[3])))
ts=[a[0] for a in load]
def at(t): i=min(bisect.bisect(ts,t),len(load)-1); return load[i][1:]
miss=[]; pids=[];w={}
for l in open('/tmp/opencode/launch-limit/misses.txt'):
  t=p(l[:15]); pid=re.search(r'node\[(\d+)\]',l)[1]
  if not pids or pids[-1][1]!=pid: pids.append((t,pid))
  if 'link POST /runs: no machine within' in l: miss.append(t)
  x=re.search(r'\[workers\] run (job_\S+):(\d+) is not on a machine: the coordinator could',l)
  if x: w[(x[1],x[2])]=t
since=D.datetime(2026,12,25,3)
m=[t for t in miss if t>=since]
print('misses total',len(miss),'since 25 Dec 03:00',len(m))
A=[a for a in load if a[0]>=since]
f=lambda v:(round(S.median(v)),round(S.quantiles(v,n=10)[8]))
print('all minutes since: p99 med/p90',f([a[1] for a in A]),'max med/p90',f([a[2] for a in A]))
print('minutes of a miss: p99',f([at(t)[0] for t in m]),'max',f([at(t)[1] for t in m]))
r=[t for t,_ in pids]; print('server pids',len(pids),[t.strftime('%d %H:%M') for t in r if t>=since])
g=sorted((t-r[bisect.bisect_right(r,t)-1]).total_seconds()/60 for t in m); print('min since server start',[round(x) for x in g])
fu=[k for k,t in w.items() if t>=since and k[1]!='1']; print('follow-up rounds among cannot-do since',len(fu),'of',len([1 for t in w.values() if t>=since]))
R=list(csv.DictReader(open('/tmp/opencode/launch-limit/launches.tsv'),delimiter='\t'))
ok={};pre={}
for q in R:
  if q['submittedAt']=='None':continue
  c=D.datetime.fromtimestamp(int(q['createdAt'])/1000); k=q['project']
  if q['place']=='machine': ok.setdefault(k,[]).append(((int(q['submittedAt'])-int(q['createdAt']))/1000,c))
  if (q['job'],'1') in w: pre.setdefault(k,[]).append(((w[(q['job'],'1')]-c).total_seconds(),c))
for k in ok: print(k,'ok n',len(ok[k]),'total s',sorted(round(x[0],1) for x in ok[k]))
for k in pre: print(k,'miss n',len(pre[k]),'created→refused s',sorted(round(x[0],1) for x in pre[k]))
print('--- gap since last attempt of same project')
for k in set(ok)|set(pre):
  E=sorted([(c,'ok',s) for s,c in ok.get(k,[])]+[(c,'MISS',s) for s,c in pre.get(k,[])]); prev=None
  for c,o,s in E:
    print(k[:9],c.strftime('%d %H:%M:%S'),o,round(s,1),'gap min',None if not prev else round((c-prev).total_seconds()/60,1)); prev=c
