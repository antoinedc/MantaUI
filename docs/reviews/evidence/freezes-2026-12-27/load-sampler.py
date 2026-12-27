# read-only: CPU per service (cumulative kernel counters, short-lived commands included) and who makes up the load (threads in R or D state)
import os,time,sys,json,collections
R='/sys/fs/cgroup'; A=R+'/user.slice/user-1000.slice/user@1000.service/app.slice'
MS,OC=sys.argv[3],sys.argv[4]  # main pids of manta-server and opencode
def rd(p):
    try:
        with open(p) as f: return f.read()
    except OSError: return ''
def cpu(g):
    for l in rd(g+'/cpu.stat').split('\n'):
        if l.startswith('usage_usec'): return int(l.split()[1])/1e6
def groups():
    out={}
    for base in (R+'/system.slice',A,R+'/user.slice/user-1000.slice'):
        out['TOTAL '+base[len(R):]]=cpu(base)
        try: ds=os.listdir(base)
        except OSError: continue
        for d in ds:
            if os.path.isdir(base+'/'+d) and d!='user@1000.service':
                v=cpu(base+'/'+d)
                if v is not None: out[d]=v
    out['TOTAL user1000 manager']=cpu(R+'/user.slice/user-1000.slice/user@1000.service')
    return out
def pcpu(pid):
    s=rd(f'/proc/{pid}/stat').rsplit(')',1)
    if len(s)<2: return None
    s=s[1].split(); return (int(s[11])+int(s[12]))/100
def rdstate():
    c=collections.Counter()
    for p in os.listdir('/proc'):
        if not p.isdigit(): continue
        cg=None
        try: ts=os.listdir(f'/proc/{p}/task')
        except OSError: continue
        for t in ts:
            s=rd(f'/proc/{p}/task/{t}/stat').rsplit(')',1)
            if len(s)<2: continue
            st=s[1].split()[0]
            if st in 'RD':
                if int(p)==os.getpid(): continue
                if cg is None: cg=rd(f'/proc/{p}/cgroup').strip().split('/')
                name=next((x for x in cg if x.endswith(('.service','.scope')) and not x.startswith('user@')),'kernel')
                who=name+(' MAIN' if p in (MS,OC) else '')
                c[st+' '+who]+=1
    return c
end=time.time()+float(sys.argv[1]); out=open(sys.argv[2],'w')
while time.time()<end:
    t=time.time(); st=rd('/proc/stat').split('\n')[0].split()[1:]
    out.write(json.dumps(dict(t=t,load=float(rd('/proc/loadavg').split()[0]),stat=[int(x) for x in st],g=groups(),ms=pcpu(MS),oc=pcpu(OC),rd=rdstate()))+'\n'); out.flush()
    time.sleep(20)
