# 04 · SDK API 与资源/性能分析

> 返回 [设计总览](README.md)

> 本章覆盖：Host SDK 与 App SDK 的完整 API 面、TypeScript 类型化契约、npm 包划分与体积预算、框架绑定、AI 生成 App 的友好性，以及资源与性能分析。
> 加载/运行域（01）、通信线协议（02）、存储后端（03）的内部细节分属各章；本章从 API 视角把它们串起来，对各章的依赖汇总在 §SDK.9。

## SDK.1 设计原则

1. **开箱即用，零配置可跑**：`createHost({ runtimeOrigin })` + `host.mount(appId, el)` 即可运行一个 App；App 侧 `await connect()` 一行连上。默认值覆盖 90% 场景（存储后端自动探测 OPFS→IndexedDB→内存，默认超时、默认沙盒属性）。
2. **一种心智模型贯穿两侧**：Host 与 App 都是"端点（Endpoint）"，都有 `expose / call / on / emit`；差别只在 Host 额外拥有注册表、实例管理与存储后端。跨 App 调用和调用 Host 使用同一 API，目标用 `"host"` 或 appId 表示。
3. **类型即契约**：方法与事件以 TS 类型定义一次，Host 与 App 共享（`@graftweb/protocol` 只提供工具类型，契约包由使用者定义）；运行时 schema 可选，不强制引入 zod 等依赖。
4. **安全默认**：调用者身份只来自 Host（App 不能自报）；未声明允许名单的方法默认仅 Host 可调（见 §SDK.4.3 推荐）；SDK 不提供绕过 Host 的直连，除非 Host 显式开启并在建立时绑定身份（§SDK.8.5）。
5. **无框架、无运行时依赖、可摇树**：核心包纯 ESM、无依赖；框架绑定是独立薄包。
6. **对 AI 友好**：API 名称常规、少重载、错误信息可直接指导修复；清单有 JSON Schema；有不需要构建的最小模板（§SDK.7）。

## SDK.2 npm 包划分与体积预算

| 包 | 内容 | 运行于 | 体积预算（min+gzip） |
|---|---|---|---|
| `@graftweb/protocol` | 线协议消息类型与编解码、错误码、契约工具类型（`defineContract`、`Transfer<T>`）、清单类型与 JSON Schema | 两侧共享 | ≤ 3 KB（类型为主；JSON Schema 单独入口 `@graftweb/protocol/manifest.schema.json`） |
| `@graftweb/app` | App SDK 核心：`connect`、端点（方法/事件）、生命周期钩子；存储 API 在子入口 `@graftweb/app/storage`（03 章的 Directory/File/FileHandle/流/batch/lock/watch），首次访问 `app.storage.*` 时动态加载；standalone 回退同样按需加载 | App iframe | 核心 ≤ 10.5 KB；`/storage` ≤ 6 KB |
| `@graftweb/app-fs`（可选） | `fs.promises` 子集适配、SQLite-wasm VFS（03 §3.5.3） | App iframe | ≤ 4 KB |
| `@graftweb/host` | Host SDK：`createHost`、注册表、实例管理、路由/转发、ACL、存储服务端；存储引擎与包解析/ZIP 首次使用时按需加载 | Host 页面 | 核心 ≤ 48 KB；存储引擎 chunk ≤ 20 KB；安装/ZIP chunk ≤ 9 KB |
| `@graftweb/host/storage` | 内置后端 `webObjectBackend()`（IDB 元数据 + OPFS 内容，默认）/ `idbBackend()` / `idbTreeBackend()` / `memoryBackend()`、`detectBackend()`，自定义后端的基类 `TreeBackend`（03 §3.4）；只传后端名（`"auto"` 等）时无需导入。`@graftweb/host/storage-worker` 是 Storage Worker 入口（引擎在 Worker 内） | Host（页面或 Worker） | 计入存储引擎 chunk |
| `@graftweb/host-tauri` | `tauriBackend({ root })` 与 `ProtocolRuntimeProvider`（01 §10.2） | Host（Tauri） | — |
| `@graftweb/runtime` | 运行域静态文件：`/__graft/init` 加载器页（固定路径）+ 版本化脚本 `/__graft/init-<ver>.js`、`/__graft/sw.js`、`/__graft/sdk/app.js`（App SDK 的 ESM 构建，供无构建 App 用）（01 §3.4） | 运行域 | init 脚本 ≤ 10 KB；sw ≤ 12 KB |
| `@graftweb/react` | Host 侧 `<GraftHost> <GraftApp>` 与 App 侧 `useGraft` 等 hooks（两个入口 `@graftweb/react/host`、`@graftweb/react/app`） | 两侧 | 各 ≤ 2 KB |
| `@graftweb/vue` · `@graftweb/svelte`（后续） | 同上 | 两侧 | 各 ≤ 2 KB |
| `@graftweb/pack` | 打包/校验库（与 Host 安装时的导入校验是同一份代码）+ CLI `graft`（`graft pack / check`，`--json` 输出结构化问题）；纯 JS，可在浏览器、Node、WebPod 中运行；Node 辅助在 `@graftweb/pack/node` | 构建期 | 不进入运行时 |
| `@graftweb/vite-plugin` | App 开发：生成/校验 `graft.json`、dev 时用模拟 Host 运行、`build` 后产出 `.graft` 包 | 构建期 | — |
| `@graftweb/create` | 模板脚手架（`npm create @graftweb`）（vanilla 无构建 / vite-ts；框架模板后续） | 构建期 | — |

依据与说明：
- App SDK 进入**每个** App 的包，并在每个实例中解析执行，所以预算最严。Comlink（约 1.1 KB）、Penpal（约 3–5 KB）这类只做请求/应答的库是下限；Graft 的端点还有可等待事件链、Subscription 与按需转发、流与端口收集、导航重连，核心预算定为 ≤ 10.5 KB（路由绑定的历史 shim 检测与 onNavigate 接管占约 0.2 KB；流、standalone 回退、诊断与路由监听均为按需 chunk）；03 章的存储 API（句柄、流、batch、lock、watch）放入子入口按需加载（≤ 6 KB），不用存储的 App 不付这部分成本。
- App 核心目前约 9.7 KB，余量约 300 B：端点（`rpc/endpoint`，约 11 KB min）已把流、可等待事件链、standalone 按需加载，剩下的是每个 App 都要的调用/暴露/订阅与错误序列化，没有可再拆的大块。新增进核心的功能应按需加载（例如契约 Standard Schema 校验只在方法带 `~standard` 时加载）；确实放不下时再评估预算，而不是挤占现有功能。
- 测量口径：`npm run size`（`scripts/size.mjs`）——esbuild 打包、压缩、代码分割，gzip -9。App 入口 `export { connect, defineContract, transfer } from "@graftweb/app"`，Host 入口 `export { createHost } from "@graftweb/host"`；"核心"为入口 chunk 加它静态导入的 chunk，其余各行为首次使用时加载的 chunk（App：storage、standalone；Host：存储引擎、安装/ZIP）。`--check` 超预算即失败，CI 中运行。
- Host SDK 每个 Host 只加载一次，预算比 App 宽，但最初的 20 KB 没有算进路由器与 Host 侧存储服务。0.2 实测核心约 44 KB；清单校验移出核心后约 43 KB，构成（min）：路由器约 31 KB（方法/事件路由、ACL、转发、可等待事件链、流）、Host 门面与实例约 17 KB、协议约 16 KB、Host 侧存储服务与 Directory/File 视图约 27 KB、运行时提供方约 8 KB、注册表约 6 KB。预算定为 48 KB。0.5 起 Host 自己的存储视图（Directory/File 与存储会话，约 14 KB min、4 KB gzip）在 Host 首次使用存储时加载，核心约 44 KB。按需部分：存储引擎与后端（FsEngine、TreeBackend、IDB/OPFS，约 17 KB）在首次存储访问时加载，用 Storage Worker 时只在 Worker 内；包解析、清单校验与 ZIP（`@graftweb/pack` 与 `@graftweb/protocol/manifest`，约 8.2 KB，预算 9 KB）在安装包、存储导出/导入时加载；zip 解压用原生 `DecompressionStream("deflate-raw")`（Chrome 103+/Firefox 113+/Safari 16.4+，01 §2.1），不打包 JS inflate；`@graftweb/devtools`（约 4 KB）是独立包，Host 不引用。
- 打包器注意：esbuild 代码分割按静态可达分配文件，核心用到的 index 再导出的模块即使未被使用也会进入核心 chunk（Rollup/Vite 先摇树再分块，不受影响）。所以后端只从 `@graftweb/host/storage` 导出，Host 内部也不经存储 index 引用服务；清单校验（`validateManifest`、`manifestSchema`）只从 `@graftweb/protocol/manifest` 导出，协议入口只保留常量与类型（入口再导出它时，esbuild 下它落在核心，约 3 KB gzip）。
- 后续拆分（降低 Host 核心）：(1) 存储服务的域管理/共享/配额在首次存储使用时加载；(2) 路由器的可等待事件链与流转发按需加载（与 App 侧 `awaited`/`streams` chunk 同法）。
- `/__graft/init` 页必须是固定路径（catch-all 与 `init?to=` 都指向它），版本化的是它引用的脚本 `/__graft/init-<ver>.js`，可长缓存（`Cache-Control: immutable`）；`sw.js` 路径固定（SW 的身份与更新检查按脚本 URL；作用域靠 `Service-Worker-Allowed`），用 `importScripts` 拉版本化实现（01 §3.4）。
- **App SDK 的提供方式有两种**：(a) App 构建时 bundle 进去（版本由 App 锁定）；(b) 运行域提供 `/__graft/sdk/app.js`，App 用 `<script type="module">import { connect } from "/__graft/sdk/app.js"`（无构建场景、AI 生成小程序首选）。线协议带版本区间并做能力协商（02 §3.1 的 hello `v:[min,max]` + `caps`），两者可共存。

## SDK.3 Host SDK

### SDK.3.1 创建

```ts
import { createHost } from "@graftweb/host";
import { webObjectBackend } from "@graftweb/host/storage";

const host = await createHost({
  runtime: {
    origin: "https://{app}.run.example.com",   // 运行域；省略时为公共运行域 https://{app}.graftrun.top（DEFAULT_RUNTIME_ORIGIN，部署最新运行时，靠握手的协议版本区间协商；需固定版本请自托管）；{app} 替换为 01 §3.2 的 key（appId 加盐哈希）
    // 或 origin: "https://run.example.com"  单源路径模式：仅限全部 App 可信的开发场景（01 §3.3 方案 D），生产禁用
    originSalt: "…",                         // 可选：{app} 替换为 appId 加盐哈希的 key（01 §3.2），不暴露原始 appId
    provider: undefined,                     // 可选 RuntimeProvider（01 §10）：默认 SwRuntimeProvider；Tauri 用 ProtocolRuntimeProvider；开发用 DevRuntimeProvider
    sandbox: "allow-scripts allow-same-origin allow-forms allow-popups allow-modals allow-downloads", // 默认值，可收紧
    allow: "",                               // iframe allow 的 Host 上限；实际 allow = Grant 批准的清单 permissions.browser ∩ 此上限（01 §4）。默认空，敏感能力（如 clipboard-read）须经清单申请 + Grant
  },
  storage: webObjectBackend(),      // 省略则自动探测：webObject(OPFS) → idb → memory（03 §3.4.2）；Tauri：tauriBackend({ root })
  // 注册表与包存于 host.storage.system("packages")（01 §8、03 §3.3.4），随存储后端走；测试用 memoryBackend()
  policy: {
    defaultMethodAccess: "host-only", // 未声明 allow 的 App 方法：仅 Host 可调（推荐默认）
    maxLiveInstances: 8,              // 超出时按 LRU 休眠（§SDK.8.4）
    callTimeoutMs: 30_000,
    readyTimeoutMs: 15_000,           // 框架里的文档在其 1/3 内一声不响（加载器与 App 都没有 hello）时，重新加载框架一次，不延长期限（运行域部署切换期间，页面与它引用的脚本可能来自不同版本）
    watchdog: { timeoutMs: 10_000, action: "report" }, // 看门狗（§SDK.8.4）：timeoutMs 内不回应 ping 即 unresponsive（0 关闭）；action "terminate" 时同时终止
    tabMode: "off",                   // host.openTab 允许哪些 App："off"（默认）| appId[] | "all"；标签页里的 App 没有 sandbox（01 §10.4）
    onNavigateRequest: undefined,     // (req, caller) => boolean | Promise<boolean>：App 请求 Host 导航（§SDK.4.4），Host 导航后返回 true，false 拒绝；省略则不提供
    decideGrant: undefined,           // (manifest, previous) => Grant | Promise<Grant>：每次安装/发布版本时裁决授予清单申请中的哪些（01 §2.4），可以查服务器或问用户；previous 为此前的 Grant（首次安装为 undefined）；install 的 grant 选项覆盖其结果的对应字段；省略则授予全部申请（requestedGrant）
    sharedStorage: "acl",             // 共享存储域授权（03）："declared" | "acl"（默认）| (req) => boolean | "r" | "rw" | Promise<…>；未在清单 storage.shared 声明的一律拒绝
    storageQuota: { app: 100 * 2 ** 20, shared: 500 * 2 ** 20 }, // 每域默认配额（03 §3.9），优先级：Host 策略 > 清单 storage.quota > 此默认
  },
  debug: false,                     // 开发模式：ACL 拒绝返回 E_ACCESS_DENIED + hint；生产统一 E_NOT_FOUND_METHOD（防探测）
  logger: console,                  // 或 { debug, info, warn, error }
});
```

`createHost` 返回 `Promise<GraftHost>`：它要打开注册表、探测存储后端。运行域在本浏览器能否运行 App 由独立的 `host.checkRuntime()` 预检（§SDK.3.2）。

### SDK.3.2 GraftHost 接口

```ts
interface GraftHost extends Endpoint<"host"> {
  readonly apps: AppRegistry;          // 安装/查询/卸载
  readonly instances: ReadonlyMap<InstanceId, AppInstance>;
  readonly storage: HostStorage;       // Host 直接访问任意存储域（信任域）

  /** 启动 App 并挂载到容器；返回的实例在 ready 前即可监听事件 */
  mount(appId: AppId, container: HTMLElement, opts?: MountOptions): AppInstance;
  /** 启动但不挂载（后台 App，如定时任务、服务型 App）；iframe 放在 Host 管理的隐藏容器中 */
  launch(appId: AppId, opts?: LaunchOptions): AppInstance;
  /** 新标签页模式（01 §10.4）：在用户点击中同步调用；只对 policy.tabMode 允许的 App。实例 mode 为 "tab"，没有 frame */
  openTab(appId: AppId, opts?: LaunchOptions & { guard?: boolean }): AppInstance;
  /** 预检：隐藏的 probe iframe 注册 SW、打开 Cache 后报告；每个 Host 页面只探测一次。{ frame: "ok" } 或 { frame: reason, code, message } */
  checkRuntime(): Promise<RuntimeCheck>;
  /** 按 App 预热：为指定 App 推包并激活其运行域 SW（每 App 一源，无法做通用空闲池；01 §11）。省略参数 = 最近使用的若干 App */
  prewarm(appIds?: AppId[]): Promise<void>;

  /** 全局事件：installed / uninstalled / updated / instance(created|ready|crashed|exited|hibernated) / unresponsive / responsive（看门狗，§SDK.8.4） */
  onLifecycle<K extends keyof HostLifecycleEvents>(type: K, fn: (e: HostLifecycleEvents[K]) => void): Unsubscribe;
  diagnostics(): HostDiagnostics;      // 实例、通道、订阅表、未完成调用、存储使用量快照
  dispose(): Promise<void>;
}

interface MountOptions extends LaunchOptions {
  /** iframe 的 className / style（CSS 属性名 → 值）/ title（无障碍，默认 App 名称），默认 100% 填满容器；挂载后用 instance.setFrameAttributes() 修改 */
  frame?: { className?: string; style?: Record<string, string>; title?: string };
  /** iframe 高度跟随 App 文档的高度，限定在 [min, max]（默认 1 与 100000 CSS 像素）；mount 时读取 */
  autoHeight?: boolean | { min?: number; max?: number };
  /** 首次加载时显示的占位（默认无，React 绑定提供 fallback prop） */
  placeholder?: HTMLElement;
}

interface LaunchOptions {
  instanceId?: string;           // 指定则可复用（同 id 的实例已存在时返回它）；默认随机
                                 // 清单 instances.multiple: false 时，再次 mount/launch 返回已有实例（容器不同则 moveTo）；Host 策略可改为抛 E_SINGLE_INSTANCE
  prefetchOnly?: boolean;        // 只把包推到运行域并激活 SW，不创建可见实例（预取，01）
  version?: string;              // 默认 registry 中的 active 版本
  route?: string;                // 初始路由，例 "/orders/42"（SPA 由清单决定如何映射，01）
  params?: Record<string, JsonValue>; // 启动参数，App 侧 app.context.params
  keepAlive?: boolean;           // 不参与 LRU 休眠
  signal?: AbortSignal;          // 中止启动 = terminate
}
```

**内容高度（autoHeight）**：仪表盘小部件、嵌入卡片按内容定高。Host 在 frame 名的 ctx 里加 `"size":true`，运行域的 context.js（01 §3.5）据此用 ResizeObserver 观察 `<html>`，每帧至多一次、高度（向上取整）变化时，用窗口级消息 `postMessage({graft:"size", height}, 父窗口源)` 上报（父窗口源取 location.ancestorOrigins，没有时取运行域的 hostOrigins，02 §3.1）。App 也可以调用 `app.reportSize(h)` 自己上报（走 Channel 的 `graft.app.size`），调用之后 context.js 停止上报，适合高度不等于 `<html>` 的布局。Host 只接受该实例窗口与源的上报，裁剪到 [min, max]，并限速（每 50 ms 至多改一次 iframe 的 `height`，期间最后一次上报在间隔结束时生效）；休眠后恢复的新 iframe 沿用上次的高度。min 至少为 1：没有面积的 iframe 浏览器不渲染，其文档就无法再报告变高。App 自己的 `html, body { height: 100% }` 会让高度只增不减（文档高度跟随 iframe）。不注入 context.js 的 App（01 §3.5）只能用 `app.reportSize`。React `<GraftApp autoHeight>`、Vue `:auto-height`、Svelte `autoHeight`、`<graft-app auto-height auto-height-min auto-height-max>`。

### SDK.3.3 应用注册表

```ts
interface AppRegistry {
  /** 安装或更新。source：.graft 包字节 / 文件映射 / URL（Host 自己 fetch，Graft 不要求服务器但允许） */
  install(source: PackageSource, opts?: InstallOptions): Promise<InstalledApp>;
  list(): Promise<InstalledApp[]>;
  get(appId: AppId): Promise<InstalledApp | undefined>;
  uninstall(appId: AppId, opts?: { deleteStorage?: boolean; purgeRuntime?: boolean }): Promise<void>; // 默认保留 app:<id> 存储域；purgeRuntime 清运行域缓存（01）
  export(appId: AppId, version?: string): Promise<Blob>;          // 重新打包为 .graft（分发/备份）
  setActiveVersion(appId: AppId, version: string): Promise<void>; // 回滚
  publish(draftId: AppId, opts?: { deleteDraft?: boolean }): Promise<InstalledApp>; // 草稿内容成为基础 appId 的新 active 版本（不重传字节），默认删除草稿
  versions(appId: AppId): Promise<InstalledVersion[]>;
  /** 是否已安装这个内容哈希的包（任一 App 的任一版本），用于与服务端目录同步 */
  has(contentHash: string): Promise<boolean>;
  /** 当前 Grant（副本） */
  grant(appId: AppId): Promise<Grant>;
  /** 替换 Grant，不必重装（例如收回某项授权）。之后建的 frame 按新 Grant；运行中的实例保留建 frame 时的 CSP/sandbox/allow，直到 frame 重建（reload、休眠后恢复、下次启动）；reload: "running" 则立即重载该 App 正在运行的实例。默认 "next-launch" */
  setGrant(appId: AppId, grant: Grant, opts?: { reload?: "running" | "next-launch" }): Promise<void>;
  /** 仅校验不安装：返回结构化问题列表（供 AI 修复循环） */
  validate(source: PackageSource): Promise<ValidationResult>;
}

type PackageSource =
  | ArrayBuffer | Uint8Array | Blob                     // .graft（zip）字节
  | { files: Record<string, string | Uint8Array | Blob> } // 文件映射（AI/WebPod 直接产物，免打包）
  | { url: string }
  | { directory: FileSystemDirectoryHandle };           // 从 OPFS/WebPod 工作区目录安装

interface InstallOptions {
  activate?: boolean;     // 默认 true：安装后成为 active 版本；false 用于"预发布/灰度"
  draft?: boolean;        // 安装为草稿：派生 appId "<appId>--draft-<n>"（独立源、独立 Grant、独立私有域，01 §3.2）；同一草稿重复 install 覆盖其内容
  keepVersions?: number;  // 保留历史版本数，默认 3
  trust?: TrustLevel;     // "untrusted"（默认）| "trusted"；影响默认 sandbox 与可申请的能力
  grant?: Partial<Grant>; // 预先批准清单申请的权限（uses/storage.shared/exports），覆盖 policy.decideGrant 结果的对应字段（01）
  provenance?: PackageProvenance; // 来源记录（如 "ai-generated" + 会话 id），便于审计（01 PackageIndex）
  expect?: { contentHash: string; appId?: string; version?: string }; // 这次安装必须是的包：不一致则 E_PACKAGE_MISMATCH，不写入；contentHash 已安装时不读取 source（不下载），只按 activate 使该版本成为 active
}

interface InstalledApp {
  appId: AppId; name: string; activeVersion: string;
  manifest: GraftManifest;     // 解析后的 graft.json（01 定义 schema）
  contentHash: string;         // 包内容哈希（01），用于缓存与实例复用判断
  installedAt: number; size: number;
}
```

注意：注册表里存的是**包数据**（Host 侧存储，03 后端或专用 IDB store），安装不触网；把包送到运行域是 01 在加载时完成的。安装时做：解包 → 校验清单（JSON Schema + 语义检查，如入口文件存在、方法名合法）→ 计算哈希 → 写入注册表 → 触发 `installed / updated` 事件；正在运行的旧版本实例收到 `graft.lifecycle.update`（App 侧 `app.onUpdate`），是否及何时重载由清单 `update`（`"reload" | "prompt" | "next-launch"`）与 Host 策略决定（01 §8.1）。

### SDK.3.4 实例（AppInstance）与生命周期

```ts
type InstanceState =
  | "loading"     // iframe 已建，init 页加载、包传输、SW 注册（01）
  | "booting"     // 已重定向到 App 首页，等待 App 调用 connect()/ready()
  | "ready"       // 握手完成、App 声明 ready，可调用
  | "hibernated"  // iframe 已销毁，保留实例记录与快照，可 resume（§SDK.8.4）
  | "crashed"     // 超时未 ready、通道断开、渲染进程崩溃（iframe 失联）
  | "terminated"; // 主动结束，终态

interface AppInstance {
  readonly id: InstanceId; readonly appId: AppId; readonly version: string;
  readonly state: InstanceState;
  readonly frame: HTMLIFrameElement | null;  // hibernated/terminated 时为 null；tab 模式始终为 null
  readonly mode: "frame" | "tab";            // "tab"：host.openTab 打开的标签页，不能 hibernate/moveTo（E_UNSUPPORTED_OPERATION）
  readonly ready: Promise<void>;             // 进入 ready 即 resolve；crashed/terminated 则 reject（GraftError）

  /** 以实例为目标的远程代理（调用 App 暴露的方法），类型来自契约 */
  remote<C extends Contract>(contract?: C): RemoteOf<C>;
  call(method: string, ...args: unknown[]): Promise<unknown>;     // 动态调用
  emit(event: string, payload?: unknown, opts?: EmitOptions): Promise<EmitResult> | void;
  on(event: string, fn: Handler): Unsubscribe;                    // 只听该实例发出的事件

  on(type: "state", fn: (s: InstanceState, prev: InstanceState) => void): Unsubscribe;
  on(type: "error", fn: (e: AppRuntimeError) => void): Unsubscribe;   // App 未捕获异常、console.error（可选转发，§SDK.7.5）
  on(type: "navigate", fn: (route: string) => void): Unsubscribe;     // App 路由变化（SPA，可用于 Host 地址栏同步）
  on(type: "title", fn: (title: string) => void): Unsubscribe;
  on(type: "unresponsive" | "responsive", fn: (e: { silentMs: number }) => void): Unsubscribe; // 看门狗（§SDK.8.4）
  readonly unresponsive: boolean;              // 看门狗判定卡死且尚未恢复

  navigate(route: string): Promise<void>;      // 请 App 切换路由（App 未处理时，按清单 SPA 规则整页导航）
  reload(opts?: { version?: string }): Promise<void>;  // 同实例 id 重载，可切换版本
  hibernate(): Promise<void>;
  resume(container?: HTMLElement): Promise<void>;
  /** 移到另一个容器。注意：移动 iframe DOM 会导致 iframe 重新加载（浏览器行为），SDK 会在需要时做"休眠-恢复"，
   *  或在支持 moveBefore()（Chrome 133+ 的状态保持移动）时原地移动 */
  moveTo(container: HTMLElement): Promise<void>;
  /** 替换 MountOptions.frame：立即作用于当前 iframe，之后为该实例重建的 iframe（reload、休眠后恢复）也沿用；style 里没有 color-scheme 时保留主题的 color-scheme（§SDK.4.1） */
  setFrameAttributes(attrs: { className?: string; style?: Record<string, string>; title?: string }): void;
  readonly frameAttributes: { className?: string; style?: Record<string, string>; title?: string };
  terminate(reason?: string): Promise<void>;  // tab 模式同时关闭标签页；用户关闭标签页时实例 terminated（reason "closed"）
  focus(): void;                               // 聚焦标签页（tab 模式）或 iframe
}
```

状态迁移：

```
loading ──(01 加载完成, 重定向)──▶ booting ──(App connect+ready)──▶ ready
   │                                 │                               │  ▲
   └──── 超时/错误 ─────────────────▶ crashed ◀── 通道断开/心跳失败 ──┘  │
ready ──hibernate()/LRU──▶ hibernated ──resume()/被调用(按需唤醒)──▶ loading
任一非终态 ──terminate()──▶ terminated
```

关键行为：
- **调用在 ready 前排队**：对 loading/booting 实例的 `call` 不报错，排队到 ready（受 `callTimeoutMs` 约束），这样 `host.mount(...).remote().foo()` 可以直接写。
- **按需唤醒**：对 hibernated 实例的调用/事件触发 `resume`（若 App 清单声明 `wakeOn` 或 Host 策略允许；否则 `GraftError("E_HIBERNATED")`）。
- **崩溃检测**：iframe `load` 事件异常 + `ready` 超时；卡死由看门狗报告（§SDK.8.4，02 §3.3 的心跳），它不改变状态。崩溃后不自动重启（避免循环），由 `on("state")` 决定；React 绑定提供 `autoRestart={n}`。
- **退出**：App 可调 `app.exit()` 请求结束；Host 收到 `exited` 生命周期事件后默认 terminate。

### SDK.3.5 Host 作为端点：注册方法、事件、存储

```ts
// 注册宿主方法（App 调用 app.call("host", "erp.getOrder", id)）
host.expose("erp.getOrder", async (id: string, ctx) => {
  ctx.caller;          // Source：{ kind: "app", appId, instanceId } | { kind: "host" } —— 由 Host 注入，App 无法伪造
  ctx.callerVersion;   // 调用方 App 的版本（kind 为 "app" 时），需要按版本兼容时使用
  ctx.signal;          // 调用方取消/超时时 abort
  return db.orders.get(id);
}, { allow: ["com.acme.*", "com.acme.report"] }); // 允许名单（通配仅后缀 *），省略 = 所有已安装 App

// 要等用户的方法（确认弹窗、文件选择）：interactive 时没有截止时间，只有取消能结束调用（02 §5.2）
host.expose("erp.perm.request", (scope: string, ctx) => showConsentDialog(scope, ctx.signal), { interactive: true });

// 一次注册一组（配合契约，见 §SDK.5）
host.expose(ErpContract, { getOrder, listOrders }, { allow: "*" });

// Host 发事件到 App（按需转发：只有订阅了的实例会收到）
host.emit("erp.orderChanged", { id: "42" });
// 可等待、可取消事件：链式经过各订阅者，返回最终 payload 或 cancelled
const r = await host.emit("erp.beforeDelete", { id: "42" }, { await: true, cancelable: true });
if (r.cancelled) showToast(r.reason);

// Host 订阅任意 App 的事件（含来源信息）
host.on("report.generated", (payload, ctx) => { ctx.source.appId; });

// 存储（Host 是信任域，可访问任意域）
const dir = await host.storage.domain("app:com.acme.report").root();
const shared = await host.storage.domain("shared:acme.erp/invoices").root();
await host.storage.usage(); // 各域占用，配合 navigator.storage.estimate()
```

### SDK.3.6 错误与诊断

所有 SDK 抛出的错误都是 `GraftError`（`@graftweb/protocol` 定义，跨通道可序列化）：

```ts
class GraftError extends Error {
  code: GraftErrorCode;      // 稳定字符串，AI/程序可分支
  detail?: JsonValue;        // 结构化上下文
  hint?: string;             // 一句修复建议（面向开发者与 AI）
}
type GraftErrorCode =
  // 通信（02 语义）
  | "E_NOT_FOUND_METHOD" | "E_ACCESS_DENIED" | "E_TIMEOUT" | "E_ABORTED" | "E_DISCONNECTED"
  | "E_TARGET_UNAVAILABLE" | "E_HIBERNATED" | "E_SERIALIZE" | "E_REMOTE" | "E_RESERVED" | "E_EXISTS"
  | "E_INVALID_NAME" | "E_BACKPRESSURE" | "E_MESSAGE_TOO_LARGE" | "E_PROTOCOL" | "E_PROTOCOL_VERSION"
  // 注册表/加载/实例（Host 本地）
  | "E_NOT_FOUND_APP" | "E_MANIFEST_INVALID" | "E_PACKAGE_INVALID" | "E_PACKAGE_MISMATCH" | "E_RUNTIME_UNREACHABLE" | "E_CRASHED"
  | "E_RUNTIME_UNSUPPORTED"   // 运行域不可用：detail.reason = "storage-blocked" | "sw-unavailable" | "opener-blocked" | "popup-blocked" | …（01 §9.1、§10.4）
  | "E_SINGLE_INSTANCE"       // 清单 instances.multiple: false 且 Host 策略选择拒绝第二个实例
  | "E_UNSUPPORTED_OPERATION" // 实例当前模式不支持该操作：tab 模式的 hibernate/moveTo
  // 存储（03，detail.errno 给 POSIX 名）
  | "E_STORAGE_NOT_FOUND" | "E_STORAGE_EXISTS" | "E_STORAGE_NOT_DIR" | "E_STORAGE_IS_DIR" | "E_STORAGE_NOT_EMPTY"
  | "E_STORAGE_INVALID" | "E_STORAGE_DENIED" | "E_STORAGE_BUSY" | "E_STORAGE_CONFLICT" | "E_STORAGE_QUOTA"
  | "E_STORAGE_CLOSED" | "E_STORAGE_IO" | "E_STORAGE_UNSUPPORTED";
// 完整码表与含义见附录 §4；E_REMOTE：对方处理函数抛出的普通错误（保留 name/message，stack 仅开发模式）
```

防探测：生产模式下无权调用与方法不存在统一返回 `E_NOT_FOUND_METHOD`；`createHost({ debug: true })` 时返回 `E_ACCESS_DENIED` 及 hint，例如 "Method 'erp.getOrder' allows ['com.acme.*']; caller is 'org.other.app'. Add the caller to 'allow' when exposing."。

诊断：`host.diagnostics()` 返回快照（实例与状态、每个通道未完成调用数与最老调用年龄、订阅表、每秒消息数/字节数、存储各域用量）；`createHost({ debug: true })` 开启线协议跟踪（`logger.debug` 输出每条消息摘要），并在 `globalThis.__GRAFT__` 暴露 host 供 DevTools 检查。后续可做 DevTools 扩展面板，非首期。

## SDK.4 App SDK

### SDK.4.1 连接与上下文

```ts
import { connect } from "@graftweb/app";   // 或 "/__graft/sdk/app.js"

const app = await connect({ timeoutMs: 10_000 }); // 与 Host 握手（02）；在 Graft 之外打开时见下
app.context;
// {
//   appId: "com.acme.report", instanceId: "i_8f3...", version: "1.2.0",
//   params: { orderId: "42" },        // LaunchOptions.params
//   route: "/orders/42",
//   host: { name: "Acme ERP", sdkVersion: "1.0.0", capabilities: ["storage", "events.await", "transfer"] },
//   locale: "zh-CN", theme: { mode: "dark", tokens?: {...} }   // Host 可选提供，变化时发 "context" 事件
//   user?: { id: "u_42", displayName: "Ada", avatar?: "https://…" }, timeZone?: "Asia/Shanghai"   // 同上，Host 决定给不给
// }

// 先注册方法/订阅，再声明就绪：Host 在 ready 后才放行排队的调用，避免竞态
app.expose("report.render", async (orderId: string, ctx) => renderTo(orderId), { allow: ["host"] });
app.ready();
```

- `user` 与 `timeZone`（可选）：Host 在 `createHost({ user, timeZone })` 或 `host.setContext()` 中提供。`user` 只用于显示：Host 只转发 `id`、`displayName`、`avatar`（URL）三个字段，其余字段（令牌、邮箱等）一律丢弃，不是身份凭据——App 要确认身份须调用 Host 的方法；`setContext({ user: null })` 表示无人登录。`timeZone` 是 IANA 名，Host 用 `Intl.DateTimeFormat` 校验，不合法时 `setContext` 抛 RangeError。这样 App 不必知道平台自己的用户接口。
- `connect()` **幂等**：多次调用返回同一对象（多个库/组件都可以调用）。
- **在 Graft 之外运行**（直接打开 App 的 dev server）：`connect()` 在超时后抛 `E_TARGET_UNAVAILABLE`；`connect({ fallback: "standalone" })` 则返回一个本地模拟 Host（方法未实现即报错、存储用当前源 OPFS/内存），方便开发与 AI 预览。`@graftweb/vite-plugin` 的 dev 模式提供完整模拟 Host（§SDK.7.4）。
- **connect 之前的主题与语言**：Host 把 `theme.mode` 与 `locale` 写进 App iframe 的 frame 名（`"graft:<appId>\n{...,"ctx":{"theme":"dark","locale":"zh-CN"}}"`，与 07 的历史种子同一 JSON；不放 tokens 或任何 Host 内部信息——frame 名对 App 可见；locale 须是 BCP 47 形状、≤ 35 字符，否则省略；超出 frame 名长度上限时整个 ctx 省略），并给 iframe 设置 `color-scheme` 样式（MountOptions.frame.style 中已有 `color-scheme` 时不动）。运行域的 `/__graft/context.js`（01 §3.5）在首帧前据此设置 `<html data-graft-theme="dark" data-graft-locale="zh-CN">` 与零特异性的 `color-scheme`，App 的 CSS 可直接用 `:root[data-graft-theme="dark"]` 或 `light-dark()`，避免先亮后暗的闪烁。`host.setContext()` 立即更新 iframe 的 `color-scheme` 并改写 frame 名（供之后的文档读取），已连接的 App 收到 context 事件，SDK 同步 `<html>` 属性。只认 nonce 或使用 `'strict-dynamic'` 的 App 不注入 context.js（01 §3.5），connect 前拿不到主题，iframe 的 `color-scheme` 仍然生效。
- **主题 token 的命名**：`theme.tokens` 的键与值由 Host 与 App 约定，Graft 不检查。推荐沿用 shadcn/ui 的 CSS 变量名（去掉 `--`）：background、foreground、card、card-foreground、popover、popover-foreground、primary、primary-foreground、secondary、secondary-foreground、muted、muted-foreground、accent、accent-foreground、destructive、border、input、ring、radius，值为 CSS 值（颜色、长度）。App 把它们写成自己的 CSS 变量（`--primary` 等），用 shadcn/ui 或同名 Tailwind 主题变量的 App 不必再做映射；Host 只给其中一部分时，其余沿用 App 自己的默认值。
- **整页导航后重连**：App 内部的全页跳转（非 SPA）会使通道断开，新页面再次 `connect()` 时 SDK 恢复同一 instanceId 的会话（02/01 负责重新传递端口），已注册的 Host 侧订阅表按新页面重建。

### SDK.4.2 GraftApp 接口

```ts
interface GraftApp extends Endpoint<AppId> {
  readonly context: AppContext;

  // —— 方法 ——
  expose(name: string, fn: MethodImpl, opts?: ExposeOptions): Unsubscribe;
  expose<C extends Contract>(contract: C, impl: ImplOf<C>, opts?: ExposeOptions): Unsubscribe;
  // ExposeOptions.context: "last"（默认，fn(...args, ctx)）| "first"（fn(ctx, ...args)，契约实现的类型为 ImplOf<C, "first">）；Host 与 App 相同（§SDK.5.2）
  call(target: Target, method: string, ...args: unknown[]): Promise<unknown>;
  remote<C extends Contract>(target: Target, contract?: C): RemoteOf<C>;
  /** 带调用选项的视图：app.with({ timeoutMs, signal }).call(target, method, ...args) */
  with(opts: CallOptions): Pick<GraftApp, "call" | "remote" | "emit">;
  requestPort(opts: { purpose: string }): Promise<MessagePort>;  // 附加 port（Worker/SW 直连 Host，02 §3.4）

  // —— 事件 ——
  on(event: string, fn: Handler, opts?: { from?: "host" | AppId | "*" | Array<"host" | AppId>; priority?: number }): Subscription;
  once(event: string, opts?): Promise<unknown>;
  emit(event: string, payload?: unknown, opts?: EmitOptions): Promise<EmitResult> | void;
  declareEvent(name: string, opts: { allow?: AccessList; await?: boolean; cancelable?: boolean }): void;
  onState(fn: (s: "connecting" | "ready" | "disconnected") => void): Unsubscribe;

  // —— 存储（03 的面向对象 API 入口） ——
  readonly storage: {                          // 完整语义见 03 §3.5
    app(): Promise<Directory>;                 // app:<appId> 私有域根目录
    shared(name: string): Promise<Directory>;  // shared:<name>；须在清单声明，经 policy.sharedStorage 授权，否则 E_STORAGE_DENIED
    batch(fn: (b: BatchBuilder) => void, opts?: { signal?: AbortSignal; timeoutMs?: number }): Promise<NodeInfo[]>; // 原子批量提交
    lock<T>(name: string, fn: () => Promise<T>, opts?: { mode?: "exclusive" | "shared"; signal?: AbortSignal; timeoutMs?: number }): Promise<T>;
    estimate(): Promise<{ domainUsage: number; domainQuota: number; originUsage: number; originQuota: number; persisted: boolean }>;
    readonly persistent: boolean;              // 后端回退到内存时为 false
  };

  // —— 生命周期 ——
  ready(): void;
  onSuspend(fn: () => void | Promise<void>): Unsubscribe;   // 即将休眠：保存状态（时限 3 s）；封装 Host 事件 graft.lifecycle.suspend
  onUpdate(fn: (e: { version: string }) => void | false): Unsubscribe; // 新版本已安装（graft.lifecycle.update，可等待可取消：返回 false 推迟重载）
  onResume(fn: (snapshot?: JsonValue) => void): Unsubscribe;   // graft.lifecycle.resume
  setSnapshot(data: JsonValue): void;           // 休眠时交给 Host 保存的小状态（≤ 64 KB），resume 时回传
  setTitle(title: string): void;                // Host 可显示在标签页/窗口标题
  reportRoute(route: string): void;             // SPA 路由变化（路由适配器会自动调用）
  reportSize(height: number): void;             // 文档高度，供 autoHeight（§SDK.3.2）；调用后运行域的自动上报停止
  navigateHost(to: string | { app: AppId; route?: string }, opts?: { newTab?: boolean; replace?: boolean }): Promise<void>; // 请求 Host 导航（§SDK.4.4）
  exit(): void;
}

type Target = "host" | AppId | { app: AppId; instance: InstanceId };   // 缺省实例时按 02 §5.4 选主实例
interface CallOptions { signal?: AbortSignal; timeoutMs?: number; transfer?: Transferable[]; waitForProviderMs?: number; retry?: number }
interface EmitOptions {
  await?: boolean; cancelable?: boolean; timeoutMs?: number; transfer?: Transferable[];
  subscriberTimeoutMs?: number;            // 每段订阅者超时，默认 3000（02 §6.3）
  onError?: "continue" | "abort";          // 订阅者出错/超时：默认 continue
}
type Source = { kind: "host" } | { kind: "app"; appId: AppId; instanceId: InstanceId };  // 线协议同形
type EmitResult<P = unknown> =
  | { cancelled: false; payload: P; errors: { by: Source; error: GraftError }[] }
  | { cancelled: true; payload: P; by: Source; reason?: string; errors: { by: Source; error: GraftError }[] };
/** on() 返回值：可直接调用以退订；subscribed 在 Host 登记订阅且相关来源收到 interest 后 resolve（02 §6.5） */
type Subscription = Unsubscribe & { subscribed: Promise<void>; onRevoked(fn: (e: GraftError) => void): void };
type AccessList = "*" | "host" | Array<"host" | AppId | string /* 后缀通配 "com.acme.*" */>;
```

事件处理器签名（订阅者在可等待事件中更新 payload / 取消）：

```ts
app.on("erp.beforeDelete", (payload, ev) => {
  ev.source;               // { kind: "host" } | { kind: "app", appId, instanceId } —— Host 保证
  ev.awaitable; ev.cancelable; ev.signal;   // signal：事件超时或发出方中止时 abort
  // 返回值非 undefined 即新 payload；否则使用（可被原地修改的）payload
  if (payload.id === "locked") return ev.cancel("记录已锁定");   // 后续订阅者不再收到
  return { ...payload, checkedBy: app.context.appId };          // 返回值成为下一个订阅者的 payload（返回 undefined = 不修改）
});
```

### SDK.4.3 访问控制默认值（安全默认）

| 对象 | 未声明 `allow` 时 | 理由 |
|---|---|---|
| Host 暴露的方法 | 所有已安装 App 可调 | Host 是有意提供服务，通常面向全部 App；敏感方法应显式收紧 |
| App 暴露的方法 | **仅 Host**（及同 appId 的其他实例）；App 可显式 `allow: "*"` 允许任意其他 App 调用，或列出 appId / 后缀通配 | AI 生成的 App 往往不会考虑安全；默认不让别的 App 调用，遗漏时失败于安全一侧，错误 hint 会提示如何开放 |
| App 声明/发出的事件 | 订阅者：Host + 所有 App（**普通**事件）；**可等待/可取消**事件：仅 Host | 可等待事件允许订阅者改写 payload/取消，等同于"能影响发出者"，默认收紧 |
| 共享存储域 | 须在清单顶层 `storage.shared` 声明；再经 `policy.sharedStorage`（默认 `"acl"`：按域 ACL） | 细则见 03 |

同时允许在清单里声明（`graft.json` 的 `exports.methods / exports.events`，01 定 schema），清单声明与代码中 `expose` 的 `allow` 取**交集**——清单是 Host 安装时可审阅、可展示给用户的静态权限面，代码不能放宽它。

### SDK.4.4 请求 Host 导航

App 的 iframe 没有 `allow-top-navigation`（01 §4），`<a target="_top">` 与 `top.location = …` 都会失败；要跳到 Host 的另一个页面或另一个 App，App 调用 `app.navigateHost(to, { newTab?, replace? })`，由 Host 决定并执行：

- `to`：Host 页面的路径（以 `/` 开头的同源路径，可带查询与 hash；不接受 `//` 开头、反斜杠与控制字符），或 `{ app, route? }`（route 默认 `/`）。
- Host 侧：`policy.onNavigateRequest(req, caller)`，`req` 为 `{ to, hostUrl, newTab, replace }`。`to` 是路径时 `hostUrl` 就是它；是 `{ app, route }` 时，本页有该 App 的路由绑定（07）则 `hostUrl = binding.hostUrlFor(route)`，否则为 null，由 Host 按自己的路由表映射（或挂载该 App）。Host 用自己的路由器导航（SPA 的 `router.navigate(hostUrl, { replace })`、`window.open(hostUrl, "_blank", "noopener")`）后返回 true；返回 false 拒绝。Graft 自己不改 location：只有 Host 知道它的路由器。`caller` 是发起请求的 App 实例（Source）。
- 请求没有截止时间（与 interactive 方法相同，§SDK.3.5）：Host 可以先问用户（例如有未保存的修改）。App 侧：true → resolve；false → `E_ACCESS_DENIED`；非布尔的回答按拒绝处理并记一条错误日志；`to` 不合法 → `E_SERIALIZE`，不询问 Host。
- 默认不提供：没有配置 `onNavigateRequest` 时，welcome 的 capabilities 中没有 `"navigate-host"`（`app.context.host.capabilities`），`graft.describe` 与 `describeForAI` 也不列出，调用得到 `E_UNSUPPORTED_OPERATION`；更早版本的 Host 上是 `E_NOT_FOUND_METHOD`。App 先检查 capabilities，没有时退回自己的做法（例如只显示链接）。
- 线协议上是保留命名空间里的内置方法 `graft.app.navigate(to, opts)`（02 §4）。History 脚本把 `target="_top"` 链接的点击转成这个请求，暂不提供。

### SDK.4.5 Host 级 UI（graft.ui）

App 的对话框与 Toast 只能盖住自己的 iframe；焦点在 iframe 里时，Host 的全局快捷键（⌘K）也收不到按键。标准契约 `graftUi`（`@graftweb/protocol`，Host 与 App 包都导出）定义 Host 可选提供的 UI：

```ts
graft.ui.toast(message, { kind?: "info" | "success" | "warning" | "error", durationMs? }): void
graft.ui.confirm(message, { title?, confirmLabel?, cancelLabel?, destructive? }): boolean      // interactive
graft.ui.prompt(message, { title?, defaultValue?, placeholder?, confirmLabel?, cancelLabel? }): string | null  // interactive；取消为 null
graft.ui.shortcut(keys): void   // App 没有处理的组合键，如 "Mod+K"
```

- Host 实现它提供的部分：`host.expose(graftUi, { toast, confirm, prompt, shortcut })`，或按名字只注册其中几个（`host.expose("graft.ui.toast", fn)`）。只有 Host 能注册 `graft.ui.*`（App 注册返回 `E_RESERVED`）。confirm 与 prompt 在契约里标为 interactive（`method({ interactive: true })`，§SDK.5.1）：没有调用截止时间，等用户回答。
- 发现：Host 已注册的 `graft.ui.*` 方法名出现在 welcome 的 capabilities（`app.context.host.capabilities`，如 `"graft.ui.confirm"`）与 `graft.describe` / `describeForAI` 中（`graft.*` 里只有它们会列出）。capabilities 在文档连接时确定：Host 应在挂载 App 之前注册。
- App 侧（`@graftweb/app/ui`，独立模块，不进 App 核心）：`hostUi(app)` 返回类型化的 `toast / confirm / prompt / shortcut` 与 `has(name)`；`has` 为 false 时 App 自己绘制（Host 未提供的方法调用得到 `E_NOT_FOUND_METHOD`）。
- 快捷键转发：`forwardShortcuts(app, ["Mod+K", "Escape"])` 在 window 上监听 keydown（冒泡阶段，App 自己的处理器先执行）：按键在名单中、未被 `preventDefault`、不在输入法组合中、Host 提供 `graft.ui.shortcut` 时，阻止默认行为并把名单中的写法上报给 Host。`Mod` 在 Apple 平台为 Meta、其他平台为 Ctrl；修饰键顺序无关（`normalizeShortcut`），字母与数字按物理键（e.code）匹配。名单由 App 决定，Host 只收到它列出的组合。

## SDK.5 类型化契约

目标：一处定义方法与事件，Host 实现、App 调用（或反过来）都有完整类型检查和补全；运行时校验可选。

### SDK.5.1 定义

```ts
// contracts/erp.ts —— 一个普通 TS 模块，可做成独立 npm 包（@acme/erp-contract），也可直接复制进 App
import { defineContract, method, event, transfer } from "@graftweb/protocol";

export const Erp = defineContract("erp", {
  methods: {
    getOrder: method<(id: string) => Order>(),
    exportCsv: method<(query: OrderQuery) => Transfer<ArrayBuffer>>(),  // 返回值声明为零拷贝转移
    importCsv: method<(data: Transfer<ArrayBuffer>) => { rows: number }>(),
  },
  events: {
    orderChanged: event<{ id: string }>(),
    beforeDelete: event<{ id: string; reason?: string }>({ await: true, cancelable: true }),
  },
});
```

- `defineContract(namespace, spec)` 返回的对象运行时只携带**名字和标志**（方法名列表、事件的 awaitable/cancelable、可选 schema），类型信息由泛型携带，体积几乎为零。
- `method({ interactive: true })`：方法等待用户（确认框、选择文件）；Host 实现时即 interactive（无调用截止时间，§SDK.3.5）。
- 方法全名 = `namespace.method`（`erp.getOrder`），与无契约的字符串 API 完全互通。
- 命名校验（与 02 §4.4 一致）：全名须匹配 `/^[a-z][a-z0-9-]*(\.[a-z][a-z0-9-]*)*$/i`（camelCase 合法）、≤ 128 字符，否则 `defineContract` 抛 `E_INVALID_NAME`；namespace 为 `graft` 或以 `graft.` 开头时抛 `E_RESERVED`（仅 Host 内置契约例外）。订阅模式只允许末段通配 `ns.*`。
- `Transfer<T>` 是类型标记：SDK 看到契约里声明了 transfer 的参数/返回值，会自动把其中的 ArrayBuffer/MessagePort/ReadableStream 放入 transfer list（02 负责线上语义）。动态 API 用 `transfer(buf)` 包装值达到同样效果。

### SDK.5.2 使用

```ts
// Host 实现
host.expose(Erp, {
  async getOrder(id, ctx) { return db.get(id); },
  async exportCsv(q) { const buf = await build(q); return transfer(buf); },
  async importCsv(data) { return { rows: parse(data) } },
}, { allow: ["com.acme.*"] });

// App 调用
const erp = app.remote("host", Erp);
const order = await erp.getOrder("42");           // 类型：Order
erp.getOrder(42);                                  // ✗ 编译错误
app.on(Erp.events.beforeDelete, (p, ev) => ...);  // p 的类型自动推断；ev.cancel 可用（因为 cancelable）
await app.emit(Erp.events.orderChanged, { id: "1" });
```

**ctx 的位置**：实现默认收到 `(...args, ctx)`（`ImplOf<C>`）。调用方省略可选参数时实参变少，ctx 会前移到可选参数的位置，与类型不符；`expose(name | contract, fn, { context: "first" })` 让 ctx 作为第一个参数（`ImplOf<C, "first">`），不受调用方传几个参数影响。契约方法声明了 `args` schema 时，SDK 先把实参用 undefined 补齐到 schema 的个数再校验、再追加 ctx，所以两种位置下 ctx 都在类型声明的位置；实参多于 schema 个数时，多出的照旧原样传给实现（在 ctx 之前）。没有 schema 时运行时不知道参数个数，行为不变，有可选参数的方法推荐 `context: "first"`。

`RemoteOf<C>` 把每个方法映射为 `(...args) => Promise<Awaited<R>>`，并在每个方法上附加 `.with({ signal, timeoutMs })` 以传入调用选项而不污染参数列表：`erp.getOrder.with({ signal, timeoutMs: 5000 })("42")`（`.with()` 返回同签名函数；不用 `.call` 以免与 Function.prototype.call 冲突）。动态调用同构：`app.with({ signal }).call("host", "erp.getOrder", "42")`。选项字段统一为 `CallOptions`：`signal / timeoutMs / transfer / waitForProviderMs / retry`（语义见 02 §5.2）。

### SDK.5.3 可选运行时 schema

```ts
import * as v from "valibot";            // 或 zod / arktype：任何实现 Standard Schema（standardschema.dev）的库
export const Erp = defineContract("erp", {
  methods: { getOrder: method({ args: [v.string()], returns: OrderSchema }) },  // 类型从 schema 推断
});
```

- 采用 **Standard Schema** 接口（zod 3.24+、valibot 1.0、arktype 已实现），Graft 不依赖任何 schema 库。
- 校验位置：**被调用方**以契约 expose 时校验入参（防御不可信 App），实现拿到的是 schema 的输出（可做转换）；**调用方**经契约 `remote(target, Contract)` 调用时校验返回值（契约声明了 `returns` 才校验；不经契约的 `call` 不校验）。失败为 `E_SERIALIZE`，`detail.issues` 为 `[{ at: "args[i]" | "result", message, path? }]`；异步 validate 同样支持。两侧各自防御对方，Host 暴露给不可信 App 的方法强烈建议带 schema。
- 体积：App SDK 的校验代码是按需加载的独立 chunk（`@graftweb/protocol/standard-schema`），契约没有 schema 的 App 不会加载它。
- schema 还可导出为 JSON Schema（库支持时），用于生成给 AI 的 API 描述（§SDK.7.2）。

### SDK.5.4 跨 App 的类型共享

App 之间没有共享的构建过程（AI 各自生成、独立发布）。方案：
1. 契约是普通 TS 源文件，Host 可以在注册表中"发布契约"（`host.contracts.publish(Erp)` 保存其 `.d.ts` 文本与 JSON Schema），AI 生成新 App 时从 Host 获取并放入工程（如 `graft add-contract erp`，在任何能运行 `@graftweb/pack` CLI 的环境中执行）。
2. 运行时自省：`app.call("host", "graft.describe")` 返回 `CapabilityDescription`（`@graftweb/protocol`）：调用者可调用的 Host 方法、可订阅的 Host 事件、正在运行的其他 App 中它可调用的方法与可订阅的已声明事件、已发布的契约（`host.contracts.publish(Erp, { source })`）。只列调用者有权访问的项；允许名单只在给 Host 的描述中出现；`graft.*` 不列出（由 SDK 文档说明），Host 提供的 `graft.ui.*`（§SDK.4.5）除外。说明与 JSON Schema 来自 `expose(name, fn, { description, schema: { params, returns } })`、`declareEvent(name, { description, schema: { payload } })`、`host.defineEvent` 或契约的 `method({ description, jsonSchema })`。这是 AI 动态发现能力的入口，也可以生成文档；`createRouter({ describe: false })` 可关闭。

## SDK.6 框架绑定

### SDK.6.1 React（Host 侧）

```tsx
import { GraftHostProvider, GraftApp, useGraftHost, useInstance } from "@graftweb/react/host";

<GraftHostProvider options={{ runtime: { origin: "https://{app}.run.example.com" } }} fallback={<Spinner/>}>
  <GraftApp
    appId="com.acme.report"
    params={{ orderId }}            // 变化时：默认发 "context" 事件而不是重载
    route={route} onRouteChange={setRoute}
    keepAlive                        // 卸载组件时休眠而非终止（路由切换回来快速恢复）
    fallback={<Skeleton/>} errorFallback={(err, retry) => <Err onRetry={retry}/>}
    onReady={inst => ...}
    style={{ height: 600 }}          // 根元素的 className/style
    frame={{ className: "rounded-lg", style: { colorScheme: "dark" } }}   // iframe 本身的 class/style，变化时更新到当前 frame
  />
</GraftHostProvider>
```

- `<GraftApp>` 在 StrictMode 下的双挂载做了防抖（同一 effect 周期内的 mount→unmount→mount 复用实例），避免启动两次。
- 组件卸载：默认 `terminate`；`keepAlive` 时 `hibernate`，并按 `instanceId`（默认 = appId + 组件 key）在下次挂载时 resume。
- `useInstance(appId | instanceId)` 返回实例与 `state`，`useHostMethod(name, fn, opts?)`、`useHostEvent(name, fn, opts?)` 在组件生命周期内注册宿主方法与订阅（总是调用最新的 fn）。
- `params` 变化经 `instance.setParams()` 以 `graft.context` 事件送达 App；受控的 `route` 变化调用 `instance.navigate()`；`errorFallback(error, retry)` 在实例崩溃时显示，`autoRestart={n}` 先自动重启 n 次。`frame`（与 `title`）变化经 `instance.setFrameAttributes()` 作用于当前 iframe，并在休眠/恢复重建 iframe 时沿用；Vue 的 `frame` prop、Svelte `graftApp` 的 `frame` 参数、`<graft-app>` 的 `frame-class`/`frame-style` 属性相同。

### SDK.6.2 React（App 侧）

```tsx
import { GraftProvider, useGraft, useRemote, useGraftEvent, useStorageFile } from "@graftweb/react/app";

<GraftProvider fallback={<Loading/>} standalone="mock">  {/* connect 完成后才渲染子树，且自动 app.ready() */}
  <Page/>
</GraftProvider>

function Page() {
  const app = useGraft();
  const erp = useRemote("host", Erp);
  useGraftEvent(Erp.events.orderChanged, p => refetch(p.id));
  const [text, save] = useStorageFile("app", "notes.md");   // 读/写 + 变更订阅（封装 03 的 file.watch()）
}
```

路由适配：`useGraftRouteSync(location, navigate)`（双向同步：上报路由器的位置，Host 的 `instance.navigate()` 调用 `navigate`），不依赖具体路由库；react-router 中写 `useGraftRouteSync(loc.pathname + loc.search + loc.hash, useNavigate())`，vue-router 类似。无适配器时 SDK 通过监听 `popstate` 和包装 `history.pushState` 自动上报（可关闭）。

### SDK.6.3 其他框架

Vue（`@graftweb/vue`：`<GraftHostProvider>`/`<GraftApp>` 组件与 `provideGraftHost`/`useHostMethod` 等组合式函数；App 侧 `<GraftProvider>`、`useGraft`/`useRemote`/`useGraftEvent`/`useStorageFile`、`useGraftRouteSync(router)` 对接 vue-router）、Svelte（`@graftweb/svelte`：纯模块、兼容 Svelte 4/5——Host 侧 `use:graftApp` action 与 `instanceOf`/`instanceState` store，App 侧 `setGraft`/`getGraft`/`graftContext(app)`、`storageFile` store、`onGraftEvent`/`graftMethod`/`graftRouteSync`，在组件初始化中调用时随组件销毁自动清理）、Web Component `<graft-app app-id="...">`（Host 侧，免框架，适合嵌入任意页面）。Web Component 版本放在 `@graftweb/host/element`：`defineGraftElement(host, name = "graft-app")` 注册元素；属性 `app-id`、`instance-id`、`route`、`version`、`keep-alive`、`params`（JSON），`route`/`params` 变化即 `navigate`/`setParams`；在文档中移动元素保留实例，移除则终止（`keep-alive` 时休眠）；事件 `graft-state`、`graft-navigate`、`graft-error`，`element.instance` 为 `AppInstance`。

## SDK.7 AI 生成 App 的友好性

场景：ERP 内的 AI 助手接到"做一个按客户汇总逾期应收的看板"，在浏览器里生成并发布一个 App。为让这条路径成功率高、可迭代：

### SDK.7.1 最小模板（无需构建）

```
my-app/
  graft.json
  index.html
```

```json
{
  "$schema": "https://cdn.jsdelivr.net/npm/@graftweb/protocol@0/schema/graft.v1.json",
  "graft": 1,
  "id": "com.acme.overdue-board",
  "name": "逾期应收看板",
  "version": "0.1.0",
  "entry": "/index.html",
  "uses": { "methods": ["erp.listInvoices"] },
  "storage": { "shared": [{ "name": "acme.erp/invoices", "access": "r" }] }
}
```

```html
<!doctype html><meta charset="utf-8"><title>逾期应收看板</title>
<div id="root">加载中…</div>
<script type="module">
  import { connect } from "/__graft/sdk/app.js";
  const app = await connect();
  const rows = await app.call("host", "erp.listInvoices", { overdue: true });
  document.getElementById("root").textContent = JSON.stringify(rows);
  app.ready();
</script>
```

- 清单字段（以 01 最终 schema 为准）尽量少且有默认值；`$schema` 指向公开 JSON Schema，AI 与编辑器都能校验与补全。
- 运行域提供 `/__graft/sdk/app.js`，无构建 App 直接 import——这是 AI 生成"小程序"最稳的路径：没有依赖安装、没有构建失败。需要第三方库时，把库文件随包放入（如 `vendor/preact.mjs`，相对路径 import），或在 App 自己的 HTML 中写 importmap。（Host 统一注入 importmap 列为 v2 未决问题，见 §SDK.11。）
- 也提供构建模板：`npm create @graftweb my-app -- --template vite-ts`（框架模板后续）；在 WebPod 中 `npm create @graftweb` 可用（node-fast + hostExec，构建在浏览器内完成）。

### SDK.7.2 给 AI 的上下文

- `@graftweb/app` 随包发布 `llms.txt`（API 速查、10 条规则：先 expose 再 ready、文件存储用 app.storage 而不是 localStorage、方法名命名空间等）与完整 `.d.ts`。
- Host 运行时可生成"本 Host 能力说明"：`host.describeForAI({ forApp?: appId })` 输出 Markdown（`describeToMarkdown(host.describe({ forApp }))`：可调用的 Host 方法及其签名/JSON Schema 与调用写法、可订阅事件与订阅写法、其他 App 暴露且允许调用的方法、已发布契约的源码）。ERP 的 AI 助手把它放进提示词即可，无需人工写文档。可用的共享存储域尚未列入（后续）。

### SDK.7.3 应用侧集成示例：用 WebPod 在浏览器内构建并发布

Graft 本身不依赖 WebPod，Host 也不要求跨源隔离。下面是一个**使用 Graft 的应用**自行引入 WebPod（只在需要构建的页面，例如 AI 工作台页面）时的流程；Graft 只参与 `validate / install / mount / publish`。

```mermaid
sequenceDiagram
  participant AI as 应用内 AI
  participant Pod as WebPod (浏览器内)
  participant H as Graft Host
  participant R as 运行域 iframe
  AI->>Pod: 写入 /workspace/app/* （pod.fs）
  AI->>Pod: pod.spawn("npm",["run","build"])（无构建模板则跳过）
  Pod-->>AI: exit code + 输出
  AI->>H: host.apps.validate({ directory | files })
  H-->>AI: ValidationResult（结构化问题，含 hint）
  AI->>H: host.apps.install(files, { draft: true })  // 草稿：派生 appId "<appId>--draft-<n>"，独立源与 Grant（01 §3.2）
  AI->>H: host.mount(draftId, previewEl)
  H->>R: 加载（01）
  R-->>H: error / console / unhandledrejection（SDK.7.5）
  H-->>AI: 运行时诊断 → 修复循环（再次 install 同一草稿，增量推送）
  AI->>H: host.apps.publish(draftId)  // 经用户同意后：内容作为 appId 的新 active 版本（内容寻址，不重传），草稿删除
```

- 草稿用派生 appId 而不是"同 appId 的未激活版本"，因为 v1 不支持同一 App 同时运行两个版本（01 §8.2），而预览时正式版可能正在被用户使用。派生 id 的允许名单通配不隐式匹配（`com.acme.*` 不匹配 `com.acme.x--draft-1`），Grant 单独裁决；草稿的私有域 `app:<appId>--draft-<n>` 初始为空（如何用真实数据预览见 §SDK.11）。不需要并行预览时（例如 App 未在使用），也可 `install(source, { activate: false })` 后 `reload({ version })`。
- `@graftweb/pack` 是纯 JS 库：可在 Host 页面直接调用（不进 Pod），也可在 Pod 里以 CLI 运行；输入文件映射或目录，输出 `.graft` 字节和 `ValidationResult`。
- 安装源支持 `{ directory: FileSystemDirectoryHandle }` 与 `{ files }`：Pod 工作区文件经 `pod.fs` 读出后直接安装，不需要中间 zip（zip 仅用于导出/分发）。
- 若应用希望 AI 在 Pod 里读写某 App 的数据（调试、迁移脚本、测试数据），可由应用代码用 `host.storage.domain(id)`（Host 是信任域）与 pod 的文件 API 自行同步或挂载；Graft 不提供 WebPod 专用包。
- 版本：AI 每次迭代自动 `0.1.N`；`keepVersions` 保证可回滚；未激活版本可用于预览而不影响正在使用的用户。

### SDK.7.4 开发与预览

`@graftweb/vite-plugin` dev 模式：在 App 的 dev server 上叠加一个"模拟 Host"页（`/__graft/dev`），用 iframe 加载 App 本身，提供 Host 方法桩（从契约生成，返回 schema 示例数据或由 `graft.dev.ts` 实现）、内存存储、事件面板，以及修改 Host 上下文的面板（亮/暗主题与 tokens、locale、params：与 `host.setContext()` 相同，改写 iframe 的 `color-scheme` 与 frame 名并向 App 发 context 事件）。WebPod 中跑 `vite dev` 后通过 `pod.net.expose` 预览即可看到该页。

以 `localhost` 打开时，模拟 Host 把 App 放在它自己的源 `http://{app}.localhost:<port>`（同一 dev server，`{app}` 为 01 §3.2 的源键）：iframe 的 `sandbox`/`allow` 与 CSP（含 `frame-ancestors`）按清单所请求的授权生成，并带 01 §5.4 的安全响应头，使跨源、CSP、存储分区与生产一致；SW、COEP 与清单 `headers` 规则不模拟。以其他名字打开（局域网地址、`pod.net.expose` 的域名）时没有可用子域，App 与模拟 Host 同源；`graft({ dev: { appOrigin: "same" } })` 也如此。

### SDK.7.5 运行时诊断回传

清单 `diagnostics: boolean | { errors?: boolean; console?: boolean; early?: boolean }`（与 01 §2.4、附录一致）：`errors`（默认 true）App SDK 捕获 `error`、`unhandledrejection`；`console`（默认 false）捕获 `console.error/warn`；`early`（默认 false）由 SW 注入 `early.js`，捕获 connect 之前的错误并经窗口级 `diag` 消息上报（01 §5.4、02 §3.1）。`diagnostics: false` 全部关闭，`true` 等于全部默认值。以节流（每秒 ≤ 20 条、单条 ≤ 4 KB）方式作为 `instance.on("error")` 发给 Host。这是 AI"生成—运行—修复"闭环的关键输入。

## SDK.8 资源与性能分析

以下数值为量级估计，依据为 Chromium/Firefox 公开的进程模型文档与常见实测经验（标"估"），实现阶段需用 §SDK.8.7 的基准实测校准。

### SDK.8.1 进程模型与内存

| 浏览器 | 跨站 iframe 的进程 | 对 Graft 的含义 |
|---|---|---|
| Chrome/Edge 桌面 | 站点隔离（Site Isolation）：按**站点**（scheme + eTLD+1）分进程；跨站 iframe 为 OOPIF，单独渲染进程。同一站点的多个 iframe（即便子域不同）通常共享一个进程（受进程上限与内存压力调整） | 运行域与 Host 不同站点 ⇒ App 不在 Host 进程中（崩溃/卡顿隔离好）。默认部署（独立站点 + 每 App 子域，`*.run.example.com`，不入 PSL）下各 App 同属一个站点，一般**共享一个**渲染进程；若将来把运行域列入 Public Suffix List，每个子域成为独立站点 ⇒ **每个 App 一个进程** |
| Chrome Android | 仅对部分站点（登录过、声明 COOP 的站点）做隔离，内存低时退化为共享 | 移动端多数情况下 App iframe 与 Host 可能同进程；不能依赖进程隔离做安全（安全靠同源策略本身，进程隔离是纵深防御） |
| Firefox（Fission） | 按站点分进程，类似 Chrome | 同上 |
| Safari | iframe 通常与顶层页同一 WebContent 进程（无完整站点隔离） | 无进程成本，但一个 App 的死循环会连 Host 一起卡住，此时看门狗也不运行（§SDK.8.4） |

内存量级（桌面 Chrome，估）：

| 项 | 量级 | 说明 |
|---|---|---|
| 新渲染进程基础开销 | 15–40 MB | V8 isolate、Blink 基础结构；同进程追加一个 iframe 只增加文档本身（约 2–10 MB 空页面） |
| 最小 App（vanilla + App SDK） | 3–8 MB JS 堆 + DOM | |
| 典型 React/Vue SPA App | 20–60 MB | 框架 + 组件 + 数据 |
| 重型 App（图表大数据、编辑器） | 100 MB+ | |
| 运行域 Service Worker | 每个运行域源一个 SW 线程/进程，约 5–15 MB；空闲约 30 s 被浏览器终止 | 子域每 App 一个源 ⇒ 每个活跃 App 一个 SW |
| Host SDK 自身 | < 1 MB | 注册表索引、订阅表；包数据不常驻（存储中） |

估算：10 个典型 App 同时运行，在默认部署（各 App 同站、共享进程）下约 15–40 MB + 10×(20–60) MB ≈ 250–650 MB（另有每个活跃 App 一个 SW）；若运行域入 PSL（每 App 一站点）再加 10×(15–40) MB 进程开销 ⇒ 约 400–1000 MB。**结论**：
- 推荐默认 `maxLiveInstances = 8`（桌面）/ `3`（移动，按 `navigator.deviceMemory ≤ 4` 自动调整），其余休眠。
- 运行域隔离粒度（01 §3.3）：**默认**为与 Host 不同站点的独立运行域、每 App 一个子域、**不入 PSL**。运行域通常不存放数据（App 数据在 Host 侧，03），与 Host 不同站点即可保证 App 影响不到 Host 所在域；各 App 不同源，DOM、存储、SW 由同源策略隔离。附带收益是各 App 共享渲染进程，内存更省。
- 已知风险（保留说明）：① 同站 Cookie 信道——一个 App 可设置 `Domain=run.example.com` 的 Cookie 被其他 App 读到，可用作 App 间隐蔽信道或 Cookie 投掷；运行域服务器不发、不读 Cookie，Graft 不依赖 Cookie，影响限于 App 自身误用。② 共享进程——同进程的 App 之间理论上存在 Spectre 类侧信道。将来可选的加强项：把运行域列入 PSL（每 App 独立站点、独立进程），代价是进程数与内存上升（见上方估算），仍靠 LRU 休眠与 `maxLiveInstances`（§SDK.8.4）控制。

### SDK.8.2 启动时延拆分

冷启动（首次加载某版本，SW 未注册，估，桌面、运行域静态文件已缓存在 HTTP 缓存）：

| 阶段 | 冷 | 温·直达（提示一致，01 §5.5） | 温·走 init（提示不一致/切换版本） | 说明 |
|---|---|---|---|---|
| 1 建 iframe 并导航 | 到 `/__graft/init`：20–100 ms（首次触网 + 新进程 30–80 ms） | 直接到 `<origin>/<route>`：新进程 30–80 ms | 到 `init?to=`：5–20 ms（304）+ 进程 | 新渲染进程创建是主要开销 |
| 2 加载器握手 | < 2 ms | 无 | < 5 ms（两次往返） | postMessage + MessageChannel |
| 3 包传输到运行域 | 1 MB 包：写入运行域 Cache 5–30 ms（ArrayBuffer 转移 O(1)） | 0 | 仅缺失部分（have/want） | 内容寻址，哈希相同即跳过 |
| 4 SW 注册 + 安装 + 激活 | 50–300 ms | 0（SW 被回收时唤醒 20–100 ms） | 0 | 冷启动最大的固定成本之一 |
| 5 App 首页与资源经 SW | 每请求 1–5 ms；首页 + 10 个资源 ≈ 10–40 ms | 同 | 同（多一次 replace 导航） | |
| 6 App 解析执行到 `connect`+`ready` | 50–500 ms（框架相关） | 同（V8 代码缓存可降 20–40%） | 同 | |
| **合计** | **约 0.2–1 s** | **约 0.1–0.6 s** | **约 0.12–0.65 s** | |

可优化点：
1. **温启动直达**（01 §5.5 已采纳）：Host 记录的 contentHash 提示一致时，iframe 直接 `src=<origin>/<route>`，无需 fragment 或注入；缓存被清由 catch-all 加载器自愈，版本不符由 App SDK hello 携带的 contentHash 发现后走 `init?to=` 增量推送。省去 init 页与一次导航。
2. **按 App 预热**（`host.prewarm(appIds?)`）：每 App 一源，SW 与缓存属于该源，所以不能做跨 App 的通用空闲 iframe 池；改为在空闲时（`requestIdleCallback`）为"可能马上打开"的 App（最近使用、菜单中可见）推包并激活 SW，必要时 `prefetchOnly` 留一个隐藏 iframe。打开时省去阶段 3、4（推包与 SW 安装），保留隐藏 iframe 时再省阶段 1。
3. **按 contentHash 去重的传输**：init 页先报告本地已有的哈希集合，Host 只发缺失文件（增量更新时只传改动的文件）。
4. **按 App 预热**：清单 `preload`（01 §2.4 含义）让 Host 在空闲时为该 App 推包并激活 SW，与 `host.prewarm(appIds)` 相同机制。（SW 内存级预读因 SW 约 30 s 被回收而收益不确定，不采用。）
5. **App SDK 内联**：无构建模板从运行域取 `/__graft/sdk/app.js`（长缓存、所有 App 共享 HTTP 缓存与 V8 代码缓存——在共享站点模式下）。
6. **ready 之前排队调用**而不是让调用方轮询（§SDK.3.4）。

### SDK.8.3 消息往返开销

| 场景 | 估计 | 依据/说明 |
|---|---|---|
| Host↔App 一次空调用往返（同进程） | 0.05–0.2 ms | postMessage 走任务队列，两次排队 |
| Host↔App 往返（跨进程 OOPIF） | 0.1–1 ms | IPC 跳转；繁忙主线程时受对方事件循环延迟支配（通常主导项） |
| App→Host→App 转发 | 约 2× 上值 + Host 处理（ACL 检查 < 0.01 ms） | Host 主线程繁忙会放大延迟 |
| 结构化克隆 | 约 200 MB/s–1 GB/s（视对象形态；大量小对象慢于大 ArrayBuffer） | 10 KB JSON 级对象 ≈ 0.05–0.2 ms |
| 转移 ArrayBuffer | O(1)，与大小无关 | 发送方 buffer 被 detach |
| SharedArrayBuffer | 需双方 cross-origin isolated；跨 agent cluster 不可共享 | 一般不可用，不作为默认路径（02） |

结论与优化：
- 对交互式调用（每帧 ≤ 几次）完全足够；**高频**场景（如每帧同步光标、批量小事件）需要：
  - **批处理**：同一微任务内发出的多条消息合并为一帧（02 线协议支持 batch 帧），SDK 自动在 `queueMicrotask` 中刷出。
  - **按需转发**（需求已定）：无订阅者时不发；订阅表在 Host 聚合并增量通告给各端，发出方本地即可判断是否需要发送——这同时省掉了一次跨进程跳转。
  - **事件节流选项**：`app.emit(name, p, { coalesce: "latest" })` 同帧内只发最后一个。
- 大数据：方法参数/返回 > 64 KB 的 ArrayBuffer 建议声明 Transfer；> 8 MB 或未知长度用 ReadableStream（02/03 定义流式跨通道传输，带背压）。
- **Host 主线程是转发瓶颈**：Host 页面自身重（ERP 大表格）时，App 间转发延迟由 Host 的长任务决定。可选优化：把 Graft 路由器放在 Host 的 **SharedWorker/专用 Worker** 中（MessagePort 可转移到 Worker），转发不再经过 Host 主线程；Host 主线程只处理自己暴露的方法。推荐作为 `createHost({ router: "worker" })` 选项，非默认（增加复杂度与一次 Worker 启动成本约 20–50 ms）。

### SDK.8.4 懒加载、休眠与回收

| 层级 | 做法 | 恢复成本 | 内存 |
|---|---|---|---|
| 活跃（visible） | 正常运行 | — | 全量 |
| 后台（hidden） | 容器不可见（`display:none` 或移出视口）；浏览器对不可见 iframe 会降低渲染与定时器频率 | 0 | 全量 |
| 休眠（hibernated） | `onSuspend` 回调（≤ 3 s）→ 收集 `setSnapshot` → 移除 iframe；Host 保留实例记录、路由、快照、订阅声明 | 温启动 0.1–0.6 s + App 自身恢复 | ≈ 0（快照 ≤ 64 KB） |
| 终止 | 清除实例记录 | 冷/温启动 | 0 |

策略：
- **懒加载**：`mount` 时容器不在视口内可延迟启动（`lazy: "visible"`，IntersectionObserver）。清单 `activation` 取值：`"on-open"`（默认，被 mount/launch 时启动）| `"on-demand"`（另可在被调用方法或收到 `wakeOn` 列出的事件/方法时由 Host 自动启动，受 `policy.onDemand` 约束）。
- **LRU 休眠**：超出 `maxLiveInstances` 时休眠"最久不可见且未 keepAlive"的实例。
- **内存压力信号**：`performance.measureUserAgentSpecificMemory()` 要求 Host cross-origin isolated（Chromium），而默认部署推荐 Host 不做 COI（README D17），所以通常**不可用**；主要依靠实例数上限与 `deviceMemory`，COI 部署下再用它按内存回收。`document.visibilitychange` 为 hidden 持续 N 分钟（默认 10）时休眠所有非 keepAlive 后台实例。
- **休眠期间的订阅**：Host 保留已休眠实例的事件订阅声明；默认**丢弃**发往休眠实例的普通事件（不唤醒），清单 `wakeOn: ["erp.orderChanged"]` 的事件会唤醒并在 ready 后投递。方法调用按 §SDK.3.4 唤醒规则。
- **看门狗**：App 的主文档在 `policy.watchdog.timeoutMs`（默认 10 s，0 关闭）内没有回应 ping，即判定卡死：实例 `unresponsive` 为 true，发出 `inst.on("unresponsive", { silentMs })` 与 `host.onLifecycle("unresponsive", { instance, silentMs, terminated })`；它再发出任何消息时发出 `responsive`。实例状态不变（仍为 ready 等）：卡死是一个标记，不是生命周期状态。
  - `policy.watchdog.action`：`"report"`（默认）只报告，由 Host 决定（例如像浏览器那样提示"等待 / 重新载入"）；`"terminate"` 同时 `terminate("unresponsive")`，移除 iframe，等待中的调用以 E_TARGET_UNAVAILABLE 失败。默认只报告，因为忙碌不等于死循环（解析大文件、低端设备上的长任务、开发时停在断点上），终止会丢掉 App 尚未保存的状态且无法恢复；而且同一进程中的其他 App 也会一起不回应，自动终止会误伤它们。
  - Host 自己的定时器明显迟到时（标签页被冻结或节流、电脑休眠）只重新 ping，不作判定，避免把 Host 自己的停顿算到 App 头上。
  - **限制：App 与 Host 在同一进程时看门狗无能为力。** Safari（没有完整的站点隔离）、未开启 Fission 的 Firefox，以及内存紧张时的 Chromium Android，跨站 iframe 可能与 Host 页面共用一个进程和主线程：App 的死循环会把 Host 页面一起冻住，Host 的定时器不运行，看门狗无从判定，terminate 也执行不了。App 的忙循环结束后，Host 只能看到自己的定时器迟到，不会报告 unresponsive。e2e（packages/e2e/tests/watchdog.spec.ts）在 Playwright 的 WebKit 与 Firefox 中观察到的正是这种情况；Chromium 中 App 在另一个进程，死循环的 App 被终止后 Host 与其他 App 照常工作。对这类浏览器，能做的是限制 App 的来源（只运行可信 App）和让 App 把重计算放进 Worker。

### SDK.8.5 跨 App 调用的直连优化（可选）

需求规定跨 App 调用由 Host 转发、身份由 Host 保证。频繁通信的两个 App 可以由 Host **建立直连 MessageChannel**：Host 检查双方 ACL 后创建通道，把两端分别交给两个 App，并在交付时告知"此端口的对端身份是 X"（身份在建立时由 Host 绑定，之后无法冒充，因为端口只在两者之间）。代价：Host 不再看到每条消息（审计、动态撤销需要 Host 关闭通道）；允许名单只能在建立时检查一次。推荐：首期不做，保留在线协议中（02）的扩展位；实测表明转发成为瓶颈时再启用，且仅对 `trusted` App 或 Host 显式批准的对。完整设计见 [05](05-app-links.md)（已通过评审，未实现）。

### SDK.8.6 存储相关性能

- 每次文件操作至少一次 Host 往返（0.1–1 ms）+ 后端耗时（OPFS 同步访问句柄在 Worker 中 < 0.1 ms/小读写；IndexedDB 事务 1–5 ms）。列出大目录用分页/异步迭代器，避免一次克隆上万条目。
- 大文件读写走流 + 分块（建议 1 MB 块），转移 ArrayBuffer 避免复制；写入在 Host 侧用 OPFS 的 `createWritable` 或同步访问句柄（Worker）。
- 配额：所有 App 的数据都落在 **Host 源**的配额中（这是"存储在宿主侧"的必然结果，也是好处：一个持久化授权 `navigator.storage.persist()` 覆盖所有 App）；Host SDK 提供按域用量统计和每域配额（03 §3.9）。WebKit 对 OPFS 文件按块计费，小文件实际占用可能远大于逻辑大小；03 的后端把 ≤ 64 KiB 的文件内联进 IndexedDB 并优先用 `createWritable` 写入（03 §3.9）。

### SDK.8.7 需要建立的基准（实现阶段）

已实现为 `packages/e2e/bench/`（`npm run bench`），结果见 §SDK.8.8；Worker 路由尚未覆盖。


1. 冷/温启动各阶段耗时（Performance marks：`graft:frame-created`、`init-loaded`、`package-ready`、`sw-active`、`app-connected`、`app-ready`），SDK 内置并通过 `instance.timings` 暴露。
2. N=1/5/10/20 个典型 App 的进程数与内存（共享站点 vs 每 App 一站点；Chrome/Firefox/Safari）。
3. 调用往返 p50/p99：Host↔App、App↔App（主线程路由 vs Worker 路由），空闲与 Host 主线程繁忙两种情况。
4. 事件链（可等待事件，k 个订阅者跨 m 个 App）的总延迟。
5. 存储吞吐：1 KB×10k 小文件、100 MB 大文件读写，OPFS vs IDB。

### SDK.8.8 实测

环境：Playwright 1.49 无头浏览器（Chromium 131、Firefox 132、WebKit 18.2），Linux x86-64；Host 页面 `localhost`，运行域 `<key>.localhost`（每 App 一个站点；内存一项另测 `<key>.run.localhost`，全部 App 同属站点 `run.localhost`），真实 `createHost` + App SDK，最小 App。命令 `npm run bench`（`packages/e2e/bench/`，结果 `bench/results/*.json|md`）。Firefox 与 WebKit 在非跨源隔离页面上把 `performance.now()` 粗化到 1 ms，表中它们的 0 表示 < 1 ms。

启动（毫秒，到 `instance.ready`，3 次的中位数；括号内为 `instance.timings` 的阶段）：

| 情形 | Chromium | Firefox | WebKit |
|---|---|---|---|
| 冷（首次：init 页、推包、SW 安装） | 94（loaderConnected 32，appConnected 90） | 121（30，117） | 149（40，126） |
| 同 App 第二个实例（SW 已激活、包已缓存） | 29 | 43 | 78 |
| 终止后再打开（温） | 39 | 46 | 69 |

真实 Safari 27.3（macOS，Apple Silicon，经 safaridriver，01 §13.1；存储引擎在页面 / Worker 各测一次）：冷 38 / 39（loaderConnected 12 / 14），第二个实例 10 / 8，温 8 / 8。

内存与进程数：所有浏览器进程的 PSS 之和（MiB，括号内为每 App 增量），分号后为进程数；最小 App。“每 App 一站点”即运行域入 PSL 的情形（01 §3.3 方案 B），“同站”是默认部署（方案 A）：

| App 数 | Chromium 每 App 一站点 | Chromium 同站 | Firefox 每 App 一站点 | Firefox 同站 | WebKit 每 App 一站点 | WebKit 同站 |
|---|---|---|---|---|---|---|
| 0（仅 Host 页面） | 176; 7 | 203; 7 | 422; 6 | 439; 6 | 671; 6 | 902; 8 |
| 1 | 206 (30); 9 | 227 (24); 9 | 432 (9); 6 | 437 (—); 6 | 692 (21); 6 | 918 (16); 8 |
| 5 | 286 (22); 17 | 284 (16); 13 | 460 (8); 6 | 456 (3); 6 | 722 (10); 6 | 937 (7); 8 |
| 10 | 388 (21); 27 | 359 (16); 18 | 495 (7); 6 | 490 (5); 6 | 759 (9); 6 | 768 (—); 6 |
| 20 | 575 (20); 47 | 491 (14); 28 | 510 (4); 6 | 506 (3); 6 | 835 (8); 6 | 837 (—); 6 |

（Firefox 与 WebKit 的基线在两次测量之间相差可达 200 MiB，增量在噪声之内时记为“—”。）

结论：

- 最小 App 的冷启动约 0.1–0.15 s，低于 §SDK.8.2 的估计下限（0.2 s）：估计里的 App 自身解析执行（50–500 ms）在最小 App 上几乎为 0；真实 App 的总时延主要取决于它自己的代码。温启动与第二实例 30–80 ms。
- 站点粒度只在 Chromium 上有差别。每 App 一站点时约 20 MiB/App、每 App 约 2 个进程（20 个 App：575 MiB、47 个进程）；同站时 App 共用渲染进程，约 14–16 MiB/App、每 App 约 1 个进程（20 个 App：491 MiB、28 个进程），每 App 内存少约 30%，但进程数仍随 App 数增长，不会降到 Firefox 的量级。所以入 PSL（方案 B）在 Chromium 上的代价是 20 个 App 多约 85 MiB、19 个进程，与 §SDK.8.1 的估计方向一致而幅度更小。
- Playwright 的 Firefox 与 WebKit 构建不随 App 数或站点粒度增加进程（始终 6–8 个），每 App 约 3–10 MiB，站点粒度对它们没有影响。
- 20 个最小 App 在三引擎上都在 0.5–0.85 GiB 以内；真实 App 每个另加自身的 20–60 MiB（§SDK.8.1），`maxLiveInstances = 8`（桌面）/ `3`（移动）的默认值保留。

## SDK.9 对其他章节的接口依赖

| 章节 | 本章依赖的接口 |
|---|---|
| 01 加载/运行域 | 见 01 §14 对照表：`{app}` 占位（替换为 01 §3.2 的 key）、文件映射 + contentHash 与增量传输、清单字段（exports / uses / activation / wakeOn / diagnostics / preload / 顶层 storage）、early.js 早期错误捕获（01 §5.4）、直达（01 §5.5）、`/__graft/sdk/app.js`（01 §3.4） |
| 02 通信 | (1) 线协议有版本号与能力协商（`capabilities`）；(2) 支持 batch 帧；(3) 心跳 ping/pong；(4) 调用携带超时/取消；(5) 事件订阅表在 Host 聚合并增量下发，使发送方本地判定是否需要发；(6) 错误序列化为 `GraftError` 形态（code/message/detail/hint）；(7) 预留"Host 建立 App 直连通道"的消息类型；(8) 整页导航后以同一 instanceId 恢复会话 |
| 03 存储 | (1) App 侧入口为 `app.storage.app()` 与 `app.storage.shared(name)`，返回 `Directory` 对象；(2) Host 侧 `host.storage.domain(id).root()` 与 `usage()`；(3) 存储后端接口由 `createHost({ storage })` 注入，SDK 默认按 OPFS→IDB→memory 探测；(4) 共享域须在清单顶层 `storage.shared` 声明，授权经 `policy.sharedStorage`（默认 `"acl"`）；(5) 文件 watch 复用 02 事件 `graft.fs.change`，React 绑定 `useStorageFile` 封装 `file.watch()`；(6) 存储错误码统一 `E_STORAGE_*`（附录 §4） |

## SDK.10 需考虑的问题与风险

1. **API 面过大**：Host SDK 功能多，容易臃肿。对策：核心 `createHost / apps / mount / expose / emit / on` 六个概念放在文档首页，其余为进阶；按需入口拆分体积。
2. **App SDK 版本与 Host 版本错配**：AI 生成的旧 App 长期存在。对策：线协议版本协商 + 至少支持前一个主版本；`/__graft/sdk/app.js` 随 Host 升级（无构建 App 自动获得新 SDK），bundle 进 App 的 SDK 走协商。
3. **iframe 移动导致重载**：DOM 中移动 iframe 会重载（标准行为）。对策：`moveTo` 优先 `Element.moveBefore()`（Chromium 133+，保留状态），否则走休眠-恢复，文档明确告知；React 绑定避免因父组件重排移动 iframe（使用稳定 key）。
4. **StrictMode / HMR 重复启动**：绑定层做去抖与实例复用。
5. **ready 竞态**：App 在 ready 前收到调用；对策为先排队后放行，`GraftProvider` 自动在首个渲染提交后调用 ready。
6. **休眠导致状态丢失**：App 未实现 `onSuspend`。对策：默认 keepAlive 对当前可见实例；LRU 仅针对不可见实例；快照 API 简单；清单可声明 `hibernate: false`（受 Host 策略约束）。
7. **移动端资源**：进程/内存上限低，后台 iframe 可能被系统回收。对策：按 `deviceMemory` 降低 `maxLiveInstances`；把"iframe 被回收"作为 crashed 的一种并可自动恢复。
8. **AI 生成代码的错误模式**：直接用 localStorage（存到运行域，不在 Host 侧，且被分区）、忘记 ready、方法名冲突、未声明 allow 导致调用失败。对策：`llms.txt` 规则、`validate` 静态检查（如扫描 localStorage 使用给出警告）、清晰的错误 hint。
9. **调试困难**：跨 iframe 的调用链难追踪。对策：调用携带 traceId，`debug` 模式打印跨端调用链；`diagnostics()` 快照。

## SDK.11 未决问题（附推荐）

| # | 问题 | 推荐 |
|---|---|---|
| 1 | 运行域隔离粒度（影响进程数与预热） | 已定：独立站点 + 每 App 子域、不入 PSL（§SDK.8.1）；PSL 为未来可选加强项 |
| 2 | App 方法未声明 allow 时的默认可见性 | 仅 Host（§SDK.4.3） |
| 3 | 调用选项的传法：`.with({signal})` 还是尾参 | 已定：`.with()`（remote 方法与 `app.with()` 同构） |
| 4 | 是否首期提供 Worker 路由（Host 主线程外转发） | 线协议与 API 预留，首期主线程实现，基准后决定 |
| 5 | 是否首期提供 App 直连通道 | 否，预留扩展位 |
| 6 | 运行时 schema 标准 | Standard Schema，零依赖 |
| 7 | 包名 scope | 已定：`@graftweb/*`（`@graft`、`@graftjs` 在 npm 上不可用）；脚手架为 `@graftweb/create`（`npm create @graftweb`） |
| 8 | 休眠时普通事件丢弃还是缓存 | 丢弃；仅清单 `wakeOn` 唤醒投递 |
| 9 | App SDK 获取方式默认 | 无构建模板用运行域提供的 `/__graft/sdk/app.js`；构建型 App bundle 进包 |
| 10 | 首期框架绑定范围 | React（两侧）+ Web Component（Host）；Vue/Svelte 后续 |
| 11 | Host 统一注入 importmap（无构建 App 共用常用库） | v1 不做（importmap 须内联在文档中，只能由 SW 改写 HTML 注入，且需把 hash 追加进 CSP）；v2 作为可选 SW 注入评估，与 01 §5.4 的 early.js 注入同一机制 |
| 12 | 草稿如何用真实数据预览（草稿私有域初始为空） | 推荐：Host 可选把正式版私有域快照复制到草稿域（`host.storage` export/import），或在 Grant 中授予草稿对正式版私有域的只读访问；默认空域，避免草稿误改生产数据 |
