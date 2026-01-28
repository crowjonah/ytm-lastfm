<p align="center">
	<img src="assets/icons/icon-512.png" alt="ytm-lastfm logo" width="180" />
</p>

# ytm-lastfm — YouTube/YouTube Music → Last.fm scrobbler

A lightweight Chrome/Chromium extension that scans your YouTube and YouTube Music history, deduplicates intelligently, enriches tracks with albums via Last.fm, and scrobbles the results to your Last.fm account.

No external servers, no tracking: the extension runs entirely in the browser, stores your Last.fm session key in Chrome sync storage, and talks directly to Last.fm's public API.

## Features

- Smart deduplication against your recent Last.fm scrobbles with fuzzy matching
- Optional album enrichment using Last.fm lookups (with an aggressive mode)
- Dry-run preview so you can double‑check before pushing
- "Recover last scrape" safety net if you close the popup mid-run
- Batches scrobbles efficiently (50 per request)
- Caches video metadata to minimize repeated network calls

## Install (Developer Mode)

Until this is published on the Chrome Web Store, you can test locally:

1. Clone this repository
2. Open Chrome → Extensions → Enable "Developer mode"
3. Click "Load unpacked" and select this folder
4. Open the extension popup to configure and run scans

## Configuration

- Last.fm API Key and Secret: enter these in the Options page. Your session key is stored in Chrome sync storage after you authenticate.
- Deduplication window, recency range, and album enrichment aggressiveness can be configured in the Options UI.

## Permissions

- storage: to persist your settings and cached metadata
- activeTab/host permissions: to read YouTube watch-page metadata needed to identify tracks
- network: calls to Last.fm public API and fetches of YouTube pages (no third‑party analytics)

See `manifest.json` for the exact list.

## Privacy

- No telemetry or analytics.
- No external servers other than Last.fm and YouTube.
- Last.fm credentials are stored in Chrome sync storage and only used to sign API calls.
- You can clear all cached data from Chrome's extension storage at any time.

More details in [PRIVACY.md](./PRIVACY.md).

## Development

This extension is plain JavaScript with zero build tooling.

- Source of truth logic lives in `background.js`.
- UI pieces are `popup.html`/`popup.js` and `options.html`/`options.js`.
- A vendored copy of CryptoJS (`crypto-js.min.js`) is used for MD5 signing of the Last.fm API. See attribution in `third_party_licenses/crypto-js.LICENSE`.

Suggested workflow:

- Make changes
- Reload the extension from chrome://extensions
- Use the popup to run a Dry Run and inspect console logs

## Releasing

When you are ready to tag a version:

- Update [CHANGELOG.md](./CHANGELOG.md)
- Update `version` in `manifest.json`
- Create a GitHub release with the changelog notes

## Contributing

Issues and PRs are welcome!

- Read the [Code of Conduct](./CODE_OF_CONDUCT.md)
- See [CONTRIBUTING.md](./CONTRIBUTING.md) for setup and guidelines

## License

This project is licensed under the MIT License – see [LICENSE](./LICENSE).

Third‑party attributions are in `third_party_licenses/`.
