#!/bin/sh
# Changes the network of a machine through the API of its cluster, also so that
# the machine is cut off. Run inside the lab VM after: build.sh 1, with
# CANAVERAL_OS_DAEMON set. CANAVERAL_OS_CLI is the canaveral program for the
# same architecture. The control node runs on the computer of the lab, so that
# its requests really cross the network that they change.
set -eu
. "$(dirname "$0")/lib.sh"
node=${1:-network-1}
. "$(dirname "$0")/steps.sh"
. "$(dirname "$0")/cluster.sh"
[ -n "${CANAVERAL_OS_DAEMON:-}" ] && [ -x "${CANAVERAL_OS_CLI:-}" ] || { echo "set CANAVERAL_OS_DAEMON and CANAVERAL_OS_CLI" >&2; exit 2; }
dir=$(node_dir "$node")
trap 'node_stop "$node"; cluster_stop' EXIT
trap 'exit 130' INT TERM

settings=/var/lib/canaveral-os/connection.json
# Gives no answer while the machine is away.
asked() { cluster_cli node "$@" 2>/dev/null; }
port() { asked hardware "$id" | jq -c '.hardware.networks[] | select(.kind == "ether")'; }
until_it() { # until_it "description" SECONDS COMMAND...
  _what=$1 _end=$(($(date +%s) + $2)); shift 2
  until "$@"; do [ "$(date +%s)" -lt "$_end" ] || die "$_what"; sleep 2; done
  echo "ok: $_what"
}
reachable() { asked system "$id" | jq -e '.state == "current" and .system.health.state == "healthy"' >/dev/null; }
has() { port | jq -e --arg address "$1" '.addresses | index($address) != null' >/dev/null; }
# What the machine itself says, also when nobody can reach it.
is_at() { run "networkctl --json=short list" | grep '^{' | jq -e --argjson address "$1" '.Interfaces[] | select(.Type == "ether") | any(.Addresses[]?; .Address == $address)' >/dev/null; }
# The file has no end of line, and the console needs one.
unchanged() { [ "$(run "cat $settings; echo" | tr -d '\r')" = "$kept" ] || die "the machine saved settings that nobody kept"; echo "ok: the saved settings are the same"; }
change() { # change NAME ARGUMENT..., in the background
  _name=$1; shift
  (cluster_cli node network-settings "$id" "$@" > "$dir/$_name.out" 2>&1 && _code=0 || _code=$?; echo "$_code" > "$dir/$_name.code") &
}
ended() { asked network "$id" | jq -r '.network.change | .state + " " + .message'; }
away=192.0.2.5/24 away_bytes='[192,0,2,5]'

step "1. a machine joins a cluster"
node_stop "$node"
rm -rf "$dir"; mkdir -p "$dir"
cluster_start || die "the test cluster does not start"
cluster_cli join-token create --name node-1 > "$dir/code.json" || die "no join code"
node_install "$node"
node_start "$node"
booted 1 0
# Without a code at its first start it made a cluster of its own.
run "systemctl stop canaveral-core.service && rm -rf /var/lib/canaveral-core/* && umask 077 && mkdir -p /var/lib/canaveral-os/join && cd /var/lib/canaveral-os/join && echo node-1 > name && echo '$(jq -r .joinString "$dir/code.json")' > code && systemctl start canaveral-join.service" ||
  die "it cannot join: $(run "journalctl -b -o cat --no-pager -u canaveral-join.service | tail -n 20")"
joined() { [ "$(cluster_node node-1)" = active ]; }
until_it "the machine joined" 90 joined
id=$(cluster_cli node list | jq -r '.items[] | select(.name == "node-1") | .id')
until_it "it reports to a control node on another computer" 90 reachable
name=$(port | jq -r .name)
until_it "it has the address that the network gave" 30 has 10.0.2.15/24
asked network "$id" | jq -e '.network == {}' >/dev/null || die "it has settings already"

step "2. settings that do not work"
if out=$(cluster_cli node network-settings "$id" --port "$name" --address 10.0.2.77/24 --router 10.0.2.200 --name-server 10.0.2.3 2>&1); then die "it kept them: $out"; fi
expect "the operator hears why" "$out" 'The router 10.0.2.200 does not answer'
until_it "the machine went back" 60 has 10.0.2.15/24
run "[ ! -e $settings ]" || die "it saved them"

step "3. settings that work"
out=$(cluster_cli node network-settings "$id" --port "$name" --address 10.0.2.77/24 --router 10.0.2.2 --name-server 10.0.2.3 2>"$dir/good.err") || die "it did not keep them: $(cat "$dir/good.err")"
expect "the operator hears how to keep them at another address" "$(cat "$dir/good.err")" 'network-keep MACHINE-ID --change-id [0-9a-f-]'
printf '%s\n' "$out" | jq -c .network
expect "they stay" "$(printf '%s' "$out" | jq -r '.network | .change.state + " " + .settings.address')" '^kept 10.0.2.77/24$'
until_it "the API shows the new address" 30 has 10.0.2.77/24
kept=$(run "cat $settings; echo" | tr -d '\r')
[ -n "$kept" ] || die "they are not saved"
offset=$(log_size "$node")
cluster_cli node restart "$id" >/dev/null || die "it does not restart"
booted 1 "$offset"
until_it "the machine reports after a restart" 120 reachable
until_it "with the same address" 30 has 10.0.2.77/24

step "4. settings that cut it off"
change cut --port "$name" --address "$away"
until_it "the machine uses them" 40 is_at "$away_bytes"
if asked network "$id" | jq -e '.outcome == "answered"' >/dev/null; then die "it is not cut off"; fi
echo "ok: nobody can reach it"
done_with() { [ -s "$dir/$1.code" ]; }
until_it "the command ends" 240 done_with cut
[ "$(cat "$dir/cut.code")" != 0 ] || die "the command says that it worked: $(cat "$dir/cut.out")"
cat "$dir/cut.out"
until_it "the machine reports again without any help" 90 reachable
expect "it says what happened" "$(ended)" '^undone Nobody kept the new settings in time'
until_it "it has the earlier address" 30 has 10.0.2.77/24
unchanged

step "5. an attempt that somebody kills"
change killed --port "$name" --address "$away"
until_it "the machine uses the settings" 40 is_at "$away_bytes"
run "systemctl kill --signal=KILL 'canaveral-network@*.service'" || die "nothing to kill"
until_it "it has the earlier address" 30 is_at '[10,0,2,77]'
until_it "the command ends" 120 done_with killed
expect "it says what happened" "$(ended)" '^undone The attempt stopped before its end'
unchanged

step "6. a power cut during an attempt"
change power --port "$name" --address "$away"
until_it "the machine uses the settings" 40 is_at "$away_bytes"
node_stop "$node"
# QEMU begins this file again when it starts.
rm -f "$dir/serial.log"
node_start "$node"
booted 1 0
until_it "the machine reports after the power cut" 120 reachable
until_it "it has the earlier address" 30 has 10.0.2.77/24
unchanged
until_it "the command ends" 240 done_with power
[ "$(cat "$dir/power.code")" != 0 ] || die "the command says that it worked"
cat "$dir/power.out"

step "7. back to the automatic settings"
out=$(cluster_cli node network-settings "$id" --automatic 2>&1) || die "it did not go back: $out"
until_it "the network gives the address again" 30 has 10.0.2.15/24
run "[ ! -e $settings ]" || die "the settings are still saved"
failed=$(run "systemctl --failed --no-legend --plain; true")
printf '%s\n' "$failed"
if printf '%s\n' "$failed" | grep -q '\.service'; then die "a service failed"; fi
printf '\nALL STEPS PASSED\n'
