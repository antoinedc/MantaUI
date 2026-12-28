# A person's terminal: a real pseudo-terminal, an ordinary user, sudo. terminal.py <what> <marker> <seconds after it> <command>
#   what: ctrlc | hangup (the terminal is lost) | killsetup (the setup alone, SIGKILL) | none
import os, pty, select, subprocess, sys, time

what, marker, wait, cmd = sys.argv[1], sys.argv[2].encode(), float(sys.argv[3]), sys.argv[4]
pid, fd = pty.fork()
if pid == 0:
    os.execvp("runuser", ["runuser", "-u", "me", "--", "bash", "-c", cmd])
seen, out, fired, t0 = None, b"", False, time.time()
while True:
    r, _, _ = select.select([fd], [], [], 0.05)
    if r:
        try:
            d = os.read(fd, 65536)
        except OSError:
            break
        if not d:
            break
        out += d
    if seen is None and marker in out:
        seen = time.time()
    if seen and not fired and what != "none" and time.time() - seen >= wait:
        fired = True
        if what == "ctrlc":
            os.write(fd, b"\x03")
        elif what == "killsetup":
            subprocess.run(["pkill", "-9", "-f", "release.mjs setup"])
        elif what == "hangup":
            os.close(fd)
            break
    if time.time() - t0 > 400:
        print("  TIMED OUT")
        break
status = os.waitstatus_to_exitcode(os.waitpid(pid, 0)[1])
print("  " + " | ".join(l for l in out.decode(errors="replace").replace("\r", "").split("\n") if l)[-600:])
print("  exit", status, "fired" if fired else ("" if what == "none" else "NOT FIRED (it ended first)"), "%.1fs" % (time.time() - t0))
