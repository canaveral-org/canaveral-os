#!/bin/sh
# Shows, restarts and updates a machine through the API of its own daemon, the
# way an operator does. Run inside the lab VM after: build.sh 1, with
# CANAVERAL_OS_DAEMON set. CANAVERAL_OS_CLI is the canaveral program for the
# same architecture. No updater exists yet, so a stand-in takes its place.
set -eu
. "$(dirname "$0")/lib.sh"
node=${1:-node-1}
. "$(dirname "$0")/steps.sh"
[ -n "${CANAVERAL_OS_DAEMON:-}" ] && [ -x "${CANAVERAL_OS_CLI:-}" ] || { echo "set CANAVERAL_OS_DAEMON and CANAVERAL_OS_CLI" >&2; exit 2; }
dir=$(node_dir "$node")
trap 'node_stop "$node"' EXIT
trap 'exit 130' INT TERM

node_stop "$node"
rm -rf "$dir"; mkdir -p "$dir/tools"
node_install "$node"
install -m 0755 "$CANAVERAL_OS_CLI" "$dir/tools/canaveral"
mkfs.erofs --quiet -zlz4 "$dir/tools.raw" "$dir/tools"

step "1. start the machine and sign in as its operator"
node_start "$node" -drive "if=none,id=tools,format=raw,readonly=on,file=$dir/tools.raw" -device virtio-blk-pci,drive=tools,bootindex=9
booted 1 0
sign_in='umask 077 && mkdir -p /run/tools /run/operator && export HOME=/run/operator && { [ -x /run/tools/canaveral ] || mount -t erofs -o ro /dev/vda /run/tools; }'
run "$sign_in" || die "cannot mount the operator's programs"
in_operator() { out=$(run "umask 077 && cd /run/operator && $1") || die "cannot sign in: $out"; }
in_operator "echo a-password-for-this-lab-only > password && systemd-run --quiet --wait --pipe --collect --uid=canaveral-core /usr/lib/canaveral-core/canaverald --output json setup-credential --system | sed -n 's/.*\"setupCredential\": *\"\([^\"]*\)\".*/\1/p' > credential && [ -s credential ]"
in_operator "/run/tools/canaveral --output json setup --credential-file credential --password-file password --display-name Operator --recovery-key-file recovery > account"
in_operator "/run/tools/canaveral --output json login \$(grep -o '\"id\": *\"[0-9a-f-]*\"' account | head -n 1 | cut -d '\"' -f 4) --password-file password > session"
# The sign-in outlives the restart, and is of no use outside this lab.
run "cp -R /run/operator /var/lib/operator" >/dev/null || die "cannot keep the sign-in"
cvl() { run "HOME=/run/operator /run/tools/canaveral --output json $*"; }
id=$(cvl node list | grep -o '"id":"[0-9a-f-]*"' | head -n 1 | cut -d '"' -f 4)
[ -n "$id" ] || die "the API lists no machine"

system() { # system "description" "pattern", until it holds
  _k=0
  until out=$(cvl "node system $id") && printf '%s\n' "$out" | grep -q -- "$2"; do
    _k=$((_k + 1)); [ "$_k" -lt 20 ] || die "$1: $out"
    sleep 3
  done
  echo "ok: $1"
}
boot_id() { printf '%s\n' "$out" | sed -n 's/.*"bootId":"\([0-9a-f-]*\)".*/\1/p'; }
refuse() { # refuse "description" "outcome" ARGS...
  _what=$1 _outcome=$2; shift 2
  if out=$(cvl "$* 2>&1"); then die "$_what was accepted: $out"; fi
  expect "$_what" "$out" "\"outcome\":\"$_outcome\""
}

step "2. see the version and health"
system "the machine reports itself as healthy" '"health":{"state":"healthy"}'
expect "its version is known" "$out" '"version":"1"'
expect "the report is current" "$out" '"state":"current"'
first=$(boot_id)
[ "$first" = "$(run "cat /proc/sys/kernel/random/boot_id" | tr -d '\r')" ] || die "the report names another start than $first"

step "3. the daemon itself can change nothing"
for try in "systemctl reboot" "systemctl start canaveral-os-restart.timer" "systemctl stop systemd-networkd.service"; do
  if out=$(run "systemd-run --quiet --wait --pipe --collect --uid=canaveral-core $try 2>&1"); then die "the daemon's account may run: $try"; fi
  expect "the daemon's account may not run: $try" "$out" '[Dd]enied\|[Aa]uthentication required'
done
run "[ \"\$(stat -c '%U:%G %a' /run/canaveral-os/control.sock)\" = 'root:canaveral-core 660' ]" || die "others may use the socket"
echo "ok: only the socket is open to it"

step "4. update without and with an updater"
refuse "an update without an updater" unsupported node update-system "$id"
run "echo '{\"schema\":1,\"track\":\"dev\",\"state\":\"idle\"}' > /run/canaveral-os/update.json && printf '[Service]\nType=oneshot\nExecStart=/usr/bin/touch /run/asked-to-update\n' > /run/systemd/system/canaveral-os-update-now.service && systemctl daemon-reload" || die "cannot add the stand-in"
system "the track is known" '"track":"dev"'
cvl "node update-system $id" | grep -q '"outcome":"accepted"' || die "the update was not accepted"
run "for k in 1 2 3 4 5; do [ -e /run/asked-to-update ] || sleep 1; done; [ -e /run/asked-to-update ]" || die "the updater was not started"
echo "ok: the updater was started"

step "5. restart it, once"
refuse "a restart for another start of the machine" changed node restart "$id" --boot-id 00000000-0000-4000-8000-000000000000
offset=$(log_size "$node")
out=$(cvl "--operation-id 00000000-0000-4000-8000-000000000005 node restart $id --boot-id $first") || die "the restart was refused: $out"
expect "the restart is accepted" "$out" '"outcome":"accepted"'
booted 1 "$offset"
run "$sign_in && cp -R /var/lib/operator/. /run/operator/" >/dev/null || die "cannot sign in again"
system "the machine reports its new start" '"state":"current"'
second=$(boot_id)
[ -n "$second" ] && [ "$second" != "$first" ] || die "the machine did not restart"
refuse "the same restart again" changed --operation-id 00000000-0000-4000-8000-000000000005 node restart "$id" --boot-id "$first"

step "6. the daemon restarts without the machine"
run "systemctl restart canaveral-core.service" || die "the daemon did not restart"
system "the machine reports itself again" "\"bootId\":\"$second\""
expect "nothing is about to restart" "$out" '"restarting":false'
out=$(run "journalctl -b -o cat > /run/lines && [ -s /run/lines ] && ! grep -e 'request of canaverald' -e canaveral-os-control@ /run/lines") || die "the reports fill the journal: $out"
echo "ok: the reports leave nothing in the journal"
printf '\nALL STEPS PASSED\n'
