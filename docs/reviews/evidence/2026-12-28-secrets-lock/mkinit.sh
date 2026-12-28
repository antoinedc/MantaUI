set -e; V=$1; K=$2; D=$(ls $V/lib/modules); rm -rf ird-$V; mkdir -p ird-$V/{bin,m,proc,sys,dev,newroot}; cp qemu/usr/bin/busybox ird-$V/bin/
i=0; for n in netfs fscache 9pnet 9pnet_virtio 9p virtio_blk failover net_failover virtio_net; do f=$(find $V/lib/modules -name "$n.ko" -o -name "$n.ko.zst" | head -1); [ -z "$f" ] && continue; i=$((i+1)); case $f in *.zst) python3 - "$f" ird-$V/m/$i-$n.ko <<P
import sys
try:
    from compression import zstd
except ImportError:
    zstd=None
import subprocess
subprocess.check_call(['node','-e',"const z=require('zlib'),f=require('fs');f.writeFileSync(process.argv[2],z.zstdDecompressSync(f.readFileSync(process.argv[1])))",sys.argv[1],sys.argv[2]])
P
;; *) cp $f ird-$V/m/$i-$n.ko;; esac; done
cat > ird-$V/init <<'I'
#!/bin/busybox sh
B=/bin/busybox; $B mount -t proc p /proc; $B mount -t sysfs s /sys; $B mount -t devtmpfs d /dev
for m in $($B ls /m | $B sort -n); do $B insmod /m/$m 2>/dev/null; done
$B mount -t 9p -o trans=virtio,version=9p2000.L,ro,cache=loose,msize=512000 hostroot /newroot || { echo NO9P; $B poweroff -f; }
for t in home tmp run var/tmp; do $B mount -t tmpfs -o mode=1777,size=900m t /newroot/$t; done
$B mount -t proc p /newroot/proc; $B mount -t sysfs s /newroot/sys; $B mount -t securityfs s /newroot/sys/kernel/security; $B mount --bind /dev /newroot/dev; $B mkdir -p /dev/pts /dev/shm; $B mount -t devpts p /newroot/dev/pts; $B mount -t tmpfs -o mode=1777 t /newroot/dev/shm
$B ln -s /proc/self/fd /dev/fd; $B ln -s /proc/self/fd/0 /dev/stdin; $B ln -s /proc/self/fd/1 /dev/stdout; $B ln -s /proc/self/fd/2 /dev/stderr
$B mkdir -p /newroot/tmp/share /newroot/home/u; $B mount -t 9p -o trans=virtio,version=9p2000.L,ro share /newroot/tmp/share
$B mkdir /newroot/home/.manta-u; $B chown 1001:1001 /newroot/home/u /newroot/home/.manta-u; $B chmod 700 /newroot/home/.manta-u; $B chmod 755 /newroot/home
$B ifconfig lo 127.0.0.1 up; $B ifconfig eth0 10.0.2.15 up 2>/dev/null && $B route add default gw 10.0.2.2
echo "nameserver 10.0.2.3" > /newroot/run/resolv.conf; $B mkdir -p /newroot/run/systemd/resolve; $B mount --bind /newroot/run/resolv.conf /newroot/etc/resolv.conf
$B chroot /newroot /usr/bin/setpriv --reuid 1001 --regid 1001 --clear-groups --no-new-privs /usr/bin/env -i HOME=/home/u USER=u PATH=/usr/local/bin:/usr/bin:/bin TERM=dumb MODE=$MODE /bin/bash /tmp/share/probe.sh
$B poweroff -f
I
chmod +x ird-$V/init; (cd ird-$V; find . | ../qemu/usr/bin/busybox cpio -o -H newc 2>/dev/null | gzip -1 > ../$V.img)
