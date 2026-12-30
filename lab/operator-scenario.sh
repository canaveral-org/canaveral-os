#!/bin/sh
# Prototype acceptance of the whole way to a new node, run inside the lab VM
# after:
#   build.sh 1; medium.sh 1
# It needs canaverald in the image, and CANAVERAL_OS_DAEMON and CANAVERAL_OS_CLI.
# The operator uses nothing but `canaveral`: it makes the medium, finds the
# machine, installs it and lets it join a cluster. Then the installed machine
# writes a medium on a USB disk, and is installed again from that disk without
# losing its data. The machine has a security chip, so this needs swtpm too.
set -eu
. "$(dirname "$0")/lib.sh"
node=${1:-operator-1}
. "$(dirname "$0")/steps.sh"
# shellcheck disable=SC2034 # for machine.sh, which then stops the cluster too
joins=yes tpm=yes
. "$(dirname "$0")/cluster.sh"
dir=$(node_dir "$node")
. "$(dirname "$0")/machine.sh"
medium=$releases/1/canaveral-install_1.raw

os() { env -i "PATH=$PATH" "HOME=$dir/home" "$CANAVERAL_OS_CLI" --output json os "$@"; }
says_no() { # says_no "description" "reason" ARGUMENT...
  no=$1; why=$2; shift 2
  if os "$@" > "$dir/answer" 2>&1; then die "$no was accepted"; fi
  expect "$no is refused" "$(cat "$dir/answer")" "$why"
}
# Waits for a machine that started from a medium of this operator.
machines() {
  node_wait "$node" "canaveral-setup: waiting for the operator" "$1" "$boot_limit" || die "the medium did not start"
  for _ in $(seq 30); do
    os machines > "$dir/machines.json" && [ "$(jq '.items | length' "$dir/machines.json")" = 1 ] && return 0
    sleep 2
  done
  die "canaveral finds no machine: $(cat "$dir/machines.json")"
}
# The file for direct access that the last installation saved fits this machine.
reachable() {
  file=$(jq -r '.directAccessFile // empty' "$dir/installed.json")
  [ -n "$file" ] || die "the operator has no key for the machine"
  expect "only the operator can read it" "$(stat -c %a "$file") $(jq -r '[.version, .name] | join(" ")' "$file")" '^600 1 node-1$'
  jq -c '{machineId: .id, machineKey: .machine}' "$file" > "$dir/said"
  identified "$(jq -r .operator "$file" | node -e '
    const crypto = require("node:crypto");
    const der = Buffer.from("302e020100300506032b657004220420" + require("node:fs").readFileSync(0, "utf8").trim(), "hex");
    const key = crypto.createPublicKey(crypto.createPrivateKey({ key: der, format: "der", type: "pkcs8" }));
    console.log("ed25519", key.export({ format: "der", type: "spki" }).subarray(12).toString("base64"), "canaveral");')"
  if grep -q -F -e "$(jq -r .operator "$file")" "$dir/installed.json"; then die "the command shows the key of the operator"; fi
  [ -z "$(find "$dir/home" -name '*.started' -o -path '*/machines/*.new')" ] || die "an unfinished key is left"
}
approval() { jq -r --arg serial "$1" '.items[0].disks[] | select(.id | contains($serial)) | .approval // empty' "$dir/machines.json"; }

step "1. make a medium"
mkdir -p "$dir/home"
says_no "looking for machines without a medium" 'no install medium' machines
says_no "an image without room for the keys" 'not the image of an install medium' medium --image "$releases/1/canaveral_1.raw" --file "$dir/wrong.raw"
[ ! -e "$dir/wrong.raw" ] || die "it left a file behind"
os medium --image "$medium" --file "$dir/stick.raw" | tee "$dir/medium.json"
[ "$(stat -c %a "$dir/stick.raw") $(stat -c %a "$(jq -r .keyFile "$dir/medium.json")")" = '600 600' ] || die "others can read the keys"
says_no "a file that exists" 'cannot create' medium --image "$medium" --file "$dir/stick.raw"
machine_disks
printf 'somebody else' | dd of="$dir/other.raw" conv=notrunc status=none
target=$(digest "$dir/target.raw"); other=$(digest "$dir/other.raw")

step "2. find the machine"
machine_start
machines 0
jq -c '.items[] | del(.disks), .disks[]' "$dir/machines.json"
[ -z "$(approval STICK)" ] || die "the medium can be approved"
says_no "a disk with something on it" 'Add --erase' install "$(approval OTHER)" --name node-1
says_no "an unknown approval" 'no machine has a disk' install 0011223344556677 --name node-1
[ "$target" = "$(digest "$dir/target.raw")" ] && [ "$other" = "$(digest "$dir/other.raw")" ] || die "a refused order changed a disk"
echo "ok: both disks are unchanged"

step "3. install, and join a cluster"
cluster_start || die "the test cluster does not start"
cluster_cli join-token create --name node-1 > "$dir/code.json" || die "no join code"
(umask 077; jq -r .joinString "$dir/code.json" > "$dir/code")
[ -z "$(cluster_node node-1)" ] || die "the cluster knows the machine before it joined"
off=$(log_size "$node")
os install "$(approval TARGET)" --name node-1 --join-code-file "$dir/code" > "$dir/installed.json" || die "the installation failed"
cat "$dir/installed.json"
[ "$(jq -r .encrypted "$dir/installed.json") $(stat -c %a "$(jq -r .recoveryKeyFile "$dir/installed.json")")" = 'true 600' ] ||
  die "the operator has no recovery key"
booted 1 "$off"
for _ in $(seq 60); do [ "$(cluster_node node-1)" != active ] || break; sleep 1; done
out=$(run "for _ in \$(seq 60); do systemctl -q is-active canaveral-core.service && break; sleep 1; done; systemctl is-active canaveral-core.service; journalctl -b -o cat --no-pager -u canaveral-join.service -u canaveral-core.service | tail -n 40" 90) || true
printf '%s\n' "$out"
expect "the machine joined the cluster" "$(cluster_node node-1)" '^active$'
expect "its daemon runs" "$out" '^active$'
expect "it joined at once" "$(run "systemctl show -P NRestarts canaveral-join.service")" '^0$'
run "[ ! -e /var/lib/canaveral-os/join ]" || die "the join code is still on the machine"
# The console first: typing the second question puts the code there.
secret=$(cut -c 6-60 "$dir/code")
if grep -a -q -F -e "$secret" "$dir/serial.log" ||
  run "journalctl -b --no-pager | grep -q -F -e '$secret'"; then die "the join code is in a log"; fi
echo "ok: the join code is gone"
expect "its data is encrypted" "$(run "cat /run/canaveral-os/encrypted")" '^yes$'
reachable
before_key=$(jq -r .operator "$file")
run "echo 'only this node' > /var/lib/canaveral-marker && sync" || die "cannot write to the data"
who=$(run "cat /var/lib/canaveral-os/machine-id")
[ "$other" = "$(digest "$dir/other.raw")" ] || die "the installation changed the other disk"
turn_off

step "4. make a medium on a USB disk"
# The installed machine is the operator's computer now. It gets the command and
# the image on a disk, and four USB disks: a new one, one that is in use and two
# that look the same.
rm "$dir/stick.raw"
mkdir -p "$dir/tools/lib"
cp "$CANAVERAL_OS_CLI" "$dir/tools/canaveral"
for library in $(ldd "$CANAVERAL_OS_CLI" | sed -n 's/.* => \(\/[^ ]*libgcc[^ ]*\) .*/\1/p'); do cp -L "$library" "$dir/tools/lib/"; done
cp --sparse=always "$medium" "$dir/tools/medium.raw"
mkfs.ext4 -q -d "$dir/tools" "$dir/tools.raw" 3G
truncate -s 4G "$dir/new.raw" "$dir/twin-1.raw" "$dir/twin-2.raw"
truncate -s 1G "$dir/busy.raw"
mkfs.ext4 -q -L HOLIDAY "$dir/busy.raw"
usb() { echo "-drive if=none,id=$1,format=raw,file=$dir/$1.raw -device usb-storage,drive=$1,serial=$2"; }
off=$(log_size "$node")
# shellcheck disable=SC2046 # several arguments; the name of a node has no spaces
machine_start $(usb new NEW) $(usb busy BUSY) $(usb twin-1 TWIN) $(usb twin-2 TWIN) \
  -drive "if=none,id=tools,format=raw,file=$dir/tools.raw" -device virtio-blk-pci,drive=tools,serial=TOOLS
booted 1 "$off"
run "mkdir -p /run/tools /run/busy /run/home; for d in /sys/block/vd*; do [ \"\$(cat \$d/serial)\" != TOOLS ] || mount /dev/\${d##*/} /run/tools; done; mount -L HOLIDAY /run/busy; ls /run/tools" ||
  die "the machine cannot use its disks"
there() { run "HOME=/run/home LD_LIBRARY_PATH=/run/tools/lib /run/tools/canaveral --output json os $* 2>&1" 300; }
there disks > "$dir/disks.json" || die "it cannot list its disks: $(cat "$dir/disks.json")"
jq -c '.items[]' "$dir/disks.json"
disk() { jq -r --arg serial "$1" "[.items[] | select(.serial | contains(\$serial))][0] | $2" "$dir/disks.json"; }
expect "the system disk cannot be chosen" "$(disk TARGET .refused)" 'built into this computer'
expect "a disk in use cannot be chosen" "$(disk BUSY .refused)" 'in use (/run/busy)'
expect "nor can one of two that look the same" "$(disk TWIN .refused)" 'looks exactly like it'
expect "a new disk can" "$(disk NEW .refused)" '^null$'
write() { there "medium --image /run/tools/medium.raw --disk $1"; }
for id in "$(disk TARGET .id)" "$(disk BUSY .id)" "$(disk TWIN .id)"; do
  if out=$(write "$id --erase"); then die "it wrote on $id"; fi
  expect "$id is refused" "$out" 'cannot be used'
done
if out=$(write "$(disk NEW .id)"); then die "it wrote without --erase"; fi
expect "it asks before it erases" "$out" 'Add --erase'
write "$(disk NEW .id) --erase" > "$dir/medium.txt" || die "no medium: $(cat "$dir/medium.txt")"
cat "$dir/medium.txt"
# The command also says what it is doing.
grep '^{' "$dir/medium.txt" > "$dir/medium.json" || die "the command did not say what it made"
key=$(jq -r .keyFile "$dir/medium.json")
# The mark for the end of an answer has to start a line.
run "cat $key; echo" > "$dir/home/new.json"
if out=$(write "$(disk NEW .id) --erase"); then die "an old id still works"; fi
expect "the id was good for one time" "$out" 'no disk has the id'
run "umount /run/busy /run/tools" || die "a disk stays in use"
turn_off
for blank in twin-1 twin-2; do
  cmp -n 4294967296 "$dir/$blank.raw" /dev/zero || die "it wrote on $blank"
done
e2fsck -fn "$dir/busy.raw" >/dev/null || die "the disk in use is damaged"
[ "$other" = "$(digest "$dir/other.raw")" ] || die "the other disk changed"
echo "ok: only the chosen disk changed"

step "5. install it again from that disk, and keep its data"
mv "$dir/new.raw" "$dir/stick.raw"
rm -f "$dir/tools.raw"
keys=$(dirname "$(find "$dir/home" -path '*/install-media/*.json' | head -n 1)")
rm "$keys"/*.json
mv "$dir/home/new.json" "$keys/$(jq -r .medium "$dir/medium.json").json"
off=$(log_size "$node")
machine_start
machines "$off"
expect "the operator finds it" "$(jq -r '.items[0].medium' "$dir/machines.json")" "^$(jq -r .medium "$dir/medium.json")\$"
jq -c '.items[0].disks[]' "$dir/machines.json"
says_no "a new installation without --erase" 'Add --erase' install "$(approval TARGET)" --name node-2
says_no "keeping the data of another disk" 'nothing to keep' install "$(approval OTHER)" --keep-data
saved=$(jq -r .recoveryKeyFile "$dir/installed.json")
mv "$saved" "$dir/recovery-key.json"
says_no "keeping encrypted data without its key" 'no recovery key' install "$(approval TARGET)" --keep-data
off=$(log_size "$node")
os install "$(approval TARGET)" --keep-data --recovery-key-file "$dir/recovery-key.json" > "$dir/installed.json" || die "the installation failed"
cat "$dir/installed.json"
booted 1 "$off"
reachable
[ "$(jq -r .operator "$file")" != "$before_key" ] || die "the operator got no new key"
expect "the data is still there" "$(run "cat /var/lib/canaveral-marker")" '^only this node$'
[ "$(run "cat /var/lib/canaveral-os/machine-id")" = "$who" ] || die "it became another machine"
out=$(run "for _ in \$(seq 60); do journalctl -b -o cat --no-pager -u canaveral-core.service | grep -q 'contact established' && break; sleep 1; done; journalctl -b -o cat --no-pager -u canaveral-core.service | tail -n 20" 90) || true
printf '%s\n' "$out"
expect "the cluster hears from the same node" "$out" 'contact established'
[ "$(cluster_cli node list | jq '[.items[] | select(.name == "node-1")] | length')" = 1 ] || die "the cluster has another node"
[ "$other" = "$(digest "$dir/other.raw")" ] || die "the installation changed the other disk"

step "6. reach the machine without its cluster"
cluster_stop
sleep 5
address=$(run "cat /run/systemd/netif/leases/*" | sed -n "s/^ADDRESS=\\(192\\.0\\.2\\.[0-9]*\\).*/\\1/p" | head -n 1)
[ -n "$address" ] || die "the machine has no address"
direct() { env -i "PATH=$PATH" "HOME=$dir/home" "$CANAVERAL_OS_CLI" --output json node --direct "$address" "$@" 2>&1; }
id=$(jq -r .id "$file")
out=$(direct system "$id") || die "the machine does not answer: $out"
expect "the machine answers its operator" "$out" "\"health\":{[^}]*\"state\":\"healthy\""
# The key of before the second installation opens nothing any more. The answer
# is the same as when the machine is off, so ask with the right key in between.
# Nothing else may differ between the two files, such as the key of the machine.
previous=$(dirname "$file")/$id.previous
[ "$(jq -cS 'del(.operator)' "$previous")" = "$(jq -cS 'del(.operator)' "$file")" ] || die "more than the key of the operator changed"
[ "$(jq -r .operator "$previous")" = "$before_key" ] || die "the key of before is gone"
cp -p "$file" "$dir/good.json"
for _ in 1 2 3; do
  cp -p "$previous" "$file"
  if out=$(direct system "$id"); then die "the key of before still works: $out"; fi
  expect "the key of before the second installation is refused" "$out" 'no longer knows the key'
  cp -p "$dir/good.json" "$file"
  out=$(direct system "$id") || die "the right key does not work any more: $out"
done
echo "ok: the right key works each time in between"

step "PASS"
