import json,collections
E=json.load(open('opens-r1.json'));W=json.load(open('watch-r1.json'))['cpu']
t0,t1=max(E[0][0],W[0][0]),min(E[-1][0],W[-1][0]);m=(t1-t0)/6e4
print('window min',round(m,1),'main thread %core',round((W[-1][3]-W[0][3])/1e6/(W[-1][0]-W[0][0])*100,1))
o=collections.Counter(f for t,k,f in E if k=='O');w=collections.Counter(f for t,k,f in E if k=='M')
for f,n in o.most_common(16):print(f'{f:42} opens {n/m:7.1f}/min  rewrites {w[f]/m:6.1f}/min')
J=[(t,k) for t,k,f in E if f=='delegate-jobs.json']
reads=[];
for t,k in J:
    if k=='O':reads.append([t,0])
    elif k=='R' and reads:reads[-1][1]+=1
c=collections.Counter(min(r[1],20) for r in reads);print('task file opens',len(reads),round(len(reads)/m,1),'/min; read calls per open:',sorted(c.items()))
A=[list(map(int,l.replace('|',' ').split())) for l in open('att.txt') if l.count('|')==2]
import bisect
big=[r[0]/1e3 for r in reads if r[1]>=5]
a0,a1=A[0],[x for x in A if x[0]<=t1/1e3][-1]
print('attempts',a1[1]-a0[1],'in',(a1[0]-a0[0])/60,'min =',(a1[1]-a0[1])/((a1[0]-a0[0])/60),'/min; chunked reads same span',sum(a0[0]<=b<=a1[0] for b in big), 'all opens',sum(a0[0]<=r[0]/1e3<=a1[0] for r in reads))
# regress cpu on attempts per 30 s
cpu=lambda s:W[min(len(W)-1,bisect.bisect_left([x[0] for x in W],s*1e3))][3]/1e6
X=[];Y=[]
for p,q in zip(A,A[1:]):
    if q[0]*1e3<t1: X.append((q[1]-p[1]));Y.append((cpu(q[0])-cpu(p[0])))
n=len(X);mx=sum(X)/n;my=sum(Y)/n;b=sum((x-mx)*(y-my) for x,y in zip(X,Y))/sum((x-mx)**2 for x in X);r2=b*b*sum((x-mx)**2 for x in X)/sum((y-my)**2 for y in Y)
print('ms main thread per attempt (regression)',round(b),'R2',round(r2,2),'n',n,'mean attempts/30s',round(mx,1))
O=json.load(open('oc-r1.json'));d=O[-1][0]-O[0][0];per=[ (b[1]-a[1])/(b[0]-a[0]) for a,b in zip(O,O[1:])]
per.sort();print('opencode main %',round((O[-1][1]-O[0][1])/d,1),'p90',round(per[int(.9*len(per))]),'whole',round((O[-1][2]-O[0][2])/d,1),'rss',O[0][3],O[-1][3],'min',round(d/60,1))
