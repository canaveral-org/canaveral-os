#!/bin/sh
# Make or replace the keys that sign Canaveral OS.
#
#   make-keys.sh make DIRECTORY           make a complete set
#   make-keys.sh replace boot DIRECTORY   a new boot key, from the same root
#   make-keys.sh replace dev|stable DIRECTORY   a new key for that update list
#
# The lab makes a set for each trial and throws it away. What it leaves:
#
#   offline/boot-root.key   makes boot keys. The firmware of a machine trusts it.
#   offline/list-spare.key  signs an update list when another key is lost or stolen
#   boot.key                signs the boot loader and the boot files
#   list-dev.key            signs the update lists of the dev and nightly tracks
#   list-stable.key         signs the update list of the stable track
#   image/                  the public parts, which go into the image
#
# A replaced list key stays, as list-dev-1.key, to sign the last list of its folder.
set -eu
umask 077
action=${1:-}; [ $# -eq 0 ] || shift
what=
case $action in
  make) [ $# -eq 1 ] || action= ;;
  replace) what=${1:-}; [ $# -eq 2 ] || action=; [ $# -eq 0 ] || shift ;;
  *) action= ;;
esac
case $action:$what in
  make:|replace:boot|replace:dev|replace:stable) ;;
  *) sed -n '2,6p' "$0" >&2; exit 2 ;;
esac
dir=$1
tracks=$dir/image/usr/lib/canaveral-os/tracks
GNUPGHOME=$(mktemp -d)
export GNUPGHOME
trap 'gpgconf --kill all 2>/dev/null || true; rm -rf "$GNUPGHOME"' EXIT
trap 'exit 130' INT TERM

# Firmware checks neither dates nor names. RSA with 2048 bits is what all of it reads.
boot_key() {
  openssl req -quiet -newkey rsa:2048 -sha256 -noenc -subj '/CN=Canaveral OS boot' \
    -keyout "$dir/boot.key" -x509 -days 3650 -addext basicConstraints=critical,CA:FALSE \
    -CA "$dir/offline/boot-root.crt" -CAkey "$dir/offline/boot-root.key" -out "$dir/boot.crt"
}
list_key() { # NAME FILE
  gpg --batch --quiet --passphrase '' --quick-gen-key "Canaveral OS $1" ed25519 sign never
  gpg --batch --quiet --armor --export-secret-keys "=Canaveral OS $1" > "$2.key"
  gpg --batch --quiet --export "=Canaveral OS $1" > "$2.gpg"
}
# Each track has a folder on the server and the keys that may sign its list. A
# replaced key gets a new folder. The old one keeps a last list, signed with the
# old key, that leads to a release with the new key.
track() { # TRACK KEY NUMBER
  mkdir -p "$tracks/$1"
  cat "$dir/list-$2.gpg" "$dir/offline/list-spare.gpg" > "$tracks/$1/keys.gpg"
  echo "$1-$3" > "$tracks/$1/folder"
}
number() { sed 's/.*-//' "$tracks/$1/folder"; }

case $action:$what in
make:)
  if [ -e "$dir" ]; then echo "$dir already exists" >&2; exit 1; fi
  mkdir -p "$dir/offline" "$dir/image/efi/loader/keys/auto"
  openssl req -quiet -newkey rsa:2048 -sha256 -noenc -subj '/CN=Canaveral OS boot root' \
    -keyout "$dir/offline/boot-root.key" -x509 -days 7300 -addext basicConstraints=critical,CA:TRUE \
    -out "$dir/offline/boot-root.crt"
  boot_key
  list_key 'spare update list' "$dir/offline/list-spare"
  list_key 'dev update list' "$dir/list-dev"
  list_key 'stable update list' "$dir/list-stable"
  track dev dev 1; track nightly dev 1; track stable stable 1
  # What the boot loader hands to firmware that has no keys yet.
  node "$(dirname "$0")/firmware-keys.mjs" "$dir/offline/boot-root.key" "$dir/offline/boot-root.crt" \
    "$dir/image/efi/loader/keys/auto" ;;
replace:boot) boot_key ;;
replace:dev)
  next=$(($(number dev) + 1))
  mv "$dir/list-dev.key" "$dir/list-dev-$(number dev).key"
  list_key 'dev update list' "$dir/list-dev"
  track dev dev "$next"; track nightly dev "$next" ;;
replace:stable)
  next=$(($(number stable) + 1))
  mv "$dir/list-stable.key" "$dir/list-stable-$(number stable).key"
  list_key 'stable update list' "$dir/list-stable"
  track stable stable "$next" ;;
esac
# The image is public, and its files belong to everyone.
chmod -R u=rwX,go=rX "$dir/image"
