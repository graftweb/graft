<!-- source: ../03-storage.md sha256:65f291035476 -->
> English translation of [03-storage.md](../03-storage.md). The Chinese version is authoritative; terms follow the [glossary](glossary.md).

# 03 · File storage and sharing

> Back to the [design overview](README.md)

> This chapter covers: the host-side storage backend abstraction, storage domains (app-private / named shared) and permissions, the object-oriented API on the app side, the protocol, streaming reads and writes of large files and zero-copy, concurrency/atomicity/locks, multiple tabs, quotas, change notifications, and risks, optimizations, resource/performance estimates and design decisions.
> Terms follow the common conventions: host, app, instance, Channel, storage domain (`app:<appId>`, `shared:<name>`). Package names: `@graftweb/host`, `@graftweb/app`, `@graftweb/protocol`.

## 3.1 Goals and non-goals

**Goals**

1. An app's data and files live in **the host origin (first-party storage)**, not in the app's own runtime origin: the runtime origin is mostly a third-party iframe whose storage is partitioned by top-level site, and Safari ITP deletes script-written storage of sites "the user has never visited as a first party" (the WebPod project has measurements of this). The host origin is the first-party site the user actually visits: every use counts as user interaction, so it is far more stable than a third-party runtime origin, and can call `navigator.storage.persist()`. But it is not never cleared: Safari applies "clear script-writable storage (IDB/OPFS, etc.) after 7 days (counted in days Safari is used) without user interaction" to **first-party** sites too, with only home-screen web apps exempt; hosts used infrequently must rely on the loss detection of §3.9 and export backups (see §3.12).
2. The storage layer has a **backend abstraction**: on the web OPFS + IndexedDB by default, falling back to IndexedDB-only and memory; Tauri/Electron/custom implementations can implement the same interface (native file system, SQLite, remote sync, etc.).
3. An **object-oriented API** on the app side: `Directory` / `File` objects whose methods are the operations; communication, chunking, streams and handle reclamation are all handled by the SDK.
4. **App-private domains** can be accessed only by the host and that app; **named shared domains** are shared by name, but bound by host policy and ACLs (preventing AI-generated apps from squatting on/snooping at shared names).
5. Large files: streaming reads and writes, random access (for SQLite-wasm, video, zip, etc.), zero-copy where possible; consistent across tabs; controllable quotas; observable changes.

**Non-goals**

- No full POSIX semantics (permission bits, uid, symbolic links, hard links, xattr). Scenarios needing them (WebPod's `/workspace`) use WebPod's own inode store; Graft only requires "directories + files + a little metadata".
- No multi-device sync/collaborative merging (a custom backend can implement it, see §3.13 D7).
- Apps are not prevented from using localStorage/IDB in their own runtime origin (it cannot be prevented); the documentation and templates only make clear that it is unreliable (third-party partitioning, Safari ITP clearing, the host unable to back it up/share it). Measured, it is worse: WebKit (Safari and WKWebView, Tauri on macOS/iOS included) keeps a cross-site iframe's localStorage and IndexedDB for a session only, emptied once the browser or the app quits (Cache Storage and OPFS are kept, 01 §13.1, §10.2.1).

## 3.2 Overall architecture

```text
 App iframe (runtime origin)                  Host page (host origin, trust domain)
┌──────────────────────┐   Channel(02)   ┌──────────────────────────────────────────┐
│ @graftweb/app            │◄──────────────►│ @graftweb/host: StorageService (control plane) │
│  storage.app() ────┐  │  graft.fs.connect│  · identity → authorization (domain/ACL/policy/quota) │
│  storage.shared()  │  │                 │  · creates a "storage port" for the instance, bound to its identity │
│  Directory / File  │  │                 └──────────────┬───────────────────────────┘
│  FileHandle/Stream │  │      dedicated MessagePort (data plane) │ bound to {appId, instanceId, grants}
└────────────────────┼──┘◄───────────────────────────────▼───────────────────────────┐
                     └──────────────►  Storage Worker (a Dedicated Worker of the host origin) │
                                       · FsEngine: path resolution, transactions, etag, watch, quota │
                                       · StorageBackend (replaceable)                  │
                                         ├ WebObjectBackend: IDB metadata + OPFS contents │
                                         ├ IdbBackend: everything in IndexedDB         │
                                         ├ MemoryBackend                               │
                                         └ TauriBackend / custom (calling native through │
                                           invoke on the host main thread or in a worker) │
                                     └─────────────────────────────────────────────────┘
   Change notifications: Worker ──batched──► host main thread ──event graft.fs.change (targeted by subscription filter)──► App
       Storage Workers of other tabs ◄── BroadcastChannel "graft:fs" (changes/invalidation) + Web Locks ──►
```

Key decisions:

- **Control plane and data plane are separate**. When an app first uses storage, it calls the host method `graft.fs.connect` (through the regular method channel of 02, with the caller's identity injected by the host). After checking, the host creates `new MessageChannel()`, hands `port1` to the Storage Worker together with **the bound identity and authorizations**, and transfers `port2` to the app instance. From then on all file operations connect directly to the Worker, **without the host's main thread**: one hop fewer, no blocking of the host UI, and large data crosses processes only once. The port itself is the capability: the Worker recognizes only the identity bound to the port, and an app cannot impersonate others in messages.
- **Storage work runs in a Dedicated Worker**: OPFS `FileSystemSyncAccessHandle` can only be used in Workers; the asynchronous overhead of IDB/OPFS does not occupy the host's main thread either.
- When authorizations change (a shared domain revoked, an app uninstalled), the host tells the Worker to update/close that port; when an instance disconnects (`channel.onClose` / `instance.onDisconnect` of 02 §3.3: fired by document navigation, iframe removal, and replacement on reconnection), the host closes the port, and the Worker reclaims that port's handles, locks and streams. A new document after a full-page navigation calls `connect` again and gets a new port; value objects (Directory/File) need no restoring, FileHandles must be reopened.

## 3.3 Storage domains and the permission model

### 3.3.1 Kinds of domains

| Domain | Identifier | Who can access it | Lifetime |
|---|---|---|---|
| App-private domain | `app:<appId>` | The host; **all versions and all instances** of that appId | Created lazily at install; on uninstall deleted or kept per host policy (a "recycle bin" kept for 30 days by default, §3.13 D1) |
| Named shared domain | `shared:<name>` | The host; apps the ACL allows | Created when first used with authorization; deleted explicitly by the host |
| (Optional) host-exported domain | `host:<name>` | Apps specified when the host registers it, often read-only | Registered by host code, for example to expose the ERP's "attachment library" to mini-apps |

- Private domains are divided by **appId**, not version: data survives upgrades; migrating data structures is the app's own responsibility (it can store a schemaVersion in the root directory's `meta`: `root.setMeta({ schemaVersion: "3" })`).
- Multiple instances of the same app (several iframes, several tabs) share the same private domain, so the concurrency and locks of §3.7 are just as necessary for private domains.

### 3.3.2 Access control of named shared domains

Without constraints, "shared by name" would let any (AI-generated) app read and write others' shared data just by guessing the name. The design has three layers, "**manifest declaration + host policy + domain ACL**":

1. **Declaration**: the app declares in `graft.json` the shared domains it will use and their modes:
   ```json
   { "storage": {
       "quota": "200MB",
       "shared": [
         { "name": "acme.crm/contacts", "access": "rw", "reason": "read and write customer contacts" },
         { "name": "acme.erp/attachments", "access": "r" }
       ] } }
   ```
   `storage` is a top-level field of the manifest (listed in 01 §2.4, with its semantics defined by this chapter); `access` is `"r" | "rw"`; `quota` is a requested value, decided by the host.
   Requests at run time for undeclared shared domains always get `EACCES` (to keep names from being probed at will at run time).
2. **Host policy**: the hook `createHost({ policy: { sharedStorage } })` (04 §SDK.3.1), with this signature:
   ```ts
   type SharedStoragePolicy =
     | "declared"            // granted when declared (intranet scenarios where all apps come from a trusted pipeline)
     | "acl"                 // the recommended default: decided only by the domain ACL; everything outside the ACL is refused
     | ((req: { appId: string; name: string; access: "r" | "rw"; declared: boolean;
                acl: DomainAcl | null /* null = the domain does not exist yet, and this request creates it */ })
         => boolean | "r" | "rw" | Promise<boolean | "r" | "rw">);  // can pop up UI for the user/administrator to confirm
   ```
   Authorizations returned by the function form are written into the domain ACL and persisted, so the next time no one is asked; `true` equals the requested access. The function is called only when the ACL does not cover the request.
3. **Domain ACL** (stored in the domain's metadata, changeable by the host): `{ owner: appId | "host", readers: string[], writers: string[] }`, whose elements can be appIds or prefix wildcards (`"com.acme.*"`). Wildcards **do not implicitly match derived appIds** (drafts/previews `"<appId>--draft-<n>"`, 01 §2.4/§3.2): a draft's access to shared domains is decided by the host separately (Grant), independent of the released version. The first app allowed to create the domain becomes its owner (able to manage the ACL when the host policy allows); only the host can change the ACL of a domain created by `"host"`.

Naming advice: shared names take the form `<namespace>/<name>`, with the namespace corresponding to an appId prefix (`acme.crm/contacts`); the host policy can require that "only apps whose appId prefix matches the namespace can **create** the domain", ruling out squatting.

### 3.3.3 Where access is checked

- Each port in the Worker carries an authorization table `grants: Map<domainId, "r"|"rw">`, plus path leases other apps lent it (§3.13 D4); each request first checks the domain authorization (O(1)), and if there is none, whether a lease covers the path.
- **Path normalization** is done within the Worker: separated by `/`; `..`, `.`, empty segments, `\0` and `\` are rejected; names are Unicode NFC; a single segment ≤ 255 UTF-8 bytes, a path ≤ 4096 bytes. Nothing outside the domain root can be expressed, so there is no directory traversal.
- The host SDK has access to all domains, for management, backups, import/export and debugging panels:
  ```ts
  interface HostStorage {
    domain(id: DomainId): HostDomain;            // "app:x" | "shared:y" | "host:z"
    system(name: string): ContentStore;          // sys:<name>, see §3.3.4
    domains(): Promise<DomainInfo[]>;
    usage(): Promise<Record<DomainId, number>>;
    estimate(): Promise<{ usage: number; quota: number; persisted: boolean }>;
    requestPersistence(): Promise<boolean>;      // must be called within a user gesture
    info(): BackendInfo;                          // the actual backend, caps, whether degraded
    export(id: DomainId): ReadableStream<Uint8Array>;   // zip, see below
    import(id: DomainId, zip: Blob, o?: { replace?: boolean }): Promise<{ files: number; directories: number; removed: number }>;
    watch(id: DomainId, path: string, cb: (c: ChangeRecord[]) => void, o?: { recursive?: boolean }): Subscription;
    on(type: "lost" | "degraded" | "quota", fn: (e: unknown) => void): Subscription;   // Subscription: see appendix §2
  }
  interface HostDomain {
    root(): Promise<Directory>;                  // the same Directory/File classes as on the app side
    usage(): Promise<number>;
    getAcl(): Promise<DomainAcl>; setAcl(acl: DomainAcl): Promise<void>;
    setQuota(bytes: number | null): Promise<void>;
    delete(): Promise<void>;
  }
  ```
- **Export/backup**: `export` writes a standard ZIP while reading (entries uncompressed, without accumulating the whole domain in memory): the domain's tree is under `files/` (directories as `files/a/`), and each node's type and meta in `graft-storage.json`; any ZIP tool can open it. Each file is exported whole in its state at the time it is read; the archive as a whole is not a snapshot across files. `import` takes only Blobs (reading the central directory and entries randomly, without reading the whole into memory), accepts uncompressed and deflate entries, and checks each entry's CRC and size; each file is either written whole or not at all (an aborted streaming write leaves it unchanged), while the import as a whole is not atomic; entry names go through the same path normalization and cannot escape the domain root; `replace` deletes nodes absent from the archive only after everything is written, so a failure midway can only leave old data behind, never lose data. One archive holds at most 65,535 nodes and 4 GiB (no ZIP64 is written); beyond that it reports E_STORAGE_UNSUPPORTED. The archive code is loaded on demand.

### 3.3.4 System domains `sys:<name>` (internal to the host)

- The `sys:` prefix is reserved for Graft/the host itself and is never visible to apps (not granted on connect; requests are always refused). The first user is the package store `sys:packages` (01 §5).
- System domains provide **content-addressed storage** (CAS) rather than a directory tree:
  ```ts
  interface ContentStore {
    put(data: Blob | Uint8Array | ReadableStream<Uint8Array>, o?: { sha256?: string }): Promise<{ sha256: string; size: number; existed: boolean }>; // verifies the hash
    get(sha256: string): Promise<Blob | null>;   // an OPFS-backed File, zero-copy
    has(keys: string[]): Promise<boolean[]>;     // batched, for "skip by hash"
    delete(keys: string[]): Promise<void>;
    // small structured data such as package indexes
    getJSON<T>(key: string): Promise<T | null>; setJSON(key: string, v: unknown): Promise<void>;
  }
  ```
- Layout: OPFS `graft/cas/<hh>/<sha256>` (the same content stored once, shared by several versions/apps with identical files), the IDB object stores `cas` (key sha256 → size, reference count) and `kv`. `put` computes SHA-256 first, then writes (inputs ≤ 32 MiB with a whole-block `crypto.subtle.digest`; larger Blobs with a built-in incremental SHA-256 (pure JS; WebCrypto's `digest` does not support incremental hashing) computed while reading; a `ReadableStream` is collected into a Blob first), writing to `cas/<hh>/<sha256>` with `ifNoneMatch: "*"`: the write itself is an atomic replacement, so objects in the store are always intact, and of concurrent identical puts only one writes while the other gets `existed: true`. Implementation: `contentStore()` is built on a domain, and the host side accesses `sys:<name>` through a data-plane session, so it works when storage is in the Worker too.
- Reference counting/GC of packages is maintained by the package store (01); the storage layer provides only primitives.

## 3.4 Storage backend abstraction

### 3.4.1 Two layers of abstraction

- **StorageBackend (the tree-level interface)**: the interface for Tauri/native/custom implementers, with the semantics "directories + files + a little metadata per node", addressed by path. Tauri can map it 1:1 to real directories at `appDataDir/graft/<domain>/...`.
- **WebObjectBackend (the built-in web implementation)**: internally not "a mirror of the OPFS directory tree" but "IndexedDB metadata + OPFS content objects", still implementing the tree-level interface outwardly. Reasons in §3.4.3.

```ts
// @graftweb/protocol (types) · @graftweb/host exports the interface for custom implementations
export interface StorageBackend {
  readonly kind: string;                 // "web-object" | "idb" | "memory" | "tauri" | ...
  readonly caps: BackendCaps;
  openDomain(id: DomainId): Promise<DomainStore>;
  deleteDomain(id: DomainId): Promise<void>;
  listDomains(): Promise<DomainInfo[]>;
  estimate(): Promise<{ usage: number; quota: number; persisted: boolean }>;
}

export interface BackendCaps {
  randomAccess: boolean;        // supports FileHandle random reads and writes
  atomicReplace: boolean;       // whole-file writes replace atomically
  atomicBatch: boolean;         // atomic commit of several operations (§3.7.3)
  blobRead: "native" | "copy";  // whether it can give a storage-backed Blob/File (zero-copy reads)
  crossContext: boolean;        // can be opened by several tabs/Workers at once (IDB: yes; Tauri: yes; Memory: no)
  externalChanges: boolean;     // storage may be modified outside Graft (Tauri native directories) → needs external watching/rescans
  persistent: boolean;
  maxFileSize?: number;
}

export interface DomainStore {
  stat(path: string): Promise<NodeInfo>;                     // ENOENT
  list(path: string, o?: { cursor?: string; limit?: number }): Promise<{ entries: NodeInfo[]; cursor?: string }>;
  mkdir(path: string, o?: { recursive?: boolean }): Promise<NodeInfo>;
  remove(path: string, o?: { recursive?: boolean }): Promise<void>;
  move(from: string, to: string, o?: { overwrite?: boolean }): Promise<NodeInfo>;
  copy(from: string, to: string, o?: { overwrite?: boolean }): Promise<NodeInfo>;
  readAll(path: string): Promise<Uint8Array | Blob>;
  writeAll(path: string, data: Uint8Array | Blob | ReadableStream<Uint8Array>,
           o?: WriteOptions): Promise<NodeInfo>;                // atomic replacement (caps.atomicReplace)
  open(path: string, mode: "r" | "rw", o?: { create?: boolean }): Promise<BackendFile>;
  batch?(ops: BatchOp[]): Promise<NodeInfo[]>;                  // caps.atomicBatch
  setMeta(path: string, meta: Record<string, string> | null): Promise<NodeInfo>;
  usage(): Promise<number>;
  watchExternal?(cb: (changes: ChangeRecord[]) => void): () => void; // caps.externalChanges
}

export interface BackendFile {
  readonly size: number;
  read(offset: number, length: number, into?: Uint8Array): Promise<Uint8Array>;
  write(offset: number, data: Uint8Array): Promise<number>;
  truncate(size: number): Promise<void>;
  flush(): Promise<void>;
  close(): Promise<NodeInfo>;
}

export interface NodeInfo {
  name: string; path: string; kind: "file" | "directory";
  size: number;            // 0 for directories
  mtime: number; ctime: number;   // ms
  etag: string;            // changes on every change of content/metadata (WebObject: inode number + generation)
  type?: string;           // MIME, optional
  meta?: Record<string, string>;  // small custom metadata (≤ 4 KiB per node)
}

export interface WriteOptions {
  ifMatch?: string;        // etag optimistic concurrency; mismatch → E_STORAGE_CONFLICT
  ifNoneMatch?: "*";       // create only if it does not exist
  createParents?: boolean;
  type?: string; meta?: Record<string, string>;
  sizeHint?: number;       // reserves quota for streaming writes
}
```

FsEngine (in the Worker, above the backend) is uniformly responsible for: authorization, path normalization, quota accounting (if the backend does not do it itself), generating watch events and broadcasting them across tabs, the session lifetime of handles/streams/locks, and normalizing error codes. Backends only need to implement storage itself, which lowers the bar for custom backends.

### 3.4.2 Capability detection and fallback

When the Storage Worker starts, it detects in order (the result is written into `host.storage.info()` and shown in the debugging panel):

1. `navigator.storage.getDirectory()` is available, and `createSyncAccessHandle` is available in the Worker → **WebObjectBackend(OPFS)**.
   - On WebKit, new objects are preferably written with `createWritable()` (billed by size), with SAH only for random writes (WebKit bills by capacity 2^k, per the WebPod project's OPFS quota measurements).
2. OPFS unavailable (old Safari, some privacy modes, Firefox private windows) → **IdbBackend**: contents stored in IDB in 256 KiB chunks.
3. IDB also unavailable/stuck (when WebKit's site data is corrupt it may never return, as the WebPod project also experienced; 10 s timeout) → **MemoryBackend**, with `info().persistent = false` and a `storage-degraded` event; on the app side `storage.persistent === false`.
4. The location of existing data takes precedence: if the IDB metadata shows a domain's contents are in OPFS and OPFS fails to open this time, **retry (250 ms × 20) and then fail with an error, rather than quietly switching to an empty new backend** (a lesson from an early version of the WebPod project: falling back to empty storage amounts to "data loss").

- Implementation: each IndexedDB database records the location of its contents when first opened (`counters.contents = "opfs" | "idb"`), and is opened only by the recorded location afterwards; a database whose contents are in OPFS, when OPFS refuses, retries per item 4 above and then reports an error. There is no SAH on the host's main thread, so `auto` chooses IdbBackend on the main thread; to use OPFS, run the engine in a Storage Worker with `createStorageService({ worker })` (entry point `@graftweb/host/storage-worker`). A host should always use the same way, or it stays with the location recorded first.

Tauri: users pass `createHost({ storage: tauriBackend({ root: "$APPDATA/graft" }) })` (consistent with 04 and the alignment table; the built-in web backends are `webObjectBackend()` (default) / `idbBackend()` / `memoryBackend()`). The Tauri backend can be implemented on the host's main thread (calling `invoke` into Rust), in which case the data-plane port connects to the FsEngine on the host's main thread; the interface is unchanged.

### 3.4.3 Why the web default is not "a mirror of the OPFS directory tree"

| | A. Mirror of the OPFS directory tree | B. IDB metadata + OPFS content objects (**recommended**) |
|---|---|---|
| Renaming directories | OPFS `move()` for directories is missing/incomplete in some engines, falling back to a recursive copy, O(n) and not atomic | Change one parent pointer, O(1), atomic |
| Atomic whole-file replacement | `createWritable` swaps on close in Chromium, not guaranteed by Safari/SAH; inconsistent across engines | Write a new object → switch inode.content in an IDB transaction, atomic in every engine |
| Atomic commit of several operations | None | A single IDB transaction suffices (§3.7.3) |
| Multiple tabs | OPFS SAH is exclusive; no transactions | IDB is multi-context with transactions by nature; no need for a "primary tab" proxy (compare WebPod's workspace, which needs a BroadcastChannel holder) |
| Listing directories/stat | One `getFile()` per entry (ms each) | One index range query |
| etag/MIME/custom metadata | Nowhere to store them | Fields of the node row |
| Quota of small files (WebKit) | ≥ 1 MiB per file (when written with SAH) | ≤ 64 KiB inlined into IDB, taking no OPFS file |
| Visibility for debugging | The tree is visible directly in devtools | Needs the host's debugging panel/export tool |
| External modification | — | Only Graft writes, so the metadata is always authoritative |

The cost of B is a somewhat more complex implementation and the need for garbage collection; the benefits are correctness (atomicity) and consistency across browsers. Native backends such as Tauri still use real directories in the style of A (native file systems have atomic rename themselves).

### 3.4.4 Data layout of WebObjectBackend

The IndexedDB database `graft-fs` (host origin):

| Object store | Key | Value | Index |
|---|---|---|---|
| `domains` | `domainId` | `{ id, rootIno, acl, quota, usage, created, backend }` | — |
| `nodes` | Compound key `[domainNo, n]` (both numbers; `domainNo` from the `domains` row, `n` auto-incremented within the domain; `ino` below means this pair, serialized as `<domainNo>.<n>`) | `{ domainNo, n, parent /* n of the parent directory */, name, kind, size, mtime, ctime, gen, type?, meta?, content? }` | `byParent: [domainNo, parent, name]` (unique; for listing directories and lookup by name) |
| `inline` | `contentId` | `Uint8Array` (file contents ≤ 64 KiB) | — |
| `objects` | `contentId` | `{ id, store: "opfs"|"idb", size, refs, state: "writing"|"live"|"doomed", created }` | `byState` |
| `chunks` (IdbBackend only) | `[contentId, index]` | 256 KiB `Uint8Array` | — |
| `journal` | Auto-incremented `seq` | The last N change records (for resending across tabs and replaying watches) | — |

OPFS: `graft/objects/<hh>/<contentId>`, where `contentId` is a random 128 bits (not a content hash: avoiding the CPU cost of hashing large files in full; deduplication is an optional optimization, see §3.11).

- The `content` field: `{ inline: contentId } | { object: contentId } | null` (empty file).
- etag = `<ino>-<gen>`, with gen++ on every commit of content or metadata.
- The write flow (whole file): ① record `state:"writing"` in `objects` → ② write the OPFS object (`createWritable` or SAH) and flush → ③ one IDB transaction: check ifMatch, update the node, mark the new object `live`, `refs--` on the old object (`doomed` when it reaches 0), update the domain's usage, append to the journal. A crash before ③ leaves a `writing` orphan, cleared by GC at the next start; after ③, the new content is complete.
- GC: `doomed` objects are deleted when no reader holds them (readers hold the shared Web Lock `graft:obj:<id>`, and GC probes with an `ifAvailable` exclusive lock). `byState` is scanned at startup and when idle.

## 3.5 The object-oriented API on the app side (@graftweb/app)

### 3.5.1 Entry points and the object model

`Directory` / `File` are **value objects**: they hold only `{ domain, path }` and a reference to the SDK session, can be created, compared and serialized at will, and **have no lifetime and take no host resources**; there is no "handle expired" problem. Passed to another app as a method argument/event payload, only `{ domain, path }` goes across: the receiver's SDK deserializes it and binds **the receiver's own** storage session, and every operation is checked against the receiver's authorizations (without authorization, `E_STORAGE_DENIED`) — passing an object cannot delegate access; lending a single file to another app goes through `graft.fs.share` of §3.13 D4 (a later phase). Only the `FileHandle` obtained from `open()` and streams are host-side resources that must be closed (supporting `await using` / `Symbol.asyncDispose`; the host reclaims them as a fallback when the instance disconnects).

```ts
import { connect } from "@graftweb/app";
const app = await connect();
const storage = app.storage;

const root: Directory = await storage.app();   // the root directory of app:<this app's appId>; the first call sets up the data-plane port
const contacts: Directory = await storage.shared("acme.crm/contacts"); // undeclared/unauthorized → E_STORAGE_DENIED

// paths and objects
const dir = root.dir("invoices/2026");          // sends no request
await dir.create({ recursive: true });
const f = dir.file("inv-0001.json");

// reads and writes (whole file, atomic replacement)
await f.writeJSON({ total: 42 });
await f.writeText("hello");
await f.write(transfer(bytes));                 // zero-copy: the same transfer() mark as for method calls (@graftweb/protocol, 02 §5.3); the caller's buffer is detached afterwards
await f.write(bytes, { transfer: true });       // equivalent shorthand (specific to the storage API, registered in §1 of the alignment table)
await f.write(blobFromInput);                   // Blob/File: the bytes do not pass through the app's JS
await f.write(readableStream, { sizeHint });    // streaming
const obj = await f.readJSON<Invoice>();
const txt = await f.readText();
const buf = await f.bytes();                    // Uint8Array (transferred to the caller)
const blob = await f.blob();                    // a storage-backed Blob (§3.6.3), suited to <img>/<video>/downloads
const rs = f.readStream({ offset, length });    // ReadableStream<Uint8Array>
const ws = await f.writeStream({ sizeHint });   // WritableStream<Uint8Array>, committed atomically on close, discarded on abort

// metadata and structural operations
const info = await f.stat();                    // NodeInfo
await f.exists();
await f.moveTo(root.dir("archive"));            // or f.rename("new.json")
await f.copyTo(contacts.file("x.json"), { overwrite: true }); // across domains: permissions on both domains needed; copied within the Worker, not through the app
await f.delete();
await dir.delete({ recursive: true });

// listing directories: async iteration, paged internally (1000 per page by default)
for await (const entry of dir.list()) {
  entry.kind === "file" ? entry.file : entry.directory;   // objects carrying NodeInfo
}
const all = await dir.entries();                // one array at once (small directories)
for await (const e of dir.walk({ filter: n => n.name.endsWith(".json") })) {}

// random access (SQLite-wasm, zip indexes, resumable transfers)
await using h = await f.open({ mode: "rw", create: true });
const part = await h.read(1024, 4096);
await h.write(0, header);
await h.truncate(8192);
await h.flush();

// optimistic concurrency
const { etag } = await f.stat();
await f.writeJSON(next, { ifMatch: etag });     // changed by someone else → GraftError("E_STORAGE_CONFLICT")

// atomic batch commit (§3.7.3)
await storage.batch(b => {
  b.write(dir.file("a.json"), jsonA);
  b.write(dir.file("b.json"), jsonB);
  b.delete(dir.file("tmp.json"));
});

// watching
const sub = dir.watch(changes => {/* ChangeRecord[] */}, { recursive: true }); // a Subscription, based on the event graft.fs.change (§3.10)
await sub.subscribed;                           // no read permission → rejects with E_STORAGE_DENIED
sub.onRevoked(err => {/* authorization revoked */});
sub();                                          // unsubscribe

// locks (across instances and tabs; across apps in shared domains)
await storage.lock("sync-job", async () => { /* exclusive critical section */ }, { mode: "exclusive", signal, timeoutMs: 10_000 });

// common options: every asynchronous storage method accepts a last parameter { signal?: AbortSignal; timeoutMs?: number } (same names and meanings as CallOptions of 02 §5.2);
// timeout E_TIMEOUT, abort E_ABORTED; unfinished writes are discarded on abort (not committed).

// quota and state
await storage.estimate();   // { domainUsage, domainQuota, originUsage, originQuota, persisted }
storage.persistent;         // whether the backend is persistent (false with the memory fallback)
```

### 3.5.2 Errors

The uniform `GraftError { code; message; detail?; hint? }` (appendix §4) is used; storage error codes are uniformly `E_STORAGE_*`, with the POSIX name given in `detail.errno` (for the `fs.promises` adapter layer and AI familiar with Node), and `detail.path` / `detail.domain` naming the object:

| code | errno | Meaning |
|---|---|---|
| `E_STORAGE_NOT_FOUND` | ENOENT | The path does not exist |
| `E_STORAGE_EXISTS` | EEXIST | Already exists (`ifNoneMatch:"*"`, mkdir without recursive, move without overwrite) |
| `E_STORAGE_NOT_DIR` / `E_STORAGE_IS_DIR` | ENOTDIR / EISDIR | Wrong type |
| `E_STORAGE_NOT_EMPTY` | ENOTEMPTY | Deleting a non-empty directory without recursive |
| `E_STORAGE_INVALID` | EINVAL | Invalid path/argument |
| `E_STORAGE_DENIED` | EACCES | No domain permission, or read-only |
| `E_STORAGE_BUSY` | EBUSY | The file is open rw elsewhere; a lock with `ifAvailable` failed |
| `E_STORAGE_CONFLICT` | — | `ifMatch` mismatch (optimistic concurrency conflict) |
| `E_STORAGE_QUOTA` | ENOSPC | `detail.reason: "domain-quota" \| "origin-quota"` |
| `E_STORAGE_CLOSED` | EBADF | Handle/port closed, authorization revoked, page entered the bfcache |
| `E_STORAGE_IO` | EIO | Backend error; `detail.cause` carries the original error name (such as `InvalidStateError`) |
| `E_STORAGE_UNSUPPORTED` | ENOTSUP | The backend lacks a capability (such as a backend without random writes) |

For brevity, the text below still refers to errors by errno name (such as ENOENT = `E_STORAGE_NOT_FOUND`).

### 3.5.3 Adapter layers (optional package `@graftweb/app-fs`)

To lower the bar for AI-generated code and existing libraries:

- A subset of `fs.promises` mapped onto the object API above (implemented: `createFs(directory)`, with readFile/writeFile/appendFile/readdir(withFileTypes)/stat/lstat/mkdir/rm/rmdir/unlink/rename/copyFile/access/exists/open; errors carry Node's `code`/`syscall`/`path`, with `cause` being the GraftError; `rename` overwrites the target as in Node; permissions and links are not supported);
- **SQLite** (package `@graftweb/sqlite`, with the official `@sqlite.org/sqlite-wasm` as a peer dependency): `openDatabase(sqlite3, file, { flushMs?, maxBytes?, readOnly?, snapshotBytes? })` returns a standard `oo1.DB`, plus `await db.flush()` and `await db.close()`.
  - Constraint: the VFS methods of the official build are synchronous, while Graft storage is asynchronous cross-process messaging; without cross-origin isolation (SAB + Atomics) a VFS call cannot wait. That is also why the official `opfs` VFS requires COOP/COEP, while `opfs-sahpool` puts the data into the app's own runtime origin (contrary to "data on the host side"). So the database is held **entirely in memory** (the whole file read in at open), and changes are **written behind, in order**.
  - **Memory limit** `maxBytes` (256 MiB by default; 64 MiB on phones, tablets and devices with ≤ 4 GiB of memory, see `defaultMaxBytes()`): a larger file at open reports `E_STORAGE_UNSUPPORTED` (`detail: { size, maxBytes }`), and SQLite gets `SQLITE_FULL` when writes exceed the limit while running.
    - Why: the database lives in the app's memory, with a peak of about the file size + growth headroom (≤ 16 MiB) + the SQLite page cache (about 2 MiB). On mobile browsers an app's iframe often shares a process with the host and other apps (Safari has no full site isolation, and Chromium on Android merges processes when memory is tight, 04 §SDK.8.1), and the system reclaims whole processes when memory runs low, losing the host and all apps together; iOS does not publish a limit for a single WebContent process. 64 MiB keeps one database a small part of the process budget on 2–4 GiB devices; desktop keeps 256 MiB.
    - Detection: with `navigator.deviceMemory` (Chromium, Android included; values clamped to 0.25–8) it is ≤ 4, the same as the host's small-device rule for `maxLiveInstances` (04 §SDK.8.1); otherwise `navigator.userAgentData.mobile` and the UA (Android, iPhone, iPad, Mobile; iPadOS reports as a Mac and is told apart by `maxTouchPoints > 1`). A larger database built on a desktop gets the error above when opened on a phone; the app can pass a larger `maxBytes`.
  - **Persistence lag**: a database ≤ `snapshotBytes` (16 MiB by default) at open is written atomically as a whole file after every sync (several commits merged into one write, with the journal never reaching disk); larger databases are written by page: the writes and truncations of each file between two syncs become one ordered operation (adjacent dirty pages merged into writes ≤ 64 KiB, written through an rw handle and then `flush`ed), with the rollback journal written whole before the pages it protects and deleted after them, so what reaches disk is always a prefix of SQLite's request sequence, equivalent to a power cut at that moment, recovered by SQLite's own journal. In both modes, committed transactions reach disk with a lag ≤ `flushMs` (50 ms by default) plus write time; `await db.flush()` waits for it. After a write fails, later operations are not written (otherwise it would no longer be a prefix), and the next sync reports `SQLITE_IOERR` to SQLite.
  - Concurrency: a non-read-only open holds an rw handle, exclusive across tabs (another tab gets `E_STORAGE_BUSY`); `{ readOnly: true }` opens a snapshot.
  - Measured (e2e, Storage Worker, inserting 10,000 rows in a transaction, querying after reloading the page): sqlite-wasm initialization 30–50 ms; in whole-file mode, open 13–24 ms, insert 90–130 ms, flush 13–29 ms, then 100 single-row transactions 0.1–0.4 ms each, with close (everything on disk) 19–56 ms; in page mode, insert 50–77 ms, and the write-behind of 100 single-row transactions takes 0.7–1.3 s at close (about 7–13 ms per transaction: three storage round trips for journal, pages and journal deletion); after reload, open 12–37 ms, query 1.4–26 ms (Chromium / Firefox / WebKit). Real Safari 27.3 (macOS, Apple Silicon, through safaridriver, 01 §13.1): initialization 21 ms; whole-file / page mode open 7 / 4 ms, insert 27 / 18 ms, page-mode close 225 ms; after reload, open 6–9 ms, query 1–3 ms. Safari on iOS 26 (Simulator, 01 §13.1): initialization 25 ms (iPad 106 ms); in whole-file / page mode insert 47 / 23 ms, closing in page mode 258 ms; after reload, query 2–7 ms.
  - Crash injection (e2e `tests/sqlite.spec.ts`, three engines, the storage engine in the Storage Worker and on the host page, once each): the app commits transactions one after another (each inserts 500 rows, rewrites pages scattered over the whole file and updates a counter row), with a `flush` every few commits; each round the test terminates the instance or closes the tab, alternately and at a different moment (the storage engine ends with it, so writing stops anywhere), and after reopening checks `pragma integrity_check`, that each transaction is all or nothing with no gaps, that the counter row equals the last transaction, and that every flushed transaction is there. All 8 crashes pass in every combination; in page mode 3–8 of the 8 stop in the middle of a commit (leaving a hot journal that SQLite rolls back on open), and whole-file mode never writes its journal. The same check on real Safari 27.3 (Storage Worker, 4 crashes per mode) passes: in page mode all 4 stop in the middle of a commit and are rolled back, in whole-file mode none; so does Safari on iOS 26 and iOS 18.6 (Simulator).
- Working with WebPod is not part of the Graft packages; it is given as an example of application-side integration (§3.13 D6).

## 3.6 Protocol (the data-plane port)

### 3.6.1 Setup

```text
App                      Host (main thread)                   Storage Worker
 │ call graft.fs.connect ─►│ identity from the Channel: {appId, instanceId} │
 │                         │ grants = private domain rw + authorized shared domains │
 │                         │ new MessageChannel() ──bind(port1,     │
 │                         │   {appId,instanceId,grants,limits})──►│ records the session
 │◄─ result {port2, domains, caps, limits} (port2 transfer) ─┤      │
 │════════════════ later fs requests go directly port2 ⇄ port1 ════════════════│
```

`graft.fs.connect` and `graft.fs.requestShared(name, access)` are built-in host methods (in the reserved namespace `graft.*`, 02 §4.4; unaffected by app allowlists, authenticated by the host itself).

### 3.6.2 Message format

The data plane uses compact requests/responses (not reusing the general method layer of 02, so as to optimize batching and streams specifically; but using the same error serialization format). The implementation's full types are `FsRequest` / `FsResponse` / `FsNotice` in `@graftweb/protocol`: whole-file `read` (optionally with offset/length)/`write`/`blob`, handles with `open` and `h.read|h.write|h.truncate|h.flush|h.stat|h.close`, streaming writes with `ws.open|ws.write|ws.close|ws.abort`, plus `stat|list|mkdir|remove|move|copy|setMeta|batch|estimate|lock|unlock|cancel`; pushes are `{ notice: "revoked" | "closed" }`. The sketch at design time:

```ts
type FsRequest =
  | { id: number; op: "stat" | "list" | "mkdir" | "remove" | "move" | "copy" | "readAll" | "writeAll"
             | "open" | "setMeta" | "batch" | "estimate" | "lock" | "unlock"
             | "readStream" | "writeStream";
      domain: string; path?: string; args?: unknown }          // ArrayBuffer/Blob/MessagePort go in transfer
  | { id: number; op: "h.read" | "h.write" | "h.truncate" | "h.flush" | "h.close"; h: number; args?: unknown }
  | { id: number; op: "cancel"; target: number };               // AbortSignal

type FsResponse =
  | { id: number; ok: true; value?: unknown }
  | { id: number; ok: false; error: GraftError }   // the uniform shape of appendix §4; storage error codes are E_STORAGE_*, detail: { errno, path, domain }
  | { op: "revoked"; domain: string } | { op: "closed"; reason: string };   // pushes (change notifications do not come this way, see §3.10)
```

- **Merging and pipelining**: several requests the SDK produces within the same microtask are merged into one `postMessage` (an array), and the Worker replies in batches likewise; requests can be pipelined concurrently (64 concurrent per port by default; the excess is queued in the SDK).
- `writeAll/readAll` smaller than **256 KiB** go as a single message (with the data transferred); larger ones go through streams automatically (§3.6.3). The basis for the threshold: the one-off memory peak of structured cloning/IPC of a single message stays controllable, and no extra port round trip is needed.

### 3.6.3 Large files, streams and zero-copy

**Browser constraints (the basis of the design)**

- `ArrayBuffer` transfer: within a process (Workers of the same agent cluster) it is true zero-copy; **across processes** (under site isolation a cross-site iframe is usually in another renderer process) the browser copies the bytes into IPC — transfer still saves the clone on the JS side and the sender keeping memory, but physically there is one memcpy (at GB/s).
- `SharedArrayBuffer` can only be shared within one agent cluster, not between cross-origin iframes and the host, and needs COI — **not used as a storage channel**.
- Transferable `ReadableStream`: supported by Chromium and Firefox; **not by Safari** (as of writing) → cannot be the only solution.
- Structured cloning of `Blob/File` passes them **by reference** (blob handles in the browser process), without copying bytes even across processes; the `File` returned by OPFS `getFile()` is backed by the file on disk.

**Approach**

1. **PortStream (all browsers)**: the read stream `rs.open` and the write stream `ws.open` each carry a new `MessagePort`, and the bytes travel as the PortStream of 02 §8.1 (chunks ≤ 1 MiB and transferred, credit window 4), with standard `ReadableStream/WritableStream` at both ends; after a write stream's bytes have flowed, `ws.close` commits atomically, and `abort` discards; the Worker prefetches one window when reading. Chunks the app gives the write stream are copied before sending (PortStream transfers the buffers it sends, and the writer may reuse them). When a session ends, all unfinished streams end. The first version used request pipelining on the data plane (sequences of `h.read` / `ws.write`), which measurements showed to be limited by round-trip latency (§3.11); `ws.write` is kept for compatibility.
2. **Zero-copy Blob reads**: `f.blob()` on WebObjectBackend returns the `File` of OPFS `getFile()` (passed by reference through the port). The app can `URL.createObjectURL` it for `<video>` and `<img>` (the browser reads from disk on demand and supports seeking), or read it itself with `blob.stream()`/`slice()`; **the bytes never pass through the JS of the host or the Worker**. Note: that File is a snapshot, and reading it after the file is rewritten gives `NotReadableError`. Whole-file writes always write a new object, and an old object replaced or deleted is kept for a grace period (30 s by default) before reclamation, during which Blobs already handed out remain readable; an app that needs to hold one longer should copy it itself (`new Blob([await blob.arrayBuffer()])`).
3. **Zero-copy Blob writes**: when the app passes a `Blob/File` (such as from `<input type=file>`, drag and drop, or fetch's `response.blob()`), only the reference goes across, and the Worker writes it into OPFS with `blob.stream().pipeTo(writable)`.
4. **Native transferable ReadableStream (optional optimization)**: enabled by the communication layer when feature detection passes on both sides (02 §8.2) (not supported by Safari), off by default; the storage layer does not handle it separately.
5. **Random-access `FileHandle`**: `h.read(offset, length, into?)` can take the caller's `Uint8Array` (transferred over, filled, and transferred back), avoiding allocations on every call; in the Worker, reads and writes use SAH (synchronous, fastest), and adjacent small writes are merged into one SAH call (WebPod project measurements: each SAH call ~0.5 ms; 1024×4 KiB written one by one 494 ms vs merged 14.5 ms).

## 3.7 Concurrency, atomicity and locks

### 3.7.1 Semantics of single operations

| Operation | Guarantee |
|---|---|
| `writeAll` / closing a `writeStream` | Atomic replacement: readers see the old content or the complete new content; the same after a crash |
| `move` (file or directory, same domain) | Atomic, O(1); a move across domains = copy + delete (not atomic, as the API documentation states, with the return value marked `atomic:false`) |
| `remove recursive` | The metadata detaches the whole subtree in one transaction (for subtrees of more than 1000 nodes: in the same transaction the subtree's root is hung onto a recycle area unreachable by any path (parent node number -1), so it disappears at once outwardly and a `delete` is emitted; then a background job deletes 500 nodes per transaction, with the domain's usage dropping along; the sweep at startup continues recycle areas not finished) |
| `mkdir recursive` | One transaction |
| `FileHandle` writes | Not atomic (as in POSIX); durable after `flush()`, which, like fsync, commits size/mtime/etag to the metadata (`stat`/reads elsewhere see it from then on, and the size does not roll back after a crash); `close()` commits too |

### 3.7.2 FileHandle open modes and multiple writers

- `"r"`: can be open in several places at once (across instances and tabs). The implementation is bound by OPFS: the SAH of the default mode is a global exclusive lock, and `getFile()` gives a snapshot (if the file is rewritten afterwards, reading that snapshot gives `NotReadableError`). Therefore:
  - When the file has **no** rw holder: Chromium 121+ uses `createSyncAccessHandle({ mode: "read-only" })` (several can coexist, but they exclude readwrite; support is judged by the handle's `mode` property — Firefox ignores the option and gives an exclusive handle, which is closed at once in favor of `getFile()`). So that readers do not block writers, readers holding read-only handles also hold the shared Web Lock `graft:sah:<object>`; an rw open takes that lock with `steal: true`, a reader whose lock is stolen closes its read-only handle and switches to reading with `getFile()`, and the writer retries on `NoModificationAllowedError` at 25 ms intervals for at most 1 s (e2e: an rw open succeeds while another tab holds an r handle, and the reader then reads the new content); other engines use `getFile()` and cache that `File`, refreshing it on `NotReadableError`;
  - When there **is** an rw holder elsewhere: every `read` does `getFile().slice(offset, offset+length)` afresh, reading the content of the other side's last `flush`; the semantics are **non-consistent snapshots** (several reads of the same r handle may see different versions), and apps needing consistency use `storage.lock` or whole-file reads;
  - While the rw holder has a SAH open, `getFile()` elsewhere reads normally (measured by e2e on Chromium and Firefox; it reads the content of the holder's last flush).
  - Whole-file writes (copy-on-write new objects) do not have this problem: readers hold the old object until they finish reading.
- `"rw"`: **only one rw handle per file, globally** — the Worker takes the Web Lock `graft:file:<domain>:<ino>` (exclusive); opening it elsewhere → waits by default (cancelable with `signal`), and with `{ ifAvailable: true }` gets `EBUSY` at once. Web Locks are released automatically when a tab closes/crashes, with no heartbeat needed. Note that Web Locks do not allow `ifAvailable` and `signal` together (`NotSupportedError`); the implementation uses signal when waiting (giving up the wait when the session ends), and no signal in immediate mode.
- Reason: OPFS SAH is exclusive in Chromium itself; and even where a backend allows it, random writes by several writers are almost always a bug. Applications that really need concurrent writes use `storage.lock` + whole-file writes, or a design with separate files.
- Whole-file writes take no lock; the last committer wins; when "read-modify-write" must be safe, use `ifMatch` optimistic concurrency (recommended for scenarios with several apps on a shared domain, such as two mini-apps changing the same configuration at once).

### 3.7.3 Atomic batch commit `storage.batch`

For the WebObject/IDB backends: all new contents are first written as `writing` objects, then **one IDB transaction** checks all preconditions (ifMatch) and switches all nodes — either everything takes effect or nothing does. Use: an app's "consistent saving of several files" (index + data), without writing its own WAL. When the backend has `caps.atomicBatch=false` (such as Tauri's native directories), FsEngine does its best with "a staging directory + renames one by one", and marks the return value `atomic:false`. Limits: ≤ 1000 operations and ≤ 256 MiB of new content per batch (IDB transactions that are too large tend to fail).

### 3.7.4 App-level locks `storage.lock(name, fn, opts)`

- Implemented with Web Locks of the host origin, named `graft:applock:<domain>:<name>`, so the scope of a lock is the "storage domain": locks of a private domain are mutually exclusive among all instances/tabs of the same app; locks of a shared domain among all apps with permission (rw permission on that domain is required).
- The Worker holds the lock on the app's behalf; it is released when the callback ends, `signal` aborts, or the instance disconnects. In case disconnection detection lags, if the lock holder does not release within `maxHoldMs` (unlimited by default, configurable), the host can release it forcibly and notify.
- The app-side API is callback-style (as `navigator.locks.request`); `acquire()` returning `{ release() }` is provided as well, for crossing asynchronous boundaries.

## 3.8 Multiple tabs

When the same host is open in several tabs, each tab has its own Storage Worker, and there is **no "primary tab"**:

- **Metadata is authoritative in IndexedDB**, and IDB transactions are serialized across contexts, consistent by nature; this is one of the main reasons for choosing scheme B of §3.4.3 (were the metadata in memory + a log, there could be only a single writer, with other tabs going through the holder as a proxy, which is complex and has a takeover window — as the WebPod project's workspace does).
- **Change notifications across tabs**: every committing transaction appends to `journal` (an auto-incremented seq), and after commit `{seq, records}` is broadcast on `BroadcastChannel("graft:fs")`; Workers of other tabs deliver them to local watches on receipt. When a gap in seq is found (a lost broadcast, a page that was frozen), the missing ones are read from `journal`; the journal keeps only the last 10,000 entries/24 h, and when the gap cannot be filled, watchers get `overflow` and rescan.
- **Cache invalidation**: the stat/list caches in the Worker are invalidated by the broadcast records.
- **Random writes**: `rw` handles are mutually exclusive across tabs through Web Locks (§3.7.2); another tab can read with `r` at the same time, with non-consistent snapshot semantics (see the r handle implementation of §3.7.2).
- **bfcache**: when a page enters the bfcache (`pagehide persisted`), the Worker closes all SAHs and releases its locks (iOS Safari freezes pages together with their locks and SAHs, blocking other tabs — as the WebPod project experienced), and reopens them after `pageshow`; unclosed `FileHandle`s on the app side get `E_STORAGE_CLOSED` and must be reopened (the SDK can optionally reopen `r` handles automatically).
- Tauri/native backends: several windows share the same native directory; locks use Web Locks (within the same WebView process) or locks provided by the backend.

## 3.9 Quotas

**Two layers**: the browser's total quota for the host origin (shared by all apps) + Graft's quota per storage domain.

- **Domain quotas**: sources in order of precedence: set by the host (`host.storage.domain(id).setQuota()`) > the manifest's `storage.quota` (a requested value, decided by the host) > the default `createHost({ policy: { storageQuota: { app: 100 * MiB, shared: 500 * MiB } } })` (same name as in 04). A manifest's request is granted up to `storageQuota.maxRequest`, which defaults to `app`: an app cannot get more space than the default on its own, only when the host raises `maxRequest`. A derived appId (draft) has its own private domain `app:<appId>--draft-<n>`, with the same default quota as app, and does not read or write the released version's private domain (so that drafts do not damage production data; when needed the host can copy seed data). The host can show the requested value to the user at install time.
- **Accounting**: a domain's usage is updated within the committing transaction together with the content change (so it never drifts); usage = content bytes (inline + objects) + a fixed overhead per node (estimated at 256 B). Streaming writes reserve per `sizeHint`, and without a hint reserve once every 4 MiB of growth; beyond the quota they get `ENOSPC(domain-quota)` and the stream is aborted.
- **Origin quota**: `navigator.storage.estimate()`; the host calls `navigator.storage.persist()` on the user's first interaction (the host SDK provides `host.storage.requestPersistence()`, since Chromium decides by site engagement, Firefox shows a prompt, and Safari differs again). `QuotaExceededError` maps to `ENOSPC(origin-quota)`. Measured on Safari 27.3: the host page's origin quota is 78643 MiB, `persisted()` false by default; an app's third-party iframe gets only 1/10 of it (01 §9.1). Safari on iOS 26 and 18.6 (Simulator): the host page 39322 MiB, the iframe again 1/10.
- **WebKit billing traps** (WebPod project measurements): files written with SAH are billed by capacity (≥1 MiB, rounded up to a power of 2), and truncation/deletion does not give it back while the page is alive; `createWritable` is billed by byte; iOS 18 has no `createWritable`. Responses:
  1. Files ≤ 64 KiB are inlined into IDB (creating no OPFS file);
  2. Whole-file writes prefer `createWritable`;
  3. Only random-access `rw` handles use SAH; on WebKit, SAH files are pre-`truncate`d to (2^k - 1) so as not to cross into the next tier (the WebPod project's approach);
  4. The domainUsage of `estimate()` reports **logical bytes**, and the host's debugging panel reports the origin's physical usage separately, to avoid misleading.
- **Detecting clearing by the browser**: the host writes a `graft-storage:seen` mark into its own localStorage (the WebPod project's approach); if at startup IDB is empty but the mark exists → `host.storage.on("lost")`, prompting the user/restoring from a backup. The mark only helps while localStorage survives: eviction under storage pressure and clearing only IDB/OPFS are reported; Safari's 7-day cap clears **all** script-writable storage (IndexedDB, localStorage, OPFS, the SW and its caches; cookies written by script live 7 days at most too), so the mark goes with the data and the start looks like a first start: nothing is reported (the e2e `storage.spec.ts` and run.mjs's itp group pin both outcomes). Nothing on the client outlives it; a host that needs to know there should be data keeps that on its own server (for example the apps installed and the last export under the signed-in account), and guides the user to add the host to the home screen (exempt from the 7-day cap) and to export regularly (§3.12).

## 3.10 Change notifications (watch)

- **Event source**: FsEngine generates a `ChangeRecord` after every commit:
  ```ts
  interface ChangeRecord {
    seq: number; domain: string;
    type: "create" | "modify" | "delete" | "move" | "overflow";
    path: string; oldPath?: string;       // move
    kind: "file" | "directory";
    etag?: string; size?: number;
    by: Source | { kind: "external" };   // Source = { kind: "host" } | { kind: "app", appId, instanceId } (alignment table §3); apps can use it to ignore their own changes
  }
  ```
- **Transport: reusing the event mechanism** (02 §6.5). The host's built-in event source `host.defineEvent("graft.fs.change", { match(filter, payload, sub) })`, with subscriptions carrying an opaque filter `{ domain, path, recursive }`; the host filters per subscription and **delivers targeted** to matching instances; without subscriptions nothing is generated or forwarded (consistent with the on-demand forwarding of 02 §6.5). On the app side, `dir.watch()` / `file.watch()` are only wrappers of `on("graft.fs.change", filter)`, and the React binding `useStorageFile` relies on `file.watch()` (not on the event name directly).
- **Path**: after committing, the Storage Worker hands records to the host's main thread in batches (one postMessage per batch, same process, ~0.05 ms); the main thread emits one event **per domain**, sending it with `emit(..., { to })` only to instances whose authorization table has that domain (the Router calls match only for subscriptions with a filter, so leak prevention does not depend on match), and match then filters by each subscription's filter. Compared with pushing directly on the data-plane port, this adds one hop within the process, but changes are already batched every 30 ms, so the cost is negligible; in exchange there is one uniform mechanism (host code, apps and the React binding all use the same event).
- **Subscription checks**: when `graft.fs.change` is subscribed, the host checks that filter.domain is in that instance's authorization table (at least r), and refuses the subscription otherwise (`sub.subscribed` rejects); on ACL revocation or uninstall, the host revokes the subscriptions concerned (`sub.onRevoked(fn)` fires). The event layer gives `E_ACCESS_DENIED`, which the app SDK maps uniformly to `E_STORAGE_DENIED` (`detail.domain`) for storage watches, consistent with other storage operations.
- **Merging**: consecutive modifies of the same path are merged; changes are pushed in a batch within 30 ms of the first, then at most one batch every 30 ms, or at once when 4096 accumulate (WebPod project measurements: 20,000 writes went from 40,000 callbacks down to ~280). The payload is `ChangeRecord[]`.
- **Across tabs**: changes from other tabs reach this tab's Worker through BroadcastChannel (§3.8) and enter the local event source the same way; when a `seq` gap cannot be filled, `{ type: "overflow" }` is delivered and the app should list again.
- **External changes**: backends with `caps.externalChanges` (Tauri native directories) report through `watchExternal`, and FsEngine generates the same records (`by: { kind: "external" }`).

## 3.11 Resource and performance analysis (order-of-magnitude estimates)

Basis: the WebPod project's measurements on Chromium/Firefox/WebKit (about 0.5 ms per OPFS SAH call; create+write of an inline small file on the order of 1 ms; `removeEntry` 0.7 ms per file, 6.9 ms on Firefox), common IndexedDB transaction latencies (Chromium 0.3–2 ms, Firefox 1–5 ms, Safari 0.5–3 ms), and cross-process `postMessage` round trips of 0.05–0.3 ms. These must be calibrated with benchmarks during implementation (suggested benchmarks at the end).

| Scenario | Path | Estimated latency | Throughput/notes |
|---|---|---|---|
| `stat` / `list` of a small directory (cache hit) | App→Worker→App | 0.1–0.4 ms | Dominated by IPC |
| `stat` / `list` (cache miss) | + an IDB read transaction | 0.5–3 ms | A `list` page of 1000 entries ~2–10 ms |
| Small file write (≤ 64 KiB, inline) | + an IDB write transaction (durable flush) | 1–5 ms | 200–1000 per second sequentially; concurrent pipelining + transaction merging (independent writes within the same 5 ms window merged into one transaction) can reach thousands per second |
| Medium file write (64 KiB–256 KiB) | `createWritable` + an IDB transaction | 3–10 ms | Opening + closing `createWritable` is the main cost |
| Large file sequential read/write | Data-plane stream, 1 MiB chunks, window 4 | First chunk 1–5 ms | Expected 200–800 MB/s (limited by OPFS and one cross-process copy); zero-copy Blob reads can reach disk speed. Measured (Playwright headless browsers, host page ↔ Storage Worker, 16 MiB streaming write / `bytes()` read): Chromium OPFS 74 / 25 ms, Firefox OPFS 49 / 51 ms, WebKit (no OPFS in headless contexts, falling back to IDB) 68 / 63 ms, i.e. 200–600 MB/s; a cross-process app iframe adds one IPC copy |
| Random 4 KiB read (rw handle) | Port + SAH | 0.2–0.8 ms | SQLite-like load: several random reads per query; a 64 KiB read cache + write merging on the SDK side is advised |
| Directory rename (any size) | One IDB transaction | 1–5 ms | Scheme A would need an O(n) copy |
| Deleting a subtree of 10k files | Moved to trash + background deletion | < 50 ms in the foreground | In the background: `removeEntry` of ~7 s on Chromium, ~70 s on Firefox (only for OPFS objects; inline files only delete IDB rows, much faster) |

**Measured (full stack)**

Environment: Playwright 1.49 headless browsers (Chromium 131, Firefox 132, WebKit 18.2), Linux x86-64; host page `localhost`, runtime origin `<key>.localhost` (one site per app), the real `createHost` + app SDK, a minimal app. Command `npm run bench` (`packages/e2e/bench/`, results in `bench/results/*.json|md`). Firefox and WebKit coarsen `performance.now()` to 1 ms on pages that are not cross-origin isolated, so a 0 of theirs in the tables means < 1 ms.  The app accesses storage through the data plane from its iframe; "page" = the engine on the host's main thread (IndexedDB backend), "Worker" = the engine in the Storage Worker (OPFS on Chromium/Firefox; Playwright's headless WebKit context has no OPFS and falls back to IndexedDB). Small files: 10,000 on Chromium, 3000 elsewhere.

| Measurement | Chromium page / Worker | Firefox page / Worker | WebKit page / Worker |
|---|---|---|---|
| 1 KiB file writes, 32 concurrent (per second) | 1248 / 1223 | 1063 / 1129 | 1119 / 952 |
| 1 KiB file sequential writes (ms each) | 1.8 / 1.7 | 1.9 / 1.8 | 2.0 / 2.3 |
| Reading back all small files (ms, 32 concurrent) | 2433 / 2531 (10,000) | 1641 / 1082 | 472 / 532 |
| Listing the directory (ms) | 146 / 158 (10,000 entries) | 94 / 587 | 43 / 38 |
| 100 MiB streaming write / read (MB/s) | 31 / 440 · 114 / 240 | 68 / 196 · 313 / 332 | 178 / 504 · 185 / 426 |
| `blob()` of a 100 MiB file (ms) | 253 · 148 | 384 · 3 | 530 · 541 |

Before the improvements (the same benchmarks, first implementation): concurrent small file writes 553–828 per second; 100 MiB streaming write / read in the Worker: Chromium 102 / 140, Firefox 121 / 227, WebKit 186 / 400 MB/s. The improvements:

1. **Group commit** (optimization 2 of §3.11): small file writes to the same domain that arrive while the previous transaction is in progress are merged into the next transaction and committed together (at most 64 per group; the first does not wait, so sequential write latency is unchanged); if any one in a group fails (conflict, quota), the whole group is retried one by one, without affecting each other. Concurrent writes rose to 950–1250 per second; what remains is the data-plane round trip and engine processing of each write.
2. **Storage streams switched to PortStream** (item 1 of §3.6.3): read and write streams each open a MessagePort, with chunks transferred and a credit window of 4; on the Worker side, reads prefetch one window (reading the backend concurrently), and the writing end queues one window. Reads improved 1.1–2.3 times (Chromium page IDB 78 → 440 MB/s).
3. **Merging backend writes**: OPFS `createWritable` writes 4 MiB at a time (each write is a call into the browser process); IndexedDB contents use one transaction per 1 MiB (formerly one per 256 KiB chunk). On Chromium, larger transactions (4–16 MiB) write faster (77–104 MB/s) but slow later reads down to 44–72 MB/s, so 1 MiB was chosen. Firefox's OPFS writes rose to 313 MB/s.

Conclusions:

- The write path is now limited by the backends themselves (about 110 MB/s for Chromium's OPFS `createWritable`, about 30–180 MB/s for IndexedDB), and the read path runs at 240–500 MB/s; PortStream itself can reach 0.4–1.8 GB/s (02 §9.6), so it is not the bottleneck.
- `blob()` is passed by reference on Firefox OPFS (3 ms, independent of size); Chromium OPFS's `File` takes about 150 ms per 100 MiB across processes; the IndexedDB backend needs a copy (0.25–0.55 s per 100 MiB).

Real Safari 27.3 (macOS, Apple Silicon, through safaridriver, 01 §13.1; 3000 small files): OPFS is available in the Storage Worker (WebObjectBackend); the page uses IndexedDB. Page / Worker: 1 KiB files written 32 at a time 3158 / 3492 per second, sequential writes 0.7 / 0.7 ms each, reading all back 284 / 316 ms, listing 19 / 20 ms; 100 MiB streaming write / read 258 / 1978 · 462 / 2834 MB/s; `blob()` of a 100 MiB file 98 · 1 ms (the OPFS `File` is passed by reference, as on Firefox); 16 MiB write / read in the Worker 45 / 14 ms. The machine differs (Apple Silicon against Linux x86-64), so do not compare item by item with the table above; the substantive difference from Playwright WebKit is that the Worker has OPFS.

Safari on iOS 26 (Simulator, 01 §13.1; iPhone 17 Pro, iPad Pro 13-inch in parentheses): OPFS in the Worker too (WebObjectBackend), IndexedDB on the page. Page / Worker: 1 KiB files, 32 concurrent writes 3226 / 3282 (1523 / 1696) per second, sequential writes 0.7 / 0.7 ms each, reading all back 291 / 302 ms, listing 20 / 19 ms; 100 MiB streamed write / read 169 / 1104 · 414 / 1362 MB/s (86 / 454 · 435 / 1192); `blob()` of a 100 MiB file 267 · 2 ms; 16 MiB write / read in the Worker 59 / 27 ms. iOS 18.6 (iPhone 16 Pro, Worker): small-file writes 2757 per second, 100 MiB streamed write / read 576 / 1104 MB/s. The Simulator runs on the Mac, so the numbers are optimistic; a device (memory and heat above all) needs measuring on its own.

**Memory**

- Storage Worker: a baseline of 2–5 MB (JS heap + IDB connections); each stream in flight ≤ window × chunk = 4 MiB (≤ 8 MiB for both sides); by default ≤ 8 concurrent streams, ≤ 256 handles and ≤ 64 watches per port → worst case ~32–64 MiB per instance, normally < 1 MiB.
- Metadata is **not kept resident in memory** (by comparison: fully resident, 100k files take about 20 MB); only hot spots are cached: an LRU of 10k nodes ≈ 2–3 MB.
- App-side SDK: value objects are extremely light; `list()` iterates asynchronously with paging, avoiding loading large directories at once.

**Disk**

- An IDB row per node of ~200–400 B (including indexes) → 100k files ≈ 30–40 MB of metadata.
- Inline threshold of 64 KiB: IDB stores small values efficiently, and on WebKit this avoids the ≥ 1 MiB per file SAH billing; the cost is IDB growth, and for domains with >50k small files, introducing "pack files" later (the WebPod project's approach to packing small files) is advised as an optimization.

**Optimizations**

1. The data plane connects directly to the Worker (adopted), with zero involvement of the host's main thread.
2. Request merging (microtask batches) + merging independent small writes into a single IDB transaction (group commit: implemented as "those arriving while the previous transaction is in progress are merged into the next", at most 64, with no waiting window; measurements above).
3. Zero-copy Blob reads and writes (adopted); media such as `<video>` use object URLs directly.
4. The runtime origin's SW provides `/__graft/fs/<domain>/<path>` URLs (the SW needs a data-plane port, see 02 §3.4), so that `<img src>`, CSS `url()` and Range requests can reference stored files directly, sparing the app a manual `blob()` + objectURL — listed as optional, see §3.13 D5.
5. Optional content deduplication (by SHA-256, only for writes ≥ 1 MiB with an explicit `{dedupe:true}`), for duplicate content such as app packages/attachments.
6. A read cache on the SDK side: caching small file contents by etag (off by default, enabled with `{cache: "etag"}`), invalidated together with watch.
7. Deleting large subtrees in the background (adopted).

## 3.12 Issues and risks to consider

| Risk | Impact | Response |
|---|---|---|
| The browser clearing the host origin's storage (the user clearing site data, eviction under storage pressure) | All app data lost | `persist()`; loss detection (§3.9); host-side export/backup API (`host.storage.export(domain) → ReadableStream(zip)`); remote sync in a custom backend |
| Safari's 7-day cap on script storage for first-party sites (hosts used infrequently, not home-screen web apps) | All app data cleared; the loss detection's mark is cleared with it, so nothing is reported (§3.9) | A server-side record that there is data + periodic export reminders; the host guides users to install it as a PWA/home-screen app (exempt); or a custom sync backend (§3.13 D7); native shells such as Tauri are unaffected |
| WebKit storage calls never returning | The host hangs | Every backend call has a timeout (10–15 s); on timeout, degrade and report |
| OPFS occasionally refusing SAH (Safari under load) | Open fails | Retry 250 ms × 20; never quietly fall back to an empty backend |
| Squatting on/snooping at shared names | Data leaks | Declaration + policy + ACL; namespaces bound to appId prefixes |
| A malicious/runaway app filling up storage | Affects the host and other apps | Domain quotas; per-port limits on concurrency/handles/streams; the host can pause a port |
| An app holding a lock forever / an instance hung | Other instances blocked | Released when the instance disconnects; `maxHoldMs`; the host's debugging panel can force a release |
| bfcache/iOS freezing a page holding locks and SAHs | Other tabs blocked | Released on `pagehide` (§3.8) |
| Large IDB transactions failing | batch fails | Batch size limits; object data written outside the transaction, which only switches metadata |
| An OPFS `File` snapshot unreadable after a rewrite | `blob()` errors while in use | Documented; `snapshot:true`; rewrites go to new objects (old objects are not deleted while readers hold their locks, so Blobs stay valid — a side benefit of scheme B) |
| Tauri native directories being case-insensitive (macOS/Windows) | Two names differing only in case collide | Graft semantics are defined as case-sensitive + NFC; the Tauri backend reports `EEXIST` on a collision and `caseInsensitive` in caps |
| Apps using runtime origin storage as their main storage | Third-party partitioning, ITP clearing, loss on version switches/reinstalls; the host can neither back it up nor apply quotas or sharing | Hints in templates, `llms.txt` and the static checks of `validate` (04 §SDK.7); the SDK provides no wrapper for runtime origin storage |
| move/copy across domains not atomic | A failure midway leaves two copies/half a copy | Returns `atomic:false`; the target is cleaned up on failure |

### 3.12.1 Protections in the implementation (security review)

Requests on the data-plane port come from untrusted app code, and the engine checks each one (attack-style tests in `packages/host/test/storage-attacks.test.ts`):

- **Authorization**: every request first checks the domain authorization bound to the port, then a lease covering the path; the authorization table is looked up by own properties ("domains" like `constructor` or `__proto__` never hit the prototype); `sys:` domains are never granted to apps; both ends of `move/copy` and each operation of `batch` are checked separately; `estimate` and `lock` need a domain authorization; borrowed paths cannot be lent on.
- **Paths**: normalization rejects `..`, `.`, empty segments, NUL and backslashes; nothing outside the domain root can be expressed.
- **Request bodies**: `offset/length/size` must be non-negative safe integers; written data must be a `Uint8Array`/`Blob`.
- **Size of a single request**: one `read`/`h.read` at most 16 MiB (larger files go through streams), one write request at most 64 MiB — otherwise a single request could make the Storage Worker allocate arbitrarily large memory.
- **Quotas**: the uncommitted growth of rw handles is reserved jointly per domain (all open rw handles of a domain together may not exceed the remaining quota, computed from the usage at the last commit), so that several handles cannot each take up all the remaining space; whole-file writes, batches and uploads check again within the committing transaction.
- **Resources**: each session has limits on requests in flight, open handles (256), write and read streams (8 each) and locks held (256); beyond them, `E_STORAGE_BUSY`.
- **Change events**: `graft.fs.change` is in the reserved namespace, so apps can neither emit nor register it; it is delivered only to instances authorized for the domain, and borrowers receive only records under the leased path.
- Known, accepted risks: the data-plane port is a bearer capability, so if an app hands it to another document itself, that document gets its access (equivalent to the app forwarding on its behalf); the `BroadcastChannel("graft:fs")` within the host origin can be written only by the host origin's code (the host is the trust domain); creating shared domains by namespace trusts appId prefixes, and appIds come from manifests the host installs — a host installing apps of unknown origin should use the `"acl"` policy for organization namespaces and create those domains in advance itself.

## 3.13 Design decisions

These were open questions, all adopted with the recommended solution:

- **D1 Private domains on uninstall**: by default moved to the host's "uninstalled" area and kept for 30 days (configurable in `createHost`, 0 = delete at once), recoverable by reinstalling the same appId; the host's management UI can clear it at once; `uninstall(appId, { deleteStorage: true })` deletes at once (04 §SDK.3.3).
- **D2 Default policy for shared domains**: `policy.sharedStorage` defaults to `"acl"`, and shared domains not declared in the manifest are always refused; only apps whose appId prefix matches the namespace can **create** a shared domain; intranet scenarios where all apps are trusted can set `"declared"`.
- **D3 Quotas of shared domains**: counted against the shared domain itself (a separate quota, `policy.storageQuota.shared` by default), not against any app's private quota; the host can set a limit for each shared domain separately.
- **D4 Temporary authorization across apps** (lending a file or directory to another app): implemented as the built-in host methods `graft.fs.share` / `graft.fs.borrow` / `graft.fs.revokeShare`:
  ```ts
  // lender A
  const lease = await app.storage.share(dirOrFile, { to: "com.acme.b", access: "r" | "rw", ttlMs?: 600_000, persistAcrossNavigation?: false });
  // lease: { id, domain, path, kind, access, from, to, expiresAt }, structured-cloneable; A hands it to B through a method call or an event
  await lease.revoke();                       // or app.storage.revokeShare(lease.id)
  // borrower B
  const f = await app.storage.borrow(lease);  // File | Directory, bound to B's own session
  (await app.storage.session()).onLeaseRevoked((id) => { /* the lease has ended */ });
  ```
  - The host checks: A holds at least the lent permission on the domain (only domain authorizations can be lent; borrowed ones cannot be lent on), the target app is installed, the node exists, and `policy.shareStorage?(req)` does not refuse (allowed by default: the data is A's). Leases live only in memory and are not written into ACLs; they end when A revokes, when they expire (`ttlMs`, at most 7 days), or when the session A lent from ends (the document disappears); with `{ persistAcrossNavigation: true }` they are counted per instance: kept when A reconnects after a full-page navigation, ending only when A's instance has been gone for more than 10 s. All of B's instances (including those connecting later) get it.
  - The engine authorizes by "path lease": only the leased path itself (a file) or its subtree (a directory) is allowed; both ends of `move/copy` and each operation of `batch` must be within the authorization; `estimate` and `lock` need a domain authorization. On revocation, B receives `{ notice: "lease-revoked" }`, and handles, read streams and write streams opened through that lease are closed (write streams discarded).
  - Change notifications: delivered to the borrower separately, with records filtered by the leased path, so other paths in the domain are invisible.
- **D5 The runtime origin's SW serving stored files by URL directly**: an optional capability `"storage": { "serve": true }`, off by default (to avoid accidental exposure through storage paths referenced by any third-party script in the app); a big benefit for media apps. It depends on the SW getting a data-plane port (the additional ports of 02 §3.4), in the same phase as 01's pulling on demand (a later phase).
- **D6 Relationship with WebPod**: Graft does not depend on WebPod and provides no WebPod-related package. When needed, the application brings WebPod into the pages that need it and reads and writes data with the host SDK's `host.storage.domain(id)` — for example installing an app package built in the pod through `host.apps.install`, or reading and writing a storage domain in the pod for debugging/migration. These are provided as **examples of application-side integration**, not part of Graft's API surface.
- **D7 Multi-device sync**: not in this phase; the backend interface allows custom implementations (such as a sync backend using `journal` as its incremental source), so the record format of `journal` is kept stable from v1, as the basis of future sync.
- **D8 Initial thresholds**: inline 64 KiB, stream chunks 1 MiB, credit window 4, single-message limit 256 KiB, calibrated after the phase 0 benchmarks.

## 3.14 Interfaces with other chapters

- **01 Loading/runtime origin**: one runtime origin per appId, with instanceId→appId determined by the host's package registry; the runtime origin holds only rebuildable package caches (Cache Storage) and the SW, and all user data lives in the host origin; the top-level `storage` section of the `graft.json` manifest (`quota`, `shared[{ name, access: "r" | "rw" }]`, optional `serve`); derived appIds (drafts) have their own private domains; the package store uses the content-addressed storage of `host.storage.system("packages")` (§3.3.4).
- **02 Communication**: `graft.fs.connect` / `graft.fs.requestShared` are built-in host methods in the reserved namespace, with the caller's identity injected by the host; method results can transfer a `MessagePort` (the data-plane port); the instance disconnect hook is used to reclaim ports, handles, locks and streams. The data-plane port protocol is defined by this chapter, with error shapes following `GraftError`; streams are implemented on the data plane by request pipelining, with the same semantics as PortStream (02 §8.1, §3.6.3); change notifications use targeted delivery of the built-in host event `graft.fs.change` by subscription filter (02 §6.5).
- **04 SDK**: on the app side `app.storage.app()` / `app.storage.shared(name)` (`app = await connect()`, both async, returning a `Directory`), with the storage API in the subpath entry `@graftweb/app/storage`; on the host side `HostStorage` (§3.3.3, including `domain(id).root()` / `usage()`); `createHost({ storage, policy: { sharedStorage, storageQuota } })`, with `storage` detected automatically when omitted (§3.4.2), built-in backends `webObjectBackend()` / `idbBackend()` / `memoryBackend()`, and `tauriBackend()` for Tauri; error codes `E_STORAGE_*` (§3.5.2, appendix §4); `useStorageFile` based on `file.watch()`; `watch()` returns a `Subscription` (appendix §2); `ChangeRecord.by` uses the uniform `Source` shape (appendix §3); duration options uniformly end in `Ms` (`timeoutMs`, `maxHoldMs`).

## 3.15 Benchmarks and tests suggested for the implementation phase

- Benchmarks (Chromium / Firefox / WebKit / iOS, normal and private modes): 1k small file writes (sequential/concurrent), `list` of a 10k-entry directory, 1 GiB sequential reads and writes (port stream vs Blob), 4 KiB random reads and writes (SQLite-wasm load), deleting a 10k-file subtree, concurrent writes from two tabs and watch latency.
- Correctness: crash injection (killing the page after writing an object/before committing) → no half files after reopening (crash injection for SQLite is implemented, see §3.5.3); batch all or nothing; ifMatch conflicts; another tab can get a lock after a bfcache freeze; fallback when OPFS is unavailable, and "existing data never falls back"; the behavior of `getFile()`/read-only SAH elsewhere while an rw SAH is open on OPFS (Chromium/Firefox/WebKit); ports immediately `EACCES/ECLOSED` after an ACL revocation.
- A backend conformance test suite: the same set of cases run against WebObject / IDB / Memory / Tauri (mock), so that implementers of custom backends have an executable contract.
