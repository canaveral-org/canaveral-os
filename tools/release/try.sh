#!/bin/sh
# Tries a candidate with canaverald in the job of a track, as a new disk and as
# an update of the release FROM in the folder PREVIOUS. No secret key is here.
# Usage: try.sh CANDIDATE VERSION PREVIOUS FROM     FROM is empty when there is none
set -eu
[ $# -eq 4 ] || { sed -n '4p' "$0" >&2; exit 2; }
here=$(cd "$(dirname "$0")" && pwd -P)
[ -n "$4" ] || set -- "$1" "$2"
CANAVERAL_OS_KEYS=${CANAVERAL_OS_KEYS:-$here/../../signing}
export CANAVERAL_OS_KEYS CANAVERAL_OS_DAEMON=included
exec sh "$here/../../lab/release-scenario.sh" "$@"
