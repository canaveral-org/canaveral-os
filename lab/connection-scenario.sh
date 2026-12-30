#!/bin/sh
# Prototype acceptance of the connection screen, run inside the lab VM after:
#   build.sh 1; medium.sh 1
# With canaverald in the image, and CANAVERAL_OS_DAEMON and CANAVERAL_OS_CLI, the
# machine also joins a cluster.
# Usage: connection-scenario.sh cable | wifi
#   cable   the network gives no address, so somebody types one
#   wifi    there is only a Wi-Fi network, with a password
# Only the keyboard of the machine changes something on it, on the medium as
# well as after the installation. The serial console reads the screen, and is
# the air between two simulated Wi-Fi adapters.
set -eu
. "$(dirname "$0")/lib.sh"
kind=${1:-cable}
case $kind in cable|wifi) ;; *) echo "usage: connection-scenario.sh cable | wifi" >&2; exit 2 ;; esac
node=connection-1
. "$(dirname "$0")/steps.sh"
# shellcheck disable=SC2034 # for machine.sh and cluster.sh
joins=${CANAVERAL_OS_CLI:+yes} lan_dhcp=no internet=no cluster_address=192.0.2.1
. "$(dirname "$0")/cluster.sh"
dir=$(node_dir "$node")
. "$(dirname "$0")/machine.sh"
keyboard=$(dirname "$0")/keyboard.mjs
# The settings of the Wi-Fi network. Both are a trial for the quoting.
network='Lab "5 GHz"'; password='it'"'"'s "quoted" #1'

os() { env -i "PATH=$PATH" "HOME=$dir/home" "$CANAVERAL_OS_CLI" --output json os "$@"; }
type_keys() { node "$keyboard" "$dir/qmp.sock" "$@" || die "the keyboard does not work"; }
# What is on the first screen, as lines.
read_screen() {
  run "stty size < /dev/tty1; tr '\\0' ' ' < /dev/vcs1; echo" 20 > "$dir/vcs" || return 1
  tail -n +2 "$dir/vcs" | fold -w "$(head -n 1 "$dir/vcs" | cut -d ' ' -f 2)" | sed 's/ *$//' > "$dir/screen.txt"
}
shows() { # shows "description" "text" [TRIES]
  for _ in $(seq "${3:-12}"); do
    if read_screen && grep -q -F -- "$2" "$dir/screen.txt"; then
      echo "ok: $1"
      return 0
    fi
    sleep 1
  done
  type_keys "--picture=$dir/failed.png"
  die "$1: the screen does not say '$2' but:
$(cat "$dir/screen.txt")"
}
picture() { type_keys "--picture=$dir/$1.png"; }

if [ "$kind" = wifi ]; then
  # Everything that plays the access point, on a disk of its own.
  tools=$dir/tools
  mkdir -p "$tools/bin" "$tools/lib" "$tools/kernel"
  kernel=$(jq -r .release "$releases/1/split.json")
  package=$(find "$work/cache" -name "linux-image-${kernel}_*.deb" | head -n 1)
  [ -n "$package" ] || die "no package of the kernel $kernel"
  dpkg-deb -x "$package" "$tools/kernel"
  find "$tools/kernel" -name 'mac80211_hwsim.ko*' -exec cp {} "$tools/" \;
  rm -r "$tools/kernel"
  [ ! -e "$tools/mac80211_hwsim.ko.xz" ] || xz -d "$tools/mac80211_hwsim.ko.xz"
  for program in ip iw hostapd busybox; do
    path=$(PATH=$PATH:/usr/sbin:/sbin command -v "$program") || die "no $program"
    cp -L "$path" "$tools/bin/"
    for library in $(ldd "$path" 2>/dev/null | sed -n 's/.* => \(\/[^ ]*\) .*/\1/p'); do
      case ${library##*/} in libc.so.*) ;; *) cp -L "$library" "$tools/lib/" ;; esac
    done
  done
  cat > "$tools/hostapd.conf" <<CONF
interface=wlan1
bridge=br0
driver=nl80211
ssid=$network
hw_mode=g
channel=1
wpa=2
wpa_key_mgmt=WPA-PSK SAE
rsn_pairwise=CCMP
ieee80211w=1
wpa_passphrase=$password
CONF
  cat > "$tools/dhcp.conf" <<CONF
interface br0
start 192.0.2.30
end 192.0.2.40
option subnet 255.255.255.0
option router 192.0.2.1
lease_file /run/air.leases
pidfile /run/air.pid
CONF
  # The wired port goes to the access point. The machine keeps one Wi-Fi adapter.
  cat > "$tools/air.sh" <<'AIR'
set -eu
cd /run/tools
export LD_LIBRARY_PATH=$PWD/lib PATH=$PWD/bin:$PATH
for port in /sys/class/net/*/device; do port=${port%/device}; port=${port##*/}; done
modprobe mac80211
# kmod only knows this command by the name of the program.
ln -s "$(command -v kmod)" /run/insmod
/run/insmod mac80211_hwsim.ko radios=2
udevadm settle
[ -e /sys/class/net/wlan1 ]
ip netns add air
iw phy "$(cat /sys/class/net/wlan1/phy80211/name)" set netns name air
ip link set "$port" netns air
ip -n air link add br0 type bridge
ip -n air link set "$port" master br0
ip -n air link set "$port" up
ip -n air link set br0 up
ip -n air address add 192.0.2.2/24 dev br0
ip netns exec air hostapd -B hostapd.conf >/run/air.log
: > /run/air.leases
ip netns exec air busybox udhcpd dhcp.conf
AIR
  mkfs.ext4 -q -d "$tools" "$dir/tools.raw" 64M
fi
start() {
  if [ "$kind" = wifi ]; then
    machine_start -drive "if=none,id=tools,format=raw,file=$dir/tools.raw" -device virtio-blk-pci,drive=tools,serial=TOOLS
  else
    machine_start
  fi
}
make_air() {
  [ "$kind" = wifi ] || return 0
  run "mkdir -p /run/tools; for d in /sys/block/vd*; do [ \"\$(cat \$d/serial)\" != TOOLS ] || mount -o ro /dev/\${d##*/} /run/tools; done; sh /run/tools/air.sh 2>&1" 60 ||
    die "the simulated Wi-Fi does not work"
}

step "1. a machine without a usable network"
if [ -n "$joins" ]; then
  mkdir -p "$dir/home"
  os medium --image "$releases/1/canaveral-install_1.raw" --file "$dir/stick.raw" >/dev/null
  machine_disks
else
  machine_new
fi
start
node_wait "$node" "canaveral-setup: waiting for the operator" 0 "$boot_limit" || die "the medium did not start"
boot_console 1
make_air
if [ "$kind" = wifi ]; then shows "the screen says what is wrong" "This machine is not connected to Wi-Fi."
else shows "the screen says what is wrong" "The cable is connected, but the network gives this machine no address." 40; fi
if [ -n "$joins" ]; then found=$(os machines | jq '.items | length'); else found=$("$client" find "$dir/keys" 192.0.2.255 | wc -l); fi
[ "$found" = 0 ] || die "the machine has a network already"
picture 1-home

step "2. the screen does nothing else"
screen_pid() { run "systemctl show -P MainPID canaveral-screen.service"; }
pid=$(screen_pid)
type_keys '<Ctrl-c>' '<Ctrl-z>' '<Ctrl-\>' '<Ctrl-d>' '<Escape>' '<Shift-ScrollLock>' '<Ctrl-ScrollLock>' '<Alt-SysRq-t>' '<Alt-SysRq-u>' '<Alt-SysRq-k>' '<F1>' '<Ctrl-Alt-F3>'
# More than seven of them in two seconds would restart it at once.
restart='<Ctrl-Alt-Delete>'
type_keys "$restart" "$restart" "$restart" "$restart" "$restart" "$restart" "$restart" "$restart" "$restart"
sleep 1
active=$(run "cat /sys/class/tty/tty0/active; { tr -d '\\0 ' < /dev/vcs3 || true; } | wc -c")
echo "the other screen: $active"
[ "$(printf '%s\n' "$active" | tail -n 1)" = 0 ] || die "there is something on another screen"
type_keys '<Alt-F1>' '<ScrollLock>' sh '<Backspace>'
[ "$(screen_pid)" = "$pid" ] || die "a key stopped the screen"
shows "it still shows the connection" "This screen only changes the connection."
out=$(run "cat /proc/sys/kernel/sysrq; findmnt -rn -o OPTIONS /var")
printf '%s\n' "$out"
expect "no key reaches the kernel" "$out" '^0$'
expect "the data can still change" "$out" '^rw,'
out=$(run "grep -E '^(Uid|CapEff|CapBnd|NoNewPrivs|Seccomp):' /proc/$pid/status; ls /proc/$pid/root/var | wc -l; nsenter -t $pid -m /usr/bin/sh -c 'echo it runs' 2>&1; true")
printf '%s\n' "$out"
expect "it has no rights" "$out" '^CapEff:.0000000000000000$'
expect "and can get none" "$out" '^CapBnd:.0000000000000000$'
expect "it is not root" "$out" '^Uid:.[1-9]'
expect "it sees nothing that is stored" "$out" '^0$'
expect "it can start no program" "$out" 'Permission denied'

step "3. connect it with the keyboard"
if [ "$kind" = wifi ]; then
  type_keys '<Enter>'
  shows "it lists the network" "$network" 20
  picture 2-networks
  type_keys '<Enter>' 'wrong password' '<Enter>' '<Enter>' '<Enter>' '<Enter>'
  shows "a wrong password does not connect" "Change the settings" 40
  expect "the screen says why" "$(cat "$dir/screen.txt")" 'password .*wrong'
  picture 3-refused
  type_keys '<Enter>' '<Up>' '<Up>' '<Up>'
  for _ in $(seq 14); do type_keys '<Backspace>'; done
  type_keys "$password" '<Enter>'
  picture 4-form
  type_keys '<Enter>' '<Enter>' '<Enter>'
else
  # Nobody has 192.0.2.9.
  type_keys '<Enter>' '192.0.2.50/24' '<Enter>' '192.0.2.9' '<Enter>' '<Enter>'
  shows "a router that does not answer is reported" "The router 192.0.2.9 does not answer." 30
  picture 3-refused
  run "[ ! -e /run/systemd/network/50-canaveral-connection.network ]" || die "settings that do not work stay"
  type_keys '<Enter>' '<Up>' '<Backspace>' 1
  shows "the DNS server follows the router" "DNS servers   192.0.2.1"
  picture 4-form
  type_keys '<Enter>' '<Enter>'
fi
shows "the connection works" "It works" 40
type_keys '<Enter>'
shows "and the screen says what to do next" "now finds this machine" 10
[ "$kind" = cable ] || shows "and the name of the network" "$network  "
picture 5-connected
run "[ ! -e /var/lib/canaveral-os/connection.json ]" || die "the medium keeps the settings"
run "systemd-run --quiet --wait --property=PrivateDevices=yes --property=BindReadOnlyPaths=-/dev/canaveral sh -c 'test -L /dev/canaveral/canaveral-medium'" ||
  die "the connection program would not know a medium whose installer is damaged"

step "4. install it over that connection${joins:+, and let it join}"
if [ -n "$joins" ]; then
  for _ in $(seq 20); do
    os machines > "$dir/machines.json" && [ "$(jq '.items | length' "$dir/machines.json")" = 1 ] && break
    sleep 1
  done
  [ "$(jq '.items | length' "$dir/machines.json")" = 1 ] || die "the operator does not find the machine"
  jq -c '.items[] | {address, networks: .machine.networks, driverPacks: .machine.driverPacks}' "$dir/machines.json"
  approval=$(jq -r '.items[0].disks[] | select(.id | contains("TARGET")) | .approval' "$dir/machines.json")
  cluster_start || die "the test cluster does not start"
  cluster_cli join-token create --name node-1 > "$dir/code.json" || die "no join code"
  off=$(log_size "$node")
  jq -r .joinString "$dir/code.json" | os install "$approval" --name node-1 --join-code-file - || die "the installation failed"
else
  rm -f "$dir/seen.json"
  for _ in $(seq 20); do look && break; sleep 1; done
  [ -s "$dir/seen.json" ] || die "the operator does not find the machine"
  plan TARGET
  off=$(log_size "$node")
  "$client" install "$dir/keys" "$address" "$dir/plan.json" || die "the installation failed"
fi
node_wait "$node" "Kernel command line: " "$off" "$boot_limit" || die "the machine does not start again"
# A line that waits when the kernel opens the serial port of arm64 blocks it for good.
again=$(log_size "$node")
node_wait "$node" "bash-[0-9.]*# " "$again" "$boot_limit" || die "the machine has no console"
boot_console 1
make_air
if [ -n "$joins" ]; then
  for _ in $(seq 120); do [ "$(cluster_node node-1)" != active ] || break; sleep 1; done
  run "networkctl --no-pager; journalctl -b -o cat --no-pager -u canaveral-join.service -u 'canaveral-wifi@*' -u canaveral-connection-restore.service | tail -n 40" || true
  expect "the machine joined the cluster" "$(cluster_node node-1)" '^active$'
else
  boot_probe 1 "$off"
fi
shows "its screen shows its name" "node-1"
[ "$kind" = wifi ] || shows "and its address" "192.0.2.50"
picture 6-installed
out=$(run "stat -c '%a %u' /var/lib/canaveral-os/connection.json; ls -1 /var/lib/canaveral-os/driver-packs")
printf '%s\n' "$out"
expect "only root can read the settings" "$out" '^600 0$'
if [ "$kind" = wifi ]; then
  expect "it has the pack for Wi-Fi" "$out" '^canaveral-wifi_1.raw$'
  if grep -a -q -F -e "$password" "$dir/serial.log" || run "journalctl -b --no-pager | grep -q -F 'quoted'"; then die "the password is in a log"; fi
  echo "ok: the password is in no log"
fi

step "5. go back to the automatic settings"
type_keys '<Down>' '<Down>' '<Enter>'
shows "it goes back" "automatic settings again" 20
run "[ ! -e /var/lib/canaveral-os/connection.json ] && [ ! -e /run/systemd/network/50-canaveral-connection.network ]" || die "it keeps the settings"
if [ "$kind" = wifi ]; then run "! grep -q ssid /run/canaveral-os/wifi/*.conf" || die "it keeps the Wi-Fi network"; fi
echo "ok: the settings are gone"
run "! systemctl --failed --no-legend --plain | grep ." ||
  die "a service failed: $(run "journalctl -b -o cat --no-pager -p warning | tail -n 30; journalctl -b -o cat --no-pager -u 'canaveral-wifi@*' | tail -n 30")"

step "PASS"
