# shellcheck shell=sh
# Steps shared by the lab scenarios. Source after lib.sh, with $node set.
# shellcheck disable=SC2154,SC2034 # node comes from the scenario, reboot_off goes to it

step() { printf '\n== %s\n' "$*"; }
die() { echo "FAIL: $*" >&2; exit 1; }

# Run a shell line on the node, print its output, and fail unless both the
# serial round trip and the command succeed. The output starts at a marker
# on its own line; booted() turns the console's echo off. The console sometimes
# loses a line, so one that does not start is sent again, after Ctrl-U clears
# what did arrive. The shell remembers the tag and never runs a line twice.
run() {
  run_off=$(log_size "$node"); run_tag="__done_$(date +%s%N)"
  run_line="[ \"\$lab\" = $run_tag ] || { lab=$run_tag; echo; echo begin$run_tag; $1; echo $run_tag rc=\$?; }"
  node_send "$node" "$run_line" || return 1
  if ! node_wait "$node" "^begin$run_tag\$" "$run_off" 20 2>/dev/null; then
    echo "note: the console lost a line, sending it again" >&2
    node_send "$node" "$(printf '\025')$run_line" || return 1
  fi
  node_wait "$node" "^$run_tag rc=[0-9]" "$run_off" "${2:-120}" || return 1
  run_out=$(node_log "$node" "$run_off" | sed -n "/^begin$run_tag\$/,/^$run_tag rc=/p")
  printf '%s\n' "$run_out" | sed '1d;$d'
  # A kernel message can follow the result on the same line.
  printf '%s\n' "$run_out" | tail -n 1 | grep -a -q "^$run_tag rc=0\([^0-9]\|\$\)"
}
expect() { # expect "description" "output" "pattern"
  printf '%s\n' "$2" | grep -a -q -- "$3" || die "$1: expected '$3' in:
$2"
  echo "ok: $1"
}
# Wait for release VERSION to pass its probe after byte OFFSET, then for the shell.
# It turns the echo off: a busy console prints it late, in the middle of output.
# Kernel messages below an error stay in the journal from then on, because one
# can land in the middle of the marker that run() waits for.
booted() {
  boot_probe "$1" "$2"
  boot_console "$1"
}
boot_probe() {
  # A plain OS success must not pass a trial that requested a running core.
  probe="canaveral-health: OK release $1"
  if [ -n "${CANAVERAL_OS_DAEMON:-}" ]; then probe="$probe with canaverald"; fi
  node_wait "$node" "$probe" "$2" "${boot_limit:-900}" || { machine_state; die "release $1 did not pass its probe"; }
}
# Whether a machine that has just started is stuck in its firmware, which
# sometimes happens on a busy host. It is when there is no kernel after three
# minutes, and then for ten seconds the processor stays in one page of memory
# and nothing is printed. A machine that is only slow does move on.
firmware_stuck() {
  node_wait "$node" "Linux version" 0 "${boot_limit:-180}" && return 1
  stuck_size=$(log_size "$node"); stuck_page=
  for _ in 1 2 3 4 5; do
    page=$(machine_state | sed -n 's/.*RIP=\([0-9a-f]\{13\}\)[0-9a-f]\{3\} .*/\1/p' | head -n 1)
    # The kernel runs at the end of the address space.
    case $page in ''|ffff*) return 1 ;; esac
    [ "${stuck_page:-$page}" = "$page" ] || return 1
    stuck_page=$page
    sleep 2
  done
  [ "$(log_size "$node")" = "$stuck_size" ] || return 1
  machine_state
  echo "the machine said before it stopped:"; node_log "$node" 0 | tail -n 20
}
# Whether QEMU still runs, and where its processors are, for a machine that says nothing.
machine_state() {
  _d=$(node_dir "$node")
  grep -e MemTotal -e MemAvailable /proc/meminfo
  kill -0 "$(cat "$_d/qemu.pid")" || return 0
  [ ! -S "$_d/monitor/sock" ] ||
    printf 'info status\ninfo cpus\ninfo registers\n' | socat -t 2 - "UNIX-CONNECT:$_d/monitor/sock" | grep -a 'status\|CPU\|IP='
}
boot_console() {
  booted_end=$(( $(date +%s) + ${boot_limit:-120} ))
  until run "stty -echo && echo 4 > /proc/sys/kernel/printk" 10 >/dev/null 2>&1; do
    [ "$(date +%s)" -lt "$booted_end" ] || die "no shell on release $1"
    # A line that arrived in part can leave the shell waiting for a closing
    # quote. Ctrl-C ends that, and there is nothing else to interrupt yet.
    node_send "$node" "$(printf '\003')"
    sleep 3
  done
  # The lab has no time server, so an update would wait two minutes after each
  # start. The trial of the clock does wait.
  [ "${waits_for_time:-no}" = yes ] || run "systemctl stop --no-block systemd-time-wait-sync.service" >/dev/null ||
    die "cannot end the wait for the right time"
}
# Check what the installed daemon can read without contacting a registry.
# User networking supplies QEMU's DNS proxy. The pair has no DNS server.
check_registry_inputs() {
  [ -n "${CANAVERAL_OS_DAEMON:-}" ] || return 0
  case $1 in
    user) dns='grep -Fxq "nameserver 10.0.2.3" /etc/resolv.conf' ;;
    private) dns='[ "$(grep -c "^[[:space:]]*nameserver[[:space:]]" /etc/resolv.conf)" = 0 ]' ;;
    *) die "unknown registry network: $1" ;;
  esac
  ca='grep -Fxq -e "-----BEGIN CERTIFICATE-----" /etc/ssl/certs/ca-certificates.crt'
  runner='systemd-run --quiet --wait --pipe --collect --uid=canaveral-core'
  run "systemctl is-active --quiet systemd-resolved.service && $runner sh -ec '$ca && $dns'" ||
    die "the installed daemon lacks the expected registry roots or DNS configuration on $1 networking"
}
# Wait until systemd-boot's entry for release VERSION is marked good. A busy
# console can lose the message about it, so ask systemd.
blessed() {
  run "for _ in \$(seq 60); do systemctl -q is-active systemd-bless-boot.service && break; sleep 1; done; systemctl is-active systemd-bless-boot.service" 90 ||
    die "release $1 was not blessed"
}
# Let the node follow TRACK on the server of the lab, with other SETTINGs.
follow() { # TRACK [SETTING...]
  run "mkdir -p /var/lib/canaveral-os && printf '%s\n' source=http://10.0.2.2:$mirror_port $(printf 'track=%s ' "$@" | sed 's/ track=/ /g') > /var/lib/canaveral-os/update.conf" >/dev/null ||
    die "cannot choose the $1 track"
}
# Let the node look for an update and install it, whatever its settings say. What
# it says goes to update_out.
try_update() {
  update_out=$(run "systemctl start canaveral-os-update-now.service; r=\$?; journalctl --sync; journalctl -q -o cat -I -u canaveral-os-update-now.service; (exit \$r)" 900)
}
update() {
  try_update || die "the update failed:
$update_out"
  expect "the update is installed" "$update_out" "is installed and starts at the next restart"
}
# Follow TRACK, but only do what the trial tells the node to do.
follow_by_hand() { follow "$1" install=approval restart=no; }
# The partitions under /, /var and /efi, as paths that show their disk.
partitions() {
  run "for m in / /var /efi; do ls \$m >/dev/null; b=/sys/dev/block/\$(findmnt -rn -o MAJ:MIN -t erofs,ext4,vfat \$m); for d in \$b \$b/slaves/*; do [ ! -e \$d/partition ] || (cd \$d && pwd -P); done; done"
}
# The two partitions of the system slot in use, by name.
slot() { run "grep -h ^PARTNAME= /sys/dev/block/\$(findmnt -rn -o MAJ:MIN /)/slaves/*/uevent"; }
# How often release VERSION started its kernel after byte OFFSET.
starts() { node_log "$node" "$2" | grep -a -c "Kernel command line: .*/canaveral_$1 " || true; }
# Type a command on QEMU's own console. The scenario gives it a socket.
monitor() { echo "$1" | socat -t 2 - "UNIX-CONNECT:$(node_dir "$node")/monitor/sock" >/dev/null; }
# Run a shell line that ends the shell it is typed in, once that has answered.
later() { run "(sleep 3; $1) & true" >/dev/null || die "the node did not take: $1"; }
reboot_node() { reboot_off=$(log_size "$node"); later "systemctl reboot"; }
