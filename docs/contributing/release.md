# Making a release

For maintainers.

## Versions

Every published package shares one version (lockstep): the tag `vX.Y.Z` releases `@graftweb/*@X.Y.Z` (`@graftweb/create` included) and the crate `tauri-plugin-graft` X.Y.Z. Their dependencies and peer dependencies on each other are `^X.Y.Z`, so that an app's Graft packages resolve to one copy of each (before 1.0.0, `^0.Y.Z` takes patch releases of `0.Y` only); in the repository they are `^0.0.0`, which the workspaces satisfy. The repository itself stays at `0.0.0`: `scripts/release/version.mjs` sets the versions on a release's checkout and is not committed. Versions before 1.0.0 may break APIs in minor releases; release notes say how to upgrade. A tag `vX.Y.Z-rc.N` is a release candidate (a GitHub pre-release, npm dist-tag `next`).

The packages, in publishing order, are listed in `scripts/release/packages.mjs`. The Tauri plugin crate (`packages/host-tauri/tauri-plugin`, `tauri-plugin-graft`) is not published by these workflows yet; until it is, Tauri hosts depend on it by git tag.

## The first release

npm trusted publishing needs packages that exist, so the first version is published once from a maintainer's machine; every later release is published by `publish.yml`.

1. **Publish.** On a checkout of the commit to release, logged in to npm (`npm login`, an account in the `graftweb` organization; with two-factor authentication on):

   ```sh
   node scripts/release/first-publish.mjs --dry-run      # build and check everything, publish nothing
   node scripts/release/first-publish.mjs                # publish 0.1.0 (--version X.Y.Z for another)
   ```

   It builds the release in a git worktree of HEAD (`dist/release/worktree`, removed afterwards; the working tree is left alone) with `scripts/release/build-assets.sh`, keeps the assets in `dist/release/<version>/`, and publishes every package in dependency order with `--access public`. It asks for a one-time password when npm wants one, and again when it has expired. Versions already on npm are skipped and complete assets are reused, so after an interruption run it again.
2. **Trust.** Make every package trust `publish.yml`:

   ```sh
   node scripts/release/trust.mjs --dry-run
   node scripts/release/trust.mjs                        # or: --npm "npx -y npm@latest" if this npm has no "npm trust"
   ```

   It runs `npm trust github <package> --file publish.yml --repository graftweb/graft --allow-publish` for each package (asking for one-time passwords the same way) and skips packages that trust the workflow already. Without `npm trust` it prints each package's settings page and the values: Trusted Publisher → GitHub Actions, `graftweb` / `graft`, workflow `publish.yml`, no environment.

   When the repository or the workflow changes (the packages trust another repository, for example one the repository moved from), run it with `--replace`: it revokes each package's other GitHub Actions trust relationships (`npm trust revoke`) and adds this one. Check first with `--dry-run --replace`.
3. **Tag** the published commit `v0.1.0` and push the tag: `release.yml` makes the GitHub release with the same assets (rebuilt from the tag). Do not run `publish.yml` for this version: it is on npm already.

## Every later release

After the first release (0.1.0, published from a maintainer's machine), every version — 0.1.1 on — goes through the workflows: a tag makes the GitHub release, and `publish.yml` publishes it to npm with trusted publishing and provenance. Nobody publishes from a machine any more.

1. **Release notes.** `docs/release-notes/X.Y.Z.md`: highlights, what users of the previous release must change, known issues. Without it the GitHub release lists the `feat`, `fix` and `perf` commit subjects since the previous tag.
   **The previous runtime.** `packages/runtime/previous.json` pins the last release before X.Y.Z, `{ "version", "integrity" }` (`npm view @graftweb/runtime@<version> dist.integrity`). The runtime origin's site carries that release's hashed files, its `init-<hash>.js` and `sdk/chunks/*`, so that its pages and app SDKs still find them on a deployment of X.Y.Z (on Cloudflare Workers a version serves only its own assets). `build-assets.sh` downloads it with `npm pack` (`scripts/release/previous-runtime.mjs`) and fails when the tarball does not match the integrity, or when npm has a later release before X.Y.Z than the pinned one. So after publishing a release, point `previous.json` at it. Without the file the site carries no older files.
   **Rootstock.** The fullstack template of `@graftweb/create` asks for `@graftweb/rootstock-graft@^<ROOTSTOCK_VERSION>` (`packages/create/src/index.ts`), whose peer dependencies name the Graft minors it supports. Before releasing a minor (X.Y.0), check that `npm view @graftweb/rootstock-graft@^<ROOTSTOCK_VERSION> peerDependencies` includes `^X.Y.0` for `@graftweb/app` and `@graftweb/host`; otherwise `npm install` of a new fullstack app fails with `ERESOLVE`. When it does not, release Rootstock with the wider range first, then raise `ROOTSTOCK_VERSION` and the Rootstock tag the e2e job of `ci.yml` checks out. The e2e job builds Rootstock from that tag and does not install it from npm, so it does not catch this.
2. **Tag.** `git tag -a vX.Y.Z -m vX.Y.Z <commit on main> && git push origin vX.Y.Z`.
3. **Release.** `.github/workflows/release.yml` runs on the tag: `scripts/release/build-assets.sh` (versions, build, typecheck, unit tests, the app SDK's size budget, `npm pack` of every package, the runtime origin's site as `graft-runtime-site-X.Y.Z.tgz`, `release.json`, `SHA256SUMS`), the end-to-end tests in Chromium, Firefox and WebKit, `npm publish --dry-run`, and the GitHub release with the assets and the notes (`scripts/release/changelog.mjs`).
4. **npm.** Run `.github/workflows/publish.yml` by hand (version; publish), which publishes the release's tarballs after checking them against `SHA256SUMS`. It uses npm trusted publishing (OIDC, npm 11.5.1 or later, with provenance) and no token: each package trusts GitHub Actions of `graftweb/graft`, workflow `publish.yml` (set up once by `trust.mjs`, above). A package's `repository.url` must stay `github.com/graftweb/graft`.
5. **crates.io.** Run `.github/workflows/crate.yml` by hand (version; publish): it publishes the Tauri plugin's crate, `tauri-plugin-graft`, from the tag with the release's version (`version.mjs` sets the crate's version with the npm packages'). Once, before its first publish: a crates.io API token that may publish new crates, as the repository secret `CARGO_REGISTRY_TOKEN`. After the first publish, add trusted publishing in the crate's settings on crates.io (GitHub, `graftweb` / `graft`, workflow `crate.yml`) and delete the secret: the workflow then gets a short-lived token by OIDC.
6. **Runtime origin.** After npm, raise `@graftweb/runtime` in [graftweb/graftrun](https://github.com/graftweb/graftrun), the repository of the public runtime origin (`graftrun.top`), which deploys it. The public runtime origin runs the latest runtime; older hosts keep working as long as the handshake's protocol range overlaps, so a release that drops a protocol version says so in its notes.

## Without a tag, and locally

`workflow_dispatch` of release.yml (version) builds and checks the same without a GitHub release; the assets are a workflow artifact. Locally, on a clean checkout (it rewrites versions): `scripts/release/build-assets.sh 0.1.0-rc.0 /tmp/graft-release`.
