import os,random,time,sys
p=sys.argv[1]; f=os.open(p,os.O_RDONLY|os.O_DIRECT); n=os.fstat(f).st_size//4096
import mmap; b=mmap.mmap(-1,4096); L=[]
for _ in range(400):
    t=time.perf_counter(); os.preadv(f,[b],random.randrange(n)*4096); L.append((time.perf_counter()-t)*1000)
L.sort(); print("4k random read ms p50 %.2f p90 %.2f p99 %.2f"%(L[200],L[360],L[396]))
