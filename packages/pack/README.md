# @graftweb/pack

Build and check Graft app packages: a directory or a map of files with a `graft.json` at its root becomes a `.graft` file (a ZIP), after the same checks a host runs when it installs one (docs/design/01 §2).

```ts
import { checkPackage, packFiles } from "@graftweb/pack";

const result = await packFiles({ "graft.json": manifest, "index.html": html });
if (result.ok) download(result.bytes);       // Uint8Array, application/zip
else console.log(formatIssues(result.issues));
```

In Node, `@graftweb/pack/node` reads directories (`readDirectory`, `packDirectory`). The `graft` command does the same from a shell:

```sh
graft check dist            # or a .graft file; --json for machine-readable issues
graft pack dist -o app.graft
```
