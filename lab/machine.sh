# shellcheck shell=sh
# A blank machine with an install medium of its own, and the operator's side of
# the link. Source after lib.sh and steps.sh, with $node and $dir set. The
# machine is found on a private network between it and this computer, which needs
# root and the packages iproute2 and udhcpd.
# shellcheck disable=SC2154,SC2034 # those come from the scenario

client=$work/setup/release/examples/client
lan=canaveral-lan
# An emulated processor needs far longer to start a machine than a real one.
case $lab_accel in kvm*) boot_limit=240 ;; *) boot_limit=900 ;; esac

cargo build --quiet --release --locked --manifest-path "$(dirname "$0")/../setup/Cargo.toml" \
  --target-dir "$work/setup" --example client

cleanup() {
  node_stop "$node"
  [ -z "${joins:-}" ] || cluster_stop
  if [ -f "$dir/dhcp.pid" ]; then kill "$(cat "$dir/dhcp.pid")" 2>/dev/null || true; rm -f "$dir/dhcp.pid"; fi
  ip link delete "$lan" 2>/dev/null || true
}
trap cleanup EXIT
trap 'exit 130' INT TERM

node_stop "$node"
rm -rf "$dir"; mkdir -p "$dir"
cp "$lab_vars" "$dir/vars.fd"
ip tuntap add dev "$lan" mode tap
ip address add 192.0.2.1/24 dev "$lan"
ip link set "$lan" up
printf '%s\n' "interface $lan" "start 192.0.2.10" "end 192.0.2.20" "option subnet 255.255.255.0" \
  "lease_file $dir/leases" "pidfile $dir/dhcp.pid" > "$dir/dhcp.conf"
: > "$dir/leases"
# With lan_dhcp=no the network gives nobody an address.
[ "${lan_dhcp:-yes}" = no ] || udhcpd "$dir/dhcp.conf"

# A machine with the medium in a USB port, which its firmware prefers, a blank
# disk, a second disk that must stay as it is, and a network adapter that needs
# a driver pack. Without a stick.raw it starts from its disk. Takes more devices.
# With internet=no that adapter is the only one. With tpm=yes it has a security
# chip, which keeps its keys in $dir/tpm.
machine_start() {
  # A machine that lost its power keeps the network port for a moment.
  for _ in $(seq 100); do
    [ -n "${machine_pid:-}" ] && kill -0 "$machine_pid" 2>/dev/null || break
    sleep 0.1
  done
  rm -f "$dir"/serial.sock "$dir/qmp.sock" "$dir/qemu.pid"
  [ "${internet:-yes}" = no ] || set -- "$@" -nic user,model=virtio-net-pci
  if [ "${tpm:-no}" = yes ]; then
    case $lab_arch in arm64) chip=tpm-tis-device ;; *) chip=tpm-crb ;; esac
    mkdir -p "$dir/tpm"
    # It ends together with QEMU, and then removes the socket. One that is still
    # ending would remove the socket of the next one.
    for _ in $(seq 100); do
      [ -s "$dir/tpm.pid" ] && kill -0 "$(cat "$dir/tpm.pid")" 2>/dev/null || break
      sleep 0.1
    done
    swtpm socket --tpm2 --tpmstate "dir=$dir/tpm" --ctrl "type=unixio,path=$dir/tpm.sock" \
      --pid "file=$dir/tpm.pid" --terminate --daemon ||
      die "the security chip does not start"
    set -- "$@" -chardev "socket,id=tpm,path=$dir/tpm.sock" -tpmdev emulator,id=tpm0,chardev=tpm -device "$chip,tpmdev=tpm0"
  fi
  if [ -f "$dir/stick.raw" ]; then
    set -- "$@" -drive "if=none,id=stick,format=raw,file=$dir/stick.raw" \
      -device usb-storage,drive=stick,serial=STICK,bootindex=1
  fi
  "$lab_qemu" -machine "$lab_machine" -accel "$lab_accel" -cpu "$lab_cpu" -smp 2 -m 2048 \
    -drive "if=pflash,format=raw,readonly=on,file=$lab_code" \
    -drive "if=pflash,format=raw,file=$dir/vars.fd" \
    -device qemu-xhci -device usb-kbd "$@" \
    -device virtio-scsi-pci -drive "if=none,id=target,format=raw,file=$dir/target.raw" \
    -device scsi-hd,drive=target,serial=TARGET,bootindex=2 \
    -drive "if=none,id=other,format=raw,file=$dir/other.raw" -device virtio-blk-pci,drive=other,serial=OTHER \
    -netdev "tap,id=lan,ifname=$lan,script=no,downscript=no" -device rtl8139,netdev=lan \
    -chardev "socket,id=s0,path=$dir/serial.sock,server=on,wait=off,logfile=$dir/serial.log,logappend=on" \
    -qmp "unix:$dir/qmp.sock,server=on,wait=off" -serial chardev:s0 -display none -monitor none -daemonize -pidfile "$dir/qemu.pid"
  machine_pid=$(cat "$dir/qemu.pid")
}
digest() { sha256sum < "$1" | cut -d ' ' -f 1; }
# Finds the machine by its medium, and asks what it is.
look() {
  address=$("$client" find "$dir/keys" 192.0.2.255) && [ -n "$address" ] || { echo "nobody answers" > "$dir/look.log"; return 1; }
  "$client" look "$dir/keys" "$address" > "$dir/seen.json" 2>"$dir/look.log"
}
wait_for_medium() {
  medium_off=$1
  node_wait "$node" "canaveral-setup: waiting for the operator" "$medium_off" "$boot_limit" || die "the medium did not start"
  for _ in $(seq 60); do look && return 0; sleep 2; done
  die "the machine does not answer: $(cat "$dir/look.log")"
}
# The approval of the disk with serial number $1, with a change to it from $2.
# The recovery key is the one that is in $dir/recovery-key.
plan() {
  jq --arg serial "$1" --arg key "$(cat "$dir/recovery-key" 2>/dev/null)" '(.disks[] | select(.id | contains($serial))) as $disk | {
    start, machine: .identity, release,
    data: {new: ({name: "node-1"} + if $key == "" then {} else {recoveryKey: $key} end)},
    disk: {id: $disk.id, bytes: $disk.bytes, contents: $disk.contents.digest, erase: false}
  } '"${2:+| $2}" "$dir/seen.json" > "$dir/plan.json"
}
# Keeps the data on the disk with serial number $1, with the recovery keys after it.
keep() {
  _serial=$1; shift
  plan "$_serial" ".data = {keep: {recoveryKeys: $(printf '%s\n' "$@" | jq -R 'select(. != "")' | jq -sc .)}}"
}
# A new one: 256 bits in the letters that systemd uses.
recovery_key() {
  od -An -v -tx1 -N32 /dev/urandom | tr -d ' \n' | tr 0123456789abcdef cbdefghijklnrtuv | sed 's/......../&-/g; s/-$//'
}
# Carries out plan.json, and keeps what the machine said.
carry_out() {
  "$client" install "$dir/keys" "$address" "$dir/plan.json" > "$dir/said" || { cat "$dir/said"; die "the installation failed"; }
  cat "$dir/said"
}
# identified "OPERATOR KEY": the machine has the name and the key that it showed
# during the installation, and knows this operator.
identified() {
  before=$(log_size "$node")
  run "! journalctl --no-pager | grep -q -F -f /var/lib/canaveral-os/machine-key" || die "the key of the machine is in its log"
  out=$(run "cd /var/lib/canaveral-os && cat machine-id machine-key operator-keys && stat -c '%a %u' machine-id machine-key operator-keys | sort -u")
  shown=$(printf '%s\n' "$out" | node -e '
    const crypto = require("node:crypto");
    const [id, seed, operator, ...modes] = require("node:fs").readFileSync(0, "utf8").trim().split("\n");
    const der = Buffer.from(`302e020100300506032b657004220420${seed}`, "hex");
    const key = crypto.createPublicKey(crypto.createPrivateKey({ key: der, format: "der", type: "pkcs8" }));
    console.log(id, key.export({ format: "der", type: "spki" }).subarray(12).toString("hex"), operator, modes.join());')
  expect "the machine has the key that it showed" "$shown" "^$(tail -n 1 "$dir/said" | jq -r '[.machineId, .machineKey] | join(" ")') $1 600 0\$"
  # This function just showed it on the console, but nothing did before.
  secret_key=$(printf '%s\n' "$out" | sed -n 2p)
  if { cat "$dir/said"; head -c "$before" "$dir/serial.log" | tail -c +"$((off + 1))"; } | grep -a -q -F -e "$secret_key"; then
    die "the installation shows the key of the machine"
  fi
}
refused() { # refused CODE "description"
  if "$client" install "$dir/keys" "$address" "$dir/plan.json" > "$dir/answer"; then die "$2 was accepted"; fi
  expect "$2 is refused" "$(cat "$dir/answer")" "\"code\":\"$1\""
}

# Starts what plan or keep prepared, and cuts the power $2 seconds after it reaches stage $1.
cut_at() {
  : > "$dir/progress"
  "$client" install "$dir/keys" "$address" "$dir/plan.json" > "$dir/progress" 2>&1 & asking=$!
  for _ in $(seq 1200); do
    grep -q "\"stage\":\"$1\"" "$dir/progress" && break
    kill -0 "$asking" 2>/dev/null || die "the installation ended before the power went: $(cat "$dir/progress")"
    sleep 0.05
  done
  grep -q "\"stage\":\"$1\"" "$dir/progress" || die "the installation never reached $1"
  sleep "$2"
  kill -9 "$(cat "$dir/qemu.pid")"
  rm -f "$dir/qemu.pid"
  kill "$asking" 2>/dev/null || true
  wait "$asking" 2>/dev/null || true
}

# Waits until the machine is off.
turn_off() {
  later "systemctl poweroff"
  for _ in $(seq 120); do [ -f "$dir/qemu.pid" ] || return 0; sleep 1; done
  die "the machine does not turn off"
}

# A medium with new keys, and two blank disks.
machine_new() {
  "$client" prepare "$dir/keys"
  cp --sparse=always "$releases/1/canaveral-install_1.raw" "$dir/stick.raw"
  start=$(sfdisk -J "$dir/stick.raw" | jq '.partitiontable.partitions[] | select(.name == "canaveral-medium") | .start')
  dd if="$dir/keys/medium.json" of="$dir/stick.raw" bs=512 seek="$start" conv=notrunc status=none
  machine_disks
}
machine_disks() {
  truncate -s "${target_size:-20G}" "$dir/target.raw"
  truncate -s 7G "$dir/other.raw"
}
