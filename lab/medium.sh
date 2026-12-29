#!/bin/sh
# Make the install medium of a release, inside the lab VM after:
#   build.sh VERSION
# Usage: medium.sh VERSION
# Output: canaveral-install_VERSION.raw in the directory of the release. It has
# the same system and boot file, all packs including the installer, and room
# for the settings that `canaveral` writes on each medium.
set -eu
version=${1:-}
case $version in ''|.*|*[!A-Za-z0-9.-]*) echo "invalid version: $version" >&2; exit 2 ;; esac
src=$(cd "$(dirname "$0")/.." && pwd -P)
. "$src/lab/lib.sh"
release=$releases/$version
image=$release/canaveral_$version.raw
[ -f "$image" ] || { echo "Build release $version first" >&2; exit 2; }
out=$(mktemp -d "$release/.medium.XXXXXXXX")
trap 'rm -rf "$out"' EXIT
trap 'exit 130' INT TERM

packs=$out/var/lib/canaveral-os/driver-packs
mkdir -p "$packs" "$out/boot" "$out/repart.d"
for name in network storage wifi setup; do cp "$release/canaveral-${name}_$version.raw" "$packs/"; done

# Take the boot partition from the image, so that signatures stay valid.
start=$(sfdisk -J "$image" | jq '.partitiontable | .sectorsize * (.partitions[] | select(.name == "esp") | .start)')
mcopy -s -i "$image@@$start" ::/ "$out/boot/"

# partition NAME, with its settings on standard input.
partition() { { echo '[Partition]'; cat; } > "$out/repart.d/$1.conf"; }
# As large as in the image. Firmware takes a much smaller one for FAT16.
partition 00-esp <<PARTITION
Type=esp
Label=esp
Format=vfat
CopyFiles=/boot:/
SizeMinBytes=512M
SizeMaxBytes=512M
PARTITION
partition 10-root <<PARTITION
Type=root
Label=canaveral_$version
CopyBlocks=$release/canaveral_$version.root-$lab_arch.raw
PARTITION
partition 15-root-verity <<PARTITION
Type=root-verity
Label=canaveral-verity_$version
CopyBlocks=$release/canaveral_$version.root-$lab_arch-verity.raw
PARTITION
partition 20-medium <<PARTITION
Type=linux-generic
Label=canaveral-medium
SizeMinBytes=1M
SizeMaxBytes=1M
PARTITION
partition 30-var <<PARTITION
Type=var
Label=canaveral-var
Format=ext4
CopyFiles=/var:/
SizeMinBytes=512M
SizeMaxBytes=512M
PARTITION
systemd-repart --empty=create --size=auto --dry-run=no --seed=random --no-pager \
  --definitions="$out/repart.d" --copy-source="$out" "$out/medium.raw"
mv "$out/medium.raw" "$release/canaveral-install_$version.raw"
ls -ls "$release/canaveral-install_$version.raw"
if [ "$(jq .lab "$release/split.json")" != false ]; then
  echo "This medium installs a system with a root shell on its serial console, so it is only for the lab."
fi
