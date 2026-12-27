#!/bin/sh
# Keep only the core image in the staged root. The rest goes to the driver
# packs next to the image, or nowhere.
set -eu
exec node --no-warnings "${SRCDIR:?}/mkosi.inventory/debian-os/split.mjs" "${BUILDROOT:?}" "${OUTPUTDIR:?}" "${ARTIFACTDIR:?}"
