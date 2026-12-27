#!/usr/bin/env bash
# hdiutil can race the hosted runner's filesystem/indexing services.
set -euo pipefail
source_folder="${1:?Usage: create-dmg.sh SOURCE IMAGE VOLUME}"
image="${2:?Missing image path}"
volume="${3:?Missing volume name}"
[[ -d "$source_folder" && "$image" == /*.dmg && ! -L "$image" ]] || {
  echo 'Expected a staged directory and an absolute, non-symlink DMG path.' >&2
  exit 2
}
log="$(mktemp "${TMPDIR:-/tmp}/LearnGraph-hdiutil.XXXXXX")"
trap 'rm -f -- "$log"' EXIT
for attempt in 1 2 3; do
  if hdiutil create -volname "$volume" -srcfolder "$source_folder" -ov \
      -format UDZO -imagekey zlib-level=9 "$image" > /dev/null 2>"$log"; then
    exit 0
  else
    status=$?
  fi
  cat "$log" >&2
  if [[ "$attempt" -eq 3 ]] || ! grep -Fq 'Resource busy' "$log"; then
    exit "$status"
  fi
  echo "Retrying DMG creation after Resource busy ($attempt/3)." >&2
  rm -f -- "$image"
  sleep "$((attempt * 2))"
done
