# read-only: inotify OPEN / CLOSE_WRITE / MOVED_TO on the live state folder for N s
import ctypes,os,struct,sys,time,select,json
S=int(sys.argv[1]);H=os.path.expanduser('~/.manta');c=ctypes.CDLL('libc.so.6',use_errno=True);fd=c.inotify_init();W={}
for d in [H,H+'/requests']: W[c.inotify_add_watch(fd,d.encode(),0x20|0x8|0x80|0x1)]=os.path.relpath(d,H)
out=[];end=time.time()+S
while time.time()<end:
    if not select.select([fd],[],[],1)[0]: continue
    b=os.read(fd,1<<20);t=time.time();i=0
    while i<len(b):
        wd,m,ck,n=struct.unpack_from('iIII',b,i);name=b[i+16:i+16+n].split(b'\0')[0].decode(errors='replace');i+=16+n
        if m&0x40000000: continue
        out.append([round(t*1000),'O' if m&0x20 else 'W' if m&8 else "M" if m&0x80 else "R",(W.get(wd,'?')+'/'+name).replace('./','')])
json.dump(out,open('/tmp/opencode/lms/opens-r1.json','w'))
