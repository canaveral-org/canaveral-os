#!/bin/sh
# Make the forms of a release that run from memory, inside the lab VM after:
#   build.sh VERSION
# Usage: memory.sh VERSION [PACK]...
# The boot file then brings the whole system, with the driver packs PACK, or
# with the one for the network. Output, in the directory of the release:
#   canaveral-memory_VERSION.efi       the release. It does not say where the
#                                      data is, so it does not start as it is.
#   canaveral-memory-net_VERSION.efi   for a machine that starts over the
#                                      network and keeps nothing
#   canaveral-memory-usb_VERSION.raw   for a USB stick, which keeps nothing
#   canaveral-memory-disk_VERSION.raw  for a disk, which also gets the data
set -eu
version=${1:-}
case $version in ''|.*|*[!A-Za-z0-9.-]*) echo "invalid version: $version" >&2; exit 2 ;; esac
shift
[ $# -gt 0 ] || set -- network
src=$(cd "$(dirname "$0")/.." && pwd -P)
. "$src/lab/lib.sh"
release=$releases/$version
image=$release/canaveral_$version.raw
[ -f "$image" ] || { echo "Build release $version first" >&2; exit 2; }
out=$(mktemp -d "$release/.memory.XXXXXXXX")
trap 'rm -rf "$out"' EXIT
trap 'exit 130' INT TERM

# The system partition of the release, and what early boot needs to use it from
# there. Early boot itself, its drivers included, is that of the release.
early=$out/early
units=$early/usr/lib/systemd/system
mkdir -p "$early/canaveral/driver-packs" "$early/usr/lib/modules-load.d" "$units/initrd-root-fs.target.requires" "$units/initrd.target.requires"
cp "$release/canaveral_$version.root-$lab_arch.raw" "$early/canaveral/root.erofs"
cp "$release/canaveral_$version.root-$lab_arch-verity.raw" "$early/canaveral/root.verity"
for pack in "$@"; do cp "$release/canaveral-${pack}_$version.raw" "$early/canaveral/driver-packs/"; done
echo loop > "$early/usr/lib/modules-load.d/memory.conf"
part() { printf ' --section=%s@%s' "$1" "$out/$2"; }
# shellcheck disable=SC2046 # one word for each part
ukify inspect "$release/canaveral_$version.efi" > /dev/null \
  $(part .linux:binary linux; part .initrd:binary initrd; part .osrel:text osrel; part .cmdline:text cmdline)
# The kernel checks the system while it reads it, as on an installed machine.
# Without Secure Boot, nothing else notices that the boot file is damaged. The
# generator of systemd takes only partitions for this.
checksum=$(tr -d '\0' < "$out/cmdline" | tr ' ' '\n' | sed -n 's/^roothash=//p')
case $checksum in ''|*[!0-9a-f]*) echo "Release $version has no checksum of its system" >&2; exit 1 ;; esac
cat > "$units/canaveral-memory-system.service" <<UNIT
[Unit]
Description=Check the system in memory while it is read
DefaultDependencies=no
IgnoreOnIsolate=yes
Requires=systemd-modules-load.service
After=systemd-modules-load.service systemd-udevd.service
OnFailure=emergency.target
OnFailureJobMode=replace-irreversibly

[Service]
Type=oneshot
RemainAfterExit=yes
ExecStart=/usr/lib/systemd/systemd-veritysetup attach root /canaveral/root.erofs /canaveral/root.verity $checksum
UNIT
cat > "$units/sysroot.mount" <<'UNIT'
[Unit]
Description=The system, in memory
Requires=canaveral-memory-system.service
After=canaveral-memory-system.service
Before=initrd-root-fs.target
OnFailure=emergency.target
OnFailureJobMode=replace-irreversibly

[Mount]
What=/dev/mapper/root
Where=/sysroot
Type=erofs
Options=ro
UNIT
ln -s ../sysroot.mount "$units/initrd-root-fs.target.requires/"
# Early boot deletes its files at the end. The mounted system stays in memory,
# because it is in use, and /run goes along to the system.
echo 'C /run/canaveral-os/driver-packs - - - - /canaveral/driver-packs' > "$early/canaveral/driver-packs.conf"
cat > "$units/canaveral-memory-packs.service" <<'UNIT'
[Unit]
Description=Keep the driver packs in memory
DefaultDependencies=no
Before=initrd.target
OnFailure=emergency.target
OnFailureJobMode=replace-irreversibly

[Service]
Type=oneshot
RemainAfterExit=yes
ExecStart=/usr/bin/systemd-tmpfiles --create /canaveral/driver-packs.conf
UNIT
ln -s ../canaveral-memory-packs.service "$units/initrd.target.requires/"
(cd "$early" && find . -mindepth 1 -print0 | LC_ALL=C sort -z |
  cpio --create --null --format=newc --reproducible --renumber-inodes --owner=0:0 --quiet) > "$out/early.cpio"

options=$(tr -d '\0' < "$out/cmdline" | tr ' ' '\n' | grep -v -e '^root=' -e '^roothash=' -e '^systemd\.verity_' | tr '\n' ' ')
# systemd loads each system extension in /var/lib/extensions, also one that
# nobody signed, so that stays empty here too.
options="$options fstab=no canaveral.memory=1 canaveral.release=$version"
options="$options systemd.mount-extra=tmpfs:/var/lib/extensions:tmpfs:ro,nosuid,nodev,noexec,size=4k,nofail"
sign() { ukify build --secureboot-private-key="$keys/boot.key" --secureboot-certificate="$keys/boot.crt" "$@" > /dev/null; }
boot_file() { # boot_file NAME [OPTION]
  sign --linux="$out/linux" --initrd="$out/initrd" --initrd="$out/early.cpio" --os-release=@"$out/osrel" \
    --cmdline="$options${2:+ $2}" --output="$out/$1"
}
# With these the data is in memory, or on the disk that the machine started from.
nothing='canaveral.state=none systemd.mount-extra=tmpfs:/var:tmpfs:mode=0755,nosuid,nodev'
disk='canaveral.state=disk systemd.mount-extra=/dev/canaveral/state:/var:ext4:nosuid,nodev,x-systemd.growfs,x-systemd.requires=canaveral-state.service'
disk="$disk systemd.mount-extra=/dev/canaveral/esp:/efi:vfat:umask=0077,noauto,dirsync,x-systemd.automount"
boot_file "canaveral-memory_$version.efi"
boot_file "canaveral-memory-net_$version.efi" "$nothing"

# The boot loader and its keys come from the image, so that signatures stay valid.
start=$(sfdisk -J "$image" | jq '.partitiontable | .sectorsize * (.partitions[] | select(.name == "esp") | .start)')
make_disk() { # make_disk KIND OPTIONS
  mkdir -p "$out/$1/boot" "$out/$1/repart.d"
  mcopy -s -i "$image@@$start" ::/ "$out/$1/boot/"
  rm "$out/$1/boot/EFI/Linux/"*.efi
  # Updates and the health check know the file of a release by this name.
  cp "$out/canaveral-memory_$version.efi" "$out/$1/boot/EFI/Linux/canaveral_$version.efi"
  mkdir -p "$out/$1/boot/loader/addons"
  sign --cmdline="$2" --output="$out/$1/boot/loader/addons/state.addon.efi"
  printf '%s\n' '[Partition]' Type=esp Label=esp Format=vfat CopyFiles=/boot:/ SizeMinBytes=512M SizeMaxBytes=512M > "$out/$1/repart.d/00-esp.conf"
  if [ "$1" = disk ]; then
    # Empty. Without a partition of this type, systemd does not mark the disk
    # that the machine started from.
    printf '%s\n' '[Partition]' "Type=root-$lab_arch" Label=canaveral-memory SizeMinBytes=1M SizeMaxBytes=1M > "$out/$1/repart.d/05-system.conf"
    printf '%s\n' '[Partition]' Type=var Label=canaveral-var Format=ext4 SizeMinBytes=1G > "$out/$1/repart.d/10-var.conf"
  fi
  systemd-repart --empty=create --size=auto --dry-run=no --seed=random --no-pager \
    --definitions="$out/$1/repart.d" --copy-source="$out/$1" "$out/canaveral-memory-${1}_$version.raw" > /dev/null
}
make_disk usb "$nothing"
make_disk disk "$disk"
mv "$out"/canaveral-memory* "$release/"
ls -ls "$release"/canaveral-memory*
