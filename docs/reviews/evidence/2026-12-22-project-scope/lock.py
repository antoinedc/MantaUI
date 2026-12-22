#!/usr/bin/env python3
# REVIEW EVIDENCE, NOT PRODUCT CODE. Per-command WRITE lock: reads, exec and network untouched; writes allowed everywhere the user can write
# EXCEPT the folders given. Landlock has no deny rule, so every sibling of a denied folder (and of its parents) is granted instead.
# usage: lock.py <denied-dir>[:<denied-dir>...] -- cmd args...
import ctypes, os, struct, sys, time
t0 = time.time()
libc = ctypes.CDLL(None, use_errno=True)
abi = libc.syscall(444, None, 0, 1)
TRUNC = 0x4000 if abi >= 3 else 0
W = 0x2 | 0x10 | 0x20 | 0x40 | 0x80 | 0x100 | 0x200 | 0x400 | 0x800 | 0x1000 | 0x2000 | TRUNC  # write, remove, make, refer, truncate
FILE = 0x2 | TRUNC
attr = struct.pack("Q", W)
fd = libc.syscall(444, ctypes.c_char_p(attr), len(attr), 0); assert fd >= 0
n = 0
def allow(p):
    global n
    try: pfd = os.open(p, os.O_PATH | os.O_CLOEXEC | os.O_NOFOLLOW)
    except OSError: return
    a = struct.pack("=Qi", W if os.path.isdir(p) else FILE, pfd)
    if libc.syscall(445, fd, 1, ctypes.c_char_p(a), 0) == 0: n += 1
    os.close(pfd)
sep = sys.argv.index("--")
denied = [os.path.realpath(p) for p in sys.argv[1].split(":") if p]
parents = {"/"}
for d in denied:
    p = os.path.dirname(d)
    while p != "/": parents.add(p); p = os.path.dirname(p)
TOP = ["bin","boot","dev","etc","home","lib","media","mnt","opt","proc","root","run","sbin","snap","srv","sys","tmp","usr","var"]
def children(d):
    try: return [e.path for e in os.scandir(d) if not e.is_symlink()]
    except PermissionError: return [os.path.join(d, x) for x in TOP] if d == "/" else []  # (this box doesn't let a user list "/")
def walk(d):
    for p in children(d):
        if p in denied: continue
        walk(p) if p in parents else allow(p)
walk("/")
libc.prctl(38, 1, 0, 0, 0)
assert libc.syscall(446, fd, 0) == 0
if os.environ.get("V"): print(f"abi={abi} rules={n} setup={1000*(time.time()-t0):.1f}ms", file=sys.stderr)
os.execvp(sys.argv[sep + 1], sys.argv[sep + 1:])
