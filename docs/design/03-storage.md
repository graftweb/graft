# 03 · 文件存储与共享

> 返回 [设计总览](README.md)

> 本章覆盖：宿主侧存储后端抽象、存储域（app 私有 / shared 命名共享）与权限、App 侧面向对象 API、协议、大文件流式读写与零拷贝、并发/原子性/锁、多标签页、配额、变更通知，以及风险、可优化点、资源/性能估算和设计决策。
> 术语沿用共同约定：Host、App、实例（Instance）、Channel、存储域（Storage Domain：`app:<appId>`、`shared:<name>`）。包名：`@graftweb/host`、`@graftweb/app`、`@graftweb/protocol`。

## 3.1 目标与非目标

**目标**

1. App 的数据与文件存在 **Host 源（第一方存储）**，而不是 App 自己的运行域：运行域多为第三方 iframe，存储被按顶层站点分区，Safari ITP 会删除“用户从未作为第一方访问过”的站点所写的脚本存储（WebPod 项目对此有实测记录）。Host 源是用户真正访问的第一方站点：每次使用都算作用户交互，比第三方运行域稳定得多，也能 `navigator.storage.persist()`。但它并非永不清除：Safari 对**第一方**站点同样执行“7 天内（按 Safari 使用天数）无用户交互即清除脚本可写存储（IDB/OPFS 等）”，仅主屏 Web App 豁免；低频使用的 Host 需依赖 §3.9 的丢失检测与导出备份（见 §3.12）。
2. 存储层有**后端抽象**：Web 默认 OPFS + IndexedDB，回退 IndexedDB-only、内存；Tauri/Electron/自定义可实现同一接口（原生文件系统、SQLite、远端同步等）。
3. App 侧**面向对象 API**：`Directory` / `File` 对象，方法即操作；通信、分块、流、句柄回收全由 SDK 处理。
4. **应用私有域**只有 Host 与该 App 能访问；**命名共享域**同名即共享，但受 Host 策略与 ACL 约束（防止 AI 生成的 App 抢注/窥探共享名）。
5. 大文件：流式读写、可随机访问（满足 SQLite-wasm、视频、zip 等），尽量零拷贝；多标签页一致；配额可控；变更可监听。

**非目标**

- 不提供完整 POSIX 语义（权限位、uid、符号链接、硬链接、xattr）。需要这些的场景（WebPod 的 `/workspace`）用 WebPod 自己的 inode store；Graft 只要求“目录 + 文件 + 少量元数据”。
- 不做多设备同步/协作合并（可由自定义后端实现，见 §3.13 D7）。
- 不阻止 App 使用自己运行域里的 localStorage/IDB（无法阻止），只在文档与模板中明确其不可靠（第三方分区、Safari ITP 清除、Host 无法备份/共享）。实测更严：WebKit（Safari 与 WKWebView，含 Tauri 的 macOS/iOS）让跨站 iframe 的 localStorage 与 IndexedDB 只活一个会话，浏览器或应用退出后即清空（Cache Storage 与 OPFS 保留，01 §13.1、§10.2.1）。

## 3.2 总体架构

```text
 App iframe（运行域）                         Host 页面（Host 源，信任域）
┌──────────────────────┐   Channel(02)   ┌──────────────────────────────────────────┐
│ @graftweb/app            │◄──────────────►│ @graftweb/host: StorageService（控制面）     │
│  storage.app() ────┐  │  graft.fs.connect│  · 身份 → 授权（域/ACL/策略/配额）       │
│  storage.shared()  │  │                 │  · 为实例创建“存储端口”并绑定身份       │
│  Directory / File  │  │                 └──────────────┬───────────────────────────┘
│  FileHandle/Stream │  │      专用 MessagePort（数据面） │ 绑定 {appId, instanceId, grants}
└────────────────────┼──┘◄───────────────────────────────▼───────────────────────────┐
                     └──────────────►  Storage Worker（Host 源的 Dedicated Worker）   │
                                       · FsEngine：路径解析、事务、etag、watch、配额   │
                                       · StorageBackend（可替换）                      │
                                         ├ WebObjectBackend：IDB 元数据 + OPFS 内容    │
                                         ├ IdbBackend：全部在 IndexedDB                │
                                         ├ MemoryBackend                               │
                                         └ TauriBackend / 自定义（在 Host 主线程或   │
                                           worker 内经 invoke 调原生）                 │
                                     └─────────────────────────────────────────────────┘
   变更通知：Worker ──批量──► Host 主线程 ──事件 graft.fs.change(按订阅 filter 定向)──► App
       其他标签页的 Storage Worker ◄── BroadcastChannel "graft:fs" (变更/失效) + Web Locks ──►
```

关键决定：

- **控制面与数据面分离**。App 首次使用存储时调用 Host 方法 `graft.fs.connect`（走 02 的常规方法通道，调用者身份由 Host 注入）。Host 校验后 `new MessageChannel()`，把 `port1` 连同**绑定好的身份与授权**交给 Storage Worker，把 `port2` 转移给 App 实例。之后所有文件操作直连 Worker，**不经 Host 主线程**：省一跳、不阻塞 Host UI、大数据只做一次跨进程传输。端口本身就是能力（capability）：Worker 只认端口绑定的身份，App 无法在消息里冒充别人。
- **存储工作放在 Dedicated Worker**：OPFS `FileSystemSyncAccessHandle` 只能在 Worker 中使用；IDB/OPFS 的异步开销也不占 Host 主线程。
- 授权变更（撤销共享域、卸载 App）时，Host 通知 Worker 更新/关闭该端口；实例断开时（02 §3.3 的 `channel.onClose` / `instance.onDisconnect`：文档导航、iframe 移除、重连替换都会触发）Host 关闭端口，Worker 回收该端口的句柄、锁、流。整页导航后的新文档重新 `connect` 得到新端口；值对象（Directory/File）无需恢复，FileHandle 需重开。

## 3.3 存储域与权限模型

### 3.3.1 域的种类

| 域 | 标识 | 谁可访问 | 生命周期 |
|---|---|---|---|
| 应用私有域 | `app:<appId>` | Host；该 appId 的**所有版本、所有实例** | 安装时惰性创建；卸载时按 Host 策略删除或保留（默认保留 30 天的“回收站”，§3.13 D1） |
| 命名共享域 | `shared:<name>` | Host；ACL 允许的 App | 首次被授权使用时创建；Host 显式删除 |
| （可选）宿主导出域 | `host:<name>` | Host 注册时指定的 App，常为只读 | Host 代码注册，例如把 ERP 的“附件库”暴露给小程序 |

- 私有域按 **appId** 而非 version 划分：升级后数据仍在；数据结构迁移由 App 自行负责（可把 schemaVersion 存在根目录的 `meta` 中：`root.setMeta({ schemaVersion: "3" })`）。
- 同一 App 的多个实例（多 iframe、多标签页）共享同一私有域，因此 §3.7 的并发与锁对私有域同样必要。

### 3.3.2 命名共享域的访问控制

“同名即共享”若无约束，任意（AI 生成的）App 只要猜到名字即可读写别人的共享数据。设计为“**清单声明 + Host 策略 + 域 ACL**”三层：

1. **声明**：App 在 `graft.json` 中声明要用的共享域及模式：
   ```json
   { "storage": {
       "quota": "200MB",
       "shared": [
         { "name": "acme.crm/contacts", "access": "rw", "reason": "读写客户联系人" },
         { "name": "acme.erp/attachments", "access": "r" }
       ] } }
   ```
   `storage` 为清单顶层字段（01 §2.4 列出，语义由本章定义）；`access` 取 `"r" | "rw"`；`quota` 为申请值，Host 裁决。
   未声明的共享域在运行时请求一律 `EACCES`（避免运行时随意探测名字）。
2. **Host 策略**：钩子 `createHost({ policy: { sharedStorage } })`（04 §SDK.3.1），签名如下：
   ```ts
   type SharedStoragePolicy =
     | "declared"            // 声明即授予（全部 App 由可信流水线产出的内网场景）
     | "acl"                 // 推荐默认：只按域 ACL 判定，ACL 外一律拒绝
     | ((req: { appId: string; name: string; access: "r" | "rw"; declared: boolean;
                acl: DomainAcl | null /* null = 域尚不存在，本次为创建 */ })
         => boolean | "r" | "rw" | Promise<boolean | "r" | "rw">);  // 可弹 UI 让用户/管理员确认
   ```
   函数形式返回的授权写入域 ACL 持久化，下次不再询问；`true` 等于请求的 access。函数只在 ACL 未覆盖时调用。
3. **域 ACL**（存于该域元数据，Host 可改）：`{ owner: appId | "host", readers: string[], writers: string[] }`，元素可为 appId 或前缀通配（`"com.acme.*"`）。通配**不隐式匹配派生 appId**（草稿/预览 `"<appId>--draft-<n>"`，01 §2.4/§3.2）：草稿对共享域的访问由 Host 单独裁决（Grant），与正式版无关。首个获准创建该域的 App 成为 owner（可在 Host 策略允许时管理 ACL），`"host"` 创建的域只有 Host 可改 ACL。

命名建议：共享名采用 `<命名空间>/<名字>`，命名空间与 appId 前缀对应（`acme.crm/contacts`），Host 策略可要求“只有 appId 前缀匹配命名空间的 App 才能**创建**该域”，从而杜绝抢注。

### 3.3.3 访问检查位置

- 每个端口在 Worker 中带一张授权表 `grants: Map<domainId, "r"|"rw">`，以及别的 App 借给它的路径租约（§3.13 D4）；每个请求先查域授权（O(1)），没有时再看是否有租约覆盖该路径。
- **路径规范化**在 Worker 内完成：以 `/` 分隔；拒绝 `..`、`.`、空段、`\0`、`\`；名称做 Unicode NFC；单段 ≤ 255 UTF-8 字节，路径 ≤ 4096 字节。域根之外无法表达，因此不存在目录穿越。
- Host SDK 拥有全部域的访问权，用于管理、备份、导入导出、调试面板：
  ```ts
  interface HostStorage {
    domain(id: DomainId): HostDomain;            // "app:x" | "shared:y" | "host:z"
    system(name: string): ContentStore;          // sys:<name>，见 §3.3.4
    domains(): Promise<DomainInfo[]>;
    usage(): Promise<Record<DomainId, number>>;
    estimate(): Promise<{ usage: number; quota: number; persisted: boolean }>;
    requestPersistence(): Promise<boolean>;      // 需在用户手势中调用
    info(): BackendInfo;                          // 实际后端、caps、是否降级
    export(id: DomainId): ReadableStream<Uint8Array>;   // zip，见下
    import(id: DomainId, zip: Blob, o?: { replace?: boolean }): Promise<{ files: number; directories: number; removed: number }>;
    watch(id: DomainId, path: string, cb: (c: ChangeRecord[]) => void, o?: { recursive?: boolean }): Subscription;
    on(type: "lost" | "degraded" | "quota", fn: (e: unknown) => void): Subscription;   // Subscription 见附录 §2
  }
  interface HostDomain {
    root(): Promise<Directory>;                  // 与 App 侧同一套 Directory/File 类
    usage(): Promise<number>;
    getAcl(): Promise<DomainAcl>; setAcl(acl: DomainAcl): Promise<void>;
    setQuota(bytes: number | null): Promise<void>;
    delete(): Promise<void>;
  }
  ```
- **导出/备份**：`export` 边读边写一个标准 ZIP（条目不压缩，不在内存里攒整个域）：域的树在 `files/` 下（目录为 `files/a/`），各节点的 type 与 meta 在 `graft-storage.json`；任何 ZIP 工具都能打开。每个文件按读取时的状态完整导出，整个归档不是跨文件的快照。`import` 只收 Blob（随机读取中央目录与条目，不整体读入内存），接受不压缩与 deflate 条目，逐条核对 CRC 与大小；每个文件要么整个写入要么不写（流式写入中止即不变），整次导入不是原子的；条目名经同一套路径规范化，不能越出域根；`replace` 在全部写完后才删除归档里没有的节点，中途失败只会留下旧数据，而不会少数据。单个归档最多 65 535 个节点、4 GiB（不写 ZIP64），超过报 E_STORAGE_UNSUPPORTED。归档代码按需加载。

### 3.3.4 系统域 `sys:<name>`（Host 内部用）

- `sys:` 前缀保留给 Graft/Host 自身，App 永远不可见（connect 时不授予，请求一律拒绝）。首个用户是包仓库 `sys:packages`（01 §5）。
- 系统域提供**内容寻址存储**（CAS）而非目录树：
  ```ts
  interface ContentStore {
    put(data: Blob | Uint8Array | ReadableStream<Uint8Array>, o?: { sha256?: string }): Promise<{ sha256: string; size: number; existed: boolean }>; // 校验哈希
    get(sha256: string): Promise<Blob | null>;   // OPFS 支撑的 File，零拷贝
    has(keys: string[]): Promise<boolean[]>;     // 批量，供“按哈希跳过”
    delete(keys: string[]): Promise<void>;
    // 包索引等小型结构化数据
    getJSON<T>(key: string): Promise<T | null>; setJSON(key: string, v: unknown): Promise<void>;
  }
  ```
- 布局：OPFS `graft/cas/<hh>/<sha256>`（同一内容只存一份，多个版本/App 共享相同文件），IDB 对象仓库 `cas`（键 sha256 → size、引用计数）与 `kv`。`put` 先算 SHA-256 再写入（≤ 32 MiB 的输入整块 `crypto.subtle.digest`；更大的 Blob 用内置的增量 SHA-256（纯 JS，WebCrypto `digest` 不支持增量）边读边算；`ReadableStream` 先收成 Blob），以 `ifNoneMatch: "*"` 写到 `cas/<hh>/<sha256>`：写入本身是原子替换，所以库内对象永远完整，并发的相同 put 只有一个写入、另一个得到 `existed: true`。实现：`contentStore()` 建在一个域上，Host 侧经数据面会话访问 `sys:<name>`，因此存储在 Worker 中时同样可用。
- 包的引用计数/GC 由包仓库（01）维护，存储层只提供原语。

## 3.4 存储后端抽象

### 3.4.1 两层抽象

- **StorageBackend（树级接口）**：给 Tauri/原生/自定义实现者的接口，语义是“目录 + 文件 + 每节点少量元数据”，按路径寻址。Tauri 可以 1:1 映射到 `appDataDir/graft/<domain>/...` 的真实目录。
- **WebObjectBackend（内置 Web 实现）**：内部不是“OPFS 目录树镜像”，而是“IndexedDB 元数据 + OPFS 内容对象”，对外仍实现树级接口。理由见 §3.4.3。

```ts
// @graftweb/protocol（类型）· @graftweb/host 导出接口供自定义实现
export interface StorageBackend {
  readonly kind: string;                 // "web-object" | "idb" | "memory" | "tauri" | ...
  readonly caps: BackendCaps;
  openDomain(id: DomainId): Promise<DomainStore>;
  deleteDomain(id: DomainId): Promise<void>;
  listDomains(): Promise<DomainInfo[]>;
  estimate(): Promise<{ usage: number; quota: number; persisted: boolean }>;
}

export interface BackendCaps {
  randomAccess: boolean;        // 支持 FileHandle 随机读写
  atomicReplace: boolean;       // 整文件写入原子替换
  atomicBatch: boolean;         // 多操作原子提交（§3.7.3）
  blobRead: "native" | "copy";  // 能否给出由存储支撑的 Blob/File（零拷贝读）
  crossContext: boolean;        // 多标签页/多 Worker 可同时打开（IDB: 是；Tauri: 是；Memory: 否）
  externalChanges: boolean;     // 存储可能被 Graft 之外修改（Tauri 原生目录）→ 需要外部监听/重扫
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
           o?: WriteOptions): Promise<NodeInfo>;                // 原子替换（caps.atomicReplace）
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
  size: number;            // 目录为 0
  mtime: number; ctime: number;   // ms
  etag: string;            // 内容/元数据每次变更都变（WebObject: inode 号 + generation）
  type?: string;           // MIME，可选
  meta?: Record<string, string>;  // 小型自定义元数据（≤ 4 KiB/节点）
}

export interface WriteOptions {
  ifMatch?: string;        // etag 乐观并发；不匹配 → E_STORAGE_CONFLICT
  ifNoneMatch?: "*";       // 仅当不存在时创建
  createParents?: boolean;
  type?: string; meta?: Record<string, string>;
  sizeHint?: number;       // 流式写入时用于预留配额
}
```

FsEngine（Worker 内，后端之上）统一负责：授权、路径规范化、配额记账（若后端不自己做）、watch 事件生成与跨标签页广播、句柄/流/锁的会话生命周期、错误码归一化。后端只需实现存储本身，降低自定义后端门槛。

### 3.4.2 能力探测与回退

Storage Worker 启动时按顺序探测（结果写入 `host.storage.info()`，并在调试面板显示）：

1. `navigator.storage.getDirectory()` 可用，且 Worker 中 `createSyncAccessHandle` 可用 → **WebObjectBackend(OPFS)**。
   - WebKit 上新对象优先用 `createWritable()` 写入（按大小计费），随机写才用 SAH（WebKit 按容量 2^k 计费，依据 WebPod 项目的 OPFS 配额实测）。
2. OPFS 不可用（老 Safari、某些隐私模式、Firefox 私密窗口）→ **IdbBackend**：内容按 256 KiB 分块存 IDB。
3. IDB 也不可用/卡死（WebKit 站点数据损坏时可能永不返回，WebPod 项目有同样经验；超时 10 s）→ **MemoryBackend**，`info().persistent = false`，并发出 `storage-degraded` 事件，App 侧 `storage.persistent === false`。
4. 已有数据的位置优先：若 IDB 元数据显示某域的内容在 OPFS 而本次 OPFS 打开失败，则**重试（250 ms × 20）后失败报错，而不是悄悄换到空的新后端**（WebPod 项目早期版本的教训：回退到空存储等于“数据丢失”）。

- 实现：每个 IndexedDB 数据库在首次打开时记下内容位置（`counters.contents = "opfs" | "idb"`），之后只按记下的位置打开；OPFS 内容所在的库遇到 OPFS 拒绝时按上面第 4 条重试后报错。Host 主线程上没有 SAH，`auto` 在主线程选 IdbBackend；要用 OPFS 需以 `createStorageService({ worker })` 在 Storage Worker 中运行引擎（入口 `@graftweb/host/storage-worker`）。同一 Host 应始终用同一种方式，否则会停留在先记下的位置。

Tauri：使用者传入 `createHost({ storage: tauriBackend({ root: "$APPDATA/graft" }) })`（与 04/对齐表一致；Web 内置后端对应 `webObjectBackend()`（默认）/ `idbBackend()` / `memoryBackend()`）。Tauri 后端可在 Host 主线程实现（调用 `invoke` 到 Rust），此时数据面端口连接到 Host 主线程的 FsEngine；接口不变。

### 3.4.3 为什么 Web 默认不是“OPFS 目录树镜像”

| | A. OPFS 目录树镜像 | B. IDB 元数据 + OPFS 内容对象（**推荐**） |
|---|---|---|
| 目录重命名 | OPFS `move()` 对目录在部分引擎缺失/不完整，回退为递归复制，O(n) 且非原子 | 改一行父指针，O(1)、原子 |
| 整文件原子替换 | `createWritable` 在 Chromium 关闭时交换，Safari/SAH 不保证；跨引擎不一致 | 写新对象 → IDB 事务切换 inode.content，任何引擎都原子 |
| 多操作原子提交 | 无 | IDB 单事务即可（§3.7.3） |
| 多标签页 | OPFS SAH 独占；无事务 | IDB 天然多上下文 + 事务；不需要“主标签页”代理（对比 WebPod workspace 需 BroadcastChannel holder） |
| 列目录/stat | 每项 `getFile()` 一次（ms 级） | 一次索引范围查询 |
| etag/MIME/自定义元数据 | 无处存放 | 节点行字段 |
| 小文件配额（WebKit） | 每文件 ≥ 1 MiB（SAH 写时） | ≤ 64 KiB 内联进 IDB，不占 OPFS 文件 |
| 调试可见性 | devtools 中能直接看到树 | 需要 Host 调试面板/导出工具 |
| 被外部改动 | — | 只有 Graft 写，元数据永远权威 |

B 的代价是实现复杂一些、需要垃圾回收；收益是正确性（原子性）与跨浏览器一致性。Tauri 等原生后端仍用 A 式真实目录（原生文件系统本身就有原子 rename）。

### 3.4.4 WebObjectBackend 数据布局

IndexedDB 数据库 `graft-fs`（Host 源）：

| 对象仓库 | 键 | 值 | 索引 |
|---|---|---|---|
| `domains` | `domainId` | `{ id, rootIno, acl, quota, usage, created, backend }` | — |
| `nodes` | 复合键 `[domainNo, n]`（均为数字；`domainNo` 来自 `domains` 行，`n` 域内自增；下文 `ino` 即指此二元组，序列化为 `<domainNo>.<n>`） | `{ domainNo, n, parent /* 父目录的 n */, name, kind, size, mtime, ctime, gen, type?, meta?, content? }` | `byParent: [domainNo, parent, name]`（唯一，列目录与按名查找） |
| `inline` | `contentId` | `Uint8Array`（≤ 64 KiB 的文件内容） | — |
| `objects` | `contentId` | `{ id, store: "opfs"|"idb", size, refs, state: "writing"|"live"|"doomed", created }` | `byState` |
| `chunks`（仅 IdbBackend） | `[contentId, index]` | 256 KiB `Uint8Array` | — |
| `journal` | 自增 `seq` | 最近 N 条变更记录（用于跨标签页补发与 watch 重放） | — |

OPFS：`graft/objects/<hh>/<contentId>`，`contentId` 为随机 128 bit（不是内容哈希：避免对大文件全量哈希的 CPU 成本；去重作为可选优化，见 §3.11）。

- `content` 字段：`{ inline: contentId } | { object: contentId } | null`（空文件）。
- etag = `<ino>-<gen>`，每次内容或元数据提交 gen++。
- 写入流程（整文件）：① 在 `objects` 记 `state:"writing"` → ② 写 OPFS 对象（`createWritable` 或 SAH）并 flush → ③ 一个 IDB 事务：检查 ifMatch、更新 node、新对象 `live`、旧对象 `refs--`（为 0 则 `doomed`）、更新域 usage、追加 journal。崩溃在 ③ 之前：留下 `writing` 孤儿，下次启动 GC 清除；③ 之后：新内容完整。
- GC：`doomed` 对象在没有读者持有时删除（读者持有共享 Web Lock `graft:obj:<id>`，GC 用 `ifAvailable` 独占锁探测）。启动时与空闲时扫描 `byState`。

## 3.5 App 侧面向对象 API（@graftweb/app）

### 3.5.1 入口与对象模型

`Directory` / `File` 是**值对象**：只包含 `{ domain, path }` 与对 SDK 会话的引用，可随意创建、比较、序列化，**无生命周期、不占 Host 资源**；不存在“句柄过期”问题。作为方法参数/事件 payload 传给另一个 App 时，只传 `{ domain, path }`：接收方 SDK 反序列化后绑定**接收方自己的**存储会话，每次操作按接收方的授权检查（无授权即 `E_STORAGE_DENIED`）——传递对象不能转授访问权；跨 App 借用单个文件走 §3.13 D4 的 `graft.fs.share`（后续阶段）。只有 `open()` 得到的 `FileHandle` 与流是 Host 侧资源，需要关闭（支持 `await using` / `Symbol.asyncDispose`；实例断开时 Host 兜底回收）。

```ts
import { connect } from "@graftweb/app";
const app = await connect();
const storage = app.storage;

const root: Directory = await storage.app();   // app:<本应用 appId> 根目录；首次调用时建立数据面端口
const contacts: Directory = await storage.shared("acme.crm/contacts"); // 未声明/未授权 → E_STORAGE_DENIED

// 路径与对象
const dir = root.dir("invoices/2026");          // 不发请求
await dir.create({ recursive: true });
const f = dir.file("inv-0001.json");

// 读写（整文件，原子替换）
await f.writeJSON({ total: 42 });
await f.writeText("hello");
await f.write(transfer(bytes));                 // 零拷贝：与方法调用一致的 transfer() 标记（@graftweb/protocol，02 §5.3），之后调用方 buffer 被 detach
await f.write(bytes, { transfer: true });       // 等价简写（存储 API 专有，对齐表 §1 登记）
await f.write(blobFromInput);                   // Blob/File：字节不经 App JS
await f.write(readableStream, { sizeHint });    // 流式
const obj = await f.readJSON<Invoice>();
const txt = await f.readText();
const buf = await f.bytes();                    // Uint8Array（已转移给调用方）
const blob = await f.blob();                    // 由存储支撑的 Blob（§3.6.3），适合 <img>/<video>/下载
const rs = f.readStream({ offset, length });    // ReadableStream<Uint8Array>
const ws = await f.writeStream({ sizeHint });   // WritableStream<Uint8Array>，close 时原子提交，abort 丢弃

// 元数据与结构操作
const info = await f.stat();                    // NodeInfo
await f.exists();
await f.moveTo(root.dir("archive"));            // 或 f.rename("new.json")
await f.copyTo(contacts.file("x.json"), { overwrite: true }); // 跨域：两个域都需权限，Worker 内复制，不经 App
await f.delete();
await dir.delete({ recursive: true });

// 列目录：异步迭代，内部分页（默认每页 1000）
for await (const entry of dir.list()) {
  entry.kind === "file" ? entry.file : entry.directory;   // 带 NodeInfo 的对象
}
const all = await dir.entries();                // 一次性数组（小目录）
for await (const e of dir.walk({ filter: n => n.name.endsWith(".json") })) {}

// 随机访问（SQLite-wasm、zip 索引、断点续传）
await using h = await f.open({ mode: "rw", create: true });
const part = await h.read(1024, 4096);
await h.write(0, header);
await h.truncate(8192);
await h.flush();

// 乐观并发
const { etag } = await f.stat();
await f.writeJSON(next, { ifMatch: etag });     // 被他人改过 → GraftError("E_STORAGE_CONFLICT")

// 原子批量提交（§3.7.3）
await storage.batch(b => {
  b.write(dir.file("a.json"), jsonA);
  b.write(dir.file("b.json"), jsonB);
  b.delete(dir.file("tmp.json"));
});

// 监听
const sub = dir.watch(changes => {/* ChangeRecord[] */}, { recursive: true }); // Subscription，基于事件 graft.fs.change（§3.10）
await sub.subscribed;                           // 无读权限 → reject E_STORAGE_DENIED
sub.onRevoked(err => {/* 授权被撤销 */});
sub();                                          // 退订

// 锁（跨实例、跨标签页；共享域里跨 App）
await storage.lock("sync-job", async () => { /* 独占临界区 */ }, { mode: "exclusive", signal, timeoutMs: 10_000 });

// 通用选项：所有异步存储方法都接受末参 { signal?: AbortSignal; timeoutMs?: number }（与 02 §5.2 的 CallOptions 同名同义），
// 超时 E_TIMEOUT、中止 E_ABORTED；未完成的写在中止时丢弃（不提交）。

// 配额与状态
await storage.estimate();   // { domainUsage, domainQuota, originUsage, originQuota, persisted }
storage.persistent;         // 后端是否持久（Memory 回退时为 false）
```

### 3.5.2 错误

沿用统一的 `GraftError { code; message; detail?; hint? }`（附录 §4），存储错误码统一为 `E_STORAGE_*`，同时在 `detail.errno` 给出 POSIX 名（供 `fs.promises` 适配层与熟悉 Node 的 AI 使用），`detail.path` / `detail.domain` 标明对象：

| code | errno | 含义 |
|---|---|---|
| `E_STORAGE_NOT_FOUND` | ENOENT | 路径不存在 |
| `E_STORAGE_EXISTS` | EEXIST | 已存在（`ifNoneMatch:"*"`、mkdir 非 recursive、move 不覆盖） |
| `E_STORAGE_NOT_DIR` / `E_STORAGE_IS_DIR` | ENOTDIR / EISDIR | 类型不符 |
| `E_STORAGE_NOT_EMPTY` | ENOTEMPTY | 非 recursive 删除非空目录 |
| `E_STORAGE_INVALID` | EINVAL | 非法路径/参数 |
| `E_STORAGE_DENIED` | EACCES | 无域权限或只读 |
| `E_STORAGE_BUSY` | EBUSY | 文件已被他处以 rw 打开、锁 `ifAvailable` 失败 |
| `E_STORAGE_CONFLICT` | — | `ifMatch` 不匹配（乐观并发冲突） |
| `E_STORAGE_QUOTA` | ENOSPC | `detail.reason: "domain-quota" \| "origin-quota"` |
| `E_STORAGE_CLOSED` | EBADF | 句柄/端口已关闭、授权被撤销、页面进入 bfcache |
| `E_STORAGE_IO` | EIO | 后端错误，`detail.cause` 带原始错误名（如 `InvalidStateError`） |
| `E_STORAGE_UNSUPPORTED` | ENOTSUP | 后端缺能力（如某后端无随机写） |

下文为简洁起见仍以 errno 名指代（如 ENOENT = `E_STORAGE_NOT_FOUND`）。

### 3.5.3 适配层（可选包 `@graftweb/app-fs`）

为 AI 生成代码与现有库降低门槛：

- `fs.promises` 子集映射到上面的对象 API（已实现：`createFs(directory)`，含 readFile/writeFile/appendFile/readdir(withFileTypes)/stat/lstat/mkdir/rm/rmdir/unlink/rename/copyFile/access/exists/open；错误带 Node 的 `code`/`syscall`/`path`，`cause` 为 GraftError；`rename` 按 Node 语义覆盖目标；权限与链接不支持）；
- **SQLite**（包 `@graftweb/sqlite`，官方 `@sqlite.org/sqlite-wasm` 为 peer 依赖）：`openDatabase(sqlite3, file, { flushMs?, maxBytes?, readOnly?, snapshotBytes? })` 返回标准 `oo1.DB`，另有 `await db.flush()`、`await db.close()`。
  - 约束：官方构建的 VFS 方法是同步的，Graft 存储是跨进程异步消息；没有跨源隔离（SAB + Atomics）就不能在 VFS 调用里等待。官方 `opfs` VFS 也因此要求 COOP/COEP，`opfs-sahpool` 则把数据放进 App 自己的运行域（与“数据在 Host 侧”相悖）。所以数据库**整个放在内存**（打开时整文件读入），变更**按序后写**。
  - **内存上限** `maxBytes`（默认 256 MiB；手机、平板与内存 ≤ 4 GiB 的设备上 64 MiB，见 `defaultMaxBytes()`）：打开时文件更大即报 `E_STORAGE_UNSUPPORTED`（`detail: { size, maxBytes }`），运行中写过上限 SQLite 得到 `SQLITE_FULL`。
    - 依据：数据库常驻 App 的内存，峰值约为文件大小 + 增长余量（≤ 16 MiB）+ SQLite 页缓存（约 2 MiB）。移动浏览器上 App 的 iframe 常与 Host 及其他 App 同进程（Safari 没有完整的站点隔离，Chromium Android 内存紧张时合并进程，04 §SDK.8.1），系统在内存不足时整进程回收，Host 与所有 App 一起丢失；iOS 不公布单个 WebContent 进程的上限。64 MiB 让一个库在 2–4 GiB 的设备上只占进程预算的一小部分，桌面的 256 MiB 不变。
    - 检测：有 `navigator.deviceMemory`（Chromium，含 Android；值被截到 0.25–8）时按 ≤ 4 判定，与 Host 的 `maxLiveInstances` 小设备规则一致（04 §SDK.8.1）；否则看 `navigator.userAgentData.mobile` 与 UA（Android、iPhone、iPad、Mobile；iPadOS 报告为 Mac，以 `maxTouchPoints > 1` 区分）。在桌面上建的较大的库在手机上打开会得到上面的错误，App 可传入更大的 `maxBytes`。
  - **持久化滞后**：打开时 ≤ `snapshotBytes`（默认 16 MiB）的库在每次 sync 后整文件原子写入（多个提交合并为一次写，日志不落盘）；更大的库按页写：每个文件两次 sync 之间的写与截断成为一个有序操作（相邻脏页合并为 ≤ 64 KiB 的写，经 rw 句柄写入并 `flush`），回滚日志整文件写在它保护的页之前、删除在之后，所以落盘的总是 SQLite 请求序列的一个前缀，等价于在那一刻断电，由 SQLite 自己的日志恢复。两种方式下，已提交事务落盘的滞后都 ≤ `flushMs`（默认 50 ms）加写入时间；`await db.flush()` 等待落盘。某次写失败后不再写后续操作（否则不再是前缀），下一次 sync 向 SQLite 报 `SQLITE_IOERR`。
  - 并发：非只读打开持有 rw 句柄，跨标签页独占（另一标签页 `E_STORAGE_BUSY`）；`{ readOnly: true }` 打开快照。
  - 实测（e2e，Storage Worker，1 万行事务插入，重载页面后查询）：sqlite-wasm 初始化 30–50 ms；整写模式打开 13–24 ms、插入 90–130 ms、flush 13–29 ms、之后 100 个单行事务各 0.1–0.4 ms 且关闭（全部落盘）19–56 ms；按页模式插入 50–77 ms，100 个单行事务的后写在关闭时需 0.7–1.3 s（每个事务约 7–13 ms：日志、页、删除日志三次存储往返）；重载后打开 12–37 ms、查询 1.4–26 ms（Chromium / Firefox / WebKit）。真实 Safari 27.3（macOS，Apple Silicon，经 safaridriver，01 §13.1）：初始化 21 ms；整写 / 按页模式打开 7 / 4 ms、插入 27 / 18 ms，按页模式关闭 225 ms；重载后打开 6–9 ms、查询 1–3 ms。iOS 26 的 Safari（模拟器，01 §13.1）：初始化 25 ms（iPad 106 ms）；整写 / 按页模式插入 47 / 23 ms，按页模式关闭 258 ms；重载后查询 2–7 ms。
  - 崩溃注入（e2e `tests/sqlite.spec.ts`，三引擎，存储引擎在 Storage Worker 与 Host 页面上各测一遍）：App 连续提交事务（每个 500 行插入 + 改写散布全文件的页 + 更新计数行），每隔几个提交 `flush`；测试在每轮不同的时刻交替终止实例与关闭标签页（存储引擎随之终止，写入停在任意位置），重开后检查 `pragma integrity_check`、每个事务全有或全无且无空缺、计数行等于最后一个事务、所有已 flush 的事务都在。每种组合 8 次崩溃全部通过；按页模式下 8 次中有 3–8 次停在提交中途（留下热日志，SQLite 打开时回滚），整写模式日志从不落盘。真实 Safari 27.3 上同一检查（Storage Worker，每种模式 4 次崩溃）通过：按页模式 4 次都停在提交中途并回滚，整写模式 0 次；iOS 26 与 iOS 18.6 的 Safari（模拟器）同样通过。
- 与 WebPod 的配合不属于 Graft 包，作为应用侧集成示例给出（§3.13 D6）。

## 3.6 协议（数据面端口）

### 3.6.1 建立

```text
App                      Host(主线程)                         Storage Worker
 │ call graft.fs.connect ─►│ 身份来自 Channel: {appId, instanceId} │
 │                         │ grants = 私有域 rw + 已授权共享域       │
 │                         │ new MessageChannel() ──bind(port1,     │
 │                         │   {appId,instanceId,grants,limits})──►│ 记录会话
 │◄─ result {port2, domains, caps, limits} (port2 transfer) ─┤      │
 │════════════════ 之后的 fs 请求直连 port2 ⇄ port1 ════════════════│
```

`graft.fs.connect`、`graft.fs.requestShared(name, access)` 是 Host 内置方法（保留命名空间 `graft.*`，02 §4.4；不受 App 允许名单影响，由 Host 自身鉴权）。

### 3.6.2 消息格式

数据面使用紧凑的请求/响应（不复用 02 的通用方法层，以便专门优化批处理与流；但沿用相同的错误序列化格式）。实现的完整类型见 `@graftweb/protocol` 的 `FsRequest` / `FsResponse` / `FsNotice`：整文件 `read`（可带 offset/length）/`write`/`blob`，句柄 `open` 与 `h.read|h.write|h.truncate|h.flush|h.stat|h.close`，流式写 `ws.open|ws.write|ws.close|ws.abort`，以及 `stat|list|mkdir|remove|move|copy|setMeta|batch|estimate|lock|unlock|cancel`；推送为 `{ notice: "revoked" | "closed" }`。设计时的草图如下：

```ts
type FsRequest =
  | { id: number; op: "stat" | "list" | "mkdir" | "remove" | "move" | "copy" | "readAll" | "writeAll"
             | "open" | "setMeta" | "batch" | "estimate" | "lock" | "unlock"
             | "readStream" | "writeStream";
      domain: string; path?: string; args?: unknown }          // ArrayBuffer/Blob/MessagePort 放 transfer
  | { id: number; op: "h.read" | "h.write" | "h.truncate" | "h.flush" | "h.close"; h: number; args?: unknown }
  | { id: number; op: "cancel"; target: number };               // AbortSignal

type FsResponse =
  | { id: number; ok: true; value?: unknown }
  | { id: number; ok: false; error: GraftError }   // 附录 §4 的统一形状；存储错误 code 为 E_STORAGE_*，detail: { errno, path, domain }
  | { op: "revoked"; domain: string } | { op: "closed"; reason: string };   // 推送（变更通知不走这里，见 §3.10）
```

- **合并与流水线**：SDK 在同一微任务内产生的多个请求合并为一次 `postMessage`（数组），Worker 同理批量回复；请求可流水线并发（默认每端口并发上限 64，超出在 SDK 内排队）。
- 小于 **256 KiB** 的 `writeAll/readAll` 走单消息（数据 transfer）；更大的自动走流（§3.6.3）。阈值依据：单消息结构化克隆/IPC 一次性内存峰值可控，且无需额外端口往返。

### 3.6.3 大文件、流与零拷贝

**浏览器约束（设计依据）**

- `ArrayBuffer` transfer：同进程（同 agent cluster 的 Worker）是真零拷贝；**跨进程**（站点隔离下跨站 iframe 通常在另一渲染进程）由浏览器把字节拷进 IPC——transfer 仍省去 JS 侧的克隆与发送方内存保留，但物理上有一次 memcpy（量级 GB/s）。
- `SharedArrayBuffer` 只能在同一 agent cluster 内共享，跨源 iframe 与 Host 之间不行，且需要 COI——**不作为存储通道**。
- Transferable `ReadableStream`：Chromium、Firefox 支持；**Safari 不支持**（截至撰写时）→ 不能作为唯一方案。
- `Blob/File` 结构化克隆是**按引用**传递（浏览器进程中的 blob 句柄），跨进程也不复制字节；OPFS `getFile()` 返回的 `File` 由磁盘文件支撑。

**方案**

1. **PortStream（所有浏览器）**：读流 `rs.open` 与写流 `ws.open` 各带一个新 `MessagePort`，字节以 02 §8.1 的 PortStream 传输（chunk ≤ 1 MiB 且 transfer，信用窗口 4），两端是标准 `ReadableStream/WritableStream`；写流的字节流完后由 `ws.close` 原子提交，`abort` 丢弃；Worker 读时预取一个窗口。App 交给写流的块先复制再发送（PortStream 会转移所发的缓冲区，而写入方可能复用它）。会话结束时未完成的流全部结束。第一版用的是数据面上的请求流水线（`h.read` / `ws.write` 序列），实测受往返时延限制（§3.11），`ws.write` 仍保留作兼容。
2. **Blob 零拷贝读**：`f.blob()` 在 WebObjectBackend 上返回 OPFS `getFile()` 的 `File`（经端口按引用传递）。App 可 `URL.createObjectURL` 给 `<video>`、`<img>`（浏览器按需读盘、支持 seek），或 `blob.stream()`/`slice()` 自行读取，**字节完全不经过 Host 或 Worker 的 JS**。注意：该 File 是快照，文件随后被改写时读取会 `NotReadableError`。整文件写总是写新对象，旧对象被替换或删除后保留一个宽限期（默认 30 s）再回收，在此期间已交出的 Blob 仍可读；需要更长时间持有时 App 应自行复制（`new Blob([await blob.arrayBuffer()])`）。
3. **Blob 零拷贝写**：App 传入 `Blob/File`（如 `<input type=file>`、拖拽、fetch 的 `response.blob()`）时只传引用，Worker 侧 `blob.stream().pipeTo(writable)` 写入 OPFS。
4. **原生可转移 ReadableStream（可选优化）**：由通信层在双方特性探测通过时启用（02 §8.2）（Safari 不支持），默认关闭；存储层不单独处理。
5. **随机访问 `FileHandle`**：`h.read(offset, length, into?)` 可传入调用方的 `Uint8Array`（transfer 过去、填充后 transfer 回来），避免每次分配；Worker 内用 SAH 读写（同步、最快），并把相邻的小写合并成一次 SAH 调用（WebPod 项目实测：每次 SAH 调用 ~0.5 ms，1024×4 KiB 逐个写 494 ms vs 合并 14.5 ms）。

## 3.7 并发、原子性与锁

### 3.7.1 单操作语义

| 操作 | 保证 |
|---|---|
| `writeAll` / `writeStream` 关闭 | 原子替换：读者看到旧内容或完整新内容；崩溃后同理 |
| `move`（文件或目录，同域） | 原子、O(1)；跨域 move = copy + delete（非原子，API 文档注明，返回值标注 `atomic:false`） |
| `remove recursive` | 元数据一个事务内摘除整棵子树（超过 1000 个节点的子树：同一事务里把子树根挂到无路径可达的回收区（父节点号 -1），对外立即消失并发出 `delete`；随后后台每个事务删 500 个节点，域用量随之下降；启动时的 sweep 继续未删完的回收区） |
| `mkdir recursive` | 一个事务 |
| `FileHandle` 写 | 非原子（与 POSIX 一致）；`flush()` 后持久，并像 fsync 一样把 size/mtime/etag 提交到元数据（他处 `stat`/读取随之可见，崩溃后大小不回退）；`close()` 同样提交 |

### 3.7.2 FileHandle 打开模式与多写者

- `"r"`：可多处同时打开（跨实例、跨标签页）。实现受 OPFS 约束：默认模式的 SAH 是全局独占锁，`getFile()` 得到的是快照（之后文件被改写，读该快照会 `NotReadableError`）。因此：
  - 该文件**没有** rw 持有者时：Chromium 121+ 用 `createSyncAccessHandle({ mode: "read-only" })`（多个可并存，但与 readwrite 互斥；以句柄的 `mode` 属性判断是否支持，Firefox 忽略该选项，得到的是独占句柄，立即关闭并改用 `getFile()`）。为了不让读者挡住写者，持有 read-only 句柄的读者同时持有共享 Web Lock `graft:sah:<object>`；rw 打开以 `steal: true` 夺取该锁，读者被夺锁时关闭 read-only 句柄、改为 `getFile()` 读，写者在 `NoModificationAllowedError` 时以 25 ms 间隔重试至多 1 s（e2e：另一标签页持有 r 句柄时 rw 打开成功，读者随后读到新内容）；其他引擎用 `getFile()` 并缓存该 `File`，`NotReadableError` 时刷新；
  - 他处**有** rw 持有者时：每次 `read` 重新 `getFile().slice(offset, offset+length)`，读到对方最近一次 `flush` 的内容；语义为**非一致快照**（同一 r 句柄的多次 read 之间可能看到不同版本），需要一致性的 App 使用 `storage.lock` 或整文件读；
  - rw 持有者打开 SAH 期间他处 `getFile()` 可正常读取（e2e 实测 Chromium、Firefox；读到持有者最近一次 flush 的内容）。
  - 整文件写（copy-on-write 新对象）不涉及此问题：读者持有旧对象直至读完。
- `"rw"`：**同一文件全局只允许一个 rw 句柄**——Worker 获取 Web Lock `graft:file:<domain>:<ino>`（exclusive）；他处打开 → 默认等待（可 `signal` 取消），`{ ifAvailable: true }` 时立即 `EBUSY`。Web Lock 在标签页关闭/崩溃时自动释放，无需心跳。注意 Web Locks 不允许 `ifAvailable` 与 `signal` 同时使用（`NotSupportedError`），实现中等待时用 signal（会话结束即放弃等待），立即模式不带 signal。
- 原因：OPFS SAH 在 Chromium 本身是独占的；即使后端允许，多写者随机写也几乎总是 bug。确需并发写的应用使用 `storage.lock` + 整文件写或分文件设计。
- 整文件写不加锁，最后提交者胜；需要“读-改-写”安全时使用 `ifMatch` 乐观并发（推荐给共享域的多 App 场景，例如两个小程序同时改同一个配置）。

### 3.7.3 原子批量提交 `storage.batch`

对 WebObject/IDB 后端：先把所有新内容写成 `writing` 对象，再在**一个 IDB 事务**中检查全部前置条件（ifMatch）并切换所有节点——要么全部生效要么全部不生效。用途：App 的“多文件一致保存”（索引 + 数据），避免自己做 WAL。后端 `caps.atomicBatch=false`（如 Tauri 原生目录）时，FsEngine 以“暂存目录 + 逐个 rename”尽力而为，并在返回值标注 `atomic:false`。限制：单批 ≤ 1000 操作、≤ 256 MiB 新内容（IDB 事务过大易失败）。

### 3.7.4 应用级锁 `storage.lock(name, fn, opts)`

- 由 Host 源的 Web Locks 实现，名称 `graft:applock:<domain>:<name>`，因此锁的作用域是“存储域”：私有域的锁在同 App 的所有实例/标签页间互斥；共享域的锁在所有有权限的 App 间互斥（需该域 rw 权限）。
- Worker 代表 App 持有锁；回调结束、`signal` 中止、或实例断开时释放。为防断开检测滞后，锁持有方若超过 `maxHoldMs`（默认无限，可设）未释放，Host 可强制释放并通知。
- App 侧 API 采用回调式（与 `navigator.locks.request` 一致）；同时提供 `acquire()` 返回 `{ release() }` 用于跨异步边界。

## 3.8 多标签页

同一 Host 在多个标签页打开时，每个标签页有自己的 Storage Worker，**没有“主标签页”**：

- **元数据权威在 IndexedDB**，IDB 事务在多上下文间串行化，天然一致；这是选择 §3.4.3 方案 B 的主要原因之一（若元数据放在内存 + 日志中，只能单写者，其他标签页需经持有者代理，复杂且有接管窗口期——WebPod 项目的工作区即是如此）。
- **变更通知跨标签页**：每个提交事务追加 `journal`（自增 seq），提交后在 `BroadcastChannel("graft:fs")` 广播 `{seq, records}`；其他标签页的 Worker 收到后投递给本地 watch。若发现 seq 断档（广播丢失、页面曾冻结），从 `journal` 补读；journal 只保留最近 10,000 条/24 h，补不上则向 watcher 发 `overflow` 让其重扫。
- **缓存失效**：Worker 内的 stat/list 缓存按广播的 records 失效。
- **随机写**：`rw` 句柄通过 Web Lock 跨标签页互斥（§3.7.2）；另一标签页可同时以 `r` 读，语义为非一致快照（见 §3.7.2 的 r 句柄实现）。
- **bfcache**：页面进入 bfcache（`pagehide persisted`）时，Worker 关闭全部 SAH 并释放锁（iOS Safari 冻结页面时会连同锁与 SAH 一起冻结，阻塞其他标签页——WebPod 项目遇到过），`pageshow` 后重新打开；App 侧未关闭的 `FileHandle` 收到 `E_STORAGE_CLOSED` 需要重开（SDK 可选自动重开 `r` 句柄）。
- Tauri/原生后端：多窗口共享同一原生目录；锁用 Web Locks（同一 WebView 进程）或后端提供的锁。

## 3.9 配额

**两层**：浏览器对 Host 源的总配额（所有 App 共享）+ Graft 对每个存储域的配额。

- **域配额**：来源优先级 Host 设置（`host.storage.domain(id).setQuota()`）> 清单 `storage.quota`（申请值，Host 裁决）> 默认值 `createHost({ policy: { storageQuota: { app: 100 * MiB, shared: 500 * MiB } } })`（与 04 同名）。清单申请值最多批准到 `storageQuota.maxRequest`，默认等于 `app`：App 不能自行要到比默认更多的空间，Host 放宽 `maxRequest` 才行。派生 appId（草稿）有独立私有域 `app:<appId>--draft-<n>`，默认配额同 app，不读写正式版私有域（避免草稿破坏生产数据；需要时 Host 可复制一份种子数据）。Host 可在安装时向用户展示申请值。
- **记账**：域 usage 在提交事务内与内容变更一同更新（不会漂移）；usage = 内容字节（内联 + 对象）+ 每节点固定开销（256 B 估算）。流式写入按 `sizeHint` 预留，没有 hint 时每增长 4 MiB 预留一次，超出即 `ENOSPC(domain-quota)` 并中止流。
- **源配额**：`navigator.storage.estimate()`；Host 在用户首次交互时调用 `navigator.storage.persist()`（Host SDK 提供 `host.storage.requestPersistence()`，因为 Chromium 根据站点参与度、Firefox 弹窗、Safari 各不相同）。`QuotaExceededError` 映射为 `ENOSPC(origin-quota)`。Safari 27.3 实测：Host 页面的源配额 78643 MiB，`persisted()` 默认 false；App 的第三方 iframe 只有其 1/10（01 §9.1）。iOS 26 与 18.6 的 Safari（模拟器）：Host 页面 39322 MiB，iframe 同样 1/10。
- **WebKit 计费陷阱**（WebPod 项目实测）：SAH 写过的文件按容量（≥1 MiB，向上取 2 的幂）计费且页面存活期间截断/删除不返还；`createWritable` 按字节计费；iOS 18 无 `createWritable`。对策：
  1. ≤ 64 KiB 的文件内联进 IDB（不产生 OPFS 文件）；
  2. 整文件写优先 `createWritable`；
  3. 仅随机访问 `rw` 句柄使用 SAH；在 WebKit 上对 SAH 文件预先 `truncate(2^k - 1)` 以免跨入下一档（WebPod 项目的做法）；
  4. `estimate()` 的 domainUsage 报告**逻辑字节**，Host 调试面板另报告源的物理用量，以免误导。
- **被浏览器清除的检测**：Host 在自己的 localStorage 写入 `graft-storage:seen` 标记（WebPod 项目的做法）；启动时若 IDB 为空而标记存在 → `host.storage.on("lost")`，提示用户/从备份恢复。标记只在 localStorage 还在时有用：存储压力下的淘汰与只清 IDB/OPFS 的情形会报告；Safari 的 7 天上限清除**全部**脚本可写存储（IndexedDB、localStorage、OPFS、SW 与缓存，脚本写的 Cookie 也只能活 7 天），标记随数据一起消失，启动时与首次启动无法区分，不报告（e2e `storage.spec.ts` 与 run.mjs 的 itp 组固定了这两种结果）。客户端没有能熬过它的地方；需要知道"本该有数据"的 Host 要在自己的服务端记下（例如登录账号下记录已安装的 App 与最近一次导出），并引导用户把 Host 添加到主屏幕（豁免 7 天上限）、定期导出（§3.12）。

## 3.10 变更通知（watch）

- **事件来源**：FsEngine 在每次提交后生成 `ChangeRecord`：
  ```ts
  interface ChangeRecord {
    seq: number; domain: string;
    type: "create" | "modify" | "delete" | "move" | "overflow";
    path: string; oldPath?: string;       // move
    kind: "file" | "directory";
    etag?: string; size?: number;
    by: Source | { kind: "external" };   // Source = { kind: "host" } | { kind: "app", appId, instanceId }（对齐表 §3）；App 可据此忽略自己的变更
  }
  ```
- **传输：复用事件机制**（02 §6.5）。Host 内置事件源 `host.defineEvent("graft.fs.change", { match(filter, payload, sub) })`，订阅带不透明 filter `{ domain, path, recursive }`，Host 侧逐订阅过滤、**定向投递**给匹配的实例；没有订阅就不生成、不转发（与 02 §6.5 的按需转发一致）。App 侧 `dir.watch()` / `file.watch()` 只是 `on("graft.fs.change", filter)` 的封装，React 绑定 `useStorageFile` 依赖 `file.watch()`（不直接依赖事件名）。
- **路径**：Storage Worker 提交后把记录批量交给 Host 主线程（每批一次 postMessage，同进程，~0.05 ms），主线程**按域**各发一次事件，并以 `emit(..., { to })` 只发给授权表中有该域的实例（Router 的 match 只对带 filter 的订阅调用，所以不依赖 match 防泄漏），match 再按订阅的 filter 过滤。相比数据面端口直推，多一次同进程跳转，但变更已按 30 ms 批量，开销可忽略；换来一个统一机制（Host 代码、App、React 绑定都用同一事件）。
- **订阅校验**：订阅 `graft.fs.change` 时 Host 检查 filter.domain 在该实例的授权表中（至少 r），否则拒绝订阅（`sub.subscribed` reject）；ACL 撤销或卸载时 Host 撤销相关订阅（`sub.onRevoked(fn)` 触发）。事件层给出的是 `E_ACCESS_DENIED`，App SDK 对存储 watch 统一映射为 `E_STORAGE_DENIED`（`detail.domain`），与其他存储操作一致。
- **合并**：同一路径的连续 modify 合并；首个变更后 30 ms 内批量推送，之后每 30 ms 最多一批，或累计 4096 条立即推（WebPod 项目实测：2 万次写入从 4 万次回调降到 ~280 次）。payload 为 `ChangeRecord[]`。
- **跨标签页**：其他标签页的变更经 BroadcastChannel 到达本标签页 Worker（§3.8），同样进入本地事件源；`seq` 断档补不上时投递 `{ type: "overflow" }`，App 应重新 list。
- **外部变更**：`caps.externalChanges` 的后端（Tauri 原生目录）通过 `watchExternal` 上报，FsEngine 生成同样的记录（`by: { kind: "external" }`）。

## 3.11 资源与性能分析（量级估计）

依据：WebPod 项目在 Chromium/Firefox/WebKit 上的实测（OPFS SAH 每次调用 ~0.5 ms；inline 小文件 create+write 1 ms 量级；`removeEntry` 0.7 ms/文件，Firefox 6.9 ms）、IndexedDB 常见事务延迟（Chromium 0.3–2 ms，Firefox 1–5 ms，Safari 0.5–3 ms）、跨进程 `postMessage` 往返 0.05–0.3 ms。以下需在实现阶段用基准测试校准（建议基准见末尾）。

| 场景 | 路径 | 估计延迟 | 吞吐/备注 |
|---|---|---|---|
| `stat` / 小目录 `list`（缓存命中） | App→Worker→App | 0.1–0.4 ms | 受 IPC 主导 |
| `stat` / `list`（缓存未命中） | + IDB 读事务 | 0.5–3 ms | `list` 1000 项一页 ~2–10 ms |
| 小文件写（≤ 64 KiB，内联） | + IDB 写事务（持久化 flush） | 1–5 ms | 顺序 200–1000 次/秒；并发流水线 + 事务合并（同一 5 ms 窗口内的独立写合并为一个事务）可达数千次/秒 |
| 中文件写（64 KiB–256 KiB） | `createWritable` + IDB 事务 | 3–10 ms | `createWritable` 打开+关闭为主要成本 |
| 大文件顺序读/写 | 数据面流，1 MiB 块，窗口 4 | 首块 1–5 ms | 预计 200–800 MB/s（受 OPFS 与一次跨进程拷贝限制）；Blob 零拷贝读可达磁盘速度。实测（Playwright 无头浏览器，Host 页面 ↔ Storage Worker，16 MiB 流式写 / `bytes()` 读）：Chromium OPFS 74 / 25 ms，Firefox OPFS 49 / 51 ms，WebKit（无头上下文无 OPFS，回退 IDB）68 / 63 ms，即 200–600 MB/s；跨进程的 App iframe 另加一次 IPC 拷贝 |
| 随机读 4 KiB（rw 句柄） | 端口 + SAH | 0.2–0.8 ms | SQLite 类负载：每查询多次随机读，建议 SDK 侧 64 KiB 读缓存 + 写合并 |
| 目录 rename（任意大小） | 一次 IDB 事务 | 1–5 ms | 方案 A 需 O(n) 复制 |
| 删除 10k 文件子树 | 移入 trash + 后台删除 | 前台 < 50 ms | 后台：Chromium ~7 s、Firefox ~70 s 的 `removeEntry`（仅对 OPFS 对象；内联文件只删 IDB 行，快得多） |

**实测（全栈）**

环境：Playwright 1.49 无头浏览器（Chromium 131、Firefox 132、WebKit 18.2），Linux x86-64；Host 页面 `localhost`，运行域 `<key>.localhost`（每 App 一个站点），真实 `createHost` + App SDK，最小 App。命令 `npm run bench`（`packages/e2e/bench/`，结果 `bench/results/*.json|md`）。Firefox 与 WebKit 在非跨源隔离页面上把 `performance.now()` 粗化到 1 ms，表中它们的 0 表示 < 1 ms。 App 在 iframe 中经数据面访问；“页面”= 引擎在 Host 主线程（IndexedDB 后端），“Worker”= 引擎在 Storage Worker（Chromium/Firefox 为 OPFS，Playwright 的 WebKit 无头上下文没有 OPFS，回退 IndexedDB）。小文件 Chromium 1 万个，其他 3000 个。

| 测量 | Chromium 页面 / Worker | Firefox 页面 / Worker | WebKit 页面 / Worker |
|---|---|---|---|
| 1 KiB 文件写入，32 个并发（个/秒） | 1248 / 1223 | 1063 / 1129 | 1119 / 952 |
| 1 KiB 文件顺序写入（ms/个） | 1.8 / 1.7 | 1.9 / 1.8 | 2.0 / 2.3 |
| 读回全部小文件（ms，32 个并发） | 2433 / 2531（1 万） | 1641 / 1082 | 472 / 532 |
| 列目录（ms） | 146 / 158（1 万项） | 94 / 587 | 43 / 38 |
| 100 MiB 流式写 / 读（MB/s） | 31 / 440 · 114 / 240 | 68 / 196 · 313 / 332 | 178 / 504 · 185 / 426 |
| 100 MiB 文件 `blob()`（ms） | 253 · 148 | 384 · 3 | 530 · 541 |

改进前（同一套基准，第一版实现）：小文件并发写入 553–828 个/秒；100 MiB 流式写 / 读在 Worker 中 Chromium 102 / 140、Firefox 121 / 227、WebKit 186 / 400 MB/s。改进：

1. **组提交**（§3.11 可优化点 2）：同一域的小文件写在前一个事务进行期间到达的，合进下一个事务一起提交（每组至多 64 个，第一个不等待，所以顺序写的延迟不变）；组内任何一个失败（冲突、配额）则整组逐个重试，互不牵连。并发写入提高到 950–1250 个/秒；剩下的成本是每次写的数据面往返与引擎处理。
2. **存储流改用 PortStream**（§3.6.3 第 1 条）：读写流各开一个 MessagePort，chunk 转移、信用窗口 4；Worker 侧读预取一个窗口（并发读后端），写入端队列一个窗口。读提高 1.1–2.3 倍（Chromium 页面 IDB 78 → 440 MB/s）。
3. **后端写入合并**：OPFS `createWritable` 每次写 4 MiB（每次 write 是一次到浏览器进程的调用）；IndexedDB 内容每 1 MiB 一个事务（原为每个 256 KiB 块一个）。在 Chromium 上更大的事务（4–16 MiB）写更快（77–104 MB/s）但随后的读慢到 44–72 MB/s，所以取 1 MiB。Firefox 的 OPFS 写提高到 313 MB/s。

结论：

- 写路径现在受后端本身限制（Chromium 的 OPFS `createWritable` 约 110 MB/s，IndexedDB 约 30–180 MB/s），读路径 240–500 MB/s；PortStream 本身可达 0.4–1.8 GB/s（02 §9.6），不是瓶颈。
- `blob()` 在 Firefox OPFS 上按引用传递（3 ms，与大小无关）；Chromium OPFS 的 `File` 跨进程约 150 ms/100 MiB；IndexedDB 后端需要拷贝（0.25–0.55 s/100 MiB）。

真实 Safari 27.3（macOS，Apple Silicon，经 safaridriver，01 §13.1；3000 个小文件）：Storage Worker 中 OPFS 可用（WebObjectBackend），页面为 IndexedDB。页面 / Worker：1 KiB 文件 32 个并发写入 3158 / 3492 个/秒，顺序写入 0.7 / 0.7 ms/个，读回全部 284 / 316 ms，列目录 19 / 20 ms；100 MiB 流式写 / 读 258 / 1978 · 462 / 2834 MB/s；100 MiB 文件 `blob()` 98 · 1 ms（OPFS 的 `File` 按引用传递，与 Firefox 相同）；Worker 中 16 MiB 写 / 读 45 / 14 ms。测试机不同（Apple Silicon 本机对 Linux x86-64），不宜与上表逐项比较；与 Playwright WebKit 的实质差别是 Worker 有 OPFS。

iOS 26 的 Safari（模拟器，01 §13.1；iPhone 17 Pro，括号内为 iPad Pro 13 英寸）：Worker 中同样是 OPFS（WebObjectBackend），页面为 IndexedDB。页面 / Worker：1 KiB 文件 32 个并发写入 3226 / 3282（1523 / 1696）个/秒，顺序写入 0.7 / 0.7 ms/个，读回全部 291 / 302 ms，列目录 20 / 19 ms；100 MiB 流式写 / 读 169 / 1104 · 414 / 1362 MB/s（86 / 454 · 435 / 1192）；100 MiB 文件 `blob()` 267 · 2 ms；Worker 中 16 MiB 写 / 读 59 / 27 ms。iOS 18.6（iPhone 16 Pro，Worker）：小文件写入 2757 个/秒，100 MiB 流式写 / 读 576 / 1104 MB/s。模拟器跑在 Mac 上，数值偏乐观，真机（尤其内存与发热）需另测。

**内存**

- Storage Worker：基线 2–5 MB（JS 堆 + IDB 连接）；每个在途流 ≤ 窗口 × 块 = 4 MiB（两侧合计 ≤ 8 MiB）；默认每端口并发流 ≤ 8、句柄 ≤ 256、watch ≤ 64 → 单实例最坏 ~32–64 MiB，正常 < 1 MiB。
- 元数据**不常驻内存**（对比：全量常驻时 100k 文件约 20 MB），只缓存热点：LRU 10k 节点 ≈ 2–3 MB。
- App 侧 SDK：值对象极轻；`list()` 异步迭代分页，避免一次加载大目录。

**磁盘**

- 每节点 IDB 行 ~200–400 B（含索引）→ 100k 文件 ≈ 30–40 MB 元数据。
- 内联阈值 64 KiB：IDB 中小值存储效率高，且在 WebKit 上避开每文件 ≥ 1 MiB 的 SAH 计费；代价是 IDB 体积增长，对 >50k 个小文件的域，建议后续引入“打包文件”（WebPod 项目的小文件打包做法）作为优化项。

**可优化点**

1. 数据面直连 Worker（已采纳），Host 主线程零参与。
2. 请求合并（微任务批）+ 独立小写合并成单 IDB 事务（组提交：已实现为“前一个事务进行期间到达的合进下一个”，至多 64 条，不加等待窗口；实测见上）。
3. Blob 零拷贝读写（已采纳）；`<video>` 等媒体直接用 object URL。
4. 运行域 SW 提供 `/__graft/fs/<domain>/<path>` URL（需 SW 获得数据面端口，见 02 §3.4），使 `<img src>`、CSS `url()`、Range 请求可直接引用存储文件，免去 App 手动 `blob()` + objectURL —— 列为可选，见 §3.13 D5。
5. 可选内容去重（按 SHA-256，仅对 ≥ 1 MiB 且显式 `{dedupe:true}` 的写入），用于 App 包/附件等重复内容。
6. SDK 侧读缓存：按 etag 缓存小文件内容（默认关闭，`{cache: "etag"}` 开启），配合 watch 失效。
7. 大子树删除后台化（已采纳）。

## 3.12 需考虑的问题与风险

| 风险 | 影响 | 对策 |
|---|---|---|
| 浏览器清除 Host 源存储（用户清站点数据、存储压力淘汰） | 全部 App 数据丢失 | `persist()`；丢失检测（§3.9）；Host 侧导出/备份 API（`host.storage.export(domain) → ReadableStream(zip)`）；自定义后端做远端同步 |
| Safari 对第一方站点的 7 天脚本存储上限（低频使用的 Host，非主屏 Web App） | 全部 App 数据被清除；丢失检测的标记一并被清，不报告（§3.9） | 服务端记录"有数据" + 定期导出提示；Host 引导安装为 PWA/主屏 App（豁免）；或接入自定义同步后端（§3.13 D7）；Tauri 等原生壳不受影响 |
| WebKit 存储调用永不返回 | Host 卡死 | 所有后端调用带超时（10–15 s），超时降级并报告 |
| OPFS 偶发拒绝 SAH（Safari 负载下） | 打开失败 | 重试 250 ms × 20；绝不悄悄回退到空后端 |
| 共享名抢注/窥探 | 数据泄露 | 声明 + 策略 + ACL；命名空间与 appId 前缀绑定 |
| 恶意/失控 App 写满存储 | 影响 Host 与其他 App | 域配额；每端口并发/句柄/流上限；Host 可暂停端口 |
| App 持锁不放 / 实例假死 | 其他实例阻塞 | 实例断开即释放；`maxHoldMs`；Host 调试面板可强制释放 |
| bfcache/iOS 冻结持有锁与 SAH | 其他标签页阻塞 | `pagehide` 时释放（§3.8） |
| IDB 大事务失败 | batch 失败 | 批大小限制；对象数据在事务外写好，事务只切元数据 |
| OPFS `File` 快照在改写后不可读 | `blob()` 使用中报错 | 文档说明；`snapshot:true`；改写走新对象（旧对象在读者持锁期间不删，Blob 仍有效——方案 B 的附带收益） |
| Tauri 原生目录大小写不敏感（macOS/Windows） | 两个仅大小写不同的名称冲突 | Graft 语义定义为大小写敏感 + NFC；Tauri 后端检测到冲突时 `EEXIST` 并在 caps 报告 `caseInsensitive` |
| 运行域存储被 App 当作主存储使用 | 第三方分区、ITP 清除、版本切换/重装时丢失；Host 无法备份、配额与共享 | 模板、`llms.txt` 与 `validate` 静态检查（04 §SDK.7）提示；SDK 不提供运行域存储封装 |
| 跨域 move/copy 非原子 | 中途失败留下两份/半份 | 返回 `atomic:false`；失败时清理目标 |

### 3.12.1 实现中的防护（安全审查）

数据面端口上的请求来自不可信的 App 代码，引擎逐条检查（攻击型测试见 `packages/host/test/storage-attacks.test.ts`）：

- **授权**：每个请求先查端口绑定的域授权，再查覆盖该路径的租约；授权表按自有属性查找（`constructor`、`__proto__` 之类的“域”不会命中原型）；`sys:` 域从不授予 App；`move/copy` 两端、`batch` 每个操作分别检查；`estimate`、`lock` 需要域授权；借来的路径不能转借。
- **路径**：规范化拒绝 `..`、`.`、空段、NUL、反斜杠，域根之外无法表达。
- **请求体**：`offset/length/size` 必须是非负安全整数；写入数据必须是 `Uint8Array`/`Blob`。
- **单个请求的大小**：一次 `read`/`h.read` 至多 16 MiB（更大的文件走流），一次写入请求至多 64 MiB——否则一个请求就能让 Storage Worker 分配任意大的内存。
- **配额**：rw 句柄尚未提交的增长按域共同预留（同域所有打开的 rw 句柄合计不超过剩余配额，按最近一次提交时的用量计算），避免多个句柄各自占满剩余空间；整文件写、批量、上传在提交事务内再查一次。
- **资源**：每个会话在途请求、打开句柄（256）、写流与读流（各 8）、持有的锁（256）都有上限，超出 `E_STORAGE_BUSY`。
- **变更事件**：`graft.fs.change` 在保留命名空间中，App 发不出也注册不了；只投递给有该域授权的实例，借入方只收租约路径下的记录。
- 已知、接受的风险：数据面端口是持有即用的能力，App 若自己把它交给别的文档，那个文档就有了它的访问权（与 App 代为转发等价）；Host 源内的 `BroadcastChannel("graft:fs")` 只有 Host 源的代码能写（Host 是信任域）；按命名空间创建共享域信任 appId 前缀，而 appId 来自 Host 安装的清单——Host 若安装来源不明的 App，应给组织命名空间用 `"acl"` 策略并由 Host 预先创建这些域。

## 3.13 设计决策

以下原为开放问题，均按推荐方案采纳：

- **D1 卸载时的私有域**：默认移入 Host 的“已卸载”区保留 30 天（`createHost` 可配置，0 = 立即删除），同 appId 重装可恢复；Host 管理界面可立即清除；`uninstall(appId, { deleteStorage: true })` 立即删除（04 §SDK.3.3）。
- **D2 共享域默认策略**：`policy.sharedStorage` 默认 `"acl"`，未在清单声明的共享域一律拒绝；只有 appId 前缀与命名空间匹配的 App 才能**创建**共享域；全部 App 均可信的内网场景可设 `"declared"`。
- **D3 共享域配额**：计在共享域本身（独立配额，默认 `policy.storageQuota.shared`），不计入任何 App 的私有配额；Host 可为每个共享域单独设上限。
- **D4 跨 App 临时授权**（把文件或目录借给另一个 App）：已实现为 Host 内置方法 `graft.fs.share` / `graft.fs.borrow` / `graft.fs.revokeShare`：
  ```ts
  // 出借方 A
  const lease = await app.storage.share(dirOrFile, { to: "com.acme.b", access: "r" | "rw", ttlMs?: 600_000, persistAcrossNavigation?: false });
  // lease: { id, domain, path, kind, access, from, to, expiresAt }，可结构化克隆，A 经方法调用或事件交给 B
  await lease.revoke();                       // 或 app.storage.revokeShare(lease.id)
  // 借入方 B
  const f = await app.storage.borrow(lease);  // File | Directory，绑定 B 自己的会话
  (await app.storage.session()).onLeaseRevoked((id) => { /* 借期结束 */ });
  ```
  - Host 检查：A 对该域持有至少所借的权限（只能以域授权出借，借来的不能转借）、目标 App 已安装、节点存在、`policy.shareStorage?(req)` 不拒绝（默认允许：数据是 A 的）。租约只在内存中、不写 ACL；A 撤销、到期（`ttlMs`，最长 7 天）或 A 出借时的会话结束（文档消失）即失效；`{ persistAcrossNavigation: true }` 时按实例计：A 整页导航后重新连接即保留，A 的实例离开超过 10 s 才失效。B 的所有实例（包括之后连接的）都得到它。
  - 引擎按“路径租约”授权：只允许租约路径本身（文件）或其子树（目录）；`move/copy` 两端、`batch` 每个操作都要在授权内；`estimate`、`lock` 需要域授权。撤销时 B 收到 `{ notice: "lease-revoked" }`，经该租约打开的句柄、读流、写流被关闭（写流丢弃）。
  - 变更通知：借入方单独投递，记录按租约路径过滤，看不到域内其他路径。
- **D5 运行域 SW 直接提供存储文件 URL**：作为可选能力 `"storage": { "serve": true }`，默认关闭（避免存储路径被 App 内任意第三方脚本引用的意外暴露）；对媒体类 App 收益大。依赖 SW 获得数据面端口（02 §3.4 附加 port），与 01 的按需拉取同期（后续阶段）。
- **D6 与 WebPod 的关系**：Graft 不依赖 WebPod，也不提供 WebPod 相关包。需要时由应用自行在必要页面引入 WebPod，并用 Host SDK 的 `host.storage.domain(id)` 读写数据——例如把 pod 中构建出的 App 包经 `host.apps.install` 安装，或在 pod 里读写某个存储域做调试/迁移。这些作为**应用侧集成示例**提供，不属于 Graft 的 API 面。
- **D7 多设备同步**：不在本期；后端接口允许自定义实现（如以 `journal` 为增量源的同步后端），因此 `journal` 记录格式在 v1 即保持稳定，作为未来同步的基础。
- **D8 阈值初值**：内联 64 KiB、流块 1 MiB、信用窗口 4、单消息上限 256 KiB，在阶段 0 基准测试后校准。

## 3.14 与其他章节的接口

- **01 加载/运行域**：每 appId 独立运行源，instanceId→appId 由 Host 的包注册表确定；运行域只放可重建的包缓存（Cache Storage）与 SW，用户数据全在 Host 源；清单 `graft.json` 顶层 `storage` 段（`quota`、`shared[{ name, access: "r" | "rw" }]`、可选 `serve`）；派生 appId（草稿）有独立私有域；包仓库使用 `host.storage.system("packages")` 的内容寻址存储（§3.3.4）。
- **02 通信**：`graft.fs.connect` / `graft.fs.requestShared` 为保留命名空间中的 Host 内置方法，调用者身份由 Host 注入；方法结果可转移 `MessagePort`（数据面端口）；实例断开钩子用于回收端口、句柄、锁、流。数据面端口协议由本章定义，错误形状沿用 `GraftError`；流在数据面上以请求流水线实现，语义同 PortStream（02 §8.1，§3.6.3）；变更通知用 Host 内置事件 `graft.fs.change` 的订阅 filter 定向投递（02 §6.5）。
- **04 SDK**：App 侧 `app.storage.app()` / `app.storage.shared(name)`（`app = await connect()`，均 async，返回 `Directory`），存储 API 位于子入口 `@graftweb/app/storage`；Host 侧 `HostStorage`（§3.3.3，含 `domain(id).root()` / `usage()`）；`createHost({ storage, policy: { sharedStorage, storageQuota } })`，`storage` 省略时自动探测（§3.4.2），内置后端 `webObjectBackend()` / `idbBackend()` / `memoryBackend()`，Tauri 用 `tauriBackend()`；错误码 `E_STORAGE_*`（§3.5.2，附录 §4）；`useStorageFile` 基于 `file.watch()`；`watch()` 返回 `Subscription`（附录 §2）；`ChangeRecord.by` 用统一的 `Source` 形状（附录 §3）；时长选项统一以 `Ms` 结尾（`timeoutMs`、`maxHoldMs`）。

## 3.15 实现阶段建议的基准与测试

- 基准（Chromium / Firefox / WebKit / iOS，普通与隐私模式）：小文件写 1k 次（顺序/并发）、`list` 10k 项目录、1 GiB 顺序读写（端口流 vs Blob）、4 KiB 随机读写（SQLite-wasm 负载）、10k 文件子树删除、两标签页并发写与 watch 延迟。
- 正确性：崩溃注入（写对象后/提交前杀页面）→ 重开后无半文件（SQLite 的崩溃注入已实现，见 §3.5.3）；batch 全有或全无；ifMatch 冲突；bfcache 冻结后另一标签页可获锁；OPFS 不可用时回退与“已有数据不回退”；OPFS 上 rw SAH 打开期间他处 `getFile()`/read-only SAH 的行为（Chromium/Firefox/WebKit）；ACL 撤销后端口立即 `EACCES/ECLOSED`。
- 后端一致性测试套件：同一套用例跑 WebObject / IDB / Memory / Tauri（mock），保证自定义后端实现者有可执行的契约。
