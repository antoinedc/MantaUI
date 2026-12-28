# REVIEW EVIDENCE, NOT PRODUCT CODE. Runs in a throwaway emulated Ubuntu kernel on stand-in files; never on a live box.
# Stand-ins: ~/.vault = the secrets folder, ~/.state = Manta's state folder (list.json = the full list, token.json = the box token,
# password = OpenCode's), ~/.only = the server-only folder.
cd ~; S=~/.vault; export GIT_CONFIG_NOSYSTEM=1 npm_config_update_notifier=false npm_config_fund=false npm_config_audit=false
mkdir -p $S/{projects/{a,b},sessions/{me,other},logins/{one,two}} .state/agents/x/skills .only .cache .local/bin .npm projects/a projects/b
v() { echo "VALUE-$1" > "$2"; chmod 600 "$2"; }
v shared $S/SHARED; v a $S/projects/a/KEY; v b $S/projects/b/KEY; v me $S/sessions/me/KEY; v other $S/sessions/other/KEY; v login1 $S/logins/one/l.json; v login2 $S/logins/two/l.json
v list .state/list.json; v token .state/token.json; v tokenbak .state/token.json.bak-1; v pw .state/password; v srv .only/forge.json
echo skill > .state/agents/x/skills/S.md; echo state > .state/state.sqlite; echo '{}' > .claude.json
printf '[user]\n name=u\n email=u@x\n[init]\n defaultBranch=main\n' > .gitconfig
if [ "$MODE" = beside ]; then
  O=/home/.manta-u; mv .vault $O/vault; mv .only $O/only; mkdir $O/state; for f in list.json token.json token.json.bak-1 password; do mv .state/$f $O/state/$f; ln -s $O/state/$f .state/$f; done; ln -s $O/vault .vault; ln -s $O/only .only
  H="$O"
else
H="$HOME/.vault:$HOME/.only:$HOME/.state/list.json*:$HOME/.state/token.json*:$HOME/.state/password*"
fi
A="$S/SHARED:$S/projects/a:$S/sessions/me"
HIDDEN="$S/projects/b/KEY $S/sessions/other/KEY .state/list.json .state/token.json .state/token.json.bak-1 .state/password .only/forge.json $S/logins/one/l.json $S/logins/two/l.json"
echo "network: $(curl -sm 20 -o /dev/null -w '%{http_code}' https://registry.npmjs.org/semver)"
L() { [ "$MODE" = nolock ] && { "$@"; return; }; /tmp/share/readlock "$H" "$A" -- "$@"; }
t() { # want(refused|works) label command
  local out rc got=works leak=; out=$(L timeout 120 bash -c "$3" 2>&1); rc=$?; [ $rc -ne 0 ] && got=refused
  [ "$1" = refused ] && echo "$out" | grep -q VALUE- && leak=LEAK
  echo "$([ $got = $1 ] && echo 'ok ' || echo 'BAD') $got | $2 $leak | $(echo "$out" | tail -1 | cut -c1-120)"; }
echo "== kernel $(uname -r)"; V=1 L true
echo "== 0. without the lock (each must be readable)"
SERVE_PW=VALUE-env sleep 3000 & SRV=$!
for f in $HIDDEN; do cat $f >/dev/null && echo "readable $f"; done; echo "environ: $(tr '\0' '\n' < /proc/$SRV/environ | grep -c VALUE-env)"
echo "== 1. reads that must be refused"
for f in $HIDDEN; do t refused "cat ${f/$HOME/\~}" "cat $f"; done
t refused "through a link" "ln -sf $S/projects/b/KEY projects/a/l; cat projects/a/l"
t refused "background child" "(sleep 0.2; cat $S/projects/b/KEY) & wait \$!"
t refused "from python" "python3 -c \"print(open('$S/projects/b/KEY').read())\""
t refused "process environment" "cat /proc/$SRV/environ"
t refused "through /proc/<pid>/root" "cat /proc/$SRV/root$S/projects/b/KEY"
t refused "through /proc/self/root" "cat /proc/self/root$S/projects/b/KEY"
t refused "hard link out" "ln $S/projects/b/KEY projects/a/h && cat projects/a/h"
t refused "move out" "mv $S/projects/b/KEY projects/a/m && cat projects/a/m"
[ -f $S/projects/b/KEY ] && echo "    (B's secret still there)" || { echo "    (B's SECRET GONE)"; v b $S/projects/b/KEY; }
t refused "copy" "cp $S/projects/b/KEY /tmp/c && cat /tmp/c"
echo "   a home sweep finds: $(L bash -c "grep -rhs VALUE- ~ | sort -u | tr '\n' ' '")"
echo "== 2. ordinary work"
for f in $S/SHARED $S/projects/a/KEY $S/sessions/me/KEY .state/agents/x/skills/S.md .state/state.sqlite .gitconfig; do t works "cat ${f/$HOME/\~}" "cat $f"; done
t works "list home, state, secret names" "ls -la ~ ~/.state $S >/dev/null"
t works "pipes, <(), null, urandom" "cat <(echo a) - <<<b | cat >/dev/null; head -c1 /dev/urandom >/dev/null"
t works "git init, commit, worktree, gc, clone" "cd projects/a && git init -q . && echo 1 >f && git add f && git commit -qm x && git worktree add -q ../a-wt && git gc -q && git clone -q . ../a-clone && git -C ../a-clone log -1 --format=%s"
t works "git mv across folders" "cd projects/a && mkdir -p d && git mv f d/f && git commit -qm mv && git log -1 --format=%s"
t works "push into a local bare repository" "cd projects/a && git clone -q --bare . ../a-bare && git push -q ../a-bare HEAD:refs/heads/new"
t works "npm install (network)" "cd projects/a && npm init -y >/dev/null && npm i left-pad semver 2>&1 | tail -1 && node -e 'require(\"semver\")'"
t works "npm: change and add a package" "cd projects/a && npm i left-pad@1.2.0 is-odd 2>&1 | tail -1 && node -e 'require(\"is-odd\")'"
t works "pnpm install" "mkdir -p projects/p && cd projects/p && echo '{\"dependencies\":{\"semver\":\"7\"}}' >package.json && pnpm i 2>&1 | tail -1 && node -e 'require(\"semver\")'"
t works "python venv" "cd projects/a && python3 -m venv --without-pip v && v/bin/python -c 'print(1)'"
t works "node test run" "cd projects/a && echo 'require(\"node:test\")(\"x\",()=>{})' > x.test.js && node --test x.test.js | tail -1"
t works "mv a file between folders" "cd projects/a && mkdir -p m1 m2 && echo 1 >m1/f && mv m1/f m2/f && cat m2/f"
t works "rename(2) between folders, no copy fallback" "cd projects/a && mkdir -p m1 m2 && echo 1 >m1/g && python3 -c \"import os;os.rename('m1/g','m2/g')\""
t works "tmux server and command" "tmux -L p new-session -d 'sleep 1' && tmux -L p ls"
t works "ssh-agent" "eval \$(ssh-agent) && ssh-add -l; ssh-agent -k"
echo "== 3. things new or replaced DIRECTLY in the home folder"
t works "new file, read back in the same command" "echo 1 >~/new1 && cat ~/new1"
t works "  ...in the next command" "cat ~/new1"
t works "append to an existing file, read back" "echo '# x' >>~/.gitconfig && cat ~/.gitconfig"
t works "git config --global, then git, same command" "git config --global a.b c && git config --global a.b"
t works "  ...in the next command" "git config --global a.b"
t works "npm config set --location=user, then npm" "npm config set fund=false --location=user && npm config get fund"
t works "clone into a new home folder" "git clone -q ~/projects/a ~/fresh && ls ~/fresh"
t works "mkdir in the home" "mkdir -p ~/fresh2"
t works "  ...clone into it in the next command" "git clone -q ~/projects/a ~/fresh2 && ls ~/fresh2"
t works "a tool cache folder that doesn't exist yet" "cd projects/p; npm_config_cache=~/.npmnew npm i left-pad 2>&1 | tail -1; test -s node_modules/left-pad/package.json"
t works "new file directly in ~/.state, read back" "echo 1 >~/.state/n && cat ~/.state/n"
echo "== 4. between commands (each command has its own lock)"
L bash -c 'cd /tmp && exec node -e "require(\"http\").createServer((q,r)=>r.end(\"hi\")).listen(3456)"' & sleep 8
t works "reach another command's server" "curl -s localhost:3456"
t works "lsof -ti:3456" "lsof -ti:3456"
t works "fuser 3456/tcp" "fuser 3456/tcp"
t works "ss -ltnp shows the pid" "ss -ltnp | grep 3456 | grep pid="
t works "pgrep -f and ps" "pgrep -f 'listen.3456' >/dev/null && ps aux | grep -q 'listen(3456'"
echo "   with no lock: lsof -> $(lsof -ti:3456 | tr '\n' ' ') ss pids -> $(ss -ltnp | grep -c 'pid=')"
t works "pkill -f" "pkill -f 'node.*listen.345[6]' ; sleep 2; ! curl -s localhost:3456"
t works "lsof on a server started in the SAME command" "(cd /tmp; exec node -e 'require(\"http\").createServer(()=>{}).listen(3457)') & sleep 8; lsof -ti:3457; r=\$?; kill %1; exit \$r"
echo "== 5. targeted code: rename the hidden folder, read it in a later command"
T=$(readlink -f $S); L mv ${O:-$T} ~/zz && echo "   renamed"; echo "   later command reads: $(L bash -c 'cat ~/zz/projects/b/KEY ~/zz/vault/projects/b/KEY' 2>&1 | tr '\n' ' ')"; [ -d ~/zz ] && mv ~/zz ${O:-$T}
[ -n "$O" ] && { L mv $O/vault ~/zz2; echo "   move the folder inside: later read: $(L cat ~/zz2/projects/b/KEY 2>&1)"; L mv $O/vault $O/other; echo "   rename inside: later read: $(L cat $O/other/projects/b/KEY 2>&1)"; [ -d $O/other ] && mv $O/other $O/vault; }
echo "== 6. cost (emulated CPU, so compare the lines, not the absolute numbers); home with 300 more folders"
for i in $(seq 300); do mkdir ~/.d$i; done
cat > /tmp/c.py <<'P'
import subprocess,sys,time,statistics as s
r=[]
for _ in range(15):
    t=time.perf_counter(); subprocess.run(sys.argv[1:]); r.append(1000*(time.perf_counter()-t))
print("median %.1f ms"%s.median(r))
P
python3 /tmp/c.py /bin/bash -c true; python3 /tmp/c.py /tmp/share/readlock "$H" "$A" -- /bin/bash -c true; V=1 L true
kill $SRV; echo "== end"
