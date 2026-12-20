# Reads ~/.manta/request-fingerprints.jsonl(.1) read-only. Reproduces §1 and §4 of the 2026-12-20 job-cache spec.
import json,collections,statistics
import json,collections
rows=[]
for f in ['/home/dev/.manta/request-fingerprints.jsonl.1','/home/dev/.manta/request-fingerprints.jsonl']:
    for l in open(f):
        try: r=json.loads(l)
        except: continue
        if r.get('prov')!='anthropic' or not r.get('out') or r['out'].get('s')!=200: continue
        rows.append(r)
rows.sort(key=lambda r:r['t'])
print('rows',len(rows), 'from',rows[0]['t'],'to',rows[-1]['t'], (rows[-1]['t']-rows[0]['t'])/3600000,'h')
ttlc=collections.Counter(tuple(r['ttl']) for r in rows); print(ttlc.most_common(6))
kinds=collections.Counter(r.get('kind') for r in rows); print(kinds)
last={}
sess=collections.defaultdict(list)
for r in rows: sess[r['sid']].append(r)
tot_cw=sum(r['out'].get('cw',0) for r in rows)
print('total cw',tot_cw/1e6,'M')
# classify sessions by ttl
def sttl(rs): return 'h1' if any('1h' in r['ttl'] for r in rs) else '5m'
buckets=collections.defaultdict(lambda: collections.Counter())
gapcw=collections.defaultdict(float)
per_sess=collections.Counter()
agents=collections.Counter()
gaps=[]
for sid,rs in sess.items():
    t=sttl(rs)
    buckets[t]['sessions']+=1
    buckets[t]['reqs']+=len(rs)
    buckets[t]['cw']+=sum(r['out'].get('cw',0) for r in rs)
    for a,b in zip(rs,rs[1:]):
        g=(b['t']-a['t'])/60000
        cw=b['out'].get('cw',0); cr=b['out'].get('cr',0)
        if 5<g<=60 and t=='5m' and cw>cr:
            per_sess[sid]+=1; gapcw['5-60']+=cw; gaps.append(g); agents[b.get('agent')]+=1
        if g>60 and t=='5m' and cw>cr: gapcw['>60']+=cw
print(dict(buckets))
print('rewrites 5-60min',sum(per_sess.values()),'in',len(per_sess),'sess; cw',gapcw['5-60']/1e6,'M  >60:',gapcw['>60']/1e6)
n5=buckets['5m']['sessions']; print('avg rewrites per 5m session (all):',sum(per_sess.values())/n5)
multi=[s for s,rs in sess.items() if sttl(rs)=='5m' and len(rs)>1]
print('avg per 5m session w/ >1 req:',sum(per_sess.values())/len(multi), len(multi))
print('dist',collections.Counter(per_sess.values()).most_common())
gaps.sort(); import statistics
print('gap median',statistics.median(gaps),'p25',gaps[len(gaps)//4],'p75',gaps[3*len(gaps)//4])
print(agents.most_common(15))
# --- cost simulation: C = today, A = 1h for all background sessions, B = 1h from the first pause on
W5,W1,RD=1.25,2.0,0.1
def cost(rs,mode):
    c=0; one=(mode=='A'); first_exp=False
    for i,r in enumerate(rs):
        cw=r['out'].get('cw',0); cr=r['out'].get('cr',0)
        if i>0:
            p=rs[i-1]; g=(r['t']-p['t'])/60000
            rewrite = g>5 and cw>cr
            if rewrite and g<=60 and one:
                R=min(cw,p['out'].get('cw',0)+p['out'].get('cr',0))
                cw-=R; cr+=R
            if rewrite and mode=='B' and not one:
                c+=cw*W1+cr*RD; one=True; continue
        c+=cw*(W1 if one else W5)+cr*RD
    return c
tot={m:0 for m in 'CAB'}
for sid,rs in sess.items():
    if any('1h' in r['ttl'] for r in rs): continue
    for m in 'CAB': tot[m]+=cost(rs,m)
for m in 'CAB': print(m, round(tot[m]/1e6,1),'M weighted', round(100*(tot[m]/tot['C']-1),1),'%')
# by agent
byag=collections.defaultdict(lambda:{m:0 for m in 'CAB'})
for sid,rs in sess.items():
    if any('1h' in r['ttl'] for r in rs): continue
    a=rs[0].get('agent')
    for m in 'CAB': byag[a][m]+=cost(rs,m)
for a,v in sorted(byag.items(),key=lambda x:-x[1]['C'])[:10]: print(a, {m:round(v[m]/1e6,1) for m in v})
