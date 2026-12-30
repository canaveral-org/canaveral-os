#!/bin/sh
# Builds the programs of an image, in the Debian container of the image build.
# They are the only code of others that runs during a build, so this happens in a
# job that never sees a key.
# Usage: programs.sh CORE FOLDER     CORE is a checkout of Canaveral
# lab/build.sh takes them with CANAVERAL_OS_DAEMON, CANAVERAL_OS_CONNECTION,
# CANAVERAL_OS_SETUP and CANAVERAL_CORE_SRC=FOLDER/core.
set -eu
[ $# -eq 2 ] || { sed -n '5p' "$0" >&2; exit 2; }
core=$(cd "$1" && pwd -P)
mkdir -p "$2"
out=$(cd "$2" && pwd -P)
src=$(cd "$(dirname "$0")/../.." && pwd -P)
target=$(uname -m)-unknown-linux-gnu
build=$(mktemp -d)
trap 'rm -rf "$build"' EXIT

# The two programs of this repository, with the compiler of Debian, as in
# lab/build.sh.
(
  for crate in connection setup; do
    RUSTFLAGS='-C target-feature=+crt-static' cargo build --quiet --release --locked --target "$target" \
      --manifest-path "$src/$crate/Cargo.toml" --target-dir "$build/$crate"
    install -m 0755 "$build/$crate/$target/release/canaveral-$crate" "$out/"
  done
) & ours=$!

# canaverald, with the compiler that Canaveral pins.
RUSTUP_HOME=$build/rustup CARGO_HOME=$build/cargo
export RUSTUP_HOME CARGO_HOME
curl -fsSL --proto '=https' --retry 3 -o "$build/rustup-init" "https://static.rust-lang.org/rustup/dist/$target/rustup-init" \
  -o "$build/rustup-init.sha256" "https://static.rust-lang.org/rustup/dist/$target/rustup-init.sha256"
echo "$(cut -d ' ' -f 1 "$build/rustup-init.sha256")  $build/rustup-init" | sha256sum --check --quiet
chmod +x "$build/rustup-init"
"$build/rustup-init" -y --quiet --no-modify-path --profile minimal --default-toolchain none
# Paths of the build machine stay out of the program, Rust and C alike.
CARGO_ENCODED_RUSTFLAGS=$(printf '%s\037%s' "--remap-path-prefix=$CARGO_HOME=/cargo" "--remap-path-prefix=$core=/canaveral")
CFLAGS="-ffile-prefix-map=$CARGO_HOME=/cargo -ffile-prefix-map=$core=/canaveral"
export CARGO_ENCODED_RUSTFLAGS CFLAGS
# As one piece it takes 5 minutes longer, and 4 MB less of the image.
export CARGO_PROFILE_RELEASE_CODEGEN_UNITS=1
(cd "$core" && "$CARGO_HOME/bin/cargo" rustc --quiet --locked --release --target-dir "$build/core" -p canaverald --bin canaverald -- -C strip=symbols)
install -m 0755 "$build/core/release/canaverald" "$out/"
unit=src/apps/daemon/install/fixtures/canaveral-core.service
install -D -m 0644 "$core/$unit" "$out/core/$unit"
wait "$ours"
ls -l "$out"
