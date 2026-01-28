# AI contribution instructions

These instructions guide AI assistants (and humans using AI) when proposing changes to this repository.

## Goals
- Keep the extension simple (plain JS, no build step).
- Preserve privacy; never add telemetry or third‑party analytics.
- Avoid breaking user data or permissions unexpectedly.

## Scope and files
- Core logic: `background.js` (dedupe, enrichment, scrobbling)
- UI: `popup.html`/`popup.js`, `options.html`/`options.js`
- Manifest: `manifest.json`
- Vendored dependency: `crypto-js.min.js` (MD5 only) with license in `third_party_licenses/`

## Coding guidelines
- Prefer minimal, focused patches. Do not reformat unrelated code or large files.
- Keep logging style with bracketed tags, e.g. `[Scrobble]`, `[VideoMeta]`, `[AlbumEnrich]`.
- Respect time budgets and caps inside `enrichAlbumsViaLastFM` — do not introduce long blocking operations.
- Do not hardcode secrets or API keys. Credentials live in Chrome storage.
- Maintain cross‑domain fetch behavior exactly as implemented (no extra services).
- Keep the extension buildless (no bundlers, no new frameworks).

## Versioning and changelog
- Use Semantic Versioning in `manifest.json`:
  - patch (x.y.z) for fixes/docs/branding
  - minor (x.y.0) for backward‑compatible features or new options
  - major (x.0.0) for breaking changes
- For any user‑visible change, update `CHANGELOG.md` (Keep a Changelog format). Move items from "Unreleased" into a new version section dated `YYYY-MM-DD`.

## Commit messages
- Use Conventional Commits. Allowed scopes include: `branding`, `enrich`, `dedupe`, `video-meta`, `popup`, `options`, `docs`, `ci`, `release`.
- Examples:
  - `feat(popup): add dry-run summary counters`
  - `fix(enrich): tighten compilation album filter`
  - `chore(branding): wire icons and showcase logo in README`

## PR guidelines
- Keep PRs small and self‑contained. Avoid sweeping refactors.
- Update docs if behavior changes (README/PRIVACY/SECURITY/CONTRIBUTING as needed).
- Ensure CI passes (manifest JSON validation).
- Manual test plan in the PR description:
  - Load unpacked extension
  - Use Dry Run and inspect background console logs
  - Validate scrobble behavior and album enrichment when enabled

## Assets and branding
- Source logo: `assets/logo.png` (square PNG). Generate icons via `./scripts/gen-icons.sh assets/logo.png`.
- Manifest icons live under `assets/icons/` and are already referenced from `manifest.json`.
- Do not add remote asset fetches.

## Licenses
- Project license: MIT (see `LICENSE`).
- Keep third‑party attributions in `third_party_licenses/` (e.g., CryptoJS).

## Privacy & security
- No analytics, telemetry, or third‑party beacons.
- Only contact Last.fm and YouTube domains already used.
- Store user credentials in Chrome sync storage only. Never log secrets.

## When to avoid a change
- If it requires a backend service.
- If it introduces build tooling or large dependencies.
- If it weakens dedupe rules or increases accidental duplicate scrobbles without safeguards.

## Ready‑to‑release checklist (for AI)
- [ ] Update `manifest.json` version
- [ ] Update `CHANGELOG.md`
- [ ] If logo changes: regenerate icons, verify manifest
- [ ] Ensure CI passes
- [ ] Provide a short manual test plan in PR
