#!/usr/bin/env bash
# Usage-description gate for a built product: the archive's Info.plist must
# carry a non-empty NSCameraUsageDescription and NSMicrophoneUsageDescription.
# Tauri merges its infoPlist table with the generated one, but whether a
# missing key in the source plists is merged or replaced has never been
# verified on this toolchain, so the built product is checked directly.
#
# Usage:
#   bash scripts/ios-plist-usage-check.sh <Info.plist>
#
# Exits 0 when both keys are present and hold text after trimming; otherwise
# prints every missing or empty key with the file it came from and exits 1.
set -euo pipefail

PLIST="${1:-}"
if [ -z "$PLIST" ]; then
  echo "usage: $(basename "$0") <Info.plist>" >&2
  exit 1
fi

if [ ! -f "$PLIST" ]; then
  echo "error: $PLIST is missing" >&2
  exit 1
fi

status=0
for key in NSCameraUsageDescription NSMicrophoneUsageDescription NSPhotoLibraryUsageDescription; do
  if ! value="$(/usr/bin/plutil -extract "$key" raw "$PLIST" 2>/dev/null)"; then
    echo "error: $PLIST has no $key" >&2
    status=1
  elif [[ ! "$value" =~ [^[:space:]] ]]; then
    echo "error: $PLIST has an empty $key" >&2
    status=1
  fi
done

if [ "$status" -ne 0 ]; then
  exit 1
fi

echo "keel-ios: $PLIST declares camera, microphone and photo library usage descriptions" >&2
