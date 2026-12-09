#!/usr/bin/env bash
# Build the signed self-hosted F-Droid repository for GeoLibre.
#
# Usage: scripts/build-fdroid-repo.sh <apk-dir> <out-dir>
#
#   <apk-dir>  The release APKs to publish (geolibre-android-*.apk). Their
#              modification time is used as the "added" date, so set it to the
#              release date rather than the download time.
#   <out-dir>  Receives the finished repository (index files, APKs, icons);
#              the website workflow puts it at site/fdroid/repo.
#
# Environment:
#   FDROID_REPO_KEYSTORE           base64 of the PKCS#12 repo signing keystore
#   FDROID_REPO_KEYSTORE_PASSWORD  its password (store and key)
#
# Needs fdroidserver (`pip install fdroidserver`), a JDK (`jar`, `keytool`)
# and an Android SDK with build-tools (ANDROID_HOME or ANDROID_SDK_ROOT).
set -euo pipefail

APK_DIR="${1:?usage: build-fdroid-repo.sh <apk-dir> <out-dir>}"
OUT_DIR="${2:?usage: build-fdroid-repo.sh <apk-dir> <out-dir>}"
: "${FDROID_REPO_KEYSTORE:?FDROID_REPO_KEYSTORE is not set}"
: "${FDROID_REPO_KEYSTORE_PASSWORD:?FDROID_REPO_KEYSTORE_PASSWORD is not set}"

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
APK_DIR="$(cd "$APK_DIR" && pwd)"
mkdir -p "$OUT_DIR"
OUT_DIR="$(cd "$OUT_DIR" && pwd)"

shopt -s nullglob
apks=("$APK_DIR"/geolibre-android-*.apk)
if [ "${#apks[@]}" -eq 0 ]; then
  echo "error: no geolibre-android-*.apk in $APK_DIR" >&2
  exit 1
fi

WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT
mkdir -p "$WORK/repo/icons" "$WORK/metadata"

cp "$ROOT/packaging/fdroid-repo/config.yml" "$WORK/config.yml"
chmod 600 "$WORK/config.yml"
cp "$ROOT/packaging/fdroid-repo/metadata/org.geolibre.app.yml" "$WORK/metadata/"
cp -R "$ROOT/fastlane/metadata/android" "$WORK/metadata/org.geolibre.app"
cp "$ROOT/fastlane/metadata/android/en-US/images/icon.png" "$WORK/repo/icons/icon.png"

# The keystore only ever exists inside the scratch directory.
printf '%s' "$FDROID_REPO_KEYSTORE" | base64 -d > "$WORK/keystore.p12"
chmod 600 "$WORK/keystore.p12"

# cp -p keeps each APK's mtime, which --use-date-from-apk turns into the
# "added" date; otherwise every rebuild would list the app as just updated.
cp -p "${apks[@]}" "$WORK/repo/"

sdk="${ANDROID_HOME:-${ANDROID_SDK_ROOT:-}}"
if [ -n "$sdk" ]; then
  printf 'sdk_path: %s\n' "$sdk" >> "$WORK/config.yml"
fi

(cd "$WORK" && fdroid update --use-date-from-apk --pretty)

rm -rf "$OUT_DIR"
mkdir -p "$OUT_DIR"
cp -R "$WORK/repo/." "$OUT_DIR/"
test -f "$OUT_DIR/index-v2.json"
test -f "$OUT_DIR/entry.jar"
echo "F-Droid repository written to $OUT_DIR"
