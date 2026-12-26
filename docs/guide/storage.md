# Storage

Apps keep their files in the **host's** storage, not in their own origin: the runtime origin is a third-party frame whose storage the browser partitions and may clear, and the host could neither back it up nor share it. Safari, and every WebKit webview (Tauri on macOS and iOS), keeps a third-party frame's localStorage and IndexedDB for the session only: they are empty the next time the browser or the app starts. The host stores everything in IndexedDB and OPFS (or memory, or a backend of its own such as a Tauri directory).

## Domains

| Domain | Who |
|---|---|
| `app:<appId>` | the app (all its versions and instances) and the host |
| `shared:<namespace>/<name>` | apps the host allows, and the host |

A shared domain must be declared in the manifest:

```json
{ "storage": { "shared": [{ "name": "acme.crm/contacts", "access": "rw" }] } }
```

and allowed by `policy.sharedStorage`: `"acl"` (default: the domain's access list decides; the first app allowed to create it owns it, and only apps whose id matches the namespace may create it), `"declared"` (a declaration is enough — for hosts whose apps all come from a trusted pipeline), or a function that may ask the user.

## Files

```ts
const root = await app.storage.app();                  // or await app.storage.shared("acme.crm/contacts")
const file = root.file("invoices/2026/0001.json");

await file.writeJSON({ total: 42 }, { createParents: true });   // atomic replace
const invoice = await file.readJSON();
await file.writeText("hello");
await file.write(bytes);                                 // Uint8Array / ArrayBuffer / Blob / ReadableStream
const blob = await file.blob();                          // backed by storage: <img src={URL.createObjectURL(blob)}>
const stream = file.readStream();

for (const entry of await root.dir("invoices").entries()) console.log(entry.name, entry.kind);
await root.dir("archive").create();
await file.moveTo(root.dir("archive"));
await file.delete();
```

`Directory` and `File` are values (a domain and a path): create them freely, nothing is held. `file.open({ mode: "rw" })` gives a `FileHandle` for random access (`read(offset, length)`, `write(offset, data)`, `truncate`, `flush`, `close`); one `rw` handle per file at a time, across tabs.

## Consistency

- Whole-file writes replace atomically: readers see the old or the new content.
- `file.writeJSON(next, { ifMatch: (await file.stat()).etag })` fails with `E_STORAGE_CONFLICT` if someone else wrote in between.
- `app.storage.batch(b => { b.write(a, …); b.write(c, …); b.delete(d); })` applies everything or nothing (one domain).
- `app.storage.lock("sync", async () => { … })` is a lock across the app's instances and tabs (in a shared domain: across apps).

## Watching

```ts
const sub = root.dir("invoices").watch((changes) => {
  // [{ type: "create" | "modify" | "delete" | "move", path, kind, by }, …]
}, { recursive: true });
```

Changes from other instances, tabs and apps arrive in batches. The React hook `useStorageFile` is built on `file.watch()`.

## Quota and loss

`app.storage.estimate()` gives the domain's use and quota and the origin's. Each app's own domain has a quota (the host's default, or what the manifest asked and the host granted); going over fails with `E_STORAGE_QUOTA`. A manifest's `storage.quota` is granted up to `policy.storageQuota.maxRequest`, which defaults to the app quota: an app gets more than the default only when the host raises `maxRequest` or calls `host.storage.domain(id).setQuota()`. The host calls `host.storage.requestPersistence()` (in a user gesture for Firefox and Safari) so the browser keeps its storage; `host.storage.on("lost", …)` tells it when the browser cleared it anyway, as long as the browser left localStorage, where the host keeps a note that it had data. Safari's 7-day cap on script-writable storage (a site used without an interaction for 7 days of browsing, unless it was added to the home screen) clears localStorage too, so that start looks like the first one and nothing is reported: a host whose users should not lose data keeps a record of it on its own server (the apps installed, the last export), offers export (`host.storage.export`), and suggests adding it to the home screen.

## The host's view

```ts
const notes = await host.storage.domain("app:com.acme.notes").root();
await host.storage.usage();                              // bytes per domain
await host.storage.domains();                            // every domain, with its ACL and quota
const acl = await host.storage.domain("shared:acme.crm/contacts").getAcl();
```

## Backups

`host.storage.export(domain)` streams a domain as a ZIP archive; `host.storage.import(domain, blob)` writes one back. The browser may clear the host's storage (Safari does after seven days without a visit, unless the host is a home-screen web app), so a host whose data matters offers both, or syncs with a backend of its own.

```ts
const zip = await new Response(host.storage.export("app:com.acme.notes")).blob();   // or pipe it to a file
await host.storage.import("app:com.acme.notes", zip);                    // over what is there
await host.storage.import("app:com.acme.notes", zip, { replace: true }); // and remove what the archive does not have
```

The archive holds the domain's tree under `files/` and each node's type and metadata in `graft-storage.json`; any ZIP tool opens it. Each file is exported as it is at that moment; the archive is not a snapshot across files, so export while the domain's apps are not writing when that matters. Import writes each file whole or not at all and checks its CRC; it is not atomic as a whole, and `replace` removes nodes only after everything was written. Entries are stored uncompressed on export; import also reads deflated entries. An archive holds at most 65 535 nodes and 4 GiB.

Errors are `E_STORAGE_*` with the POSIX name in `detail.errno` (`E_STORAGE_NOT_FOUND` / `ENOENT`, …). Code written against `node:fs/promises` can use `@graftweb/app-fs`.
