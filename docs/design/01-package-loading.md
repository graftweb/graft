# 01 · 应用包、加载与运行域

> 返回 [设计总览](README.md)

> 本章定义 App 包与清单 graft.json、运行域（Runtime Origin）的隔离方案、iframe 的 sandbox / Permissions Policy / CSP / COOP / COEP 配置、init 加载器与 Service Worker（SW）的完整时序、SPA 路由、版本更新与缓存、多实例与卸载、浏览器差异与 Tauri。通信细节（Channel、PortStream、方法/事件）见 02；存储后端见 03；SDK 外观与总体性能见 04。本章与其他章的接口见第 14 节。
>
> 标"需实测"的结论来自规范与已知实现行为，原型阶段必须用 e2e 在 Chromium / Firefox / WebKit 三引擎验证后再定稿。

## 1. 设计目标与约束

- **包对 Host 只是数据**：Host 不需要任何应用服务器。包来自浏览器内构建的产物（例如应用自行引入的 WebPod）、文件上传、URL 下载或另一个 App 的"发布"方法，Host 把它当作字节存储与转发。
- **App 是完整的、任意技术栈的 Web 应用**：多文件、根路径、客户端路由、Worker、WASM、动态 import 都照常工作，不要求 App 改造（不用 SDK 也能运行，只是不能通信）。
- **隔离**：App 之间、App 与 Host 之间隔离；调用者身份由 Host 保证（02 依赖本章的"每 appId 独立源"）。
- **运行域服务器零数据**：运行域服务器只托管 Graft 自己的几个静态文件，永远看不到包内容和 App 数据——包由 Host 在浏览器内直接交给运行域文档。
- **可自愈**：运行域里的一切（SW、缓存）都是可丢弃的缓存。Safari ITP 清掉、用户清除站点数据、SW 被注销之后，下一次请求自动由 Host 重建，深链接不丢。

## 2. App 包（Package）

### 2.1 三种形态

| 形态 | 用途 | 说明 |
|---|---|---|
| **分发格式 .graft** | 文件传递、下载、上传、"发布"方法的参数 | 标准 ZIP（每文件 stored 或 deflate），根目录必须有 graft.json |
| **目录形态** | 浏览器内构建的产物、开发挂载 | Map<path, Blob \| ArrayBuffer>，免打包免压缩，直接导入 |
| **规范形态（安装后）** | Host 内部存储、向运行域传输 | 内容寻址：PackageIndex（路径→hash）+ blob（hash→bytes），存于 Host 存储的系统域 sys:packages（03 的 ContentStore） |

**分发格式为什么选 ZIP**：工具链普遍（任何语言/CI 都能产出，用户能直接解开检查）；每文件独立压缩，中央目录支持随机访问；浏览器可用原生 DecompressionStream("deflate-raw") 解压（Chrome 103+ / Firefox 113+ / Safari 16.4+），不需要 JS inflate 库。备选：

- tar.gz：整体流压缩，不能随机访问、不能只取单文件，浏览器端 tar 解析也要自写。否决。
- 自定义二进制容器（索引 + 拼接 blob）：解析最快、可切片，但通用工具打不开、调试困难。不作为分发格式；其思想用于运行域的小文件 pack（5.2）。
- 只用目录形态：AI 在浏览器内构建的场景最方便，但不便以单文件传递。保留为导入入口之一。

**导入**（.graft 或目录）统一流程：路径规范化与校验 → 逐文件 SHA-256（SubtleCrypto）→ 写入 ContentStore（已存在则跳过：跨版本、跨 App 天然去重）→ 生成 PackageIndex → 校验并编译 graft.json → 写入包注册表。之后 Host 只操作规范形态；原始 ZIP 默认不保留，导出时从规范形态重新打包。

### 2.2 导入校验

- 路径：以 / 开头的 POSIX 路径；Unicode NFC 规范化；拒绝 ..、.、空段、反斜杠、NUL 与控制字符；拒绝 /__graft/ 前缀（运行域保留）；大小写敏感，但仅大小写不同的两条路径给出警告（在 Windows/macOS 上解开会冲突）。
- 默认上限（Host 可配置）：文件数 ≤ 20 000，单文件 ≤ 256 MiB，包总大小 ≤ 512 MiB，graft.json ≤ 256 KiB。ZIP 炸弹防护：按中央目录声明的大小预检，解压时累计计数超限即中止。
- 拒绝 ZIP 中的符号链接、加密条目、多卷归档。
- MIME 类型在导入时按扩展名确定一次写入索引（内置表 + 清单 headers 覆盖），SW 不再猜测；未知扩展名为 application/octet-stream，所有响应带 X-Content-Type-Options: nosniff。

### 2.3 PackageIndex（规范形态）

~~~ts
type Hash = string;                      // SHA-256，64 位小写十六进制（与存储层 ContentStore 的 key 相同）

interface PackageIndex {
  format: 1;
  appId: string;                         // 来自 graft.json，安装时由 Host 确认
  version: string;                       // semver
  contentHash: Hash;                     // = sha256(canonicalJSON({ format, appId, version, manifest, files }))
  manifest: GraftManifest;               // 已校验、已补默认值、路由规则已编译
  files: Record<string, FileEntry>;      // key：规范化路径，如 "/assets/index-3f2a.js"
  createdAt: string;                     // ISO 时间
  provenance?: { via: "upload" | "url" | "build" | "app"; ref?: string; by?: Source }; // 来源审计；by 为附录 §3 的 Source。字段名避开 Source.kind 以免混淆
  signature?: PackageSignature;          // 可选，见 2.5
}

interface FileEntry {
  h: Hash;          // 内容 hash
  s: number;        // 字节数
  t: string;        // Content-Type，如 "text/javascript; charset=utf-8"
}
~~~

量级：1 000 个文件的索引约 100–130 KB JSON（每条约 110 字节），SW 解析 < 2 ms。contentHash 即 04 InstalledApp.contentHash，用于判断运行域里的版本是否与 Host 期望一致。它只覆盖内容（format、appId、version、manifest、files），不含 createdAt、provenance 与 signature：同样的文件重新安装得到同样的 contentHash，直达提示（5.5）因此不会因重装而失效。canonicalJSON 为各层对象键排序、无空白的 JSON。

### 2.4 graft.json 清单

清单描述"Host 和运行域如何对待这个 App"，不描述业务逻辑。除 graft、id、version 外均可省略（AI 生成友好：最小清单 3 行）。

~~~jsonc
{
  "$schema": "https://cdn.jsdelivr.net/npm/@graftweb/protocol@0/schema/graft.v1.json",
  "graft": 1,                                   // 清单格式版本
  "id": "com.acme.erp.purchase-approval",       // appId：[a-z0-9.-]，3–128 字符，反向域名或 slug；不得包含 "--"（保留给派生 appId，见 3.2）
  "version": "1.4.0",                           // semver
  "name": "采购审批", "description": "…", "icon": "/icon.svg",

  "entry": "/index.html",                       // 默认 "/index.html"
  "routes": {
    "mode": "spa",                              // "spa" | "static"；有 /index.html 时默认 "spa"
    "fallback": "/index.html",                  // spa：导航请求未命中文件时返回（状态 200）
    "exclude": ["/assets/**"],                  // 这些路径未命中时直接 404，不回退
    "cleanUrls": true,                          // /about -> /about.html
    "trailingSlash": "auto",                    // "auto" | "always" | "never"
    "notFound": "/404.html",
    "rewrites": [{ "source": "/docs/:rest*", "destination": "/docs/index.html" }]
  },
  "headers": [                                  // 附加响应头（仅白名单头生效，见 5.4）
    { "source": "/**/*.wasm", "headers": { "Content-Type": "application/wasm" } }
  ],
  "csp": { "connect-src": ["https://api.acme.com"], "img-src": ["data:", "blob:"] }, // 申请放宽的 CSP 指令，Host 取交集

  "permissions": {                              // 申请的浏览器能力；批准后进入 iframe 的 allow / sandbox
    "browser": ["clipboard-write", "fullscreen"],   // Permissions Policy 特性名
    "popups": true, "downloads": true, "forms": true, "modals": true
  },
  "storage": {                                  // 语义见 03
    "shared": [{ "name": "acme.crm/contacts", "access": "rw" }],   // 名称 "<命名空间>/<名字>"（03）；access: "r" | "rw"
    "quota": "200MB"
  },
  "exports": { "methods": ["approval.submit"], "events": ["approval.changed"] }, // 静态 ACL 声明，与代码中的 allow 取交集（02/04）
  "uses": { "methods": ["crm.customer.get"], "events": ["erp.order.created"] },  // 依赖声明，用于安装时提示与按需激活（04）
  "activation": "on-open",                      // "on-open"（默认：被 mount/launch 时启动）| "on-demand"（被调用或 wakeOn 中的事件发生时由 Host 按需启动）
  "wakeOn": ["erp.order.created", "approval.submit"], // 可唤醒未运行/休眠实例的事件名或方法名
  "preload": false,                             // Host 空闲时为本 App 预热（只推包、激活 SW，不跳转，见 11）
  "diagnostics": { "errors": true, "console": false, "early": false }, // 或 true/false；errors：SDK 捕获（默认 true）；console：转发 console.error/warn（默认 false）；early：SW 注入 early.js（默认 false，见 5.4）

  "instances": { "multiple": true },            // false：同一 Host 页面只允许一个实例，再次打开即聚焦
  "isolation": "app",                           // "app"（默认，同 App 实例共享源）| "instance"（每实例独立源，见 7.2）
  "update": "prompt",                           // "reload" | "prompt" | "next-launch"
  "requires": { "graft": "^1.0.0", "crossOriginIsolated": false }, // true：需要 SharedArrayBuffer，Host 须跨源隔离
  "extensions": { "com.acme.portal": { "menu": "报表" } } // 平台元数据，按命名空间（平台名或反向域名）；Graft 原样保留、不读取
}
~~~

原则：

- **方法访问的安全默认**：App 暴露的方法未写 allow 时，只有 Host 和同 appId 的其他实例能调用；App 可以在代码里显式写 allow: "*" 允许任意其他 App 调用。清单若声明了 exports，则它与代码中的 allow 取交集，代码不能放宽清单（02 §7.3、附录 §3）。
- **清单是申请，不是授权**。permissions、csp、storage.shared、exports 等由 Host 策略（必要时用户确认）裁决，结果写入安装记录 Grant；之后的加载只看 Grant。升级时若申请扩大，Host 需重新裁决。
- headers 只允许白名单头（Content-Type、Cache-Control、Content-Language、Link 等）。安全相关头（CSP、COEP、CORP、Permissions-Policy、Set-Cookie……）一律由 Graft 决定，清单不能覆盖。
- 路由规则在安装时编译为紧凑结构写入 PackageIndex.manifest，SW 不做 glob 编译。
- 路径模式（routes.exclude、rewrites 与 headers 的 source）编译成正则，互相重叠的通配符在不匹配的长路径上会多项式回溯，恶意包可借此卡住安装（表头规则在 Host 线程上逐个文件匹配）。因此加以限制：每条 ≤ 256 字符，同一段内最多 2 个通配符，整条最多 3 个，其中跨段的（`**`、`:name*`、`:name+`）最多 2 个；每个列表 ≤ 64 条。validateManifest 与 importPackage（对编译后的规则）都检查，超限报 `pattern-limit`。
- 未知字段保留并报警告（不报错），便于前向兼容与 AI 生成容错。
- 基于 Graft 的平台（应用商店、门户、业务套件）要在清单里放自己的元数据时，用 `extensions`：键为命名空间（小写的平台名或反向域名），值原样保留在 ResolvedManifest.extensions，不报未知字段，Graft 不读取，计入 contentHash；各平台自行校验自己的命名空间。命名空间不合格式报错（`extension-name`）。

### 2.5 完整性与签名

- **完整性**：内容寻址本身就是完整性。03 的 ContentStore 在 put 时校验哈希，库内对象永远完整；Host 向运行域传输时不再重算；运行域写缓存时可抽检（默认关，调试时开）。理由：运行域信任 Host，重复全量校验只多耗 CPU（3 MB 约 3–10 ms），没有安全收益。
- **签名**（可选，v1 只定格式）：发布者对 contentHash 做 Ed25519 签名（WebCrypto Ed25519：Chrome 137+、Firefox 129+、Safari 17+），用于"App 商店"或跨组织分发。Host 策略可要求"仅接受某些公钥签名的包"。本 Host 内 AI 生成的包由 Host 记录来源（provenance 字段），不需要签名。

## 3. 运行域（Runtime Origin）

### 3.1 为什么必须"每个 App 一个源"

- sandbox 不带 allow-same-origin，文档就是不透明源：不能注册 SW，不能用 Cache Storage / IndexedDB，多文件 App 根本跑不起来。所以 iframe 必须带 allow-same-origin，隔离只能靠"不同源"。
- 多个 App 共用一个源（路径前缀方案）时，兄弟 iframe 可以经 parent.frames[i] 直接脚本化对方：读写 DOM，拿到对方 SDK 持有的 MessagePort 冒充身份，读写对方的缓存与存储，注销对方的 SW。这直接破坏"调用者身份由 Host 保证"的前提。因此 **同源 = 同一安全主体**，源与 appId 一一对应。
- 同一 App 的多个实例共用源（共享 SW 与包缓存），实例之间不是安全边界（见 7.2）。

### 3.2 源的命名

~~~
运行域模板：https://{app}.graftrun.example/        （Host SDK 配置 runtime.origin，04 透传）
{app} = key = base32lower( SHA-256("graft-origin-v1\0" + appId + "\0" + originSalt) ) 的前 26 个字符
~~~

- 26 个 base32 字符 = 130 bit；满足 DNS 标签 ≤ 63 字符，只含 [a-z2-7]；appId 的点、大写、@ 不进入主机名。
- originSalt：Host 部署的固定随机串（默认空）。公共运行域被多个 Host 部署共用时，同名 App 落在不同源。存储分区已经把各 Host 隔开，盐的作用是让主机名不能由 appId 推算，并避免在非分区场景（如新标签页模式）下不同部署相撞。
- 源与 version 无关：升级不换源（保留 App 可能用到的少量源内状态和已授予的浏览器权限）。
- 派生 appId：AI 草稿/预览版使用派生 appId "<appId>--draft-<n>"（n 为十进制序号；普通 appId 禁止包含 "--"，因此派生 id 不会与任何正式 appId 相撞，且仍满足 2.4 的字符规则）。派生 id 落在独立的源，不污染正式版的 SW 与缓存；不继承正式版的 Grant（草稿的 Grant 由 Host 另行裁决，通常更窄）；允许名单中的通配（如 "com.acme.*"）不隐式匹配派生 id，要让草稿调用某方法须显式列出或由草稿 Grant 授予（02 名称/allow 匹配处同此）。
- isolation: "instance" 时 key 的输入追加实例的稳定 id（见 7.2）。

### 3.3 运行域与站点

| 方案 | 隔离 | 运维 | 结论 |
|---|---|---|---|
| A. 独立站点 + 每 App 子域，**不入 PSL** | 与 Host 不同站：App 碰不到 Host 所在域的 Cookie 与存储，也不会让 Host 的 SameSite Cookie 随 App 的请求发出。App 之间同站跨源：DOM、存储、SW 由同源策略隔离 | 通配 DNS + 通配证书 | **默认**（公共运行域与自托管均如此） |
| B. 同 A，并把运行域列入 PSL | 在 A 之上：每个 App 是独立站点，Cookie 互不可见，站点隔离给每个 App 独立渲染进程 | 另需 PSL 提交（数周） | 未来可选的加强项 |
| C. Host 的子域（*.apps.erp.example，与 Host 同站） | App 与 Host 同站：Host 的 SameSite=Lax/Strict Cookie 会随 App 发往 Host 后端的请求发送——App 能以用户身份调用 Host 后端 API；Domain=erp.example 的 Cookie App 可读 | 同 A | 默认不允许。仅当 Host 后端不用 Cookie 认证（或全部 host-only Cookie 且 API 校验 Origin）时可用；好处是不算第三方上下文，不受"阻止第三方 Cookie/存储"影响（见 9.1） |
| D. 单一源 + 路径前缀 | 不隔离（3.1） | 最简单 | 否决；仅保留给"全部 App 可信"的开发模式 |

**为什么默认不入 PSL 也够用**：运行域本身不存放 App 数据（数据在 Host 侧，见 03），只有可重建的包缓存；它与 Host 不同站，因此影响不到 Host 所在的域。App 之间的 DOM、存储与身份隔离来自"不同源"，不依赖 PSL。不入 PSL 的已知风险（6.4）：

- **同站 Cookie 信道**：App A 可以写 Domain=<运行域> 的 Cookie，App B 能读到（Chrome 默认仍允许第三方 Cookie），两个合谋的 App 因此有一条绕过 Host 允许名单的隐蔽信道。单个恶意 App 无法借此获得什么；运行域服务器不发任何 Cookie。
- **共享渲染进程**：同站的 App 可能被浏览器放进同一个渲染进程（省内存，但 Spectre 类侧信道的进程隔离变弱）。所有响应带 Origin-Agent-Cluster: ?1，高精度计时（SharedArrayBuffer）只在跨源隔离时可用，见 6.4。

需要更强隔离的部署可以改用 B：除了运维上的 PSL 提交，Graft 侧不需要任何改动。

**公共运行域**：Graft 项目提供公共运行域（如 graftrun.dev），任何 Host 都可使用，做法与 WebPod 的公共预览域 webpodsandbox.top 相同。第三方 iframe 的 SW 与存储按顶层站点分区，一个 Host 触及不到另一 Host 分区的任何东西；运行域服务器也看不到包和数据。但运行域代码（init.js、sw.js）决定 App 的执行环境：被篡改的 init.js 能窃取它经手的包与 App 可见的数据。公共运行域按版本不可变发布、可复现构建；企业部署建议自托管同样的静态文件（3.5）。

### 3.4 运行域上的路径

| 路径 | 内容 | 提供者 |
|---|---|---|
| /__graft/init | 加载器页面（HTML，约 1 KB） | 运行域服务器 |
| /__graft/init-<ver>.js | 加载器脚本（约 8–12 KB min），不可变文件名，长缓存 | 运行域服务器 |
| /__graft/sw.js | Service Worker（约 10–15 KB min），Cache-Control: no-cache | 运行域服务器 |
| /__graft/runtime.json | { "hosts": ["https://erp.example"] }：允许的 Host 源（"*" = 任意；"https://*.example.com" = 该域的所有子域，任意层级，不含 example.com 本身，scheme 与端口须相同，与 CSP frame-ancestors 的写法和含义一致） | 运行域服务器 |
| /__graft/sdk/app.js | @graftweb/app 的 ESM 构建（无构建步骤的 App 直接 import） | 运行域服务器，按版本目录长缓存 |
| /__graft/early.js | 早期错误捕获脚本（diagnostics.early） | 运行域服务器 |
| /__graft/context.js | 早期主题与语言：读 frame 名中的上下文，设置 <html>（04 §SDK.4.1）；autoHeight 时上报文档高度（04 §SDK.3.2） | 运行域服务器 |
| /__graft/env.json | 虚拟资源：hostOrigins、appId、version、contentHash、runtimeVersion | SW 生成（App SDK 校验 welcome 用，02） |
| 其他任意路径 | App 的文件 | SW（来自包缓存）；SW 不在时服务器 catch-all 返回加载器页 |

**catch-all 返回加载器页是自愈和"直达"的基础**：Host 永远可以直接让 iframe 指向 https://<key>.run/<route>。SW 与缓存就绪时直接出页面；SW 或缓存被清（ITP、用户清除数据、App 自己注销 SW、Shift+刷新绕过 SW）时，请求落到服务器得到加载器页，加载器向 Host 握手、补齐缓存、注册 SW 后 location.reload()——原 URL（pathname+search+hash）不变，深链接不丢。重载前加载器先问 SW 能否读到刚写好的索引（SW 对 current 消息的回答）；读不到时删掉两个缓存、重新写一遍再问一次，仍读不到则报 E_RUNTIME_UNSUPPORTED（cache-unreadable），而不是反复重载。这是为 WebKit：SW 注册被注销且其最后一个客户端离开后，此前已存在的缓存（graft-v1-meta / graft-v1-blobs）在该浏览器配置里再也到不了新注册的 SW——无论写什么，SW 都读不到，Host 刷新、新开标签页也一样；删除后新建的缓存则正常。实测于 Playwright WebKit（Linux）；真实 Safari 27.3 上只注销 SW、缓存保留的情形同样自愈（13.1）。

### 3.5 运行域服务器配置

纯静态托管即可（Cloudflare Pages / Netlify / Nginx / S3+CDN）：

- 通配 DNS 与通配证书 *.graftrun.example。
- 所有响应：Cross-Origin-Resource-Policy: cross-origin；Origin-Agent-Cluster: ?1；X-Content-Type-Options: nosniff；Referrer-Policy: no-referrer；不设任何 Cookie。
- 加载器页（/__graft/init 与 catch-all）：Content-Security-Policy: default-src 'none'; script-src 'self'; connect-src 'self'; frame-ancestors <runtime.json 的 hosts>；Cross-Origin-Embedder-Policy: require-corp（加载器只加载同源资源，带 COEP 后 COI 与非 COI 的 Host 都能嵌入）；Cache-Control: no-cache, no-transform（no-transform 让 CDN 不改写加载页：Cloudflare 对这类响应不注入 Web Analytics 等脚本，而这些脚本本来也会被加载页的 CSP 拒绝）。
- /__graft/sw.js：Service-Worker-Allowed: /（脚本不在根目录也能注册根作用域）。托管平台不能设响应头时，改放 /graft-sw.js（多保留一个根路径名）。
- 回退（catch-all）：任何没有对应文件的路径返回加载器页（200）。Cloudflare Pages 与 Workers 静态资源用站点根的 index.html（二者对未匹配路径返回它）；Netlify 用 netlify.toml 的重写（已有文件优先）；不要在 Cloudflare Pages 上写 _redirects 的 /* 重写——Pages 先应用重定向再找文件，会把所有文件都遮住。
- Graft 构建产出这整个目录（含 _headers、index.html、netlify.toml、nginx.conf 示例），各部署的响应头出自同一张表 packages/runtime/deploy/headers.mjs；开发服务器插件提供本地运行域（9.3）。
- 发布版的站点同时带上一个发布版自己的哈希文件（init-<hash>.js 与 sdk/chunks/*，site.json 的 previous；packages/runtime/previous.json 钉住版本与完整性）：切换期间与切换之后，旧加载器页与旧 App SDK 请求的文件在新版本上仍然存在。Cloudflare Workers 的每个版本只提供自己的静态资源，没有这一步时它们会得到 404。
- 公共运行域 graftrun.top 部署在 Cloudflare Workers：静态资源 + 一个极小的 Worker（映射 catch-all、设置响应头，packages/runtime/deploy/cloudflare），需要代理的通配 DNS 记录与 *.graftrun.top 路由。

frame-ancestors 双重下发：静态服务器在加载器页上下发，SW 在每个 App HTML 响应上下发（取自 env.hostOrigins）。

## 4. iframe 配置

Host SDK 创建的 iframe（默认值；Grant 决定增减）：

~~~html
<iframe
  src="https://<key>.graftrun.example/<route>"       <!-- 直达；或 /__graft/init?to=<route>，见 5.5 -->
  sandbox="allow-scripts allow-same-origin allow-forms allow-modals allow-popups allow-downloads"
  allow="clipboard-write; fullscreen"                <!-- = Grant 批准的 permissions.browser ∩ Host 策略 -->
  referrerpolicy="no-referrer"
  name="graft:<instanceId>"
></iframe>
~~~

- **sandbox**：跨源 frame 带 allow-scripts + allow-same-origin，不会像同源 frame 那样能移除自己的 sandbox，因此安全。sandbox 依然有用：禁止 allow-top-navigation*（App 不能把 Host 页面导航走）；带沙盒标志的 frame 不能导航兄弟 frame（防止 App A 把 App B 的 iframe 导航到钓鱼页）；forms/modals/popups/downloads 按 Grant 增减。allow-popups-to-escape-sandbox 可选（让 App 打开的外部链接是正常页面）。
- **不要用 credentialless iframe**：它的存储是临时的（随顶层文档销毁），SW 与包缓存无法持久。
- **弹出窗口里的 App 页面行不通**：新窗口是运行域的顶层上下文，属于另一个存储分区，没有 SW 和包缓存，只会得到加载器的"请从 Host 打开"提示。SDK 提供 host.openWindow(path)，由 Host 在新标签页里另开一个 Host 页面承载（04）。
- **allow（Permissions Policy）**：只委派 Grant 批准的特性；摄像头、麦克风等强权限浏览器仍会提示用户，提示里显示的是 Host 的源。Host 为 COI 且 requires.crossOriginIsolated 时追加 cross-origin-isolated。
- **文档 CSP**：由 SW 写入每个 HTML 响应（5.4）。Chromium 上 iframe 还带 csp 属性，作为 App 无法篡改的硬约束（6.3，`policy.enforceCsp`，默认开启）。
- name 只用于调试辨识，身份绑定不依赖 name。

## 5. 加载流程

### 5.1 角色

- **Host SDK（@graftweb/host）**：包注册表、Grant、包传输发送端、instanceId→appId 绑定、iframe 管理。
- **加载器（/__graft/init）**：运行域内的一次性页面：注册 SW、与 Host 握手（role:"loader"）、接收缺失 blob 写入缓存、切换当前版本、跳转或刷新。
- **SW（/__graft/sw.js）**：按"该 client 绑定的版本"从包缓存响应 App 的所有同源请求，实现路由与响应头策略。
- **App 页面**：普通 Web 应用；使用 @graftweb/app 时自行握手（role:"app"，02）。

### 5.2 运行域内的存储布局（每个分区、每个 App 源一份）

| 存储 | 名称 / key | 内容 |
|---|---|---|
| Cache Storage graft-v1-blobs | /__graft/blob/<hash> | ≥ 64 KiB 的文件：单独内容寻址，跨版本去重 |
| Cache Storage graft-v1-blobs | /__graft/pack/<contentHash>/<n> | < 64 KiB 的小文件按版本拼成 pack（每个 ≤ 8 MiB），一次 cache.put 写入；索引记录 (pack, offset, size) |
| Cache Storage graft-v1-meta | /__graft/meta/current | 当前版本：{ contentHash } |
| Cache Storage graft-v1-meta | /__graft/meta/pkg/<contentHash> | 每个保留版本的运行索引（PackageIndex 精简版 + pack 位置 + Grant 派生的头策略 + env） |
| Cache Storage graft-v1-meta | /__graft/meta/pending/<contentHash> | 加载器正在写入的版本及其文件 hash；回收时保留（2 分钟内有效），避免与并发写入竞争 |
| IndexedDB graft-v1 | clients 表 | clientId → contentHash 绑定（SW 重启不丢，见 8.2） |

- **Cache Storage 而不是 IndexedDB 存字节**：SW 中 cache.match() 直接得到可流式的 Response，body 不进 JS 堆；new Response(cached.body, { headers }) 包装几乎零成本。
- **小文件打包**：逐个 cache.put 的固定开销在 Chromium 与 Firefox 上约 0.8 ms（实测见 13.1：300 个 1 KB 文件顺序写入约 240 ms，并行约 75–90 ms，拼成一个 pack 写入 2–5 ms）。小文件拼成 pack 后，SW 用 (await cached.blob()).slice(offset, offset + size) 提供；pack 的 Blob 句柄在 SW 内存中按 key 缓存，slice 不读全量。大文件单独存放以便跨版本去重。小文件跨版本不去重的代价很小：典型包里小文件总量几百 KB。
- **回收**：SW 只在加载器切换版本后回收（不在 activate 时回收：activate 可能发生在加载器写入中途）。绑定到某个 client 的版本在该 client 消失后才回收；导航刚绑定的 client 在其文档运行前不出现在 clients.matchAll 中，因此新绑定有 60 秒宽限。
- 这些都在 App 自己的源内，App 代码可以读写它们（见 6.3）。

### 5.3 冷启动时序（无 SW、无缓存）

~~~mermaid
sequenceDiagram
  participant H as Host 页面 (@graftweb/host)
  participant F as iframe 文档（加载器页）
  participant S as SW (/__graft/sw.js)
  participant N as 运行域服务器
  H->>H: host.mount(appId, el, {route})：查注册表/Grant，分配 instanceId，计算运行域源（状态 loading）
  H->>F: 创建 iframe，src=<origin>/<path>
  F->>N: GET /<path>（无 SW）→ catch-all 返回加载器页，加载 init-<ver>.js
  par 并行
    F->>N: register("/__graft/sw.js",{scope:"/"}) 并安装
  and
    F->>N: GET /__graft/runtime.json
  end
  F->>H: parent.postMessage(hello(role:"loader", v:[1,1], sdk, caps), "*")（字段以 02 §3.1 为准）
  H->>H: 校验 e.source===该 iframe.contentWindow && e.origin===该实例运行域源
  H->>F: e.source.postMessage(welcome, {targetOrigin:e.origin, transfer:[port]})（02 Channel）
  F->>F: 等 runtime.json 到达后才校验并接受 welcome：e.source===parent && e.origin∈runtime.json.hosts（先到的 welcome 暂存，不先处理）
  F->>H: graft.boot.begin {runtime, op:"load", sw:"installing", have:[]}
  H-->>F: BootPlan {appId, version, contentHash, entry, routes, headers, files, policy(CSP/COEP/CORP), env}
  F->>F: 比对缓存，计算缺失：大文件按 hash，小文件按 pack
  F->>H: graft.boot.blobs [hash…]（每批 ≤128 个、≤16 MiB；只能取本包的文件）
  H-->>F: Blob[]（结构化克隆的 Blob 句柄，字节不经两端 JS 堆）
  F->>F: 大文件 cache.put(new Response(blob))；小文件拼 pack（≤8 MiB）后 put
  F->>F: 写 meta/pkg/<hash>，原子替换 meta/current
  S-->>S: install→skipWaiting；activate→clients.claim
  F->>F: await navigator.serviceWorker.ready
  F->>S: postMessage {type:"current", contentHash}（刷新 SW 内存索引）
  F->>H: graft.boot.ready {contentHash}
  F->>F: location.reload()（URL 不变，这次由 SW 响应；状态 → booting）
  Note over F,S: 导航请求 → SW 以 resultingClientId 绑定 current → 按路由规则返回 App 文档
  Note over F,H: App 文档用 @graftweb/app 再次 hello(role:"app") 建立新 Channel，connect()+ready() 后状态 → ready；Host 以 iframe load 事件判定旧 Channel 关闭
~~~

要点：

- **握手由文档发起**（与 02 一致）：Host 只在收到 hello 后发 port，且用精确的 targetOrigin，避免 iframe 在途导航时把 port 交给别的文档。
- **SW 注册与握手、传输并行**：冷启动的关键路径是 max(SW 就绪, 包写入完成)。
- **版本切换原子**：先写完所有 blob/pack，再写运行索引，最后替换 meta/current。中途失败（标签页关闭、配额不足）不会留下"半个版本"；已写入的 blob 下次直接复用。
- 加载器显式入口 /__graft/init?to=<route>（Host 判断需要先推包时用，见 5.5）结束时用 location.replace(to)，加载器不留在 iframe 历史中；catch-all 场景则 reload 原 URL。

### 5.4 SW 的请求处理

SW 只处理本源的 GET/HEAD；跨源请求不调用 respondWith，交给浏览器（受文档 CSP 约束）。

~~~
fetch(event):
  非本源                                  → 不拦截
  /__graft/env.json                       → 由该 client 绑定版本的 env 生成
  /__graft/ 下其他路径                    → 不拦截（init、sw.js、runtime.json、sdk、early.js 走网络/HTTP 缓存）
  非 GET/HEAD                             → 405（App 没有后端；v2 可选"虚拟 API"，见 11）
  ver = 版本选择：
     导航请求或 worker 脚本（有 resultingClientId）→ current，并记录 resultingClientId → current
     其他：clients[event.clientId] ?? current
  idx = 运行索引(ver)（内存；SW 被回收后从 meta 惰性读取，约 1–3 ms）
  无 idx                                  → 导航：回源拿加载器页（自愈）；子资源：503
  路由解析（按序）：
   1. 精确命中 files[path]
   2. cleanUrls：path + ".html"；以 / 结尾 → path + "index.html"
   3. trailingSlash：目录存在 index.html 时按配置 301
   4. rewrites（首个匹配）
   5. 导航请求 且 routes.mode==="spa" 且不在 exclude → fallback，状态 200
   6. notFound 文件（状态 404）或纯文本 404
  响应 = new Response(body, { status, headers: 头策略(entry, idx) })
  Range → 手工切片返回 206 与 Content-Range（cache.match 不处理 Range；Safari 媒体元素必须 206）
  HEAD  → 同样的头，无 body
~~~

**头策略**（SW 写入，清单不能覆盖）：

- 所有响应：Content-Type（索引中的 t）、Content-Length、ETag: "<hash>"、Cache-Control: no-cache、X-Content-Type-Options: nosniff、Origin-Agent-Cluster: ?1；Host 为 COI 时加 Cross-Origin-Resource-Policy: cross-origin。
- HTML 文档另加：Content-Security-Policy = Host 基线 ∩ Grant 批准的放宽项，并强制 frame-ancestors <hostOrigins>、base-uri 'self'、form-action 'self'；Host 为 COI 时加 Cross-Origin-Embedder-Policy（9.4）；Permissions-Policy 与 iframe allow 一致。
- 清单 headers 中的白名单头追加在后。

**早期错误捕获**（diagnostics.early，默认 false）：SW 在 HTML 响应的 <head> 起始处插入 <script src="/__graft/early.js"></script>。它是同源外部脚本，CSP 含 script-src 'self' 即可放行，不需要 hash；只有 App 的策略只认 nonce 或使用 'strict-dynamic'（'self' 被忽略）时才需额外处理——此时 SW 给插入的标签加上该文档 CSP 中的 nonce（SW 生成 HTML 响应时可读到自己写入的 CSP），做不到时跳过注入并在诊断中说明。early.js 缓冲 error / unhandledrejection / 资源加载失败 / connect 之前的 console.error，用窗口级消息 postMessage({graft:"diag",...}, hostOrigin) 发给 Host（02 §3.1：窗口级消息只有 hello 与 diag；Host 只接受来自已知实例窗口 + 源的 diag，仅作诊断，不建立 Channel）；App SDK connect 后接管并补发缓冲。diagnostics.errors / console 由 App SDK 在 connect 后捕获（04 §SDK.7.5），不改写 HTML。early 默认关闭；除下面的 context.js 与 07 的 history.js 外不做通用的 HTML 重写降级（v1 也不做 importMap 注入）。

**早期主题与语言**（始终开启）：SW 在每个 HTML 响应的 <head> 起始处、history.js 与 early.js 之前插入 <script src="/__graft/context.js"></script>，加载器页 /__graft/init 也直接引用它。它读取 Host 写在 frame 名里的上下文（只有 theme.mode 与 BCP 47 形状、≤ 35 字符的 locale，04 §SDK.4.1），在首帧前给 <html> 设置 data-graft-theme、data-graft-locale，并以零特异性的 :where(:root){color-scheme:…} 规则设置配色方案（App 自己的 color-scheme 仍然优先）；App SDK 在 connect 后与每次 context 事件时调用 globalThis.__graftContext.apply(context) 保持一致。注入与 early/history 同一次改写、同一套 CSP 判定，唯一不同：只有它需要注入、而文档 CSP 需要 nonce 才能放行时，**不注入**（不为它单独生成 nonce、不让响应变成 no-store）。因此只认 nonce 或使用 'strict-dynamic' 的 App 拿不到早期主题，要等 SDK connect 后补上。ETag 带 -c 后缀，旧缓存的未注入版本不会被复用。frame 名的 ctx 含 "size":true 时（MountOptions.autoHeight），context.js 还用 ResizeObserver 观察 <html> 的高度，变化时以窗口级消息 {graft:"size", height} 发给父窗口（04 §SDK.3.2）。

实现：early.js 约 1.3 KB，缓冲最多 200 条、每 200 ms 合并为一条 diag 消息，目标源取 location.ancestorOrigins[0]（须在 env.json 的 hostOrigins 中）或唯一的 hostOrigin；30 秒后或 App SDK 调用 globalThis.__graftEarly.stop()（返回尚未发送的条目）后停止。SW 改写 HTML 时读取字节而不是 Blob.text()：WebKit 的 worker 脚本读不了 Cache 中 Blob 的切片（NotFoundError），作为响应体返回则没有问题。

**SW 生命周期**：sw.js 是 Graft 运行时代码，与 App 版本无关；install 时 skipWaiting，activate 时 clients.claim 并迁移或丢弃旧格式缓存（缓存名带格式版本 graft-v1-*，缓存可重建，丢弃即可）。禁用 navigationPreload（从不需要网络）。浏览器在导航时（至多每 24 小时）检查 sw.js 更新，运行时升级因此自然生效。

### 5.5 热启动与"直达"

Host 记录"本分区内已送达某运行域源的 contentHash"（存于 Host 源；只作优化提示，不作正确性依赖）。

- **提示一致（常见）**：iframe 直接 src=<origin>/<route>。SW 与缓存就绪 → 直接出页面，零握手；SW 已被回收时唤醒约 20–100 ms。
- **提示不一致或未知**（含 reload({ version }) 切换版本）：iframe src=<origin>/__graft/init?to=<route>：加载器握手，have/want 只传缺失部分，然后 replace 到 route。
- **提示一致但实际不符**（缓存被清 → catch-all 加载器自愈；另一标签页升级过 current → App 页面可能是别的版本）：使用 App SDK 的 App 在 hello 中携带 contentHash（来自 env.json），Host 发现与期望不一致时走 init?to= 增量推送后重载该实例。不使用 SDK 的 App 没有这个回报，Host 对它们只在提示一致时直达，且在升级后的首次加载总是走 init。

热启动额外开销：直达约 0–100 ms（只有 SW 唤醒）；走 init 约 1 RTT（加载器页 304）+ 两次 postMessage 往返（< 5 ms）+ 一次经 SW 的导航。

### 5.6 传输与流控

- 加载器与 Host 之间复用 02 的 Channel（role:"loader"）。文件以 Blob 的形式成批返回（graft.boot.blobs，每批 ≤ 128 个、≤ 16 MiB）：Blob 跨文档结构化克隆时传递的是句柄，Host 存储里由 OPFS 支撑的 File 不会被读进任何一端的 JS 堆，cache.put(new Response(blob)) 由浏览器直接流式落盘。加载器的内存占用因此与包大小无关。需要逐块推送的场景（v2 的 lazy 资源）再使用 PortStream。
- 大文件的分块流直接接成 ReadableStream 交给 cache.put(key, new Response(stream))，加载器内存约等于"信用窗口 × chunk"（默认 4 MiB），与包大小无关。
- 发送顺序：entry HTML → JS/CSS → 其余 → 媒体。v2 可在 ready 后继续后台推送大媒体（lazy 资源）。
- 传输与缓存都不压缩：同机内存拷贝比压缩快得多；SW 合成的响应不能靠 Content-Encoding 让浏览器解码，若压缩存储就得在 SW 里逐次 DecompressionStream，得不偿失。

### 5.7 失败与降级

加载器向 Host 报告结构化错误，Host SDK 以 instance 的 error 事件抛出，并在 iframe 上方显示 Host 风格的错误层（加载器页本身不显示 UI，避免样式不一致与伪造）：

错误码见附录 §4（GraftError，detail.reason 给出细分原因）：

| code（detail.reason） | 原因 | 处理 |
|---|---|---|
| E_RUNTIME_UNSUPPORTED（sw-unavailable / storage-blocked / private-mode / cache-unreadable） | 浏览器不支持、第三方存储被阻止、私密模式（9.1）；重建缓存后 SW 仍读不到包（3.4） | Host 显示提示；可选新标签页模式（10.4）；不做 HTML 重写降级 |
| E_STORAGE_QUOTA（runtime-cache） | 运行域分区配额不足 | 先 GC 无 client 的旧版本重试一次；仍失败则报告 |
| E_RUNTIME_UNREACHABLE（host-rejected） | Host 源不在 runtime.json | 报告，提示运行域部署配置 |
| E_PROTOCOL_VERSION（runtime-incompatible） | requires.graft 与运行域运行时版本不符 | Host 改用另一运行时版本目录（运行域可按主版本分目录托管） |
| E_RUNTIME_UNREACHABLE（timeout） | 10 s 内无 hello（运行域不可达、frame-ancestors 拒绝） | 报告，可重试 |

## 6. 隔离与安全分析

### 6.1 身份

- 身份 = "Host 创建的那个 iframe 窗口" + "该 App 的运行域源"。Host 在 mount 时确定 instanceId→appId（来自自己的注册表），运行域源由 appId 派生，消息中的身份字段一律不信任（与 02 一致）。
- App 导航离开运行域后（若 Grant 允许 iframe 内打开外部链接），新文档的源不符，Host 不再发 port。

### 6.2 App 能做什么、不能做什么

- 能：在自己的源内做任何事，包括读写自己的包缓存、注销自己的 SW、使用 localStorage / IndexedDB。这些只影响它自己（及同 App 的其他实例）。
- 不能：访问 Host 的 DOM、存储、Cookie（跨站）；访问其他 App 的文档或存储（跨源；入 PSL 时还跨站）；导航 Host 顶层或兄弟 iframe（sandbox）；冒充其他 App（Host 按窗口 + 源绑定）。
- App 的真正数据在 Host 侧（03），App 只能通过 Channel 拿到 Grant 允许的部分。

### 6.3 CSP 是纵深防御，不是边界

SW 给 App 文档加的 CSP（例如 connect-src 限制外连）能挡住大多数无意或简单的外泄。但 App 与 SW、包缓存同源：恶意 App 可以改写 graft-v1-meta 中的运行索引（放宽下一次加载的 CSP），或注销 SW。这只能伤到它自己的源，却意味着清单里的网络允许名单在通用浏览器里只是 best-effort。因此：

- Graft 默认禁止外连（基线 connect-src 'self'，只放宽 Grant 批准的源）。在 Chromium 上，Host 同时把 App 的 fetch 类指令（default-src、connect-src、script-src 等，即 Grant 后的文档 CSP 去掉 base-uri、form-action、frame-ancestors）写进 iframe 的 csp 属性（CSP Embedded Enforcement，`policy.enforceCsp`，默认 true）。浏览器只在文档自带的 CSP 至少同样严格（subsume）时才在该 frame 中加载它：SW 写给 App 文档的 CSP 与之相同，加载页的 CSP（default-src 'none'）更严，所以运行域不需要 Allow-CSP-From，也不需要改动；App 改写运行索引放宽了 CSP 的文档会被拒绝加载——App 篡改不了。base-uri 与 form-action 不在 default-src 的回退范围内，加载页的 CSP 没有它们，放进要求里加载页就过不了，因此不要求（它们仍由 SW 写入）。e2e 中有对照用例：关闭时 App 放宽 CSP 后能外连，开启时 Chromium 拒绝加载被放宽的文档。
- 自建运行域若加载页或其他文档的 CSP 比 Graft 的宽松，在 Chromium 上会被拒绝加载；可让其 CSP 至少同样严格，或设 `enforceCsp: false`。
- Firefox / Safari 没有这个机制，csp 属性被忽略，只能做到纵深防御。
- 任何 CSP 都挡不住 frame 自身导航（或获准的弹窗）到携带数据的 URL：导航目标可以自己回 Allow-CSP-From。所以硬约束限的是文档里的请求，不是导航。
- 外泄的根本控制在数据侧：Host 只把 Grant 允许的数据交给 App。

### 6.4 风险清单

| 风险 | 影响 | 缓解 |
|---|---|---|
| 运行域未入 PSL（默认）：同站 Cookie 隐蔽信道 | 两个合谋 App 绕过允许名单交换数据；单个 App 无法借此获益 | 已知风险，保留说明；运行域服务器不发 Cookie；需要时改用 3.3 方案 B（入 PSL） |
| 运行域与 Host 同站（方案 C） | App 带用户 Cookie 调用 Host 后端 | 默认禁止；仅在 Host 后端无 Cookie 认证时允许 |
| 公共运行域代码被篡改 | init.js / sw.js 窃取包与 App 可见数据 | 企业自托管；公共运行域按版本不可变发布、CI 可复现构建 |
| 同 App 实例互相脚本化 | 实例 A 可调用实例 B 的 SDK | 同一主体，不视为漏洞；需要时 isolation:"instance" |
| Spectre 类侧信道 | 默认部署下同站 App 可能共用进程，理论上可互读内存 | 已知风险，保留说明；Origin-Agent-Cluster 促使浏览器按源分 agent cluster；高精度计时（SAB）只在跨源隔离时可用；需要时改用方案 B（每 App 独立站点、独立进程） |
| 点击劫持 / 他站嵌入运行域 | — | frame-ancestors 限定 Host；他站处于不同分区，看不到任何包 |

## 7. 多实例

### 7.1 默认（isolation: "app"）

- 同一 App 的多个实例共享运行域源：共享 SW、包缓存（只存一份）、源内存储与 BroadcastChannel。每个实例有自己的 iframe、instanceId 与 Channel。
- 实例可以运行不同版本（SW 按 client 绑定版本，8.2），但 Host 默认让同一 Host 页面内同一 App 的实例保持同一版本（升级时一起处理）。
- instances.multiple: false 时，mount/launch 对已存在的实例返回同一个 AppInstance（Host 可用 moveTo 移到新容器），或在 Host 策略要求时报 E_SINGLE_INSTANCE。

### 7.2 isolation: "instance"

源 key 追加实例的稳定 id（如"文档 ID"），每个实例独立源，互不可见，适合"一个 App 打开多份互不信任的租户数据"。代价：每个实例单独一份包缓存与 SW，可能单独一个进程，冷启动更频繁。默认不用。

### 7.3 休眠与回收（04 §SDK.8.4）

每个活着的 iframe 都有渲染进程开销（12）。04 的 hibernate()（及 maxLiveInstances 的 LRU）移除 iframe、保留 AppInstance 记录与最后路由；resume() 以最后路由直达重建（5.5，通常是热启动）。最后路由由 @graftweb/app 在 history 变化时上报（instance.on("navigate")）；不用 SDK 的 App 回到入口。移除前 Host 定向发出可等待、不可取消的 graft.lifecycle.suspend（02；App 不能否决休眠，只能在时限内保存状态；App SDK 封装为 app.onSuspend，时限 3 s），恢复后发 graft.lifecycle.resume（app.onResume）。

## 8. 版本、更新与缓存

### 8.1 Host 是唯一事实来源

- Host 侧包注册表：appId → 已安装版本、当前版本、Grant。安装、升级、回滚、卸载只改注册表；运行域缓存是它的投影。
- 新版本到达（AI 发布、用户导入）后，按 manifest.update 或 Host 策略处理正在运行的实例：
  - reload：Host 向该 App 的实例发可等待、可取消事件 graft.lifecycle.update（02）；未取消则逐个 instance.reload({ version })，走 init?to=<当前路由>，have/want 只传变化的文件。
  - prompt：Host UI 提示用户。
  - next-launch：运行中的实例不动，下次 mount 用新版本。
- **增量更新**是内容寻址的直接收益：典型 Vite 构建的一次小改动只改变入口 HTML、一两个带 hash 的 chunk 和清单，传输量从整包降到几十 KB（小文件 pack 按版本重建，但其总量本就很小）。

### 8.2 多版本共存

同一浏览器的多个 Host 标签页共用同一个运行域分区，因此共用 SW 与 current。若标签页 1 把 App 升级到 v2，标签页 2 中仍在运行的 v1 实例随后懒加载旧 chunk，必须仍能拿到 v1 的文件。

- SW 维护 clientId → contentHash：导航请求与 worker 脚本请求取 FetchEvent.resultingClientId，绑定当时的 current；其后该 client 的子资源按 event.clientId 查到自己的版本。绑定持久化到 IndexedDB（SW 重启不丢），内存中缓存一份。
- 旧版本的运行索引与 blob 保留到不再有 client 使用：GC 时用 clients.matchAll({ includeUncontrolled: true }) 取活跃 client 集合，删除绑定到已不存在 client 的记录，再删除没有任何绑定且不是 current 的版本，最后删除不被任何保留版本引用的 blob/pack。GC 在加载器切换版本后与 SW activate 时运行。
- resultingClientId 为空（不支持或特殊请求）或 client 未登记时，退回 current。三引擎对 resultingClientId、worker client 的支持需实测；在不支持的引擎上退化为"旧实例的懒加载可能拿到新版本"，Host 可通过 BroadcastChannel（Host 源）广播 graft:app-updated，让其他标签页按策略尽快 reload 旧实例。
- 导航总是绑定 current：旧实例一次整页导航即自然升级。
- v1 不支持"同一 App 同时固定多个版本"（例如两个实例刻意长期运行不同版本）；需要并行的草稿/预览版用派生 appId（3.2），落在独立源。

### 8.3 卸载与清理

- 卸载 App：Host 从注册表删除，包仓库对不再被任何已安装版本引用的 blob 调用 ContentStore.delete（03）。
- 运行域侧：Host 不能跨源删除运行域的缓存，因此创建隐藏 iframe 加载 /__graft/init?op=purge，握手后加载器删除 graft-v1-* 缓存、逐个删除 indexedDB.databases()、清空 localStorage/sessionStorage、清空 OPFS 根目录、注销 SW，报告完成。从未在本分区加载过该 App 时这是空操作。
- 只能清理当前分区（当前顶层站点）；其他嵌入站点的分区本来就与本 Host 无关。

## 9. 浏览器差异

### 9.1 存储分区与第三方上下文

运行域在 Host 页面里是第三方上下文。三引擎都按顶层站点对其 SW、Cache Storage、IndexedDB 分区（Chromium 115+ 存储分区、Firefox dFPI、Safari 长期分区），这正是"公共运行域可被任意 Host 使用"的安全基础（WebPod 的公共预览域依赖同一机制）。实测见 13.1。

| 情况 | 影响 | 对策 |
|---|---|---|
| Safari ITP：无用户交互一段时间后清除脚本可写存储 | 包缓存丢失 | 无需处理：catch-all 自愈，下次加载走冷启动 |
| Safari 第三方上下文配额为首方的 1/10（Safari 27.3 实测，13.1） | 大包写入可能 E_STORAGE_QUOTA | 及时 GC 旧版本；大媒体走 v2 lazy；报错提示 |
| Chromium "阻止第三方 Cookie"或无痕模式 | 只拦 Cookie，分区存储与 SW 照常可用 | 无需处理 |
| Firefox 阻止所有第三方 Cookie（cookieBehavior=1） | 第三方上下文的存储与 SW 注册抛 SecurityError | 加载器报 E_RUNTIME_UNSUPPORTED（storage-blocked）；Host 用 host.checkRuntime() 预检，对 policy.tabMode 允许的 App 提供新标签页模式（10.4） |
| Firefox 私密窗口 | Firefox 132 没有 SW；Firefox 162 有 | 没有 SW 时报 sw-unavailable，新标签页也没有，只能提示用户换普通窗口 |
| Firefox 严格模式 | 可用 | 无需处理 |
| Safari"阻止所有 Cookie" | 连 Host 页面自己（首方）的存储也被拒：localStorage 与 navigator.storage 抛 SecurityError，createHost 失败。运行域 iframe 中首次加载（注册 SW、写缓存）仍成功，但 SW 被注销后重新加载时加载器报 storage-blocked | Graft 无法运行，新标签页也无济于事；createHost 报 E_RUNTIME_UNSUPPORTED（storage-blocked，detail.where 为 "host"），Host 据此提示用户关闭该设置（Safari 设置 → 隐私） |
| Brave 等 | 第三方存储进一步受限（待实测） | 同 Firefox cookieBehavior=1 |

用户指南：docs/guide/runtime-unsupported.md。

### 9.2 Service Worker 细节

- Range：SW 自行处理（5.4）；Safari 媒体元素对 SW 响应要求 206 与正确的 Content-Range。
- 空闲回收：Chromium 约 30 s 空闲终止；内存索引与 client 绑定在唤醒后从 Cache/IDB 惰性重载。
- App 内同源子 iframe 同样受 SW 控制；App 的 Dedicated/Shared Worker 脚本与其子请求也经 SW；模块 Worker、importScripts、WASM（application/wasm 类型正确即可流式编译）正常。
- App 自带 SW：只能注册同源脚本，而同源脚本请求在注册/更新时绕过现有 SW、只能来自 Graft 服务器，所以 v1 不支持 App 自带 SW（PWA 型 App 需改造）。v2 可考虑在 Graft SW 内 importScripts 包内的"App SW 扩展"脚本。

### 9.3 开发环境

- Chromium、Firefox 与 Safari（27.3 实测）把任意 *.localhost 解析到回环地址，可用 http://<key>.localhost:5174 作为本地运行域（*.localhost 是安全上下文，SW 可用）。不解析 *.localhost 的浏览器（较早的 Safari）：开发时在 /etc/hosts 加条目，或使用通配到 127.0.0.1 的域名加本地 HTTPS。
- 开发服务器插件（Vite，04）提供本地运行域：单端口按 Host 头区分 key，静态文件与回退规则与生产一致。

### 9.4 COOP/COEP 与跨源隔离

Graft 不要求 Host 跨源隔离，也不依赖 WebPod。但使用 Graft 的应用可能在某些页面里自行引入需要 SharedArrayBuffer 的组件（例如在浏览器内构建 App 的 WebPod），这些页面就必须跨源隔离（COOP: same-origin + COEP）。跨源隔离的页面只能嵌入带 COEP 且可被嵌入（CORP: cross-origin）的 frame，因此当 Host 页面的 crossOriginIsolated 为真时：

- 运行域所有响应（含 SW 合成的 App 响应）带 CORP: cross-origin；
- App 文档必须带 COEP。require-corp 要求 App 引用的每个跨源资源（CDN 图片、字体、脚本）都有 CORP/CORS，大量现成 App 会失效；credentialless（Chromium 96+、Firefox 119+，Safari 不支持）允许无凭据的跨源资源，兼容性好得多。SW 按引擎能力选择：支持 credentialless 用它，否则 require-corp；清单 lint 提示"引用了未声明 CORP 的跨源资源"；
- requires.crossOriginIsolated 为真的 App，iframe 加 allow="cross-origin-isolated"。

**建议承载 App 的 Host 页面不跨源隔离**，把需要隔离的组件放在别处：

- 放进跨源 iframe 并只让该 iframe 隔离：Chromium 137+ 的 Document-Isolation-Policy 可让单个文档在非隔离的父页面中获得隔离（以 WebPod 为例，用它的 executionOrigin 把 pod 放进跨源 iframe，并让该 frame 使用 DIP），Host 保持普通页面，App 不受 COEP 牵连。
- 没有 DIP 的浏览器上，把需要隔离的功能（如"AI 构建工作室"）放在独立的跨源隔离标签页，构建完成后通过 Host 源的存储或 BroadcastChannel 把包交给普通 Host 页面安装。

结论：跨源隔离是 Host 的可选能力，不是 Graft 的前提；Host SDK 按 crossOriginIsolated 自动选择头策略。

### 9.5 移动端

iOS/iPadOS 上的浏览器都是 WebKit，规则同 Safari。移动设备内存更紧，Host 应降低同时存活的实例上限（7.3、12）。

## 10. 部署形态（RuntimeProvider）

Host SDK 通过 RuntimeProvider 抽象运行域：给出某 appId 的源、iframe 初始 URL、是否需要推包。内置三种实现：

### 10.1 Web（默认）：SwRuntimeProvider

运行域 = 独立站点上的通配子域（3.3），公共或自托管，SW 提供文件。

### 10.2 Tauri：ProtocolRuntimeProvider

WebView：Windows 为 WebView2（Chromium），macOS/iOS 为 WKWebView，Linux 为 WebKitGTK，Android 为系统 WebView。

- **推荐：自定义协议直接出文件（无 SW）**。Rust 侧从包存储（03 的 Tauri 后端）读取 blob，执行与 SW 相同的路由与头策略。不推包、不需要 SW 与加载器，iframe 直接以入口 URL 创建，冷启动最快。
  - 每 App 独立源要求 URL 的 authority 按 App 不同：macOS/Linux 上 graft-run://<key>/… 的源随 key 而变。
  - Windows（WebView2）与 Android 上 Tauri 把自定义协议映射为 http(s)://<scheme>.localhost/…，authority 固定，不能区分 App。可行做法：在 wry 层为 http(s)://*.graft.localhost/* 注册 WebResourceRequested 过滤器并按子域分发（Tauri 自身的映射就是这种拦截，扩展到通配子域需实测）。备选：本地回环 HTTP 服务器，每 App 一个端口（http://127.0.0.1:<port> 各端口为不同源；需防止本机其他进程访问，用随机端口 + 每次启动的随机路径令牌或校验 Host/Origin）。
  - 路由引擎因此有 TS（SW）与 Rust（协议处理器）两份实现，用同一组 JSON 测试向量保证一致。
- 备选：SW 模式。WebView2 支持；WKWebView 的 SW 有限制（iOS 需配置 App-Bound Domains 才启用），需实测。
- 通信不变：postMessage + MessagePort（02）。

#### 10.2.1 验证结果与计划

**实现**：@graftweb/host-tauri（packages/host-tauri）与其 Rust 插件 tauri-plugin-graft。tauriRuntime() 是 pushesPackages 为 false 的 RuntimeProvider：挂载前把包里尚缺的文件按内容 hash 复制进插件的包仓库（<app data>/graft/packages），再把 graft://<key> 绑定到该版本（路由、头规则、Grant 派生的 CSP、env.json）；没有加载器与 SW，prefetch 即复制与绑定。包文件因此在 Host 的注册表与插件包仓库各存一份（按 hash 去重，典型包很小），换来协议处理器与 Host 存储格式的解耦。tauriBackend() 是"IndexedDB 元数据 + 原生文件内容"的树后端（03 的 TreeBackend，内容在 <app data>/graft/objects）。无构建 App 用的 /__graft/sdk/ 由宿主应用随前端资源打包，协议处理器从应用资源中提供。examples/tauri 用它们跑完整的 createHost 流程：两个 App 经 Router 就绪、App 经 Host 调用另一个 App、存储跨重启保留、大文件内容落在磁盘对象目录，Linux 上全部通过。

**Linux（已验证）**：最初的技术验证是一个最小的 Tauri 2 应用（tauri 2.13、wry 0.58、WebKitGTK 2.52，Ubuntu 24.04，xvfb 下运行）：自定义协议 graft:// 从内存出两个 App 的包，主页面（tauri://localhost）以与 Web 相同的 sandbox 嵌入 graft://appa/ 与 graft://appb/deep/link。全部检查通过：

| 检查 | 结果 |
|---|---|
| 每 App 独立源 | location.origin 分别为 graft://appa、graft://appb，均非不透明源 |
| 消息来源 | 主页面收到的 MessageEvent.origin 与 App 的源一致，Router 的"窗口 + 源"身份校验可用 |
| MessagePort | 以 App 的精确源为 targetOrigin 转交的端口可用（welcome 的做法） |
| 存储隔离 | 两个 App 的 localStorage 互不可见 |
| 互访 | App 访问兄弟 frame 的 document 抛 SecurityError |
| 路由 | SPA 深链接回退到 index.html；缺失的文件 404 |

协议处理器拿不到"是否导航请求"，以 Accept 含 text/html 视为导航（SPA 回退只对导航生效）。Rust 侧路由（packages/host-tauri/tauri-plugin/src/routes.rs）与 SW 跑同一组向量：packages/protocol/test/route-vectors.json 及其编译结果 route-vectors.compiled.json（protocol 的测试保证后者与 TS 编译结果一致）。

**macOS 与 iOS（已验证）**：WKWebView 的自定义 scheme 由 setURLSchemeHandler 注册，源同样为 scheme + host，与 Linux 一致。graft-examples 的 tauri 示例（tauri/run.sh）在 macOS 真机（arm64）与 GitHub Actions 的 macos-15 运行器上全部检查通过；iOS 26.0 模拟器上多次启动全部检查通过，App 的源为 graft://<key>，Host 存储（计数）跨启动保留。App 页面上 App 自己的 localStorage 与 IndexedDB 可用，但只活一次启动：macOS 与 iOS 上每次启动都从空开始（示例报告的 appIndexedDB 恒为 1；Android 上逐次递增）。这不是自定义 scheme 的问题，而是 WebKit 对跨站 iframe 的存储策略：同样的探测在 iOS Safari 的 http 页面里得到同样结果（第三方 iframe 的 localStorage 与 IndexedDB 在 Safari 退出后清空，Cache Storage 与 OPFS 保留；首方全部保留，见 13.1）。WKWebView 没有公开的设置能改变它，App 的 iframe 也不可能成为首方；App 的数据本来就放在 Host 存储里（03 §3.1），不受影响，只依赖运行域 localStorage/IndexedDB 的 App 每次启动都会丢数据。iOS 上应用不能自行退出，示例在报告后关闭窗口时 tao 会 panic，属于退出路径，不是失败。

**Windows（WebView2，已验证）与 Android（模拟器已验证）**：Tauri 在这两个平台把自定义协议映射为 http(s)://<scheme>.localhost/…（wry 的 custom_protocol_workaround）。wry 注册的拦截范围其实是前缀：WebView2 的 WebResourceRequested 过滤器为 `http(s)://graft.*`，Android 的 shouldInterceptRequest 判断 URL 是否以 `http(s)://graft.` 开头；命中后把这段前缀换回 `graft://` 交给协议处理器。因此不必改 Tauri/wry：App 放在 **http(s)://graft.<key>.localhost/**，请求以 graft://<key>.localhost/… 到达插件，插件去掉 `.localhost` 取 key。每个 key 是独立的源（也是独立的站点：`*.localhost` 各子域互为不同站点，Chromium 视为安全上下文），与 Web 版的 `*.localhost` 开发运行域同构。tauriRuntime 按平台选择源的形式（`origins: "scheme" | "localhost"`，默认 Windows/Android 用后者；Host 页面为 https 时，即 Tauri 的 useHttpsScheme，用 https）。

验收标准同上表。Windows：graft-examples 的 tauri 示例（tauri/run.sh）在 GitHub Actions 的 windows-2025 运行器（WebView2）上运行两次，全部检查通过，App 的源为 http://graft.<key>.localhost。Android：同一示例在 Android 15 模拟器（arm64，系统 WebView 124）上两次运行全部检查通过，App 的源为 http://graft.<key>.localhost，步骤见该示例的 README。前提是插件接受 JSON 字节数组：Android WebView 拿不到请求体，Tauri 在 Android 上改走 postMessage IPC，`Uint8Array` 参数到 Rust 侧成了 JSON 数字数组（`InvokeBody::Json`），只接受 `InvokeBody::Raw` 的 0.2.0 插件因此拒绝写入包与对象（"expected raw bytes"），每个 App 一启动就崩溃。数字数组约为原始字节的 3–4 倍，大包在 Android 上安装更慢；需要时可改为 base64。下面的退路保留备用，若 Android WebView 上某项不成立，依次退回：

1. 本地回环 HTTP 服务器：每个 App 一个端口（http://127.0.0.1:<port>），端口随机，响应只接受带启动时随机令牌的请求，或校验 Host 与 Origin，防止本机其他进程读取包。
2. Windows 上使用 SW 模式（WebView2 支持第三方 iframe 中的 SW），运行域为远程或本地 HTTPS。

**发布**：插件以 crate `tauri-plugin-graft` 发布到 crates.io，与 npm 包同版本（release 流程的 version.mjs 一并设置，.github/workflows/crate.yml 发布）。

### 10.3 开发运行域与应用侧集成示例

- DevRuntimeProvider：本地开发用的运行域（9.3），静态文件与回退规则与生产一致。
- Graft 本身不依赖 WebPod，也不提供 WebPod 相关的包。以下是**应用侧**集成的示例：应用在需要的页面自行引入 WebPod，让 AI 在浏览器内构建 App。
  - 构建产物在 pod 的 /workspace/dist，应用经 pod.fs 读出为 { files } → host.apps.validate() → host.apps.install({ files }, { activate: false }) 预发布 → 预览 → setActiveVersion 发布（04 §SDK.7.3 的流程；草稿也可用派生 appId，3.2）。内容寻址使重复发布只写入变化的文件。
  - 开发挂载：应用把某 App 绑定到 pod 目录，文件变化 → 增量安装为临时版本（activate: false）→ have/want 推送 → instance.reload({ version })。需要 HMR 时直接用 WebPod 预览（pod.net.expose），发布时再打包为 Graft App。
  - 承载 WebPod 的页面若需要跨源隔离，见 9.4。

### 10.4 新标签页模式（降级，可选）

第三方上下文的存储被拒时（9.1），Host 可在新标签页以顶层方式打开运行域（首方上下文，SW 与存储可用），通过 window.opener 完成同样的握手（02 Channel 不变；加载器、early.js、App SDK 在没有 parent 时使用 opener）。

- 预检：`host.checkRuntime()` 创建隐藏 iframe 加载 /__graft/init?op=probe（运行域上一个不属于任何 App 的源），加载器注册 SW、打开 Cache 后报告 ready { probe: true } 或 error，不推包、不跳转；probe 的 Channel 不能调用 graft.boot.begin/blobs。结果按 Host 页面缓存：`{ frame: "ok" }` 或 `{ frame: reason, code, message }`。新标签页无法预检（需要用户手势）。
- 打开：`host.openTab(appId, opts)` 返回 AppInstance（mode "tab"，没有 frame）。必须在用户手势中同步调用：先 window.open("about:blank") 占住标签页（否则被弹窗拦截，报 E_RUNTIME_UNSUPPORTED/popup-blocked），拿到计划后 location.replace 到运行域；WindowProxy 跨导航不变，router.attach 直接用它，不监听 load，靠 hello/bye 判断文档更替。
- 生命周期：每秒检查 w.closed，用户关闭标签页时实例 terminated（reason "closed"）；terminate() 关闭标签页；inst.focus() 切到标签页；hibernate/moveTo 抛 E_UNSUPPORTED_OPERATION；不计入 maxLiveInstances。单实例 App 再次打开时聚焦已有标签页。
- 准入：`policy.tabMode: "off" | appId[] | "all"`，默认 "off"，只由 Host 决定（清单自称可信等于没有约束）。标签页里的 App 没有 iframe sandbox：可以 opener.location = … 把 Host 页导航走（反向 tabnabbing），也不受授权的 sandbox 令牌与 allow 列表约束（CSP 仍由 SW 下发）。`openTab(appId, { guard: true })` 在标签页打开期间给 Host 页注册 beforeunload，异常导航至少弹出"离开此页？"。根本解法是握手后置空 opener、后续文档经运行域 SW 中继取端口，需要改协议，留待以后。
- 存储不按 Host 分区：顶层的运行域处于首方分区，同一浏览器里使用同一运行域的所有 Host 共享其 SW 与缓存；App 自己在运行域存的数据也会被其他 Host 的同一 App 看到。tab 模式建议配合自己的 originSalt 或自托管运行域。
- COOP：Host 若是 COOP: same-origin（如跨源隔离的 Host），opener 被切断。openTab 先检查（crossOriginIsolated，或 HEAD 本页读 Cross-Origin-Opener-Policy），是则关闭标签页并报 E_RUNTIME_UNSUPPORTED/opener-blocked；same-origin-allow-popups 可用。
- 用户能看到并收藏运行域 URL，直接打开时加载器显示"请从 Host 打开"。

## 11. 可优化点汇总

1. **内容寻址 + have/want**：Host 侧跨版本、跨 App 去重；更新只传差异；运行域缓存丢失可廉价重建。
2. **直达**：Host 记录已送达的 contentHash，热启动跳过加载器（5.5）；catch-all 保证提示错误时仍正确。
3. **小文件 pack**：几百次 cache.put 合并为少数几次（5.2）。
4. **并行**：SW 注册与包传输重叠；blob 流式落盘，加载器内存恒定。
5. **预热**（manifest.preload / host.prewarm）：空闲时为常用 App 创建隐藏的 init?op=prefetch iframe，只推包、激活 SW、不跳转，之后 mount 直达。注意预热是**按 App** 的：运行域每 App 一源，SW 与缓存属于该源，无法用一个通用的空闲 iframe 池服务任意 App（建议 04 的 prewarm 接受 appId 列表）。
6. **发送顺序**：入口优先，媒体最后；v2 支持 lazy 资源后台推送或 SW 按需拉取（经 02 的 channel.requestPort 交给 SW 一个附加 port）。
7. **紧凑运行索引**：路由规则安装时编译；SW 冷唤醒只解析一个 JSON。
8. **Tauri 协议处理器**：原生直出，免推包、免 SW。
9. **v2 虚拟 API 路由**：routes.api: "/api/**" 把同源 fetch 转为 Host 方法调用，便于把"假设有后端"的现成前端移植为 App。

## 12. 资源与性能分析

量级估计。依据：Chromium 站点隔离下跨站 iframe 各占一个渲染进程（OOPIF）、典型 Vite SPA 产物大小、SubtleCrypto 与 Cache Storage 的常见吞吐。原型阶段用 e2e 实测替换。

| 项 | 量级 | 说明 |
|---|---|---|
| 典型包 | 0.3–3 MB 未压缩，50–300 个文件 | React/Vue SPA；带大字体/图片可到 5–10 MB |
| 导入哈希 | 3 MB 约 3–10 ms | SubtleCrypto SHA-256 |
| 冷启动额外开销 | 约 2 RTT + 150–400 ms | 加载器页与脚本、SW 下载安装、写缓存（小文件打包后约 20–100 ms）、reload 经 SW 的导航 |
| 热启动（走 init） | 约 1 RTT + 30–150 ms | 加载器页 304、两次 postMessage 往返（< 5 ms）、SW 唤醒 |
| 热启动（直达） | 0–100 ms | 仅 SW 唤醒 |
| 增量更新传输 | 典型 10–200 KB | 只传变化的 blob + 新 pack |
| SW 内存 | 每个活跃 App 源 5–15 MB | 空闲约 30 s 后被回收 |
| SW 单请求开销 | < 1 ms（内存索引命中） | cache.match + Response 包装，body 流式 |
| 运行域磁盘 | 包大小 ×（1 + 仍有 client 的旧版本数），按分区、按 App 源 | 无 client 的旧版本及时 GC |
| 每实例进程开销 | 跨站 iframe 约 20–80 MB 基础渲染进程内存 + App 自身 | 默认（不入 PSL）同站 App 可能共用进程；入 PSL 时每个 App 独立站点，可能各占一个进程 |
| Host 侧存储 | 每个已安装版本去重后的字节 + 索引 | 03 sys:packages |

建议默认：同一 Host 页面同时存活的实例 ≤ 8（桌面）/ ≤ 3（移动），超出按 LRU 休眠（7.3）。

## 13. 决策记录与待验证项

已确定：

1. **公共运行域**：Graft 项目提供公共运行域；企业部署建议自托管同样的静态文件（3.3、3.5）。
2. **站点方案**：默认独立站点 + 每 App 子域、不入 PSL（3.3 方案 A）；入 PSL 是未来可选的加强项（方案 B），同站 Cookie 信道与共享进程作为已知风险保留说明（6.4）。
3. **App 自带 Service Worker**：v1 不支持；v2 考虑以"SW 扩展脚本"支持（9.2）。
4. **lazy 资源 / 按需拉取**：v1 全量推送（典型包很小）；v2 加入，用于大媒体与开发挂载（11），设计见 [06](06-lazy-resources.md)（已通过评审，未实现）。
5. **CSP 硬约束**：默认在 Chromium 上启用 iframe 的 csp 属性（`policy.enforceCsp`，可关闭），其余浏览器为纵深防御（6.3）。
6. **权限批准 UI**：SDK 提供无样式默认实现 + 策略回调（04）。
7. **WebPod**：Graft 不依赖 WebPod；与它的流程只作为应用侧集成示例（10.3）；Host 不要求跨源隔离（9.4）。

待技术验证：

1. **resultingClientId 的跨引擎行为**：已验证，见 13.1。
2. **第三方 iframe 中的 SW**：默认设置下三引擎均可用；Chromium"阻止第三方 Cookie"与 Firefox 的受限情形已验证，见 13.1；Safari 27.3 的默认设置与"阻止所有 Cookie"已在真机上验证，iOS/iPadOS 26 的同样两种设置在模拟器中验证，见 13.1；ITP 的清除无法跨天观察（WebDriver 会话不保留网站数据），只模拟了它清除后的状态（13.1、03 §3.9）；iOS 上带真实点击的新标签页尚未验证。
3. **Cache Storage 写入成本**：已测，见 13.1；pack + Blob.slice 在各引擎的内存行为尚未测。
4. **Tauri 每 App 独立源**：Linux、macOS、Windows 已验证，iOS 与 Android 在模拟器上验证（10.2.1）；真机未测。

### 13.1 实测

环境：Playwright 1.49 自带的 Chromium 131、Firefox 132、WebKit 18.2（Linux，无头），Host 在 http://localhost，运行域在 http://<key>.localhost（每个 key 是独立站点，第三方上下文，安全上下文）。用例在 packages/e2e/tests：loading.spec.ts 为功能，measure.spec.ts 为测量（GRAFT_MEASURE=1 时运行）。本机回环，没有网络往返，时延只反映浏览器内的开销。

**功能**（loading.spec.ts，三引擎全部通过）：冷启动经加载器到深链接；直达；SPA 回退、cleanUrls、目录重定向、404 页；Range（206/416）；缓存与 SW 被清后原地自愈；只有 SW 被注销、缓存还在时同样自愈（WebKit 上要重建缓存，见 3.4）；旧实例在新版本成为 current 后仍取到旧版本文件；两个 App 不同源、互相不可访问；prefetch。

**resultingClientId**：三引擎都在 iframe 导航的 FetchEvent 上给出 resultingClientId，且与随后该文档发出的子资源请求的 clientId 一致，8.2 的按 client 绑定版本在三引擎上精确成立，无需退化方案。实现中发现：导航刚绑定的 client 在文档运行前不在 clients.matchAll 结果里，回收必须给新绑定留宽限（5.2）。

**第三方 iframe 中的 SW**（Chromium"阻止第三方 Cookie"、Firefox cookieBehavior=1 与私密浏览由 third-party.spec.ts 在 Playwright 1.66 上覆盖：Chromium 161、Firefox 162；其余是同一组探测在 Playwright 1.49 上的结果，运行域取 *.localhost 与 *.graftrun.top 时一致）：

| 情形 | 第三方 Cookie | 存储 / SW | 新标签页 |
|---|---|---|---|
| Chromium 默认（开启存储分区） | 可用 | 可用（分区） | 可用 |
| Chromium"阻止第三方 Cookie"（配置文件偏好 block_third_party_cookies，完整 Chromium） | 被拦 | 可用（分区） | 可用 |
| Firefox 默认、严格模式（cookieBehavior=5） | 默认可用 / 严格被拦 | 可用 | 可用 |
| Firefox 阻止所有第三方 Cookie（cookieBehavior=1） | 被拦 | 不可用：SecurityError，E_RUNTIME_UNSUPPORTED（storage-blocked） | 可用 |
| Firefox 私密浏览（browser.privatebrowsing.autostart） | 可用 | Firefox 162 可用；Firefox 132 与关闭 dom.serviceWorkers.privateBrowsing.enabled 时没有 navigator.serviceWorker（sw-unavailable） | 同左 |
| WebKit 默认 | 被拦 | 可用 | 可用 |

Playwright 默认给 Chromium 加 --disable-features=ThirdPartyStoragePartitioning，同一运行域源在不同顶层站点下会读到对方的存储，与真实 Chrome 不符。e2e 的 chromium 项目改用不含它的 --disable-features 列表（Chromium 取最后一个该参数），让分区生效；全部用例在分区下照常通过。无头壳（chromium-headless-shell）不读配置文件的 Cookie 偏好，阻止第三方 Cookie 的用例用完整 Chromium（channel "chromium"）。

**时延与缓存成本**（measure.spec.ts，单位 ms）：

| 项 | Chromium | Firefox | WebKit |
|---|---|---|---|
| 小 App 冷启动（mount 到 App 脚本运行，含 SW 注册安装） | 147 | 219 | 189 |
| 同一 App 直达（SW 已就绪） | 23 | 29 | 39 |
| 300 个 1 KB 文件的 App 冷启动（新源，含 pack 写入） | 134 | 141 | 151 |
| 300 次顺序 cache.put（1 KB） | 239 | 243 | 38 |
| 300 次并行 cache.put | 87 | 73 | 5 |
| 300 个文件拼成一个 pack 写入 | 2.4 | 5 | 3 |
| 300 次顺序 cache.match + text() | 111 | 170 | 37 |
| 从一个 pack 顺序读 300 个 slice | 106 | 18 | 211 |
| 页面并行 fetch 300 个经 SW 的小文件 | 125 | 311 | 113 |

结论：

- Chromium 与 Firefox 每次 cache.put 约 0.8 ms，小文件打包对冷启动收益明显（300 个文件的写入从约 240 ms 降到 2–5 ms）；WebKit 的 put 很便宜，打包对它无害。
- 读：WebKit 从同一个 pack 顺序切片读较慢（约 0.7 ms/个），但页面并行请求时与逐文件读相当（113 ms/300 个）；Firefox 经 SW 并行取 300 个文件最慢（311 ms），主要是 SW 的请求分发而非 pack，属于浏览器的固定成本。
- 直达比经加载器快 100–180 ms，5.5 的直达提示值得保留。

**公共运行域**（https://{app}.graftrun.top，Cloudflare Workers）：e2e 以 GRAFT_E2E_RUNTIME 指向它（Host 仍在 http://localhost），loading、full、examples 三个套件在三引擎全部通过（Firefox 的存储 fixme 除外）。同一测量用例在真实网络上（经测试环境的出口网关，到 graftrun.top 的首字节约 0.3–0.6 s，每个 App 是新主机名，需各自建立 TLS 连接）：

| 项 | Chromium | Firefox | WebKit |
|---|---|---|---|
| 小 App 冷启动 | 899 | 466 | 924 |
| 同一 App 直达 | 22 | 32 | 23 |
| 300 个文件的 App 冷启动 | 877 | 893 | 375 |

冷启动由到运行域的往返主导（加载器页、加载器脚本、sw.js、runtime.json，均为新主机名上的请求），包传输与写缓存只占其中很小一部分；直达不经网络，与本机回环时相同。所以 5.5 的直达提示与 11 的按 App 预热在公共运行域上收益更大。

**真实 Safari**（packages/e2e/safari/run.mjs，经 safaridriver 的 W3C WebDriver 驱动真实 Safari，没有依赖；步骤见同目录 README）：Safari 27.3，macOS 27.3，Apple Silicon；Host 在 http://localhost，运行域在 http://<key>.localhost，本机回环。默认设置下 25 项全部通过：

- 环境：*.localhost 解析到回环且是安全上下文（9.3）。WebDriver 会话之间不保留网站数据（每次运行都是冷启动，ITP 的跨天清除无法在这里观察），但会话内 OPFS 可用。persisted() 为 false，没有 navigator.deviceMemory。
- 配额（navigator.storage.estimate）：Host 页面 78643 MiB；App 的 iframe（第三方）7864 MiB，正好是首方的 1/10；同一 App 在新标签页中（首方）78643 MiB。
- 第三方 iframe：Cookie 被拦；localStorage、Cache Storage 与 SW 可用（分区）；host.checkRuntime() 为 { frame: "ok" }；host.openTab 可用，标签页中 Cookie 可用。
- 加载：冷启动经加载器到深链接 229 ms、直达 23 ms（运行脚本侧测得，含 WebDriver 往返）；缓存与 SW 被清、只注销 SW 两种情形都原地自愈，约 50 ms 回到原路由；版本、源隔离、SPA 回退、404、Range 与其他引擎一致。启动基准见 04 §SDK.8.8，存储与 SQLite 见 03 §3.11、§3.5.3。

"阻止所有 Cookie"（Safari 设置 → 隐私）下，受影响的首先是 Host 页面自己：首方的 localStorage 抛 SecurityError（"The operation is insecure"），navigator.storage.estimate() 抛 TypeError，createHost 失败，Host 起不来（测得的是浏览器原样的 SecurityError；现在 createHost 把它报为 E_RUNTIME_UNSUPPORTED，storage-blocked，where 为 "host"）。运行域本身在 iframe 中仍能工作（用只含加载器与路由的测试 Host 页，不经 createHost）：冷启动（首次注册 SW、写缓存）、直达、路由、版本、源隔离通过，页面受控，只是 iframe 中 estimate() 抛 TypeError；但注销 SW 后重新加载时，加载器失败，报 E_RUNTIME_UNSUPPORTED（storage-blocked，"The operation is insecure"），iframe 停在加载器页。新标签页没能测到（Host 起不来）；该设置对首方同样生效，所以 Host 能做的只是提示用户关闭它（9.1）。

**iOS / iPadOS Safari（模拟器）**：同一脚本经 safaridriver 驱动 iOS 模拟器中的 Safari（`safari:useSimulator`，步骤见 packages/e2e/safari/README.md）：Xcode 27.2，iOS 26.0 运行时（Safari 26.0），iPhone 17 Pro 与 iPad Pro 13 英寸（M4），宿主为 Apple Silicon 的 Mac；模拟器与 Mac 共用网络，Host 与运行域同上，本机回环。时延只反映模拟器中的浏览器开销，不代表真机。

- 默认设置下 25 项中 24 项通过（iPhone 与 iPad 相同）：环境、加载（冷启动、直达、SPA 回退、404、Range、两种自愈、版本、源隔离）、存储（页面 IndexedDB、Worker 中 OPFS 即 WebObjectBackend、两个标签页）、SQLite（含崩溃注入）、基准、checkRuntime 与 frame 中的 App。冷启动经加载器到深链接 439 ms（iPad 844 ms，含 WebDriver 往返），直达 18 ms（iPad 69 ms），自愈 27–29 ms（iPad 246–376 ms）回到原路由。
- 配额与第三方：Host 页面 39322 MiB，App 的第三方 iframe 3932 MiB，同样是 1/10；iframe 中 Cookie 被拦，localStorage、Cache Storage 与 SW 可用；`persisted()` 为 false，没有 `navigator.deviceMemory`；*.localhost 可解析，是安全上下文。跨 Safari 重启（不经 WebDriver：`simctl openurl` 打开、终止 Safari 后再打开，共 5 次）：首方页面的 localStorage、IndexedDB、Cache Storage、OPFS 都保留；第三方 iframe 的 Cache Storage 与 OPFS 保留，localStorage 与 IndexedDB 每次都是空的（WebKit 只让跨站 iframe 的这两者活一个会话）——运行域的包缓存（Cache Storage）与 SW 不受影响，App 自己存在运行域 localStorage/IndexedDB 的数据在 Safari 退出后就没了（03 §3.1）。iPadOS 的 Safari 默认报告桌面 UA（Macintosh），sqlite 的 `defaultMaxBytes()` 靠 `maxTouchPoints` 把它算作平板（03 §3.5.3）。
- 未通过的一项是新标签页：没有运行 Simulator 应用时，safaridriver 的点击（元素点击与指针动作）到不了页面；脚本合成的 click 没有用户激活，`window.open` 返回 null，`host.openTab` 立即以 `E_RUNTIME_UNSUPPORTED`（`popup-blocked`）失败，这一路径本身符合预期。带真实点击的标签页需要在真机或 Simulator 应用中手动验证。
- iOS 18.6 运行时：Xcode 27 的 safaridriver 能建会话，之后每个命令都返回 no such window，不能驱动。改用自驱动页面（`simctl openurl` 打开，结果 POST 回本机）在 iPhone 16 Pro 与 iPad mini（A17 Pro）上跑存储 Worker 一组：冷启动 234 / 322 ms，3000 × 1 KiB 写入 2757 / 431 个/秒，100 MiB 流式写 / 读 576 / 1104 · 481 / 519 MB/s，SQLite 1 万行与 4 次终止实例的崩溃注入通过（iPad mini 一次的小文件写入明显偏低，模拟器负载所致的可能性大，只作参考）。
- "阻止所有 Cookie"（iOS：设置 → App → Safari；在模拟器中是托管设置 `safariAcceptCookies` = 0）：与 macOS 相同，Host 页面的 localStorage 抛 SecurityError、IndexedDB 拒绝打开；`createHost` 以 `E_RUNTIME_UNSUPPORTED` 失败，`detail` 为 `{ where: "host", reason: "storage-blocked" }`，`cause` 为浏览器的 SecurityError，`storage: "memory"` 时也一样（这是该错误在 Safari 中的首次实测）。只含加载器的测试 Host 页上，运行域冷启动、直达与路由照常，注销 SW 后重新加载时加载器报 `storage-blocked`，与 macOS 一致。
- ITP 的模拟（run.mjs 的 itp 组；三引擎另有 e2e）：页面删除自己的 IndexedDB、OPFS、缓存与 SW 后重新 `createHost`：保留 localStorage 时 `host.storage.on("lost")` 报告丢失；连 localStorage 一并删除（Safari 的 7 天上限即如此）时标记随数据消失，不报告（03 §3.9）。

**已知问题**：Playwright 1.49 自带的 Linux WebKit 在 examples 场景（App 使用 Host 存储）中偶发渲染进程崩溃（page 的 crash 事件，整页失效，不是 Graft 的错误路径）：一次 8 轮循环中出现 1 次，之后 24 轮 examples 与 48 轮全栈用例均未复现，Chromium 与 Firefox 从未出现。e2e 对 webkit 项目重试一次以区分崩溃与失败。真实 Safari 27.3 上的 safaridriver 套件（含 App 经 Host 存储读写、SQLite 与崩溃注入）没有出现崩溃，但它不含 examples 场景。

## 14. 对其他章节的接口假设

- **02 通信**：文档发起 hello（role: "loader" | "app"），Host 按 e.source + e.origin 校验并以精确 targetOrigin 回 port；Channel 与 PortStream（chunk ≤ 1 MiB、transfer、信用窗口 4）；loader 使用保留方法组 graft.boot.*（begin / blobs / ready / error，只对 role:"loader" 的 Channel 开放）；生命周期事件 graft.lifecycle.suspend（可等待、不可取消）/ resume（fire-and-forget）/ update（可等待、可取消），总是定向投递给目标实例（host.emit 的 { to }）；v2 的 channel.requestPort 用于把附加 port 交给 SW。App SDK 校验 welcome：e.source===window.parent（新标签页模式为 window.opener）且 e.origin ∈ env.json 的 hostOrigins，浏览器给出 location.ancestorOrigins[0]（且不是遮蔽后的 "null"）时还须 e.origin === ancestorOrigins[0]（与 02 §3.1 一致）；App 的 hello 携带 env.json 中的 contentHash（5.5）。
- **03 存储**：host.storage.system("packages") → ContentStore：put(data, {sha256?}) → {sha256, size, existed}、get(sha256) → Blob、has(keys[]) → boolean[]、delete(keys[])、getJSON / setJSON(key) 存包索引与注册表；引用计数与 GC 由包仓库（本章 8.3）维护。清单顶层 storage 字段语义归 03，access 取 "r" | "rw"。运行域内不放 App 数据。Tauri 后端需能被 Rust 协议处理器直接读取 blob。
- **04 SDK**：API 形态以 04 为准，本章内部步骤与之对应如下：

| 04 API | 本章对应 |
|---|---|
| createHost({ runtime: { origin: "https://{app}.run…", sandbox, allow, provider? } }) | {app} 替换为 3.2 的 key（不是原始 appId）；provider 为下方 RuntimeProvider，默认 SW 模式；单源路径模式只用于"全部 App 可信"的开发场景（3.3 方案 D） |
| apps.install(source, { activate, keepVersions, trust }) / validate(source) | 2.1 导入流程（校验 → 哈希 → ContentStore → PackageIndex → 注册表）；失败为 E_PACKAGE_INVALID / E_MANIFEST_INVALID，validate 返回同样的问题列表 |
| apps.setActiveVersion / versions / uninstall | 8.1 注册表；8.3 清理（uninstall 时可选运行域 purge） |
| InstalledApp.contentHash | PackageIndex.contentHash（2.3） |
| host.mount(appId, el, { route, version, instanceId, keepAlive }) / launch | 5.3 冷启动、5.5 热启动与直达；route 即本章的初始路由 |
| 状态 loading → booting → ready | loading：iframe 已建、加载器握手/推包/SW 注册；booting：已跳转到 App 页面、等待 connect()+ready()；ready |
| crashed | 5.7 的加载错误（E_RUNTIME_UNREACHABLE、E_RUNTIME_UNSUPPORTED、E_STORAGE_QUOTA、E_PROTOCOL_VERSION）及 ready 超时 |
| hibernate() / resume() / terminate() | 7.3；terminate 移除 iframe（运行域缓存保留） |
| reload({ version }) / navigate(route) | 5.5（版本不同时走 init?to=）；navigate 需要 App SDK，否则整页导航到 route |
| on("navigate") / on("error") | 最后路由上报（7.3）；早期错误捕获（5.4）在 connect 后经 SDK 合并到 on("error") |
| prewarm() | 按 App 预热（11 第 5 条） |
| 生命周期事件 | graft.lifecycle.suspend / resume / update（02 保留命名空间），App SDK 封装为 app.onSuspend（3 s）/ onResume |
| 清单字段 | exports / uses / activation（"on-open" \| "on-demand"）/ wakeOn / diagnostics / preload / 顶层 storage（2.4） |
| 运行域 SDK | /__graft/sdk/app.js（3.4） |

RuntimeProvider（经 createHost({ runtime: { provider } }) 传入，04 §SDK.3.1）：

~~~ts
interface RuntimeProvider {
  /** 该 App（及 isolation:"instance" 时的实例键）的运行域源 */
  originFor(appId: string, instanceKey?: string): string;
  /** iframe 初始 URL：直达 <origin><route>，或 <origin>/__graft/init?to=<route> */
  initialUrl(origin: string, route: string, needsPush: boolean): string;
  /** SW 模式为 true（需要向加载器推包）；Tauri 协议模式为 false */
  readonly pushesPackages: boolean;
}
// 内置：swRuntime({ origin, originSalt })、tauriProtocolRuntime({ scheme })、devRuntime({ port })
~~~

本章使用的新增错误码：E_RUNTIME_UNSUPPORTED（detail.reason："sw-unavailable" | "storage-blocked" | "private-mode" | "cache-unreadable"）、E_SINGLE_INSTANCE（均已列入附录码表）。
