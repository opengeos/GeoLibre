#!/usr/bin/env bash
# Regenerate every GeoLibre app icon from the one vector source,
# apps/geolibre-desktop/src-tauri/icons/geolibre.svg.
#
# Each committed PNG is redrawn from the SVG at the size it already has, so the
# set of files and their dimensions never change here. Padding and background
# depend on where the icon is used:
#   - desktop, favicon, Chrome extension, docs: transparent, edge to edge
#   - iOS and apple-touch-icon: opaque white (Apple rejects an alpha channel)
#   - Android adaptive foreground and PWA maskable: inside the mask's safe zone
#
# Needs rsvg-convert (librsvg), ImageMagick 7 (`magick`) and `npm install`
# (the Tauri CLI writes icon.ico and icon.icns).
set -euo pipefail

for tool in rsvg-convert magick; do
  if ! command -v "$tool" >/dev/null; then
    echo "error: $tool is required (see the top of this script)" >&2
    exit 1
  fi
done

cd "$(dirname "${BASH_SOURCE[0]}")/.."
icons=apps/geolibre-desktop/src-tauri/icons
public=apps/geolibre-desktop/public
svg="$icons/geolibre.svg"
tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT

# render FILE PERCENT BACKGROUND FORMAT: draw the logo at PERCENT of FILE's size.
render() {
  local file="$1" percent="$2" background="$3" format="$4" size logo
  size="$(magick identify -format '%w' "$file")"
  logo=$(((size * percent + 50) / 100))
  # An odd margin would put the logo half a pixel off centre.
  if (((size - logo) % 2)); then logo=$((logo + 1)); fi
  rsvg-convert -w "$logo" -h "$logo" "$svg" -o "$tmp/logo.png"
  magick -size "${size}x${size}" "xc:$background" "$tmp/logo.png" \
    -gravity center -composite -strip \
    -define png:exclude-chunks=date,time "$format:$tmp/out.png"
  cp "$tmp/out.png" "$file"
}

for f in "$icons"/*.png "$public"/favicon.png "$public"/pwa-*.png \
  extensions/geolibre-chrome/icons/*.png docs/assets/geolibre-icon.png \
  fastlane/metadata/android/en-US/images/icon.png; do
  render "$f" 100 none PNG32
done
for f in "$icons"/ios/*.png "$public/apple-touch-icon.png"; do
  render "$f" 86 white PNG24
done
for f in "$icons"/android/mipmap-*/*.png; do
  case "$f" in
    # Keep the cog's tips inside the 66 dp safe circle of the 108 dp canvas.
    *_foreground.png) render "$f" 62 none PNG32 ;;
    *) render "$f" 100 none PNG32 ;;
  esac
done
# The maskable safe zone is a circle 80% of the icon's width.
render "$public/maskable-icon-512x512.png" 80 white PNG32

node_modules/.bin/tauri icon "$svg" --output "$tmp/tauri" >/dev/null
cp "$tmp/tauri/icon.ico" "$tmp/tauri/icon.icns" "$icons/"
cp "$tmp/tauri/icon.ico" "$public/favicon.ico"

echo "Regenerated the app icons from $svg."
