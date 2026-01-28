# Contributing

Thanks for your interest in improving ytm-lastfm! Here’s how to get started.

## Development setup

1. Fork and clone the repo
2. Open Chrome → Extensions → Enable "Developer mode"
3. Click "Load unpacked" and select your local repo folder
4. Open the popup and go to Options to set your Last.fm API key/secret
5. Make changes in the repo and click "Reload" on the extension card to test

Tip: Use the "Dry Run" option first; check the background page console for detailed logs.

## Project layout

- `background.js` — core logic (dedupe, enrichment, scrobbling)
- `popup.*` — scrobble UI
- `options.*` — settings UI
- `manifest.json` — extension manifest
- `crypto-js.min.js` — vendored MD5 from CryptoJS (see third_party_licenses)

## Submitting changes

- Create a feature branch off `main`
- Keep changes focused; prefer multiple small PRs
- Add tests where reasonable (manual steps are fine for this project)
- Update documentation if behavior changes
- Ensure `manifest.json` version bump when applicable

## Commit messages

Use clear, imperative tense:

- fix: correct album enrichment timeout budgeting
- feat: add aggressive enrichment option
- docs: clarify privacy guarantees

## Reporting issues

Open a GitHub issue and include:

- What you expected vs what happened
- Steps to reproduce (URLs if possible)
- Screenshots or logs (from the background page)
- Browser version and OS

## Code of Conduct

Please follow the [Code of Conduct](./CODE_OF_CONDUCT.md).
