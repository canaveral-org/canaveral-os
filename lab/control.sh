#!/bin/sh
# Shows, restarts and updates a machine through the API of its own daemon, the
# way an operator does. Run inside the lab VM after: build.sh 1; build.sh 2,
# both with CANAVERAL_OS_DAEMON set. CANAVERAL_OS_CLI is the canaveral program
# for the same architecture.
set -eu
. "$(dirname "$0")/lib.sh"
node=${1:-node-1}
. "$(dirname "$0")/steps.sh"
[ -n "${CANAVERAL_OS_DAEMON:-}" ] && [ -x "${CANAVERAL_OS_CLI:-}" ] || { echo "set CANAVERAL_OS_DAEMON and CANAVERAL_OS_CLI" >&2; exit 2; }
dir=$(node_dir "$node")
mirror=$work/mirror-$node mirror_port=8092
trap 'node_stop "$node"; mirror_stop' EXIT
trap 'exit 130' INT TERM

node_stop "$node"
rm -rf "$dir" "$mirror"; mkdir -p "$dir/tools"
mirror_start
publish 1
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
    _k=$((_k + 1)); [ "$_k" -lt 40 ] || die "$1: $out"
    sleep 3
  done
  echo "ok: $1"
}
sign_in_again() { run "$sign_in && cp -R /var/lib/operator/. /run/operator/" >/dev/null || die "cannot sign in again"; }
accept() { # accept "description" ARGS...
  _what=$1; shift
  out=$(cvl "$*") || die "$_what was refused: $out"
  expect "$_what" "$out" '"outcome":"accepted"'
}
boot_id() { printf '%s\n' "$out" | sed -n 's/.*"bootId":"\([0-9a-f-]*\)".*/\1/p'; }
refuse() { # refuse "description" "outcome" ARGS...
  _what=$1 _outcome=$2; shift 2
  if out=$(cvl "$* 2>&1"); then die "$_what was accepted: $out"; fi
  expect "$_what" "$out" "\"outcome\":\"$_outcome\""
}

step "2. see the version and health"
system "the machine reports itself as healthy" '"health":{[^}]*"state":"healthy"'
expect "its version is known" "$out" '"version":"1"'
expect "the report is current" "$out" '"state":"current"'
expect "the machine says what it can be asked" "$out" '"update","update-settings","go-back"'
first=$(boot_id)
[ "$first" = "$(run "cat /proc/sys/kernel/random/boot_id" | tr -d '\r')" ] || die "the report names another start than $first"

step "3. the daemon itself can change nothing"
for try in "systemctl reboot" "systemctl start canaveral-os-restart.timer" "systemctl stop systemd-networkd.service"; do
  if out=$(run "systemd-run --quiet --wait --pipe --collect --uid=canaveral-core $try 2>&1"); then die "the daemon's account may run: $try"; fi
  expect "the daemon's account may not run: $try" "$out" '[Dd]enied\|[Aa]uthentication required'
done
run "[ \"\$(stat -c '%U:%G %a' /run/canaveral-os/control.sock)\" = 'root:canaveral-core 660' ]" || die "others may use the socket"
echo "ok: only the socket is open to it"

step "4. choose what it installs and when"
# Which server it asks is not a choice of the API.
run "echo source=http://10.0.2.2:$mirror_port > /var/lib/canaveral-os/update.conf" >/dev/null || die "cannot choose the lab's server"
accept "installing at night" node update-settings "$id" --track dev --install night --hours 22-04
system "the machine installs at night" '"install":"night",.*"nightHours":{"from":22,"to":4}'
accept "waiting for approval" node update-settings "$id" --track dev --install approval
system "the machine waits for approval" '"install":"approval",.*"track":"dev"'
out=$(run "cat /var/lib/canaveral-os/update.conf")
expect "the server stays" "$out" "source=http://10.0.2.2:$mirror_port"
publish 2
accept "looking again" node update-settings "$id" --track dev --install approval
system "release 2 waits for approval" '"pendingVersion":"2"'
expect "it was not installed" "$out" '"version":"1"'
# The download hangs until the server lets go of it.
echo "stall root-$lab_arch.raw 30" > "$mirror/.fault"
accept "installing at once" node update-settings "$id" --track dev --install at-once
for _ in $(seq 60); do grep -q "stall .*root-$lab_arch.raw" "$mirror.log" && break; sleep 1; done
grep -q "stall .*root-$lab_arch.raw" "$mirror.log" || die "the download did not start"
accept "waiting for approval, in the middle of the download" node update-settings "$id" --track dev --install approval
rm "$mirror/.fault"
# The machine gives up a download that hangs after a while. This ends it now.
mirror_stop; mirror_start
# It may look again just while the server is away, and then waits for its timer.
sleep 5
accept "looking once more" node update-settings "$id" --track dev --install approval
system "release 2 waits for approval again" '"message":"Release 2 is available and waits for approval'
expect "the machine did not restart" "$out" "\"bootId\":\"$first\""

step "5. approve the update"
offset=$(log_size "$node")
accept "the update" node update-system "$id"
booted 2 "$offset"
sign_in_again
blessed 2
system "the machine runs release 2 and can go back" '"previousVersion":"1"'
expect "the API shows the new version" "$out" '"version":"2"'

step "6. go back"
seen=$(boot_id)
refuse "going back to a release that is not there" changed node go-back "$id" --version 7
offset=$(log_size "$node")
accept "going back" --operation-id 00000000-0000-4000-8000-000000000006 node go-back "$id" --version 1 --boot-id "$seen"
booted 1 "$offset"
sign_in_again
blessed 1
system "release 1 runs again and release 2 is skipped" '"message":"Release 2 is skipped'
expect "the API shows the version that runs" "$out" '"version":"1"'
first=$(boot_id)
refuse "going back again by a repeat" changed --operation-id 00000000-0000-4000-8000-000000000006 node go-back "$id" --version 1 --boot-id "$seen"
accept "no more updates" node update-settings "$id" --track none
system "the machine follows no track" 'follows no track'

step "7. restart it, once"
refuse "a restart for another start of the machine" changed node restart "$id" --boot-id 00000000-0000-4000-8000-000000000000
offset=$(log_size "$node")
out=$(cvl "--operation-id 00000000-0000-4000-8000-000000000005 node restart $id --boot-id $first") || die "the restart was refused: $out"
expect "the restart is accepted" "$out" '"outcome":"accepted"'
booted 1 "$offset"
sign_in_again
system "the machine reports its new start" '"state":"current"'
second=$(boot_id)
[ -n "$second" ] && [ "$second" != "$first" ] || die "the machine did not restart"
refuse "the same restart again" changed --operation-id 00000000-0000-4000-8000-000000000005 node restart "$id" --boot-id "$first"

step "8. the daemon restarts without the machine"
run "systemctl restart canaveral-core.service" || die "the daemon did not restart"
system "the machine reports itself again" "\"bootId\":\"$second\""
expect "nothing is about to restart" "$out" '"restarting":false'
out=$(run "journalctl -b -o cat > /run/lines && [ -s /run/lines ] && ! grep -e 'request of canaverald' -e canaveral-os-control@ /run/lines") || die "the reports fill the journal: $out"
echo "ok: the reports leave nothing in the journal"

step "9. look at the machine"
look() { # look "description" "pattern" ARGS...
  _what=$1 _pattern=$2; shift 2
  out=$(cvl "$*") || die "$_what: $out"
  expect "$_what" "$out" "$_pattern"
}
look "the services show canaverald" '"name":"canaveral-core.service"[^}]*"state":"active"' node services "$id"
core=$(printf '%s\n' "$out" | sed -n 's/.*"name":"canaveral-core.service"[^}]*"startId":"\([0-9a-f]*\)".*/\1/p')
[ -n "$core" ] || die "canaverald has no start: $out"
look "the hardware shows the disk" '"disks":\[{"bytes":[1-9]' node hardware "$id"
expect "the hardware shows the network port" "$out" '"addresses":\[[^]]*"10.0.2.15/24"[^}]*"kind":"ether"[^}]*"state":"routable"'
expect "the hardware shows the free room" "$out" '"freeBytes":[1-9]'
look "the log has lines of the health check" '"text":"canaveral-health: OK release 1' node log "$id" --service canaveral-health.service --lines 20
look "the log has lines of the kernel" '"from":"kernel"' node log "$id" --lines 500
cvl "node report $id --output-file /run/operator/report.json" >/dev/null || die "no report"
run "grep -q spaceBytes /run/operator/report.json && grep -q startId /run/operator/report.json && [ \"\$(stat -c %a /run/operator/report.json)\" = 600 ]" || die "the report is not complete"
echo "ok: the report holds all parts"

step "10. restart a service"
refuse "a service that is not on the list" unsupported node restart-service "$id" systemd-journald.service
refuse "a start of canaverald that is over" changed node restart-service "$id" canaveral-core.service --start-id 00
accept "the restart of canaverald" node restart-service "$id" canaveral-core.service --start-id "$core"
_k=0
until out=$(cvl "node services $id") && printf '%s\n' "$out" | grep -q '"name":"canaveral-core.service"' && ! printf '%s\n' "$out" | grep -q "$core"; do
  _k=$((_k + 1)); [ "$_k" -lt 40 ] || die "canaverald did not restart: $out"
  sleep 3
done
echo "ok: canaverald runs again"
refuse "the same restart again" changed node restart-service "$id" canaveral-core.service --start-id "$core"
expect "the machine itself stays up" "$(run "cat /proc/sys/kernel/random/boot_id")" "$second"

step "11. reach it without its cluster"
# What the installation of a machine leaves on it and with its operator.
half() { # half FILE private|public, in hexadecimal
  if [ "$2" = private ]; then openssl pkey -in "$1" -outform DER; else openssl pkey -in "$1" -pubout -outform DER; fi |
    tail -c 32 | od -An -v -tx1 | tr -d ' \n'
}
for who in machine operator stranger; do openssl genpkey -algorithm ed25519 -out "$dir/$who.pem"; done
machine=$(run "cat /var/lib/canaveral-os/machine-id 2>/dev/null || { tr -d '-' < /proc/sys/kernel/random/uuid > /var/lib/canaveral-os/machine-id && cat /var/lib/canaveral-os/machine-id; }" | tr -d '\r')
known=$(openssl pkey -in "$dir/operator.pem" -pubout -outform DER | tail -c 32 | base64)
keys=/run/operator/.local/state/canaveral-core/machines
saved() { # saved MACHINE-ID OPERATOR, the keys that the CLI uses from now on
  run "umask 077 && mkdir -p $keys && echo '{\"version\":1,\"id\":\"$1\",\"name\":\"lab\",\"machine\":\"$(half "$dir/machine.pem" public)\",\"operator\":\"$(half "$dir/$2.pem" private)\"}' > $keys/$1.json" ||
    die "cannot save the keys"
}
direct="node --direct 127.0.0.1"
saved "$machine" operator
if out=$(run "systemctl is-active canaveral-os-direct.socket"); then die "it listens without the key of an operator"; fi
echo "ok: a machine without the key of an operator does not listen"
run "umask 077 && cd /var/lib/canaveral-os && echo $(half "$dir/machine.pem" private) > machine-key && : > operator-keys && systemctl start canaveral-os-direct.socket" ||
  die "cannot save the key of the machine"
if out=$(run "systemctl is-active canaveral-os-direct.socket"); then die "it listens with an empty list of operators"; fi
echo "ok: an empty list of operators changes nothing"
run "echo 'ed25519 $known lab' > /var/lib/canaveral-os/operator-keys" || die "cannot save the key of the operator"
# From here on the machine does it by itself, as after an installation.
offset=$(log_size "$node")
accept "a restart with the key of an operator" node restart "$id" --boot-id "$second"
booted 1 "$offset"
sign_in_again
saved "$machine" operator
system "the machine reports its new start" '"state":"current"'
third=$(boot_id)
[ -n "$third" ] && [ "$third" != "$second" ] || die "the machine did not restart"
run "systemctl is-active canaveral-os-direct.socket" >/dev/null || die "it does not listen"
echo "ok: it listens after the start"
run "systemctl stop canaveral-core.service" || die "canaverald did not stop"
if cvl "node system $id" >/dev/null; then die "the cluster still answers"; fi
look "it shows its version" '"version":"1"' $direct system "$machine"
expect "it is the same start of the machine" "$out" "\"bootId\":\"$third\""
look "its services show that canaverald is off" '"name":"canaveral-core.service"[^}]*"state":"inactive"' $direct services "$machine"
look "its log is there" '"from":"kernel"' $direct log "$machine" --lines 500
refuse "a restart for another start of the machine" changed $direct restart "$machine" --boot-id "$first"
if out=$(cvl "$direct show $machine 2>&1"); then die "it answers for the cluster: $out"; fi
expect "it does nothing for the cluster" "$out" 'only the cluster can do this'
saved "$machine" stranger
if out=$(cvl "$direct system $machine 2>&1"); then die "it lets a stranger in: $out"; fi
expect "it lets no stranger in" "$out" 'no answer from 127.0.0.1:7392 that proves to be this machine'
saved "$machine" operator
# What the running process itself sees, not what its unit asks for.
out=$(run "pid=\$(systemctl show -P MainPID canaveral-os-direct.service) && [ \"\$pid\" -gt 1 ] && [ -n \"\$(ls -A /var/lib/canaveral-core)\" ] && ls -A /proc/\$pid/root/var/lib/canaveral-core && stat -c 'mode %a' /proc/\$pid/root/var/lib/canaveral-core && grep Seccomp: /proc/\$pid/status && systemctl show -P RestrictAddressFamilies canaveral-os-direct.service" | tr -d '\r' | tr -s '\t\n' '  ')
[ "$out" = "mode 0 Seccomp: 2 AF_UNIX " ] || die "it sees the state of canaverald or may open network sockets: $out"
echo "ok: it cannot see the state of canaverald and opens no network sockets"
# The CLI is on the machine, so this shows only that it works without the
# cluster. lab/network-scenario.sh cuts the machine off.
out=$(cvl "$direct hardware $machine") || die "it does not show its hardware"
port=$(printf '%s\n' "$out" | tr -d '\r' | grep '^{' | jq -r '.hardware.networks[] | select(.kind == "ether") | .hardwareAddress')
out=$(cvl "$direct network-settings $machine --port $port --address 10.0.2.77/24 --router 10.0.2.2 --name-server 10.0.2.3 2>&1") || die "it did not keep the new address: $out"
expect "an operator gives it another address without the cluster" "$out" '"address":"10.0.2.77/24"'
run "networkctl status --no-pager | grep -F 10.0.2.77" >/dev/null || die "it does not use the new address"
out=$(cvl "$direct network-settings $machine --automatic 2>&1") || die "it did not go back to the automatic settings: $out"
echo "ok: it goes back to the address that the network gives"
accept "canaverald starts again" $direct restart-service "$machine" canaveral-core.service
system "the cluster is back" "\"bootId\":\"$third\""
out=$(run "journalctl -b -o cat -u canaveral-os-direct.service")
expect "the log names the key that asked" "$out" '"operator":"lab"'
run "cd /var/lib/canaveral-os && mv operator-keys keys-away && systemctl stop canaveral-os-direct.service" || die "cannot take the keys away"
if out=$(cvl "$direct system $machine 2>&1"); then die "it answers without the keys of its operators: $out"; fi
echo "ok: it does not answer while the keys are gone"
run "mv /var/lib/canaveral-os/keys-away /var/lib/canaveral-os/operator-keys" || die "cannot put the keys back"
_k=0
until out=$(cvl "$direct system $machine 2>&1"); do
  _k=$((_k + 1)); [ "$_k" -lt 30 ] || die "it does not answer when the keys are back: $out"
  sleep 3
done
echo "ok: it answers again when the keys are back"

step "12. shut it down"
accept "the shutdown" node shut-down "$id" --boot-id "$third"
for _ in $(seq 120); do [ -f "$dir/qemu.pid" ] || break; sleep 1; done
[ ! -f "$dir/qemu.pid" ] || die "the machine does not turn off"
echo "ok: the machine is off"
printf '\nALL STEPS PASSED\n'
