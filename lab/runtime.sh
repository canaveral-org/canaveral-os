#!/bin/sh
# Makes a runtime that holds nothing but a marker, a service and a check. It
# belongs to release VERSION, which does not have to be built again for it.
# Usage: runtime.sh VERSION ID FOLDER [--fail|--crash|--outside|--other-arch]
# --fail: its check fails, --crash: its check stops the machine, --outside: it
# has a file between those of the system, --other-arch: it is for another machine
set -eu
case $# in 3|4) ;; *) sed -n '4p' "$0" >&2; exit 2 ;; esac
. "$(dirname "$0")/lib.sh"
version=$1 id=$2 out=$3 mode=${4:-}
valid_version "$version" && valid_name "$id" || { echo "invalid version or id" >&2; exit 2; }
for_arch=$lab_arch check="[ \"\$(cat /run/marker-$id)\" = $version ]"
tree=$(mktemp -d)
trap 'rm -rf "${tree:?}"' EXIT
trap 'exit 130' INT TERM
umask 022
chmod 755 "$tree"
own=$tree/usr/lib/canaveral-runtimes/$id
mkdir -p "$own" "$tree/usr/lib/extension-release.d" "$tree/usr/lib/systemd/system" "$out"
case $mode in
  '') ;;
  --fail) check='exit 1' ;;
  --crash) check='echo b > /proc/sysrq-trigger' ;;
  --outside) mkdir "$tree/usr/bin"; echo marker > "$tree/usr/bin/outside-runtime" ;;
  --other-arch) case $lab_arch in x86-64) for_arch=arm64 ;; *) for_arch=x86-64 ;; esac ;;
  *) echo "unknown option: $mode" >&2; exit 2 ;;
esac
echo "Marker $id of release $version" > "$own/marker"
printf '#!/bin/sh\n%s\n' "$check" > "$own/check"
chmod 755 "$own/check"
cat > "$tree/usr/lib/systemd/system/canaveral-runtime-$id.service" <<UNIT
[Unit]
Description=Marker $id
[Service]
Type=oneshot
RemainAfterExit=yes
ExecStart=/bin/sh -c 'echo $version > /run/marker-$id'
UNIT
printf 'ID=debian\nSYSEXT_LEVEL=%s\nARCHITECTURE=%s\n' "$version" "$for_arch" \
  > "$tree/usr/lib/extension-release.d/extension-release.canaveral-runtime-$id"
mkfs.erofs --quiet -T0 -U clear --all-root "$out/runtime-$id-$lab_arch.raw" "$tree"
printf '{"schema":1,"id":"%s","title":"Marker %s","version":"%s","arch":"%s","needs":{"virtualization":false,"memoryMiB":0,"diskMiB":1}}\n' \
  "$id" "$id" "$version" "$lab_arch" > "$out/runtime-$id-$lab_arch.json"
