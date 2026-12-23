# @graftweb/app-fs

A `node:fs/promises`-style subset over Graft app storage (docs/design/03 §3.5.3), for code
and libraries written against Node's file API.

```js
import { connect } from "@graftweb/app";
import { createFs } from "@graftweb/app-fs";

const app = await connect();
const fs = createFs(await app.storage.app());
await fs.mkdir("/notes", { recursive: true });
await fs.writeFile("/notes/a.md", "# hello");
const text = await fs.readFile("/notes/a.md", "utf8");
```

Supported: `readFile`, `writeFile`, `appendFile`, `readdir` (with `withFileTypes`), `stat`/`lstat`,
`mkdir`, `rm`, `rmdir`, `unlink`, `rename`, `copyFile`, `access`, `exists`, `open` (a FileHandle with
`read`, `write`, `truncate`, `stat`, `sync`, `readFile`, `writeFile`, `close`). Errors carry Node's
`code` (`ENOENT`, `EEXIST`, …), `syscall` and `path`, with the Graft error as `cause`.

Not supported: permissions and ownership (`chmod`, `chown` are no-ops that check existence),
links, file descriptors as numbers, watchers (use `Directory.watch`).
