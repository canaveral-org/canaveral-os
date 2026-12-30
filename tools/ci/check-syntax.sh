#!/bin/sh
set -eu

for script in dev lab/*.sh tools/ci/*.sh tools/signing/*.sh tools/release/*.sh mkosi.finalize mkosi.postinst mkosi.extra/usr/lib/canaveral-os/health mkosi.extra/usr/lib/canaveral-os/driver-packs mkosi.extra/usr/lib/canaveral-os/check-driver-packs mkosi.extra/usr/lib/canaveral-os/one-disk mkosi.extra/usr/lib/canaveral-os/update mkosi.extra/usr/lib/canaveral-os/runtimes mkosi.extra/usr/lib/canaveral-os/runtime-image mkosi.extra/usr/lib/canaveral-os/request-restart mkosi.extra/usr/lib/canaveral-os/join mkosi.extra/usr/lib/canaveral-os/open-state mkosi.extra/usr/lib/canaveral-os/cannot-start mkosi.extra/usr/lib/canaveral-os/memory; do
  sh -n "$script"
done
for module in lab/*.mjs tools/build/*.mjs tools/build/debian-os/*.mjs tools/ci/*.mjs tools/signing/*.mjs tools/release/*.mjs; do
  node --check "$module"
done
