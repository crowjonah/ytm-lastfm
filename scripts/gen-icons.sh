#!/usr/bin/env bash
# Generate Chrome extension icon PNGs from a source logo, optionally trimming
# padding (transparent or solid background) and adding consistent safe padding
# so the icon doesn't appear undersized in the toolbar.
#
# Usage:
#   ./scripts/gen-icons.sh assets/logo.png [--pad 8] [--no-trim] [--bg "#ffffff"] [--edge-bg] [--fuzz 8]
#
# Options:
#   --pad N       Total padding percentage (split left/right). Default 8.
#   --no-trim     Skip trimming entirely.
#   --bg COLOR    Treat COLOR as background (e.g., "#ffffff" or "white").
#   --edge-bg     Auto-detect background from the top-left pixel color.
#   --fuzz N      Fuzz percent for near-background detection (default 8).
#
# Notes:
# - If ImageMagick ("magick" or "convert") is available, we will auto-trim the
#   source (optionally removing near-background color with -fuzz), scale to an
#   inner size (pad%), and center on a transparent canvas for exact target dims.
# - If ImageMagick is not available, we fall back to macOS `sips` (no trim/pad).

set -euo pipefail

SRC="${1:-assets/logo.png}"
shift || true

PAD_PERCENT=8          # total padding percentage (split on left/right)
DO_TRIM=1
BG_COLOR=""           # explicit background color to treat as transparent
AUTO_EDGE_BG=0         # sample top-left corner as background
FUZZ=8                 # fuzz percentage for background transparency
GEN_BANNER=0           # generate 1280x640 banner
ICONS_ENABLED=1        # skip icons if --banner-only

# Parse flags
while [[ $# -gt 0 ]]; do
  case "$1" in
    --pad)
      PAD_PERCENT="${2:-8}"
      shift 2
      ;;
    --no-trim)
      DO_TRIM=0
      shift
      ;;
    --bg)
      BG_COLOR="${2:-}"
      shift 2
      ;;
    --edge-bg)
      AUTO_EDGE_BG=1
      shift
      ;;
    --fuzz)
      FUZZ="${2:-8}"
      shift 2
      ;;
    --banner)
      GEN_BANNER=1
      shift
      ;;
    --banner-only)
      GEN_BANNER=1
      ICONS_ENABLED=0
      shift
      ;;
    *)
      echo "Unknown option: $1" >&2; exit 1;
      ;;
  esac
done

OUT_DIR="assets/icons"
mkdir -p "$OUT_DIR"

if [[ ! -f "$SRC" ]]; then
  echo "Source image not found: $SRC" >&2
  echo "Place your square logo PNG at $SRC or pass a different path." >&2
  exit 1
fi

# Detect ImageMagick
IM_CMD=""
if command -v magick >/dev/null 2>&1; then
  IM_CMD="magick"
elif command -v convert >/dev/null 2>&1; then
  IM_CMD="convert"
fi

sizes=(16 32 48 64 128 256 512)
BANNER_W=1280
BANNER_H=640

if [[ -n "$IM_CMD" ]]; then
  echo "Using ImageMagick ($IM_CMD). pad=${PAD_PERCENT}% trim=$([[ $DO_TRIM -eq 1 ]] && echo yes || echo no), bg='${BG_COLOR}', edge-bg=$AUTO_EDGE_BG, fuzz=${FUZZ}%"
  if [[ $ICONS_ENABLED -eq 1 ]]; then
  for sz in "${sizes[@]}"; do
    pad_px=$(( sz * PAD_PERCENT / 100 ))
    inner=$(( sz - 2 * pad_px ))
    if [[ $inner -lt 1 ]]; then inner=$(( sz - 2 )); fi
    # Determine background if requested
    USE_BG="$BG_COLOR"
    if [[ $AUTO_EDGE_BG -eq 1 && -z "$USE_BG" ]]; then
      if EDGE=$($IM_CMD identify -format "%[pixel:p{0,0}]" "$SRC" 2>/dev/null); then
        USE_BG="$EDGE"
      fi
    fi
    if [[ $DO_TRIM -eq 1 ]]; then
      if [[ -n "$USE_BG" ]]; then
        "$IM_CMD" "$SRC" -alpha on -fuzz "${FUZZ}%" -transparent "$USE_BG" \
          -trim +repage -resize "${inner}x${inner}" \
          -gravity center -background none -extent "${sz}x${sz}" \
          "$OUT_DIR/icon-$sz.png"
      else
        "$IM_CMD" "$SRC" -alpha on -trim +repage -resize "${inner}x${inner}" \
          -gravity center -background none -extent "${sz}x${sz}" \
          "$OUT_DIR/icon-$sz.png"
      fi
    else
      "$IM_CMD" "$SRC" -alpha on -resize "${inner}x${inner}" \
        -gravity center -background none -extent "${sz}x${sz}" \
        "$OUT_DIR/icon-$sz.png"
    fi
    echo "Wrote $OUT_DIR/icon-$sz.png"
  done
  fi
  if [[ $GEN_BANNER -eq 1 ]]; then
    pad_x=$(( BANNER_W * PAD_PERCENT / 100 ))
    pad_y=$(( BANNER_H * PAD_PERCENT / 100 ))
    inner_w=$(( BANNER_W - 2 * pad_x ))
    inner_h=$(( BANNER_H - 2 * pad_y ))
    # Determine background if requested
    USE_BG="$BG_COLOR"
    if [[ $AUTO_EDGE_BG -eq 1 && -z "$USE_BG" ]]; then
      if EDGE=$($IM_CMD identify -format "%[pixel:p{0,0}]" "$SRC" 2>/dev/null); then
        USE_BG="$EDGE"
      fi
    fi
    if [[ $DO_TRIM -eq 1 ]]; then
      if [[ -n "$USE_BG" ]]; then
        "$IM_CMD" "$SRC" -alpha on -fuzz "${FUZZ}%" -transparent "$USE_BG" \
          -trim +repage -resize "${inner_w}x${inner_h}" \
          -gravity center -background none -extent "${BANNER_W}x${BANNER_H}" \
          "$OUT_DIR/banner-1280x640.png"
      else
        "$IM_CMD" "$SRC" -alpha on -trim +repage -resize "${inner_w}x${inner_h}" \
          -gravity center -background none -extent "${BANNER_W}x${BANNER_H}" \
          "$OUT_DIR/banner-1280x640.png"
      fi
    else
      "$IM_CMD" "$SRC" -alpha on -resize "${inner_w}x${inner_h}" \
        -gravity center -background none -extent "${BANNER_W}x${BANNER_H}" \
        "$OUT_DIR/banner-1280x640.png"
    fi
    echo "Wrote $OUT_DIR/banner-1280x640.png"
  fi
else
  echo "ImageMagick not found; falling back to sips (no auto-trim, no canvas pad)." >&2
  echo "Tip: brew install imagemagick for best results." >&2
  if [[ $ICONS_ENABLED -eq 1 ]]; then
    for sz in "${sizes[@]}"; do
      sips -s format png "$SRC" --resampleWidth "$sz" --out "$OUT_DIR/icon-$sz.png" >/dev/null
      echo "Wrote $OUT_DIR/icon-$sz.png"
    done
  fi
  if [[ $GEN_BANNER -eq 1 ]]; then
    echo "Banner generation requires ImageMagick for proper trimming/padding; skipping." >&2
  fi
fi

echo "All icons written to $OUT_DIR"
