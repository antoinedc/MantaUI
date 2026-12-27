# The three steps of reboot-run.sh, on the machine: reboot-steps.sh 1|2|3, with a real reboot between them.
. /work/docs/reviews/evidence/own-servers-2026-12-25/lib.sh
e2e() { MANTA_SERVER_E2E=1 timeout 1800 /opt/manta-releases/current/node/bin/node /opt/manta-releases/current/app/scripts/worker/server/vm.e2e.mjs $1 2>&1; }
echo "# STEP $1, up since $(uptime -s), boot $(cat /proc/sys/kernel/random/boot_id)"
case $1 in
  1) # a real join, then the shipped test's main phase. The link is off, so that its second phase finds what a boot leaves
    net; rel r1; box; about; join; waitup
    systemctl disable --now manta-link; rm -f /run/manta-login/walls-ok
    e2e main ;;
  2) # the shipped second phase; then the link is on again
    e2e reboot; systemctl enable manta-link ;;
  3) # nobody's help: the link comes back, proves the walls and finds its box; then an update and a removal
    echo "  before the box is there: link $(systemctl is-active manta-link)"; net; box; waitup; adm /list; echo; send list
    echo "  workspace keep: $(systemctl is-active manta-ws@keep), nap: $(systemctl is-active manta-ws@nap)"
    rel r2; for i in $(seq 200); do adm /list | grep -q '"release":"r2"' && break; sleep 1; done; waitup
    echo "  after an update: $(adm /list), keep $(systemctl is-active manta-ws@keep)"
    rm -rf /etc/systemd/system/manta-login.service.d # the shipped test's own
    adm "/remove?id=$(id1)"; echo; t=$(date +%s); for i in $(seq 90); do left | grep -q "  OK " && break; sleep 1; done; echo "  removal took $(($(date +%s) - t)) s"; left ;;
esac
