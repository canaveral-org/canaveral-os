#!/bin/sh
# Runs release.mjs in a job that holds the key of a list, as LIST_KEY_TEXT. The
# key is in a file for as long as that takes.
set -eu
[ -n "${LIST_KEY_TEXT:-}" ] || { echo "This environment has no LIST_KEY" >&2; exit 1; }
folder=$(mktemp -d)
trap 'rm -rf "$folder"' EXIT
trap 'exit 130' INT TERM
(umask 077; printf '%s\n' "$LIST_KEY_TEXT" > "$folder/list.key")
unset LIST_KEY_TEXT
LIST_KEY=$folder/list.key node "$(dirname "$0")/release.mjs" "$@"
