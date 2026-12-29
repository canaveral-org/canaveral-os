#!/bin/sh
# Write and sign the update list of a folder with releases.
# Usage: sign-list.sh FOLDER KEY EXPIRES [KEPT]     (EXPIRES as YYYY-MM-DD)
#
# KEPT holds lines of an earlier list, for releases that are not in the folder.
# A machine takes only files on a signed list, with exactly the listed content.
# The date is in the list as an empty file, which the updater of systemd ignores.
set -eu
[ $# -eq 3 ] || [ $# -eq 4 ] || { sed -n '3p' "$0" >&2; exit 2; }
case $3 in [0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]) ;; *) echo "invalid date: $3" >&2; exit 2 ;; esac
GNUPGHOME=$(mktemp -d)
export GNUPGHOME
trap 'gpgconf --kill all 2>/dev/null || true; rm -rf "$GNUPGHOME"' EXIT
gpg --batch --quiet --import "$2"
kept=
if [ $# -eq 4 ]; then kept=$(cat "$4"); fi
cd "$1"
rm -f SHA256SUMS SHA256SUMS.gpg expires-*
: > "expires-$3"
sha256sum -- * > .list
[ -z "$kept" ] || printf '%s\n' "$kept" >> .list
LC_ALL=C sort -k 2 .list > SHA256SUMS
rm .list
gpg --batch --quiet --detach-sign --output SHA256SUMS.gpg SHA256SUMS
