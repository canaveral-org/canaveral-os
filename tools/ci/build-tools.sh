#!/bin/sh
# Installs what lab/build.sh needs in a fresh Debian container, from the
# snapshot that the image is built from. Takes more packages, such as QEMU.
set -eu
sh "$(dirname "$0")/use-snapshot.sh"
apt-get install -y -qq --no-install-recommends \
  ca-certificates mkosi apt systemd systemd-boot systemd-boot-efi systemd-ukify systemd-repart systemd-container \
  dosfstools fdisk mtools erofs-utils kmod busybox-static socat rsync curl jq nodejs zstd file cpio e2fsprogs xz-utils iproute2 udhcpd cargo gcc libc6-dev \
  sbsigntool openssl gpg gpg-agent libcryptsetup12 \
  debian-archive-keyring python3 uidmap ipxe-qemu "$@" >/dev/null
