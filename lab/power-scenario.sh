#!/bin/sh
# Cuts the power of a machine while it installs itself, and later while it
# installs itself again and keeps its data. Run inside the lab VM after:
#   build.sh 1; medium.sh 1
# Each time the machine has to start from the medium again without help, and a
# later installation has to work. With tpm=yes in the environment the machine
# has a security chip, and its data is encrypted.
set -eu
. "$(dirname "$0")/lib.sh"
node=${1:-power-1}
. "$(dirname "$0")/steps.sh"
dir=$(node_dir "$node")
. "$(dirname "$0")/machine.sh"

# Cuts the power at the moments in $2 of what the function $1 prepares.
cuts() {
  while read -r moment <&3; do
    step "cut the power: $moment"
    "$1"
    # shellcheck disable=SC2086 # two words
    cut_at $moment
    off=$(log_size "$node")
    machine_start
    # When the last write was done, the installed system starts once.
    node_wait "$node" "canaveral-setup: waiting for the operator\|canaveral-health: OK release 1" "$off" "$boot_limit" ||
      die "the machine starts neither the medium nor the installed system"
    sleep 3
    if ! node_log "$node" "$off" | grep -a -q "canaveral-setup: waiting for the operator"; then
      echo "ok: the installation was done, and the installed system starts"
      node_stop "$node"
      off=$(log_size "$node")
      machine_start
    fi
    wait_for_medium "$off"
    jq -c '.disks[] | select(.id | contains("TARGET")) | {refused, state, contents}' "$dir/seen.json"
    [ "$(jq -r '.disks[] | select(.id | contains("TARGET")) | .refused' "$dir/seen.json")" = null ] ||
      die "the half written disk cannot be chosen any more"
    echo "ok: the machine waits for its operator again"
  done 3<<MOMENTS
$2
MOMENTS
}
erase() { plan TARGET '.disk.erase = true'; }
again() { if [ "${tpm:-no}" = yes ]; then keep TARGET "$(cat "$dir/recovery-key")"; else keep TARGET; fi; }

step "start a blank machine from the medium"
machine_new
[ "${tpm:-no}" = no ] || recovery_key > "$dir/recovery-key"
off=0
machine_start
wait_for_medium 0
cuts erase 'writing 0
writing 0.3
writing 0.6
writing 1
verifying 0
finishing 0'

step "install"
plan TARGET '.disk.erase = true'
off=$(log_size "$node")
"$client" install "$dir/keys" "$address" "$dir/plan.json" || die "the installation failed"
booted 1 "$off"
[ "$(node_log "$node" "$off" | grep -a -c "Kernel command line: ")" = 1 ] || die "the machine started more than once"
run "! systemctl --failed --no-legend --plain | grep ." ||
  die "a service failed: $(run "journalctl -b -o cat --no-pager -p warning | tail -n 30")"
echo "ok: the installation worked after the power cuts"
run "echo 'node-state-survives' > /var/lib/canaveral-marker && sync" || die "cannot write to the data"
turn_off

step "start from the medium again"
off=$(log_size "$node")
machine_start
wait_for_medium "$off"
cuts again 'writing 0
writing 0.3
writing 0.6
verifying 0
finishing 0
finishing 1'

step "install again, and keep the data"
again
off=$(log_size "$node")
"$client" install "$dir/keys" "$address" "$dir/plan.json" || die "the installation failed"
booted 1 "$off"
expect "the data survived the power cuts" "$(run "cat /var/lib/canaveral-marker; cat /run/canaveral-os/encrypted")" '^node-state-survives$'
run "! systemctl --failed --no-legend --plain | grep ." ||
  die "a service failed: $(run "journalctl -b -o cat --no-pager -p warning | tail -n 30")"

step "PASS"
