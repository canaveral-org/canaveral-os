#!/bin/sh
# Takes the files that machines download from a finished build, and checks who
# signed what starts. Runs where lab/build.sh ran.
# Usage: collect.sh VERSION FOLDER
set -eu
[ $# -eq 2 ] || { sed -n '4p' "$0" >&2; exit 2; }
version=$1 out=$2
. "$(dirname "$0")/../../lab/lib.sh"
release=$releases/$version
[ "$(jq .lab "$release/split.json")" = false ] || { echo "Release $version is for the lab: people can log in to it" >&2; exit 1; }
mkdir -p "$out"
cp "$release/canaveral_$version.efi" "$out/boot-$lab_arch.efi"
for part in "root-$lab_arch" "root-$lab_arch-verity"; do cp "$release/canaveral_$version.$part.raw" "$out/$part.raw"; done
for pack in network storage wifi; do cp "$release/canaveral-${pack}_$version.raw" "$out/$pack-$lab_arch.raw"; done
# Only new disks need the boot loader. Updates leave it alone.
case $lab_arch in arm64) loader=BOOTAA64.EFI ;; *) loader=BOOTX64.EFI ;; esac
start=$(sfdisk -J "$release/canaveral_$version.raw" | jq '.partitiontable | .sectorsize * (.partitions[] | select(.name == "esp") | .start)')
mcopy -i "$release/canaveral_$version.raw@@$start" "::/EFI/BOOT/$loader" "$out/loader-$lab_arch.efi"
# A machine refuses to start a file that another key signed, and can then stop
# at the menu of its firmware.
for file in "$out/boot-$lab_arch.efi" "$out/loader-$lab_arch.efi"; do
  sbverify --cert "$keys/boot.crt" "$file" || { echo "$file is not signed with the boot key" >&2; exit 1; }
done
