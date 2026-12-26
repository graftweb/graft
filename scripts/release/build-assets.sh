#!/bin/sh
# A release's assets: every package as an npm tarball, the runtime origin's site as a tarball, release.json and
# SHA256SUMS. Usage: scripts/release/build-assets.sh <version> <out dir>
# It rewrites the versions of the checkout (version.mjs): run it on a release's checkout, not on a working tree.
set -eu
version="${1:?usage: build-assets.sh <version> <out dir>}"
version="${version#v}"
out="${2:?usage: build-assets.sh <version> <out dir>}"
root="$(cd "$(dirname "$0")/../.." && pwd)"
cd "$root"

node scripts/release/version.mjs "$version"
npm install --no-audit --no-fund
# The runtime origin's site also carries the hashed files of the release before (packages/runtime/previous.json).
GRAFT_RUNTIME_PREVIOUS="$(node scripts/release/previous-runtime.mjs "$version" "$(mktemp -d)")"
export GRAFT_RUNTIME_PREVIOUS
npm run build
npm run typecheck
npm test
npm run size -- --check

mkdir -p "$out"
out="$(cd "$out" && pwd)"
dirs="$(node -e 'import("./scripts/release/packages.mjs").then(m => console.log(m.PACKAGES.map(p => p.dir).join(" ")))')"
for d in $dirs; do
  (cd "packages/$d" && npm pack --pack-destination "$out" >/dev/null)
done
# npm names scoped tarballs graftweb-<name>-<version>.tgz.
# jsDelivr serves the manifest's JSON Schema from the protocol package (MANIFEST_SCHEMA_URL).
tar -tzf "$out/graftweb-protocol-$version.tgz" | grep -qx package/schema/graft.v1.json || { echo "no schema/graft.v1.json in @graftweb/protocol"; exit 1; }

# The runtime origin's static site, for deployment (docs/guide/runtime-origin.md).
tar -czf "$out/graft-runtime-site-$version.tgz" -C packages/runtime/dist site

node -e '
  const fs = require("node:fs");
  const [out, version] = process.argv.slice(1);
  const files = fs.readdirSync(out).filter((f) => f.endsWith(".tgz")).sort();
  fs.writeFileSync(out + "/release.json", JSON.stringify({ version, commit: process.env.GITHUB_SHA ?? null, files }, null, 2) + "\n");
' "$out" "$version"
(cd "$out" && sha256sum *.tgz release.json > SHA256SUMS)
ls -l "$out"
