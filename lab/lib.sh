# shellcheck shell=sh
# Shared helpers for the Canaveral OS lab. Source from the other lab scripts.
# Helpers take the node name as their first argument and keep their own
# variables prefixed so they never overwrite the caller's.
work=${CANAVERAL_OS_WORK:-$HOME/canaveral-os}
mirror=$work/mirror
mirror_port=${CANAVERAL_OS_MIRROR_PORT:-8080}
releases=${CANAVERAL_OS_RELEASES:-$work/releases}
# Made for this lab by tools/signing/make-keys.sh. Real keys never come here.
keys=${CANAVERAL_OS_KEYS:-$work/keys}
lab_source=${CANAVERAL_OS_SRC:-$(dirname "$0")/..}

# KVM runs a native guest. mkosi and repart use the systemd architecture
# names, also expanded by sysupdate's %a on the installed guest.
#
# The firmware starts without keys. The boot loader gives it those from the
# image and restarts, and from then on Secure Boot is on.
lab_accel=kvm
lab_cpu=host
x86_guest() {
  lab_arch=x86-64
  lab_qemu=qemu-system-x86_64
  # Only the firmware itself may change the settings that it stores.
  lab_machine=q35,smm=on
  lab_secure='-global driver=cfi.pflash01,property=secure,value=on -global ICH9-LPC.disable_s3=1'
  lab_code=/usr/share/OVMF/OVMF_CODE_4M.secboot.fd
  lab_vars=/usr/share/OVMF/OVMF_VARS_4M.fd
}
# Firmware without Secure Boot, for node NAME that is off.
plain_firmware() {
  case $lab_arch in
    arm64) lab_code=/usr/share/AAVMF/AAVMF_CODE.no-secboot.fd ;;
    *) lab_code=/usr/share/OVMF/OVMF_CODE_4M.fd; lab_machine=q35 ;;
  esac
  lab_secure=
  _d=$(node_dir "$1") && cp "$lab_vars" "$_d/vars.fd"
}
case $(uname -m) in
  aarch64|arm64)
    lab_arch=arm64
    lab_qemu=qemu-system-aarch64
    lab_machine=virt
    lab_secure=
    lab_code=/usr/share/AAVMF/AAVMF_CODE.secboot.fd
    lab_vars=/usr/share/AAVMF/AAVMF_VARS.fd
    ;;
  x86_64) x86_guest ;;
  *) echo "The OS lab needs an arm64 or x86-64 host" >&2; exit 2 ;;
esac

# CANAVERAL_OS_EMULATE=1 boots without KVM, for one on a hosted arm64 runner.
# The architected pointer authentication would take most of that time.
if [ "${CANAVERAL_OS_EMULATE:-0}" = 1 ]; then
  lab_accel=tcg,thread=multi
  lab_cpu=max
  if [ "$lab_arch" = arm64 ]; then lab_cpu=max,pauth-impdef=on; fi
fi

# Keep the targeted build, caches and trial disks separate from the
# native A/B scenario, even when both trials run on an x86-64 builder.
x86_pair() {
  case $work in /?*) ;; *) echo "CANAVERAL_OS_WORK must be an absolute path" >&2; exit 2 ;; esac
  work=$work/pair-x86-64
  if [ -n "${CANAVERAL_OS_RELEASES:-}" ] || [ -L "$work" ] || [ -L "$work/releases" ] ||
      [ -L "$work/tree" ] || [ -L "$work/cache" ] || [ -L "$work/broken" ]; then
    echo "The x86-64 pair requires its own release directory under CANAVERAL_OS_WORK" >&2
    exit 2
  fi
  releases=$work/releases
  keys=${CANAVERAL_OS_KEYS:-$work/keys}
  if [ "$lab_arch" = arm64 ]; then
    x86_guest
    lab_accel=tcg,thread=multi
    lab_cpu=max
  fi
}

valid_name() { case $1 in ''|*[!A-Za-z0-9-]*) return 1 ;; esac; }
valid_version() { case $1 in ''|.*|*[!A-Za-z0-9.-]*) return 1 ;; esac; }
node_dir() { valid_name "$1" || { echo "invalid node name: $1" >&2; return 1; }; echo "$work/nodes/$1"; }

# Give the guest its own persistent firmware variables for all trial boots.
node_install() {
  _d=$(node_dir "$1") || return 1
  cp --sparse=always "$releases/1/canaveral_1.raw" "$_d/disk.raw" || return 1
  cp "$lab_vars" "$_d/vars.fd"
}

# Boot node NAME under QEMU with the serial console on a Unix socket
# (commands) and a log file (output). The system disk is a SCSI disk, which
# Linux names and numbers like the SATA, SAS and USB disks of real machines.
node_start() {
  _n=$1
  shift
  node_boot "$_n" -nic user,model=virtio-net-pci "$@"
}

# One private Ethernet segment between two disk guests. Neither endpoint
# gets QEMU user networking, a host interface or a forwarded port.
node_start_peer() {
  case $1 in
    control) _server=on;  _mac=52:54:00:00:01:01 ;;
    worker)  _server=off; _mac=52:54:00:00:01:02 ;;
    *) echo "invalid peer: $1" >&2; return 1 ;;
  esac
  node_boot "$1" -netdev "stream,id=lan,server=$_server,addr.type=unix,addr.path=$work/link.sock" \
    -device "virtio-net-pci,netdev=lan,mac=$_mac"
}

node_boot() {
  _d=$(node_dir "$1") || return 1
  _n=$1
  shift
  node_bare "$_n" -device virtio-scsi-pci -device scsi-hd,drive=system,bootindex=1 \
    -drive "if=none,id=system,format=raw,file=$_d/disk.raw" "$@"
}

# The same without a disk, and with $memory MB.
node_bare() {
  _d=$(node_dir "$1") || return 1
  shift
  # shellcheck disable=SC2086 # several options
  "$lab_qemu" -machine "$lab_machine" -accel "$lab_accel" -cpu "$lab_cpu" -smp 2 -m "${memory:-2048}" $lab_secure \
    -drive "if=pflash,format=raw,readonly=on,file=$lab_code" \
    -drive if=pflash,format=raw,file="$_d/vars.fd" "$@" \
    -chardev "socket,id=s0,path=$_d/serial.sock,server=on,wait=off,logfile=$_d/serial.log" \
    -serial chardev:s0 -display none -monitor none \
    -daemonize -pidfile "$_d/qemu.pid"
}

node_stop() {
  _d=$(node_dir "$1") || return 0
  if [ -f "$_d/qemu.pid" ]; then kill "$(cat "$_d/qemu.pid")" 2>/dev/null || true; fi
  rm -f "$_d/qemu.pid"
}

# Send one shell line to the node's serial console. The connection stays open
# for 3 seconds, because a busy node reads a long line slowly. What it
# prints meanwhile is dropped: callers read the log.
node_send() {
  _d=$(node_dir "$1") || return 1
  printf '%s\n' "$2" | socat -t 3 - "UNIX-CONNECT:$_d/serial.sock" >/dev/null
}

# Serial output without carriage returns and terminal escape sequences.
# Operating system commands (ESC ]) end with BEL or with ESC \; systemd 262
# wraps every shell prompt and command in OSC 3008 context marks.
strip_escapes() { tr -d '\r' | sed 's/\x1b\[[0-9;=?!]*[a-zA-Z]//g; s/\x1b\][^\x07\x1b]*\(\x07\|\x1b\\\)//g'; }

log_size() { _d=$(node_dir "$1") || return 1; wc -c < "$_d/serial.log" 2>/dev/null || echo 0; }

# Serial output of node NAME after byte OFFSET.
node_log() { _d=$(node_dir "$1") || return 1; tail -c +"$(($2 + 1))" "$_d/serial.log" | strip_escapes; }

# Wait until PATTERN appears in the serial log after byte OFFSET.
node_wait() {
  _end=$(( $(date +%s) + ${4:-300} ))
  while [ "$(date +%s)" -lt "$_end" ]; do
    node_log "$1" "${3:-0}" 2>/dev/null | grep -a -q -- "$2" && return 0
    sleep 2
  done
  echo "timeout waiting for: $2" >&2; return 1
}

# The folder of TRACK on the server, for machines that know $keys.
track_folder() { echo "$mirror/$(cat "$keys/image/usr/lib/canaveral-os/tracks/$1/folder")"; }

# Sign the update list of TRACK, with the key in FILE instead of its own, and
# valid until DATE instead of a month.
sign() {
  case $1 in stable) _key=stable ;; *) _key=dev ;; esac
  _until=$(node -p 'new Date(Date.now() + 30 * 864e5).toISOString().slice(0, 10)') || return 1
  sh "$lab_source/tools/signing/sign-list.sh" "$(track_folder "$1")" "${2:-$keys/list-$_key.key}" "${3:-$_until}"
}

# Put release VERSION on the server for TRACK, or for dev, and sign the list.
publish() {
  valid_version "$1" || { echo "invalid version: $1" >&2; return 1; }
  _track=${2:-dev}
  _folder=$(track_folder "$_track") || return 1
  mkdir -p "$_folder"
  _to=$_folder/canaveral-${_track}_$1
  cp "$releases/$1/canaveral_$1.efi" "$_to.boot-$lab_arch.efi" || return 1
  _f=$releases/$1/canaveral-memory_$1.efi
  [ ! -e "$_f" ] || cp "$_f" "$_to.memory-$lab_arch.efi" || return 1
  for _f in root-$lab_arch root-$lab_arch-verity; do
    cp "$releases/$1/canaveral_$1.$_f.raw" "$_to.$_f.raw" || return 1
  done
  for _f in "$releases/$1"/canaveral-*_"$1".raw; do
    # These are for new machines, not for updates.
    case $_f in *-install_*|*-setup_*|*-memory-*) continue ;; esac
    [ -e "$_f" ] || continue
    _pack=${_f##*/canaveral-}
    cp "$_f" "$_to.${_pack%%_*}-$lab_arch.raw" || return 1
  done
  sign "$_track"
}

# Put files next to the releases of the dev track that a node must not install,
# such as a newer release for other machines. publish() adds them to the list.
decoy() {
  _folder=$(track_folder dev) || return 1
  mkdir -p "$_folder"
  for _f in "$@"; do echo decoy > "$_folder/$_f"; done
}

# Serve the mirror in the foreground of a background job we own.
mirror_start() {
  mkdir -p "$mirror"
  node "$lab_source/lab/server.mjs" "$mirror" "$mirror_port" >> "$mirror.log" &
  echo $! > "$mirror.pid"
}
mirror_stop() {
  if [ -f "$mirror.pid" ]; then kill "$(cat "$mirror.pid")" 2>/dev/null || true; fi
  rm -f "$mirror.pid"
}
