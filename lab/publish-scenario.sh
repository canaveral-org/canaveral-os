#!/bin/sh
# Takes two builds over all three tracks as the release jobs do, with keys made
# for this trial and a folder instead of GitHub, and starts them in between.
# Usage: publish-scenario.sh [CORE_COMMIT]
# With CANAVERAL_OS_DAEMON the builds have canaverald, as real ones do. This
# computer can only build for its own kind of machine, so the files for the
# other kind are stand-ins.
set -eu
here=$(cd "$(dirname "$0")" && pwd -P)
. "$here/lib.sh"
export RELEASE_STORE="$work/tracks" CANAVERAL_OS_KEYS="$keys"
export OS_COMMIT="${OS_COMMIT:-0000000000000000000000000000000000000000}" CORE_COMMIT="${1:-0000000000000000000000000000000000000000}"
release() { node "$here/../tools/release/release.mjs" "$@"; }
rm -rf "$RELEASE_STORE" "$work"/files-* "$work"/candidate-* "$work/from-dev" "$work/from-nightly"
mkdir -p "$RELEASE_STORE"
old=20261228.7.1 new=20261228.12.1
for version in $old $new; do
  sh "$here/build.sh" "$version" --product
  sh "$here/../tools/release/collect.sh" "$version" "$work/files-$version"
  for file in "$work/files-$version"/*; do
    case $lab_arch in arm64) other=x86-64 ;; *) other=arm64 ;; esac
    echo "stand-in $version" > "$(echo "$file" | sed "s/\\(.*\\)$lab_arch/\\1$other/")"
  done
  if [ "$version" = $new ]; then
    # A runtime comes along, and one with the image of another does not.
    sh "$here/runtime.sh" "$new" marker "$work/files-$new"
    rm -rf "$work/files-wrong" "$work/candidate-wrong"
    cp -R "$work/files-$new" "$work/files-wrong"
    cp "$work/files-$new/runtime-marker-$lab_arch.raw" "$work/files-wrong/runtime-other-$lab_arch.raw"
    sed 's/"id":"marker"/"id":"other"/' "$work/files-$new/runtime-marker-$lab_arch.json" > "$work/files-wrong/runtime-other-$lab_arch.json"
    if LIST_KEY=$keys/list-dev.key release offer "$new" "$work/files-wrong" "$work/candidate-wrong" 2> "$work/wrong.log"; then
      echo "FAIL: a runtime with the image of another was signed" >&2; exit 1
    fi
    cat "$work/wrong.log"
    grep -q "runtime-other-$lab_arch.raw of $new is another runtime" "$work/wrong.log"
    rm -rf "$work/files-wrong" "$work/candidate-wrong"
  fi
  LIST_KEY=$keys/list-dev.key release offer "$version" "$work/files-$version" "$work/candidate-$version"
  if [ "$version" = $old ]; then
    LIST_KEY=$keys/list-dev.key release publish dev $old "$work/candidate-$old"
  fi
done
# The jobs that start machines have no secret key, so this must do without one.
mkdir -p "$work/public"
cp -R "$keys/image" "$work/public/"
release fetch dev newest "$work/from-dev" | grep -qx "$old"
CANAVERAL_OS_KEYS=$work/public sh "$here/release-scenario.sh" "$work/candidate-$new" "$new" "$work/from-dev" "$old"
LIST_KEY=$keys/list-dev.key release publish dev "$new" "$work/candidate-$new"
rm -rf "$work/from-dev"
release fetch dev newest "$work/from-dev" | grep -qx "$new"
LIST_KEY=$keys/list-dev.key release publish nightly "$new" "$work/from-dev"
release fetch nightly newest "$work/from-nightly" | grep -qx "$new"
if LIST_KEY=$keys/list-dev.key release publish stable "$new" "$work/from-nightly"; then
  echo "FAIL: the dev key signed a stable list" >&2; exit 1
fi
LIST_KEY=$keys/list-stable.key release publish stable "$new" "$work/from-nightly"
for file in "$RELEASE_STORE"/dev-1/canaveral-dev_"$new".*; do
  for track in nightly stable; do cmp "$file" "$RELEASE_STORE/$track-1/canaveral-${track}_${file##*/canaveral-dev_}"; done
done
echo "ok: the same files are on dev, nightly and stable"
cat "$RELEASE_STORE"/*.md
ls -l "$RELEASE_STORE"/stable-1
