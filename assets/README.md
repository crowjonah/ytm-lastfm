# Assets

Place the provided logo image at `assets/logo.png` (square PNG recommended, 512–1024px).

If your icon looks undersized in Chrome, it likely has extra padding (transparent or solid white).
Use the generator with auto-trim and safe padding so it fills the canvas consistently:

```
# Requires ImageMagick (recommended):
brew install imagemagick   # one time

# Generate trimmed, padded icons (8% total padding by default)
./scripts/gen-icons.sh assets/logo.png --pad 8

# If your source has solid white margins (not transparent), remove them too:
./scripts/gen-icons.sh assets/logo.png --edge-bg --fuzz 8 --pad 6

# Or specify an explicit background color:
./scripts/gen-icons.sh assets/logo.png --bg "#ffffff" --fuzz 10 --pad 6
```

Without ImageMagick the script falls back to `sips` and won’t trim or pad; consider
installing ImageMagick for best results.

Outputs go to `assets/icons/` and are already referenced in `manifest.json`.

## Banner (1280×640)

You can also generate a store/README banner centered on a transparent canvas:

```
# Auto-detect edge background, trim, and center with 6% padding
./scripts/gen-icons.sh assets/logo.png --edge-bg --fuzz 8 --pad 6 --banner

# Icons only
./scripts/gen-icons.sh assets/logo.png --pad 6

# Banner only
./scripts/gen-icons.sh assets/logo.png --edge-bg --fuzz 8 --pad 6 --banner-only
```

The banner is written to `assets/icons/banner-1280x640.png`.
Requires ImageMagick for best results.
