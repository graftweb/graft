# Graft 设计文档

> 状态：**设计 v1（已确认，开发中）**。
> 标"需实测"的结论来自规范与已知实现行为，原型阶段须在 Chromium / Firefox / WebKit 三引擎验证后定稿。

## 文档结构

| 文件 | 内容 |
|---|---|
| [README.md](README.md)（本文） | 背景与目标、总体架构、关键决策、安全模型、资源与性能汇总、需确认的决策、实施路线、术语 |
| [01-package-loading.md](01-package-loading.md) | App 包与清单 `graft.json`、运行域隔离、iframe 配置、加载器与 Service Worker、版本与缓存、浏览器差异、Tauri |
| [02-communication.md](02-communication.md) | Channel 与握手、线协议、方法 RPC、事件（可等待/可取消/按需转发）、身份与允许名单、流与背压 |
| [03-storage.md](03-storage.md) | 存储后端抽象、应用私有域与命名共享域、面向对象文件 API、大文件与零拷贝、并发与锁、多标签页、配额、变更通知 |
| [04-sdk.md](04-sdk.md) | Host SDK / App SDK 完整 API、类型化契约、npm 包划分、框架绑定、AI 生成 App 的友好性、资源与性能分析 |
| [05-app-links.md](05-app-links.md) | 已通过评审，未实现：App↔App 直连——Host 撮合、三方同意、作用域与收回、生命周期、收益估算 |
| [06-lazy-resources.md](06-lazy-resources.md) | 已通过评审，未实现：lazy 资源——清单字段、SW 经中继文档按需取、瘦包与内容源、离线语义 |
| [07-route-binding.md](07-route-binding.md) | 已确认，实现中：路由绑定——Host 拥有历史、路径绑定与参数绑定、运行域注入的历史 shim、Host 路由器适配器、SPA 与多页站点 |
| [appendix-api-alignment.md](appendix-api-alignment.md) | API 命名、错误码与跨章约定的权威对照表（各章冲突时以此为准） |
| [en/](en/README.md) | 英文译本（以中文版为准；术语见 [en/glossary.md](en/glossary.md)） |

## 1. 背景与目标

Graft 是"为 AI 时代可自我改进的 Web 应用"提供的框架：一个 Web 应用（**Host**）可以在自身之内加载完整的 **App**——在沙盒中运行、可用任意前端技术、完全独立的 Web 应用——并提供 Host/App 间通信、App 数据存储与共享。

典型场景：ERP 需要一个新的业务流程或数据界面。传统做法是改代码、重新部署；用 Graft 时，由应用内 AI 生成一个小程序（应用可借助 WebPod 在浏览器内完成构建，Graft 本身不依赖它），校验、预览、发布为 App 即可。App 包对 Host 而言只是数据，不需要任何应用服务器。

**目标**

1. **加载**：App 包（静态文件 + 清单）由 Host 直接交给受控的运行域；运行域的加载器解析清单、注册 Service Worker、跳转到 App 首页。App 不需要为 Graft 改造（不用 SDK 也能运行，只是不能通信）。
2. **通信**：底层消息双向通信（支持缓冲区零拷贝转移）；高层提供**方法**与**事件**两种服务，连接建立与全部内部逻辑由 Graft 负责；跨 App 调用由 Host 转发；事件可选等待、可链式更新 payload、可取消，且**按需转发**。
3. **安全**：Host 是信任域，调用者身份始终由 Host 保证；App 可为每个方法/事件设置调用者/订阅者允许名单。
4. **存储**：App 数据存于 Host 侧（OPFS/IndexedDB，后端可替换以适配 Tauri 等）；面向对象的文件/目录 API；每个 App 一个私有存储域，命名共享存储域同名即共享（受 ACL 约束）。
5. **开箱即用**的 Host SDK 与 App SDK；对 AI 生成 App 友好。

**非目标（v1）**：App 自带后端；App 自带 Service Worker（PWA 型 App 需改造）；多设备同步/协作合并；完整 POSIX 文件语义；App 之间不经 Host 的直连调用；Host 与 App 之间的共享内存（App 在跨源隔离的 Host 下自用 SharedArrayBuffer 仍受支持，见 01 §9.4）。

## 2. 总体架构

```text
┌──────────────────────────── Host 页面（Host 源，信任域）─────────────────────────────┐
│ @graftweb/host                                                                          │
│  ├ AppRegistry ─ 包注册表/Grant ──────────┐                                          │
│  ├ RuntimeProvider（Web: SW 运行域 / Tauri: 协议处理器）                              │
│  ├ ChannelManager（握手、实例↔Channel）                                               │
│  ├ Router（身份注入、ACL、方法转发、订阅聚合、可等待事件链）                          │
│  └ StorageService（控制面：授权）──► Storage Worker（数据面：FsEngine + StorageBackend）│
│                                        ├ sys:packages（内容寻址包仓库）◄──┘           │
│                                        ├ app:<appId>   ├ shared:<name>                │
│                                        └ OPFS + IndexedDB / IDB / 内存 / Tauri 原生   │
└───────┬─────────────────────────────┬─────────────────────────────┬──────────────────┘
        │ iframe + MessagePort         │                             │ 数据面 MessagePort
┌───────▼──────────────────────┐ ┌────▼─────────────────────────┐   │（App 直连 Storage Worker）
│ https://<key-A>.graftrun.x/   │ │ https://<key-B>.graftrun.x/  │◄──┘
│  加载器 /__graft/init         │ │  …（每个 appId 一个源）       │
│  SW /__graft/sw.js ─ 包缓存    │ │                              │
│  App 文档 + @graftweb/app         │ │                              │
└───────────────────────────────┘ └──────────────────────────────┘
       运行域：与 Host 不同站的独立站点上的通配子域，纯静态托管，永不接触包与数据
```

**组件职责**

| 组件 | 位置 | 职责 | 章节 |
|---|---|---|---|
| AppRegistry | Host | 安装/校验/升级/回滚/卸载；包以内容寻址形式存于 `sys:packages`；Grant（清单申请经 Host 策略裁决后的授权） | 01 §2、§8；04 §SDK.3.3 |
| RuntimeProvider | Host | 给出 appId 的运行域源与 iframe 初始 URL；Web 用 SW 运行域，Tauri 用自定义协议直出 | 01 §10 |
| 加载器 + SW | 运行域 | 握手、按 have/want 增量接收包、写入运行域 Cache Storage、按 client 绑定版本提供文件、SPA 路由、响应头策略 | 01 §5 |
| ChannelManager + Router | Host | 文档发起握手、导航后重连、身份注入、允许名单、方法转发、事件订阅聚合与按需转发、可等待事件链 | 02 |
| StorageService + Storage Worker | Host | 控制面鉴权、数据面直连、后端抽象、原子写、锁、配额、watch | 03 |
| @graftweb/app | App | connect/ready、expose/call/remote、on/emit、storage 对象 API、生命周期、诊断回传 | 04 §SDK.4 |

**核心流程一览**

1. **安装**：`host.apps.install(.graft | 文件映射 | 目录)` → 路径/清单校验 → 逐文件 SHA-256 → 写入 `sys:packages`（已存在即跳过）→ 生成 PackageIndex（含 contentHash）→ Host 策略裁决清单申请 → Grant。（01 §2）
2. **加载（冷）**：Host 建 iframe 指向 `https://<key>.<运行域>/<route>` → 无 SW 时 catch-all 返回加载器 → 加载器 `hello(role:"loader")` → Host 校验窗口与源后交付 MessagePort → have/want 只传缺失文件（PortStream）→ 写缓存、切换 current、注册 SW → `location.reload()` → SW 提供 App 文档 → App SDK `hello(role:"app")` 建立新 Channel。（01 §5.3）
3. **加载（热/直达）**：SW 与缓存就绪且 contentHash 一致时，iframe 直接打开入口，零握手；不一致时 App SDK 回报 contentHash，Host 增量推送后重载。（01 §5.5）
4. **调用**：`app.call("host" | appId, method, ...args)` → Router 写入调用者身份、校验允许名单 → 转发到目标实例 → 返回值/错误/取消逐跳传递，可转移对象零拷贝。（02 §5）
5. **事件**：订阅在 Host 聚合，按来源实例增量下发 interest；无订阅则发出方本地即判定不发送；可等待事件按全局优先级逐段执行，payload 链式更新，可取消。（02 §6）
6. **存储**：`app.storage.app()` / `shared(name)` → `graft.fs.connect` 鉴权后 App 获得直连 Storage Worker 的数据面端口 → Directory/File 值对象操作 → 变更经 `graft.fs.change` 事件定向投递。（03）

## 3. 关键设计决策

| # | 决策 | 主要备选 | 理由 | 章节 |
|---|---|---|---|---|
| D1 | **每个 appId 一个独立源**（`{key}.运行域`，key = SHA-256(appId+盐) 的 26 位 base32），所有响应带 `Origin-Agent-Cluster: ?1` | 单源路径前缀；sandbox 不透明源 | 同源兄弟 iframe 可经 `parent.frames[i]` 互相脚本化、窃取 MessagePort 冒充身份；不透明源无法注册 SW | 01 §3.1，02 §7.1 |
| D2 | **运行域为与 Host 不同站的独立站点，每 App 一个子域，暂不列入 PSL**；Graft 提供公共运行域，企业可自托管；与 Host 同站默认禁止 | 列入 PSL（每 App 一个站点） | 运行域本身不存放数据，与 Host 不同站即可保证 App 影响不到 Host 所在域；同站子域之间仍是不同源（DOM/存储隔离成立），且共享渲染进程更省内存。同站 Cookie 信道与共享进程是已知风险（运行域服务器不发 Cookie），PSL 留作未来的加强项 | 01 §3.3，04 §SDK.8.1 |
| D3 | 运行域**纯静态、零数据**；catch-all 返回加载器页 | SW 按需向 Host 拉取 | 运行域服务器看不到包和数据；SW/缓存被清（ITP 等）后自动自愈，深链接不丢；SW 首个导航时没有可用端口，不能依赖按需拉取 | 01 §3.4、§5 |
| D4 | 包以**内容寻址**存储与传输（PackageIndex + blob），分发格式为 ZIP（.graft） | tar.gz；自定义容器 | 跨版本/跨 App 去重；更新只传差异（典型 10–200 KB）；ZIP 工具链普遍、可随机访问、浏览器原生解压 | 01 §2 |
| D5 | 运行域包缓存用 **Cache Storage**，小文件（<64 KiB）按版本打包为 pack | IndexedDB；逐文件 put | SW 中 cache.match 直接得到流式 Response；cache.put 固定开销大（需实测），打包减少次数 | 01 §5.2 |
| D6 | SW 维护 **clientId → contentHash**，多版本在不同标签页安全共存；草稿/预览用派生 appId（`<appId>--draft-<n>`，独立源、独立 Grant 与私有域，允许名单通配不隐式匹配） | URL 版本前缀 | App 产物通常以 `/` 为 base，不能改 URL；草稿独立源不污染正式版 | 01 §8.2 |
| D7 | **文档发起握手**：Host 校验 `e.source` 与 `e.origin` 后以精确 targetOrigin 回传 MessagePort；身份 = iframe 窗口 + 源，从不信任消息内容 | Host 主动发起 | Host 无法知道新文档何时就绪；精确 targetOrigin 防导航竞态把 port 交给别的文档 | 02 §3 |
| D8 | 允许名单**安全默认**：App 方法未写 allow 仅 Host（及同 appId 实例）可调；可等待/可取消事件未写 allow 仅 Host 可订阅；清单 `exports` 与代码 `allow` 取交集 | 默认开放 | AI 生成的 App 往往不考虑安全；遗漏时失败于安全一侧，错误 hint 提示如何开放 | 02 §7.3，附录 §3 |
| D9 | 可等待事件按**全局 priority 降序 + 订阅先后**排序，Host 将链切成同实例连续段逐段投递 | 发出方本地优先 | 顺序与订阅者所在侧无关、可预测；本地可满足时零消息 | 02 §6.3 |
| D10 | 按需转发：订阅表在 Host 聚合，按来源实例增量下发 interest，**发出方本地判断**是否发送 | Host 侧过滤 | 无订阅时连一次跨进程消息都不产生 | 02 §6.5 |
| D11 | 流统一为 **PortStream**（专用 MessagePort、≤1 MiB 块转移、信用窗口 4）；经 Host 转发时是端点移动 | 原生可转移流 | Safari 不支持可转移 ReadableStream；端点移动后大流不经 Host 主线程 | 02 §8 |
| D12 | App 数据存于 **Host 源**，运行域只放可重建的包缓存 | App 自行存于运行域 | 运行域是第三方上下文：分区、ITP 清除、Host 无法备份/共享 | 03 §3.1 |
| D13 | 存储**控制面/数据面分离**：鉴权后 App 直连 Host 的 Storage Worker 端口 | 全部经 Host 主线程 | 省一跳、不阻塞 Host UI；端口即能力 | 03 §3.2 |
| D14 | Web 默认后端 = **IndexedDB 元数据 + OPFS 内容对象**（≤64 KiB 内联进 IDB） | OPFS 目录树镜像 | 原子替换、O(1) 目录 rename、原子批量、多标签页无需主标签页、规避 WebKit 小文件计费 | 03 §3.4.3 |
| D15 | 命名共享域 = **清单声明 + Host 策略 + 域 ACL**；共享名带命名空间（`acme.crm/contacts`） | 同名即无条件共享 | 防止 App 抢注或猜名窥探 | 03 §3.3.2 |
| D16 | SDK **一种心智模型**：Host 与 App 都是端点（expose/call/on/emit）；类型化契约 `defineContract`，运行时 schema 可选（Standard Schema） | 各侧不同 API | 易学、AI 友好；契约零运行时体积 | 04 §SDK.1、§5 |
| D17 | Graft **不依赖 WebPod**，Host 也**不要求**跨源隔离；需要 WebPod 的应用只在必要的页面自行引入 | Host 整页 COI | COEP 会让大量现成 App 的跨源资源失效；WebPod 是应用侧的可选集成 | 01 §9.4 |

## 4. 安全模型总览

**信任边界**：Host 页面（信任域）｜每个 App 的运行域源（各自一个主体，同 App 的多个实例同属一个主体）｜运行域服务器（只托管 Graft 静态文件，不接触包与数据）。

| 威胁 | 防线 |
|---|---|
| App 冒充其他 App / 伪造调用者 | 每 appId 独立源（D1）；身份由 Host 按 iframe 窗口 + 源绑定并在每次转发时写入（D7）；`graft.*` 保留命名空间 |
| App 越权调用/订阅 | Host Router 权威校验允许名单 + 被调用方 SDK 二次校验；安全默认（D8）；生产模式无权与不存在统一返回 `E_NOT_FOUND_METHOD` 防探测 |
| App 读写他人数据 | 数据只在 Host 侧；存储端口绑定身份与授权表；路径在 Worker 内规范化，无法穿越域根；共享域 ACL（D15） |
| App 劫持 Host 页面 | sandbox 禁止 `allow-top-navigation*`；带沙盒标志的 frame 不能导航兄弟 frame；`frame-ancestors` 限定 Host |
| App 外泄数据到网络 | SW 注入 CSP（`connect-src` 等）为**纵深防御**：App 与 SW 同源，可篡改自己的 SW/缓存；Chromium 上 iframe `csp` 属性（CSP Embedded Enforcement）做硬约束（默认开启，`policy.enforceCsp`），挡不住 frame 自身导航外泄；根本控制是 Host 只交给 App 其 Grant 允许的数据 |
| 合谋 App 绕过允许名单 | 已知风险：未入 PSL 时同站子域可写共享 Cookie 形成隐蔽信道；运行域服务器不发 Cookie；未来可列入 PSL 消除（D2） |
| App 拖垮 Host | 每实例在途调用/订阅/消息速率上限；单条消息克隆体积上限（默认 64 MiB，E_MESSAGE_TOO_LARGE）；流信用窗口；存储域配额；心跳与看门狗；LRU 休眠 |
| 运行域代码被篡改 | 企业自托管运行域；公共运行域按版本不可变发布、可复现构建 |

## 5. 资源与性能汇总

以下为量级估计（依据与推导见各章），原型阶段以内置 Performance marks 与基准套件实测替换。

| 指标 | 量级 | 主要成本 / 优化 | 章节 |
|---|---|---|---|
| 冷启动（首次加载某版本） | 约 2 RTT + 150–400 ms，再加 App 自身启动 50–500 ms | SW 安装、写缓存、一次经 SW 的 reload；SW 注册与包传输并行、小文件打包 | 01 §12，04 §SDK.8.2 |
| 热启动（直达） | 0–100 ms + App 自身启动 | 仅 SW 唤醒；按 App 预热（`prewarm(appIds)`）可再省去推包与 SW 安装 | 01 §5.5 |
| 增量更新传输 | 典型 10–200 KB | 内容寻址 have/want | 01 §8.1 |
| Host↔App 调用往返 | 0.1–0.5 ms（跨进程，空载） | Host 主线程长任务会叠加；批处理；可选 Router Worker | 02 §9.1 |
| App→Host→App 调用 | 0.3–1 ms | 两次跨进程往返 | 02 §9.1 |
| 结构化克隆 | 数百 MB/s；1 MB 类 JSON 对象约 5–20 ms | 大数据用 ArrayBuffer 转移（JS 侧零拷贝）或 PortStream | 02 §9.2 |
| 存储小文件写（≤64 KiB） | 1–5 ms；组提交可达数千次/秒 | IDB 事务；请求合并 | 03 §3.11 |
| 存储大文件顺序读写 | 200–800 MB/s；Blob 读零拷贝 | 一次跨进程拷贝；媒体直接用 object URL | 03 §3.11 |
| 每个 App 实例内存 | 典型 SPA 20–60 MB；同站子域的 App 通常共享渲染进程（未来若入 PSL 则每 App 另加 15–80 MB）；每活跃 App 源一个 SW 5–15 MB | 默认同时存活 ≤ 8（桌面）/ ≤ 3（移动），LRU 休眠；懒加载 | 04 §SDK.8.1、§SDK.8.4 |
| SDK 体积 | @graftweb/app ≤ 8 KB、@graftweb/host ≤ 20 KB（min+gzip） | 无依赖、可摇树；安装/解包按需加载 | 04 §SDK.2 |

**主要资源风险**：App 总内存（及未来入 PSL 后的进程数）是主导项，由 `maxLiveInstances`、LRU 休眠、按需激活控制；Safari 没有完整站点隔离，App 死循环会连 Host 一起卡住，这时看门狗也无法运行（04 §SDK.8.4），只能靠限制 App 来源和把重计算放进 Worker；有进程隔离的浏览器中，看门狗报告卡死的 App，可按策略 terminate。

## 6. 已确认的决策

1. **允许名单**采用安全默认（D8）：未写 allow 的 App 方法仅 Host（及同 appId 实例）可调，可等待/可取消事件仅 Host 可订阅，普通事件开放；App 可显式声明 `allow: "*"` 允许任意其他 App 调用或订阅。
2. **运行域**：Graft 提供公共运行域；企业部署建议自托管同样的静态文件。
3. **站点方案**（D2）：独立站点 + 每 App 子域，暂不列入 PSL，未来再考虑。
4. **共享存储域授权**：`policy.sharedStorage` 默认 `"acl"`；未在清单声明的共享域一律拒绝。
5. **App 卸载时私有数据**：默认保留（回收站 30 天），Host 可配置。
6. **v1 范围外**：App 自带 SW、lazy 资源按需拉取（设计见 06）、App↔App 直连通道（设计见 05）、函数/对象代理参数、多设备同步、Host 统一注入 importmap；协议预留扩展位。
7. **网络外连硬约束**：默认禁止外连（只放宽 Grant 批准的源），Chromium 上 iframe 带 `csp` 属性由浏览器强制（`policy.enforceCsp`，可关闭）。
8. **WebPod**：Graft 不依赖 WebPod；需要在浏览器内构建 App 的应用只在必要的页面自行引入 WebPod（D17）。
9. **AI 草稿预览数据**：草稿为派生 appId，私有域初始为空；Host 可显式授予草稿对正式版私有域的只读访问或复制快照（04 §SDK.11）。
10. **Tauri**：接口在 v1 定型，实现放在 Web 版之后。

## 7. 实施路线（确认设计后）

按依赖顺序，每一阶段结束都有可运行的端到端演示与三引擎 e2e。

**阶段 0 · 技术验证**（决定若干"需实测"结论）
- 第三方 iframe 中 SW 注册与分区：Chromium（含"阻止第三方 Cookie"与无痕模式）/ Firefox（含私密窗口、严格模式）/ Safari（含 ITP）——决定 `E_RUNTIME_UNSUPPORTED` 的覆盖面与是否需要新标签页降级
- `FetchEvent.resultingClientId` 与 worker client 在三引擎的行为（D6）
- Cache Storage 写入成本与 pack + `Blob.slice` 的内存行为（D5）
- 跨进程 postMessage 往返与转移吞吐、可转移流支持矩阵
- OPFS SAH / createWritable / IDB 在三引擎的延迟与 WebKit 配额计费
- 同站子域模式下 N 个 iframe 的进程数与内存（并对比 PSL 模式，为未来决策留数据）
- Tauri（WebView2/Android）每 App 独立源的可行方案

**阶段 1 · 加载与运行域**：`@graftweb/protocol`（消息与清单类型、JSON Schema）、`@graftweb/runtime`（加载器、SW、部署产物）、Host 侧注册表与 RuntimeProvider、`.graft` 导入、最小 Host/App 握手；本地开发运行域。

**阶段 2 · 通信**：Channel/Router、方法 RPC（超时/取消/转移/错误）、事件（fire-and-forget、可等待链、取消、按需转发、filter 定向投递）、允许名单与 Host 策略、PortStream、批处理、心跳。

**阶段 3 · 存储**：Storage Worker 与 StorageBackend 抽象、WebObjectBackend（IDB+OPFS）、IDB/内存回退、私有域与共享域 ACL、对象 API、流与 Blob 零拷贝、锁、配额、watch、多标签页。

**阶段 4 · SDK 完善与 DX**：生命周期（休眠/唤醒/LRU）、类型化契约与可选 schema、React 绑定与 Web Component、`@graftweb/pack` CLI、`@graftweb/vite-plugin`（模拟 Host）、`@graftweb/create` 模板、`llms.txt` 与 `describeForAI`、诊断回传。

**阶段 5 · 集成与扩展**：ERP 场景演示（含应用侧引入 WebPod 构建并发布 App 的示例）、Tauri RuntimeProvider 与存储后端、性能基准套件与调优。

## 8. 术语

| 术语 | 含义 |
|---|---|
| Host | 嵌入 Graft 的宿主页面（信任域）；SDK `@graftweb/host` |
| App | 被加载的应用；SDK `@graftweb/app` |
| App 包 / .graft | App 的全部静态文件 + `graft.json` 清单；分发格式为 ZIP |
| PackageIndex / contentHash | 安装后的规范形态：路径→内容哈希的索引；contentHash 唯一标识一个包版本 |
| Grant | 清单申请（权限、CSP 放宽、共享存储、导出面）经 Host 策略裁决后的授权记录 |
| 运行域（Runtime Origin） | 专门运行 App 的源；每个 appId 一个：`https://{key}.<运行域>/` |
| 加载器 | 运行域 `/__graft/init`（及 catch-all）页面：握手、收包、注册 SW |
| 实例（Instance） | App 的一个 iframe 运行实例，有 instanceId；同 App 实例同源 |
| Channel | Host 与某实例当前文档之间的 MessagePort；文档导航后重建 |
| Source | 调用者/发出者身份：`{kind:"host"}` 或 `{kind:"app", appId, instanceId}`，只由 Host 写入 |
| 存储域 | `app:<appId>`（私有）、`shared:<name>`（命名共享）、`host:<name>`（Host 导出）、`sys:<name>`（Graft 内部） |
| PortStream | 基于专用 MessagePort、带信用窗口的流实现 |
