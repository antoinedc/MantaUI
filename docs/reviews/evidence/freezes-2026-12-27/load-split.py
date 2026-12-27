import json,collections,re,os,sys
OTHER=os.environ.get('OTHER_PROJECT')
# only while the measured server process lived
L=[x for x in map(json.loads,open(sys.argv[1])) if x['ms'] is not None]
a,b=L[0],L[-1]; W=b['t']-a['t']
d=[y-x for x,y in zip(a['stat'],b['stat'])]; tot=sum(d[:8]); cores=8*(tot-d[3]-d[4])/tot
print('min %.0f busy cores %.2f of 8, iowait %.0f%%, mean load %.1f'%(W/60,cores,100*d[4]/tot,sum(x['load'] for x in L)/len(L)))
g=collections.Counter(); prev=L[0]
for x in L[1:]:
    for k,v in x['g'].items():
        p=prev['g'].get(k,0 if not k.startswith('TOTAL') else v)
        if v>=p: g[k]+=(v-p)
    prev=x
def cat(u):
    if u.startswith('manta-server'): return 'manta-server unit'
    if u.startswith('manta-'): return 'other Manta services'
    if u.startswith('opencode-serve'): return 'opencode unit'
    if OTHER and re.search(OTHER,u): return 'one other project: database + its services'
    if 'runner' in u: return 'CI runners'
    if u.startswith(('docker','containerd')): return 'other containers and Docker'
    if u.startswith(('session-','tmux')): return 'login and terminal sessions'
    return 'other services'
C=collections.Counter()
for k,v in g.items():
    if not k.startswith('TOTAL'): C[cat(k)]+=v/W
ms=(b['ms'] or 0)-a['ms']; oc=(b['oc'] or 0)-a['oc']
print('manta-server process %.2f, opencode process %.2f'%(ms/W,oc/W))
for k,v in C.most_common(): print('  %.2f cores %3.0f%% %s'%(v,100*v/cores,k))
print('  %.2f unaccounted'%(cores-sum(C.values())))
R=collections.Counter()
for x in L:
    for k,v in x['rd'].items():
        st,u=k.split(' ',1); m=u.endswith(' MAIN'); u=u.replace(' MAIN',''); c='kernel' if u=='kernel' else cat(u)+(' (main process)' if m else (' (commands)' if u.startswith(('manta-server','opencode')) else ''))
        R[(c,st)]+=v
n=len(L); T=sum(R.values())/n; print('threads running or stuck on disk, mean %.1f'%T)
for c in sorted({k[0] for k in R},key=lambda c:-(R[(c,'R')]+R[(c,'D')])): print('  %.1f (%2.0f%%): R %.1f D %.1f %s'%((R[(c,'R')]+R[(c,'D')])/n,100*(R[(c,'R')]+R[(c,'D')])/n/T,R[(c,'R')]/n,R[(c,'D')]/n,c))
