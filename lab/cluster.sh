# shellcheck shell=sh
# A cluster of one control node on the computer that runs the lab. Source after
# lib.sh. It needs CANAVERAL_OS_DAEMON and CANAVERAL_OS_CLI, both from the same
# version of the core. Machines with QEMU's user network reach it at 10.0.2.2.
# For the network of machine.sh, set cluster_address to 192.0.2.1.
# shellcheck disable=SC2154 # work comes from lib.sh

cluster=$work/cluster
cluster_api=127.0.0.1:18080

cluster_start() {
  rm -rf "$cluster"
  (umask 077; mkdir -p "$cluster/state" "$cluster/run"; echo '{}' > "$cluster/config.json"
    head -c 24 /dev/urandom | base64 > "$cluster/password")
  "$CANAVERAL_OS_DAEMON" serve --config "$cluster/config.json" --state-dir "$cluster/state" \
    --runtime-dir "$cluster/run" --control true --host false --bind "$cluster_api" \
    --replication-bind 127.0.0.1:17101 --enrolment-bind "${cluster_address:-127.0.0.1}:17444" \
    --enrolment-advertise "${cluster_address:-10.0.2.2}:17444" > "$cluster/log" 2>&1 &
  echo $! > "$cluster/pid"
  for _ in $(seq 60); do
    [ ! -s "$cluster/state/operator-setup.token" ] || break
    kill -0 "$(cat "$cluster/pid")" 2>/dev/null || break
    sleep 1
  done
  cluster_operator=$(cluster_cli setup --credential-file "$cluster/state/operator-setup.token" \
    --password-file "$cluster/password" --display-name "Lab operator" | jq -r .id) &&
    [ -n "$cluster_operator" ] &&
    cluster_cli login "$cluster_operator" --password-file "$cluster/password" >/dev/null ||
    { tail -n 30 "$cluster/log" >&2; return 1; }
}
cluster_stop() {
  if [ -f "$cluster/pid" ]; then kill "$(cat "$cluster/pid")" 2>/dev/null || true; fi
  rm -f "$cluster/pid"
}
# The setup writes a recovery key into the current directory.
cluster_cli() {
  (cd "$cluster" && "$CANAVERAL_OS_CLI" --output json --api "http://$cluster_api" --session-file "$cluster/session.json" "$@")
}
# The state of the node called NAME, or nothing.
cluster_node() { cluster_cli node list | jq -r --arg name "$1" '.items[] | select(.name == $name) | .cluster.state'; }
