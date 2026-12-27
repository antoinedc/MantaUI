# read-only: every 100 ms, main thread of manta-server: cpu ns, runqueue-wait ns, state, major faults, block-io ticks, wchan, syscall
import time,sys,subprocess
pid=sys.argv[3]
b=f'/proc/{pid}/task/{pid}/'
def rd(f):
    with open(b+f) as h: return h.read()
end=time.time()+float(sys.argv[1])
out=open(sys.argv[2],'w')
fs=[0]
n=0
while time.time()<end:
    try:
        t=time.time(); ss=rd('schedstat').split(); st=rd('stat').rsplit(')',1)[1].split()
        try: wc=rd('wchan') or '-'
        except Exception: wc='?'
        sc='-'
        psi=open('/proc/pressure/cpu').readline().rsplit('=',1)[1].strip()
        # st[0]=state st[9]=majflt st[11]=utime st[12]=stime st[39]=blkio ticks
        out.write(f"{t:.3f} {ss[0]} {ss[1]} {ss[2]} {st[0]} {st[9]} {st[7]} {st[11]} {st[12]} {st[39]} {wc} {sc} {psi}\n")
    except FileNotFoundError:
        out.write(f"{time.time():.3f} GONE\n"); break
    n+=1
    if n%50==0: out.flush()
    time.sleep(0.1)
