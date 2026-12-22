B=$PWD; D="$B/other:$B/state"
for p in own other; do rm -rf $p; git init -q $p; (cd $p; git config user.email a@b; git config user.name x; echo 1 > f; git add f; git commit -qm 1); done
rm -rf free state newfolder; mkdir -p free state; ln -sfn ../other own/link
r(){ local want=$1 name=$2; shift 2; python3 lock.py "$D" -- "$@" >out.txt 2>&1; local c=$?; local got=done; [ $c -ne 0 ] && got=refused; printf '%-5s %-8s %s  %s\n' $([ $got = $want ] && echo ok || echo DIFF) $got "$name" "$([ $c -ne 0 ] && tail -1 out.txt | cut -c1-100)"; }
V=1 python3 lock.py "$D" -- true
echo "-- another project"
r refused "write a file" bash -c "echo x > $B/other/new"
echo "echo x > $B/other/s" > free/s.sh; r refused "inside a script file" sh $B/free/s.sh
r refused "from python" python3 -c "open('$B/other/f','a').write('x')"
r refused "through a symlink in own project" bash -c "echo x >> $B/own/link/f"
r refused "git commit" git -C $B/other commit --allow-empty -m x
r refused "git worktree add from it" git -C $B/other worktree add -q -b w $B/free/wt
r refused "rm a file" rm -f $B/other/f
r refused "move the folder" mv $B/other $B/free/other
r refused "background child" bash -c "(sleep 0.1; echo x > $B/other/bg) & wait \$!"
r refused "stand-in for Manta's own folder" bash -c "echo x > $B/state/x"
echo "-- ordinary work"
r done "read another project" cat $B/other/f
r done "git log of another project" git -C $B/other log --oneline
r done "write in own project" bash -c "echo 2 >> $B/own/f"
r done "commit in own project" git -C $B/own commit -qam 2
r done "own worktree in a shared folder" git -C $B/own worktree add -q -b w $B/free/ownwt
r done "/dev/null and a temp file" bash -c 'echo x > /dev/null; t=$(mktemp -p '$B'/free); echo x > $t; rm $t'
echo "-- known gaps and costs"
r done "GAP clone another project into a free folder" git clone -q $B/other $B/free/clone
r done "GAP through the user service manager" systemd-run --user --wait -q bash -c "echo x > $B/other/viasystemd"
r refused "COST new entry beside a denied folder" mkdir $B/newfolder
ls other
