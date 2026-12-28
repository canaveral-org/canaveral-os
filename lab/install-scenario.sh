#!/bin/sh
# Prototype acceptance of a first start, run inside the lab VM after:
#   build.sh 1
# Writes release 1 to a disk that is larger than the image, in a machine whose
# clock is wrong. Needs root, for the port of the time server.
set -eu
. "$(dirname "$0")/lib.sh"
node=${1:-install-1}
. "$(dirname "$0")/steps.sh"
# shellcheck disable=SC2034 # for steps.sh
waits_for_time=yes
dir=$(node_dir "$node")

cleanup() {
  node_stop "$node"
  if [ -f "$dir/time.pid" ]; then kill "$(cat "$dir/time.pid")" 2>/dev/null || true; rm -f "$dir/time.pid"; fi
}
trap cleanup EXIT
trap 'exit 130' INT TERM

node_stop "$node"
rm -rf "$dir"; mkdir -p "$dir"
node_install "$node"
node "$(dirname "$0")/time-server.mjs" &
echo $! > "$dir/time.pid"

# Start and size of each partition, in sectors.
partitions() { sfdisk -d "$dir/disk.raw" | sed -n 's/.*start= *\([0-9]*\), size= *\([0-9]*\),.*name="\([^"]*\)".*/\3 \1 \2/p'; }
var_megabytes() { run "df -B1M --output=size /var | tail -n 1 | tr -d ' '"; }
# A command takes some seconds to go over the console, so the node's clock has
# to lie between the times before and after it.
right_clock() {
  before=$(date +%s)
  there=$(run "date +%s") || return 1
  after=$(date +%s)
  echo "the node says $there, between $before and $after here"
  [ "$there" -ge $((before - 2)) ] && [ "$there" -le $((after + 2)) ]
}

step "1. start on a disk of 20 GB, with a clock that is years off"
partitions > "$dir/before"
truncate -s 20G "$dir/disk.raw"
node_start "$node" -rtc base=2031-05-01T00:00:00
booted 1 0
size=$(var_megabytes) || die "cannot read the size of /var"
[ "$size" -gt 14000 ] || die "/var has only $size MB of a disk of 20 GB"
echo "ok: /var has $size MB"
run "echo node-state-survives > /var/lib/canaveral-marker" >/dev/null || die "cannot write /var"

step "2. go on without a time server"
# Nobody told this machine about one, and many networks block the usual ones.
run "for _ in \$(seq 170); do systemctl -q is-active time-sync.target && break; sleep 1; done; systemctl is-active time-sync.target" 200 >/dev/null ||
  die "services that wait for the right time wait forever"
echo "ok: services that wait for the right time start anyway"
# 124 when the limit ended the wait, and 0 when a public server did answer.
out=$(run "u=systemd-time-wait-sync.service; echo \$(systemctl is-active \$u) \$(systemctl show -P ExecMainStatus \$u)")
expect "the wait did not fail, but ended with $out" "$out" '^active \(124\|0\)$'

step "3. set the clock from the network"
# QEMU's network does not name a time server, as many routers do.
run "mkdir -p /run/systemd/timesyncd.conf.d && printf '[Time]\nNTP=10.0.2.2\n' > /run/systemd/timesyncd.conf.d/lab.conf && systemctl restart systemd-timesyncd.service" >/dev/null ||
  die "the machine has no time service"
run "for _ in \$(seq 60); do [ -e /run/systemd/timesync/synchronized ] && break; sleep 1; done; [ -e /run/systemd/timesync/synchronized ]" 90 >/dev/null ||
  die "the clock was not set"
right_clock || die "the clock is wrong"
echo "ok: the clock is right"

step "4. restart"
reboot_node; off=$reboot_off
booted 1 "$off"
[ "$(var_megabytes)" = "$size" ] || die "/var changed its size again"
expect "/var kept what was on it" "$(run "cat /var/lib/canaveral-marker")" '^node-state-survives$'
run "! systemctl --failed --no-legend --plain | grep ." ||
  die "a service failed: $(run "journalctl -b -o cat --no-pager -p warning | tail -n 30")"
later "systemctl poweroff"
for _ in $(seq 120); do [ -f "$dir/qemu.pid" ] || break; sleep 1; done
[ ! -f "$dir/qemu.pid" ] || die "the machine does not turn off"

step "5. compare the partitions"
partitions > "$dir/after"
[ "$(grep -v '^canaveral-var ' "$dir/before")" = "$(grep -v '^canaveral-var ' "$dir/after")" ] ||
  die "more than the state partition changed:
$(cat "$dir/before" "$dir/after")"
[ "$(sed -n 's/^\(canaveral-var [0-9]*\) .*/\1/p' "$dir/before")" = "$(sed -n 's/^\(canaveral-var [0-9]*\) .*/\1/p' "$dir/after")" ] ||
  die "the state partition moved"
sfdisk --verify "$dir/disk.raw" || die "the partition table is damaged"
echo "ok: only the state partition grew"

step "PASS"
