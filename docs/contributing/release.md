# Making a release

For maintainers.

## Versions

Every published package shares one version (lockstep): the tag `vX.Y.Z` releases `@graftweb/*@X.Y.Z` (`@graftweb/create` included). Their dependencies on each other are pinned to that version, peer dependencies (`@graftweb/react`'s) are `^X.Y.Z`. The repository itself stays at `0.0.0`: `scripts/release/version.mjs` sets the versions on a release's checkout and is not committed. Versions before 1.0.0 may break APIs in minor releases; release notes say how to upgrade. A tag `vX.Y.Z-rc.N` is a release candidate (a GitHub pre-release, npm dist-tag `next`).

The packages, in publishing order, are listed in `scripts/release/packages.mjs`. The Tauri plugin crate (`packages/host-tauri/tauri-plugin`, `tauri-plugin-graft`) is not published by these workflows yet; until it is, Tauri hosts depend on it by git tag.

## Steps

1. **Release notes.** `docs/release-notes/X.Y.Z.md`: highlights, what users of the previous release must change, known issues. Without it the GitHub release lists the `feat`, `fix` and `perf` commit subjects since the previous tag.
2. **Tag.** `git tag -a vX.Y.Z -m vX.Y.Z <commit on main> && git push origin vX.Y.Z`.
3. **Release.** `.github/workflows/release.yml` runs on the tag: `scripts/release/build-assets.sh` (versions, build, typecheck, unit tests, the app SDK's size budget, `npm pack` of every package, the runtime origin's site as `graft-runtime-site-X.Y.Z.tgz`, `release.json`, `SHA256SUMS`), the end-to-end tests in Chromium, Firefox and WebKit, `npm publish --dry-run`, and the GitHub release with the assets and the notes (`scripts/release/changelog.mjs`).
4. **Runtime origin.** Deploy `graft-runtime-site-X.Y.Z.tgz` to the public runtime origin (when there is one) before npm: hosts on the new SDK expect the runtime of the same release.
5. **npm.** Run `.github/workflows/publish.yml` by hand (version; publish), which publishes the release's tarballs after checking them against `SHA256SUMS`. It uses npm trusted publishing (OIDC, npm 11.5.1 or later, with provenance) and no token: each package has, in its settings on npmjs.com, a trusted publisher of GitHub Actions with the organization `webpodjs`, the repository `graft` and the workflow `publish.yml`. A package's `repository.url` must stay `github.com/webpodjs/graft`.

## Without a tag, and locally

`workflow_dispatch` of release.yml (version) builds and checks the same without a GitHub release; the assets are a workflow artifact. Locally, on a clean checkout (it rewrites versions): `scripts/release/build-assets.sh 0.1.0-rc.0 /tmp/graft-release`.
