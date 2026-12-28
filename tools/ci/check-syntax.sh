#!/bin/sh
set -eu

for script in dev lab/*.sh tools/ci/*.sh mkosi.finalize mkosi.postinst mkosi.extra/usr/lib/canaveral-os/health mkosi.extra/usr/lib/canaveral-os/driver-packs mkosi.extra/usr/lib/canaveral-os/check-driver-packs mkosi.extra/usr/lib/canaveral-os/one-disk; do
  sh -n "$script"
done
for module in lab/*.mjs tools/build/*.mjs tools/build/debian-os/*.mjs tools/ci/*.mjs; do
  node --check "$module"
done
