#!/bin/sh
# Acceptance of the image that people get, run inside the lab VM after:
#   build.sh 1 --product; medium.sh 1
# It needs canaverald in the image, and CANAVERAL_OS_DAEMON and CANAVERAL_OS_CLI.
# Nobody can log in to this machine, so the trial knows only what its operator,
# its cluster and its screen say. A machine is installed and joins a cluster.
# Then its data gets damaged, and it still gives nobody a shell.
set -eu
. "$(dirname "$0")/lib.sh"
node=${1:-product-1}
. "$(dirname "$0")/steps.sh"
# shellcheck disable=SC2034 # for machine.sh, which then stops the cluster too
joins=yes target_size=8G
. "$(dirname "$0")/cluster.sh"
dir=$(node_dir "$node")
. "$(dirname "$0")/machine.sh"
os() { env -i "PATH=$PATH" "HOME=$dir/home" "$CANAVERAL_OS_CLI" --output json os "$@"; }

# Types on the serial console, on the first screen and on the others. A shell
# anywhere there would answer with the sum.
no_shell() {
  type_off=$(log_size "$node")
  for line in '' root "$(printf '\003')" 'echo sum-$((40+2)) >/dev/console'; do node_send "$node" "$line"; done
  for key in '<Alt-F1>' '<Ctrl-Alt-F2>' '<Ctrl-Alt-F3>' '<Ctrl-Alt-F9>' '<Alt-SysRq-r>' '<Alt-F1>'; do
    node "$(dirname "$0")/keyboard.mjs" "$dir/qmp.sock" "$key" 'echo sum-$((40+2)) >/dev/console' '<Enter>' 2>/dev/null || die "the keyboard does not work"
  done
  sleep 2
  if node_log "$node" "$type_off" | grep -a -q -e 'sum-42' -e 'login:' -e '[$#] $'; then
    node_log "$node" "$type_off" | tail -n 20
    die "$1 gives somebody a shell"
  fi
  echo "ok: $1 gives nobody a shell"
}

step "1. start a blank machine from the medium"
mkdir -p "$dir/home"
os medium --image "$releases/1/canaveral-install_1.raw" --file "$dir/stick.raw" >/dev/null
machine_disks
machine_start
node_wait "$node" "canaveral-setup: waiting for the operator" 0 "$boot_limit" || die "the medium did not start"
no_shell "the medium"

step "2. install it, and let it join a cluster"
for _ in $(seq 30); do
  os machines > "$dir/machines.json" && [ "$(jq '.items | length' "$dir/machines.json")" = 1 ] && break
  sleep 2
done
approval=$(jq -r '.items[0].disks[] | select(.id | contains("TARGET")) | .approval' "$dir/machines.json")
cluster_start || die "the test cluster does not start"
cluster_cli join-token create --name node-1 > "$dir/code.json" || die "no join code"
off=$(log_size "$node")
jq -r .joinString "$dir/code.json" | os install "$approval" --name node-1 --join-code-file - || die "the installation failed"
boot_probe 1 "$off"
for _ in $(seq 60); do [ "$(cluster_node node-1)" != active ] || break; sleep 1; done
expect "the machine joined the cluster" "$(cluster_node node-1)" '^active$'
health() { cluster_cli node list | jq -c '.items[] | select(.name == "node-1") | .inventory.health'; }
for _ in $(seq 60); do [ "$(health | jq .healthy)" != true ] || break; sleep 1; done
expect "the cluster finds it healthy" "$(health)" '"healthy":true'
no_shell "the installed machine"

step "3. damage its data"
node_stop "$node"
rm "$dir/stick.raw"
partition=$(sfdisk -J "$dir/target.raw" | jq '.partitiontable.partitions[] | select(.name == "canaveral-var") | .start')
dd if=/dev/zero of="$dir/target.raw" bs=512 seek="$partition" count=65536 conv=notrunc status=none
off=$(log_size "$node")
machine_start
node_wait "$node" "canaveral: this machine cannot start" "$off" "$boot_limit" || die "the machine does not say what is wrong"
node_wait "$node" "It tries again in a minute" "$off" 10 || die "the machine does not say what it does"
node_log "$node" "$off" | grep -a -A 4 'canaveral: this machine cannot start' | head -n 6
no_shell "a machine that cannot start"
again=$(log_size "$node")
node_wait "$node" "Kernel command line: " "$again" 120 || die "the machine does not try again"
if node_log "$node" "$off" | grep -a -q -i -e 'maintenance' -e 'root password'; then die "it asks for a password"; fi
echo "ok: the machine tries again"

step "4. damage its system"
node_stop "$node"
image=$(ls "$releases"/1/*root-"$lab_arch".raw)
block=$(dump.erofs --path=/usr/lib/systemd/systemd -e "$image" | sed -n 's/^ *0: .*: *\([0-9]*\)\.\..*/\1/p')
partition=$(sfdisk -J "$dir/target.raw" | jq '.partitiontable.partitions[] | select(.name == "canaveral_1") | .start')
[ -n "$block" ] && [ -n "$partition" ] || die "cannot find systemd on the disk"
dd if=/dev/zero of="$dir/target.raw" bs=512 seek=$((partition + block / 512)) count=8 conv=notrunc status=none
off=$(log_size "$node")
machine_start
node_wait "$node" "Failed to start initrd-switch-root.service" "$off" "$boot_limit" || die "the machine does not notice its damaged system"
again=$(log_size "$node")
node_wait "$node" "Kernel command line: " "$again" 120 || die "the machine does not try again"
# It restarts every few seconds, so these keys arrive while a kernel starts.
# One crashed that way in QEMU, so nothing after this waits for the machine.
no_shell "a machine with a damaged system"
if node_log "$node" "$off" | grep -a -q 'fallback shell'; then die "the machine offered a shell"; fi
echo "ok: a machine with a damaged system tries again"

step "PASS"
