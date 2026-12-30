#!/bin/sh
# Optional runtimes on a machine with a disk: choose, refuse, update, go back.
# The releases know none of them. Run inside the lab after:
#   build.sh 1; build.sh 2; build.sh 3
set -eu
here=$(dirname "$0")
. "$here/lib.sh"
. "$here/steps.sh"
node=runtimes mirror=$work/mirror-runtimes mirror_port=8105
dir=$(node_dir "$node")
rm -rf "${dir:?}" "${mirror:?}"
mkdir -p "$dir" "$mirror"
trap 'node_stop "$node"; mirror_stop' EXIT
trap 'exit 130' INT TERM
began=$(date +%s)
folder=$(track_folder dev)
state=/var/lib/canaveral-os
store=$state/runtimes
status=/run/canaveral-os/runtimes.json
own=/usr/lib/canaveral-runtimes
fetch='systemctl start canaveral-os-runtimes.service'

marker() { # VERSION ID [OPTION]
  sh "$here/runtime.sh" "$1" "$2" "$dir/parts" ${3:+"$3"}
  mkdir -p "$folder"
  for part in raw json; do
    mv "$dir/parts/runtime-$2-$lab_arch.$part" "$folder/canaveral-dev_$1.runtime-$2-$lab_arch.$part"
  done
}
file() { echo "canaveral-dev_$1.runtime-$2-$lab_arch.raw"; } # VERSION ID
write_choice() { run "printf '%s\n' $* > $state/runtimes.conf" >/dev/null || die "cannot write the choice"; }
choose() { write_choice "$@"; run "$fetch" 180 || die "cannot fetch: $*"; }
look() {
  out=$(run "cat $status") || die "there is no status"
  printf '%s\n' "$out" | tail -n 1 | node -e 'JSON.parse(require("node:fs").readFileSync(0, "utf8"))' || die "not JSON: $out"
}
is() { look; expect "$1 is $2" "$out" "\"id\":\"$1\",\"state\":\"$2\""; } # ID STATE
active() { # VERSION ID...
  _version=$1; shift
  for id in "$@"; do
    [ "$(run "cat $own/$id/marker")" = "Marker $id of release $_version" ] || die "$id of release $_version is not there"
    is "$id" active
  done
}
refused() { # ID REASON
  run "test ! -e $own/$1" || die "$1 was activated"
  is "$1" failed
  expect "the reason is there" "$out" "\"id\":\"$1\",\"state\":\"failed\",\"reason\":\"[^\"]*$2"
}
restart() { reboot_node; booted "$1" "$reboot_off"; }
cut_power() { # VERSION [QEMU OPTION...]
  _version=$1; shift
  node_stop "$node"
  sleep 1
  rm -f "${dir:?}"/serial.*
  node_start "$node" "$@"
  booted "$_version" 0
}
# Start UNIT, and cut the power or do something else once NAME has half arrived.
half_way() { # UNIT NAME
  echo "stall $2 50" > "$mirror/.fault"
  run "systemctl start --no-block $1" || die "cannot start $1"
  for _ in $(seq 300); do ! grep -q "^stall .*$2" "$mirror.log" || break; sleep 0.2; done
  grep -q "^stall .*$2" "$mirror.log" || die "the machine never asked for $2"
  rm "$mirror/.fault"
  : > "$mirror.log"
}
sets() { run "ls -d $store/$1/set.* 2>/dev/null | wc -l"; } # how many sets there are of VERSION
power_off() {
  later "systemctl poweroff"
  for _ in $(seq 120); do [ -f "$dir/qemu.pid" ] || break; sleep 1; done
  [ ! -f "$dir/qemu.pid" ] || die "the machine does not turn off"
  rm -f "${dir:?}"/serial.*
}
write_protect() { # on|off, for the data of a machine that is off
  _at=$(sfdisk -J "$dir/disk.raw" | jq '.partitiontable | .sectorsize * (.partitions[] | select(.name == "canaveral-var") | .start)')
  case $1 in on) _how=read-only ;; *) _how=^read-only ;; esac
  tune2fs -O "$_how" "$dir/disk.raw?offset=$_at" >/dev/null || die "cannot change the write protection"
}
# Put the signed list that is now in FOLDER of the server into the set SET.
replace_list() { # FOLDER SET
  run "cd $2 && for f in SHA256SUMS SHA256SUMS.gpg; do /usr/lib/systemd/systemd-pull raw --direct --verify=no http://10.0.2.2:$mirror_port/$1/\$f - > \$f.new && mv \$f.new \$f || exit 1; done; sync" ||
    die "cannot replace the list"
}

for id in marker second-marker late; do marker 1 "$id"; done
marker 1 bad-first --fail
marker 1 bad-crash --crash
marker 1 bad-path --outside
marker 1 bad-arch --other-arch
publish 1
mirror_start
node_install "$node"
node_start "$node"
booted 1 0
follow_by_hand dev
run "test ! -e $status && test ! -e $store" || die "a machine without runtimes has something of them"
run "sha256sum /efi/EFI/Linux/canaveral_1.efi /usr/lib/os-release > $state/before && echo intact > $state/data" || die "cannot write"

step "Nothing is chosen, and the machine shows what it can choose"
run "$fetch" || die "cannot look"
is marker available
is second-marker available
expect "the description is there" "$out" '"title":"Marker marker"'
[ "$(run "systemctl show -P After canaveral-os-runtimes.service" | grep -o canaveral-health.service)" = canaveral-health.service ] ||
  die "a fetch does not wait for the check"

step "A choice takes effect at the next start"
choose marker
is marker chosen
run "test ! -e $own/marker && test ! -e /run/canaveral-os/restart" || die "the running system changed, or it restarts against restart=no"
restart 1
active 1 marker
[ "$(run "stat -c %a:%U $store $store/1" | sort -u)" = 700:root ] || die "others can read the store"

step "The power fails during a download"
write_choice marker second-marker
half_way canaveral-os-runtimes.service "$(file 1 second-marker)"
cut_power 1
active 1 marker
# The machine tries again by itself after its check.
run "$fetch" 180 || die "cannot fetch"
is second-marker chosen
[ "$(sets 1)" = 2 ] || die "the half download stays"
choose marker

step "Another check of the machine fails, and the runtimes still start"
# As when canaverald is late. This image has none, so the check finds something
# else that is wrong.
run "cp /run/canaveral-os/encrypted /run/encrypted.was && echo yes > /run/canaveral-os/encrypted" || die "cannot prepare"
run "rm $status; systemctl stop canaveral-runtime-marker.service; rm /run/marker-marker; systemctl restart canaveral-health.service" 180 || die "the check ended badly"
expect "the check fails" "$(run "cat /run/canaveral-os/health.json")" '"state":"failed","message":"/var is not the encrypted data"'
active 1 marker
run "test -e /run/marker-marker && cp /run/encrypted.was /run/canaveral-os/encrypted" || die "the service of the runtime does not run"

step "The end date counts for a download, and not at a start"
sign dev "" 2020-01-01
write_choice marker second-marker
if run "$fetch"; then die "the machine takes files from an old list"; fi
is second-marker failed
expect "the reason is there" "$out" 'The update list is no longer valid'
active 1 marker
write_choice marker
replace_list "${folder##*/}" "$store/1/good"
cut_power 1
active 1 marker
sign dev

step "Changed files, and lists that are not for this machine"
for damage in changed unsigned release track; do
  choose marker second-marker
  is second-marker chosen
  case $damage in
    changed) run "echo more >> $store/1/next/$(file 1 second-marker) && sync" ;;
    unsigned) run "rm $store/1/next/SHA256SUMS.gpg && sync" ;;
    release|track)
      case $damage in release) name=canaveral-dev_2 key=dev ;; *) name=canaveral-stable_1 key=stable ;; esac
      mkdir "$mirror/other"
      cp "$folder/$(file 1 second-marker)" "$mirror/other/$name.runtime-second-marker-$lab_arch.raw"
      sh "$here/../tools/signing/sign-list.sh" "$mirror/other" "$keys/list-$key.key" 2999-01-01
      replace_list other "$store/1/next"
      rm -rf "${mirror:?}/other" ;;
  esac || die "cannot do the damage"
  cut_power 1
  active 1 marker
  case $damage in changed) refused second-marker "Its file is damaged" ;; release) refused second-marker "belongs to another release" ;; *) refused second-marker "Its list is damaged" ;; esac
done

step "Another kind of machine, and a file between those of the system"
choose marker bad-arch bad-path
restart 1
active 1 marker
refused bad-arch "made for something else"
refused bad-path "outside its own folder"
run "test ! -e /usr/bin/outside-runtime" || die "a runtime changed the system"

step "A machine that cannot write does not try a new runtime"
choose marker bad-crash
power_off
write_protect on
node_start "$node"
booted 1 0
if run "touch $state/file"; then die "the machine can write"; fi
active 1 marker
refused bad-crash "cannot write to its disk"
[ "$(starts 1 0)" = 1 ] || die "the machine started more than once"
power_off
write_protect off

step "A new runtime that stops the machine is set aside"
node_start "$node"
booted 1 0
[ "$(starts 1 0)" = 3 ] || die "expected two starts with it, and one without"
active 1 marker
refused bad-crash "set aside"

step "A second runtime on the same system, and the machine restarts by itself"
follow dev install=approval
off=$(log_size "$node")
write_choice marker second-marker
later "$fetch"
booted 1 "$off"
active 1 marker second-marker
run "sha256sum -c $state/before" || die "the system changed"
run "! grep -rq second-marker /usr/lib/canaveral-os" || die "the system knows the runtime"
follow_by_hand dev

step "An update without a chosen runtime does not start"
marker 2 marker
marker 2 late
marker 2 bad-first --fail
publish 2
if try_update; then die "the machine takes a release without its runtime"; fi
expect "the machine says why" "$(run "cat /run/canaveral-os/update.json")" 'Release 2 is not installed. Release 2 has no runtime second-marker'
run "test -e /efi/EFI/Linux/canaveral_1.efi && ! ls /efi/EFI/Linux | grep -q canaveral_2" || die "release 2 can start"

step "A new runtime whose check fails is set aside alone"
choose marker bad-first
restart 1
active 1 marker
is bad-first failed
expect "the machine says it" "$(run "cat /run/canaveral-os/health.json")" 'a new runtime does not work'
restart 1
active 1 marker
refused bad-first "set aside"
run "test ! -e $own/second-marker" || die "a runtime stays that nobody chose"

step "The power fails while an update fetches a runtime"
choose marker
half_way canaveral-os-update-now.service "$(file 2 marker)"
run "test -d $store/2 && ! ls /efi/EFI/Linux | grep -q canaveral_2" || die "the runtimes do not come first"
cut_power 1
active 1 marker
[ "$(sets 2)" = 0 ] || die "the half download stays after the next start"
# A download can also stop without a new start.
run "mkdir -p $store/2/set.half $store/0/set.old && echo half > $store/2/set.half/$(file 2 marker)" || die "cannot write"
update
[ "$(sets 2)" = 1 ] || die "the half download stays"
run "test -e $store/2/next/$(file 2 marker) && test -e $store/1/good/$(file 1 marker) && test ! -e $store/0" || die "the wrong files are there"

step "While release 2 waits, somebody chooses a runtime that does not work"
choose marker bad-first
cut_power 2
blessed 2
active 2 marker
is bad-first failed
expect "the machine says it" "$(run "cat /run/canaveral-os/health.json")" 'a new runtime does not work'

step "Going back does not wait for a runtime, and the same choice is new there too"
write_choice marker late
half_way canaveral-os-runtimes.service "$(file 2 late)"
run "systemctl start canaveral-os-go-back.service" 60 || die "going back waits, or fails"
write_choice marker bad-first
restart 1
blessed 1
active 1 marker
is bad-first failed

step "A release that breaks a runtime goes back, with a choice made meanwhile"
marker 3 marker --fail
marker 3 late
marker 3 bad-first --fail
publish 3
update
run "test ! -e $store/2 && grep -qx bad-first $store/3/next/aside" || die "the files of release 2 stay, or bad-first is new again"
choose marker late
run "test -e $store/1/next/$(file 1 late) && test -e $store/3/next/$(file 3 late)" || die "the choice is not there for both releases"
run "mv /efi/EFI/Linux/canaveral_3+3-0.efi /efi/EFI/Linux/canaveral_3+1-0.efi && sync" || die "release 3 is not there"
reboot_node
node_wait "$node" 'canaveral-health: FAIL: a chosen runtime does not work' "$reboot_off" 600 || die "release 3 did not fail"
booted 1 "$reboot_off"
active 1 marker late
[ "$(run "cat $state/data")" = intact ] || die "the data changed"

step "A clock that is behind does not matter for the signature"
# The machine remembers the time in this file, and never starts before its image.
run "rm -f /var/lib/systemd/timesync/clock && sync" || die "cannot forget the time"
cut_power 1 -rtc base=2001-01-01T00:00:00
active 1 marker late
clock=$(run "stat -c %Y /run/canaveral-os/runtimes/selected")
[ "$clock" -lt "$began" ] || die "the clock was right: $clock, and this trial began at $began"

step "The last runtime goes, without a server"
mirror_stop
choose
restart 1
run "test ! -e $own" || die "a runtime stays"
is marker available
step "PASS"
