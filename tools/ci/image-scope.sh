#!/bin/sh
# Says whether the files changed since BASE can affect an image or the lab.
# Usage: image-scope.sh BASE
# Anything that is not known to be harmless counts.
set -eu
changed=$(git -c core.quotePath=false diff --name-only --no-renames "$1" HEAD)
image=false
while IFS= read -r path; do
  case $path in
    '') ;;
    docs/*|.github/*.md|LICENSE*|.gitignore|tools/*.test.mjs|tools/ci/pr-description.mjs|tools/ci/snapshot-age.mjs|.github/workflows/package-age.yaml|.github/workflows/pr-description.yaml) ;;
    */*) image=true ;;
    *.md) ;;
    *) image=true ;;
  esac
done <<EOF
$changed
EOF
echo "image=$image"
