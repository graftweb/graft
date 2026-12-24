# 06 · 提案：lazy 资源（包内大资源按需送达）

> 返回 [设计总览](README.md)

> 状态：**提案，未实现、未确认**。v1 在加载时把整个包推到运行域（01 §5.3、§13 第 4 条），典型包 0.3–3 MB，这样做足够。本章给出 v2 的按需送达设计：清单字段、运行域 SW 的行为、内容寻址与完整性、离线语义；名称与错误码在采纳后并入 01 与附录。

## 1. 问题与目标

带大资源的 App（视频、音频、地图瓦片、ONNX/WASM 模型、字体全集、离线文档）包可达数十到数百 MB，其中启动用不到的往往占大头。全量推送的代价：

- **冷启动**：加载器要把全部文件写进运行域的 Cache Storage 后才跳转（01 §5.3 的版本切换是原子的）。13.1 实测的冷启动 134–219 ms 是小包；大文件的写入成本随字节增长（Cache Storage 大文件写入吞吐需实测，Host 侧 OPFS 读约 240–500 MB/s，03 §3.11），60 MB 的媒体会让首屏多等数百毫秒到数秒。
- **配额**：运行域是第三方上下文，Safari 的第三方配额更小（01 §9.1），大包可能 E_STORAGE_QUOTA；每个保留版本、每个嵌入站点的分区各存一份（01 §12）。
- **Host 存储**：瘦包（§5）场景下 Host 自己也不想为不常用的资源付存储。

**目标**

1. 清单声明哪些文件 lazy；启动只推其余文件，lazy 文件在 App 第一次请求时送达，之后与普通文件一样从运行域缓存出。
2. 对 App 透明：`fetch("/media/intro.mp4")`、`<video src>`、Range 请求照常工作；不需要改 URL。
3. 完整性不变：内容寻址，Host 交出的每个字节都与索引中的 hash 一致。
4. 离线语义明确：什么时候能离线用、拿不到时 App 看到什么。

**非目标**：App 自带 SW（01 §9.2，另议）；运行域服务器参与传输（运行域仍零数据，01 §1）；跨 App 共享 lazy 资源的运行域缓存（运行域每 App 一源，缓存天然不能共享；Host 侧的 sys:packages 本来就按 hash 跨 App 去重）。

## 2. 清单与索引

~~~jsonc
{
  "lazy": {
    "files": ["/media/**", "/models/*.onnx"],   // glob，安装时编译；匹配的文件不在启动时推送
    "prefetch": "none",                          // "none"（默认）| "idle"：App ready 后 Host 空闲时在后台补齐（§4.4）
    "source": "https://cdn.acme.com/graft/{hash}" // 可选：Host 缺字节时的内容源（瘦包，§5）；{hash} 为 SHA-256
  }
}
~~~

规则（安装时校验，违规为 E_MANIFEST_INVALID）：

- lazy 不得匹配入口（`entry`）、SPA 回退与 notFound 文件、`/graft.json`，也不得匹配文档类型（text/html、XHTML、SVG、XML）：导航请求发生时还没有可用的中继文档（§3.2），文档必须随启动推送。
- 匹配到的文件仍然在 PackageIndex.files 中（路径、hash、大小、类型都在），contentHash 的定义不变（01 §2.3）：lazy 只改变"何时送达"，不改变"包是什么"。清单本身在 contentHash 内，所以改动 lazy 规则就是一个新版本。
- 运行索引（01 §5.2 的 meta/pkg/<contentHash>）新增 `lazy: Set<path>`。

## 3. 运行域行为

### 3.1 加载器

- graft.boot.begin 返回的 BootPlan 照旧列出全部文件；加载器的 have/want 只为非 lazy 文件取字节。
- 版本"完整"的条件从"全部文件在缓存中"改为"全部非 lazy 文件在缓存中"；meta/current 的原子替换不变。
- lazy 文件单独存为 `/__graft/blob/<hash>`（不进小文件 pack，01 §5.2），这样跨版本按 hash 复用：新版本中没变的 lazy 资源若已缓存，不需要再送。

### 3.2 SW 未命中时：经中继文档向 Host 取

SW 自己没有到 Host 的通道：它在 fetch 事件中被唤醒时没有端口，空闲约 30 s 后被回收，端口也随之消失（02 §3.4 的"SW 端口续期"即此问题）。所以未命中时经一个**中继文档**取——同一 App、同一版本、已连接 Host 的窗口 client：

~~~mermaid
sequenceDiagram
  participant P as App 页面（fetch / <video>）
  participant S as SW
  participant D as 中继文档（同版本的窗口 client，@graftweb/app）
  participant H as Host
  P->>S: GET /media/intro.mp4（Range: bytes=0-）
  S->>S: 路由命中 lazy 文件，hash=h；缓存无 → 查在途表（同一 h 只取一次）
  S->>D: postMessage {graft:"lazy-want", h, port}（优先 event.clientId 对应的窗口，否则同版本的其他窗口）
  D->>H: call graft.boot.lazy { h }（主 Channel，身份 = 该实例）
  H->>H: h ∈ 该实例绑定版本的 lazy 文件？ContentStore.get(h)（没有且有 source → §5）
  H-->>D: ret Blob（句柄，字节不进 JS 堆）
  D->>S: port.postMessage(Blob)
  S-->>P: 206 Partial Content（从 Blob.slice 出 Range）
  S->>S: 后台 cache.put("/__graft/blob/h", new Response(blob))；之后命中缓存
~~~

- **中继选择**：SW 有 clientId → contentHash 的绑定（01 §8.2）。优先请求者本身（event.clientId 是窗口时），否则任一绑定到同一 contentHash 的窗口 client（Worker 发出的请求，其 clientId 是 Worker，由所在文档中继）。依次尝试，单个中继 5 s 内无应答换下一个。
- **中继代码**在 @graftweb/app：env.json 带 `lazy: true` 时 SDK 才注册 `navigator.serviceWorker` 的 message 监听（几十字节），中继逻辑作为按需 chunk 在第一次收到 lazy-want 时加载，不占 App 核心体积（04 §SDK.2）。
- **graft.boot.lazy** 是新的保留方法，在 role:"app" 的 Channel 上开放（graft.boot.begin/blobs 仍只对 loader 开放）。Host 只交出该实例**当前绑定版本**中被标为 lazy 的 hash，与 graft.boot.blobs"只能取本包的文件"同一原则：App 只能取到自己包里的字节，它本来就能拿到。
- **Range**：Host 交出的是 Blob 句柄（OPFS 支撑的 File），SW 可立即 slice 出所请求的范围，不必等整个文件写进缓存；媒体元素的首个 Range 请求因此只付一次中继往返。Chromium 中跨进程的 OPFS File 句柄约 150 ms/100 MiB（03 §3.11），即大文件的首字节仍有与大小相关的成本，需实测是否要改成分块的 PortStream。
- **并发与失败**：同一 hash 的并发未命中合并为一次取；取到后写缓存失败（配额）时照样用内存中的 Blob 响应，只是不缓存，并经 diag 报告。
- **其他请求者**：不用 @graftweb/app 的 App 没有中继，lazy 未命中时 SW 返回 503（`X-Graft-Error: E_RESOURCE_UNAVAILABLE; reason=no-relay`）。清单声明 lazy 而 App 不用 SDK，`graft check` 给出警告。

备选：SW 改写 HTML 注入一个中继脚本（同 early.js，01 §5.4），让不用 SDK 的 App 也有中继。不选：那个脚本需要自己的 Channel，而同一窗口的第二个 hello 会替换 App 的主 Channel（02 §3.1），需要为"附加中继 Channel"改协议；HTML 改写也是 v1 刻意避免的。

### 3.3 送达后

lazy 文件进入缓存后与普通文件没有区别：SW 按版本绑定提供、参与 GC（01 §8.2：没有任何保留版本引用的 blob 被删除）。运行域缓存被清（ITP、用户清除）后，非 lazy 文件由加载器自愈，lazy 文件在下次请求时再经中继取回。

### 3.4 后台补齐（prefetch: "idle"）

App ready 后，Host 在空闲时（requestIdleCallback，且没有进行中的 mount）用一个隐藏 iframe 打开 `/__graft/init?op=prefetch&lazy=1`（01 §11 第 5 条的预热页），由加载器按 have/want 把 lazy 文件写进缓存，每批之间让出。补齐与按需取共用 /__graft/blob/<hash>，谁先到用谁的。用户可感知的成本只有磁盘与 Host 侧读，适合"装好后希望离线可用"的 App。

## 4. App 与 Host 接口

~~~ts
// App：查询与预取（例如"下载以离线使用"按钮）
const st = await app.assets.status(["/media/intro.mp4", "/models/a.onnx"]);
//   → { "/media/intro.mp4": "cached" | "host" | "remote" | "missing", ... }
//   cached：运行域缓存里有；host：Host 有字节，需一次中继；remote：只在内容源上（§5）；missing：取不到
await app.assets.ensure(["/models/a.onnx"], { signal, onProgress });   // 送进运行域缓存；失败抛 GraftError

// Host：瘦包的字节
await host.apps.install(src, { lazy: "keep-remote" | "fetch-all" });  // 瘦包安装时是否立刻把 lazy 字节下载进 Host（默认 keep-remote）
await host.apps.fetchLazy(appId, { version?, onProgress });            // 之后补齐，使 App 在 Host 离线时也完整
const usage = await host.apps.lazyUsage(appId);                        // { total, inHost, bytesInHost }
~~~

错误码（新增，采纳后入附录）：**E_RESOURCE_UNAVAILABLE**，detail.reason：`no-relay`（没有可用的中继文档）、`offline`（Host 无字节且内容源不可达）、`integrity`（内容源返回的字节 hash 不符）、`source-denied`（Host 策略不允许该内容源）、`not-lazy`（请求的 hash 不是该版本的 lazy 文件）。SW 对 fetch 以 503/504 响应并在 `X-Graft-Error` 头中给出 code 与 reason；`app.assets.ensure` 以 GraftError 抛出。

## 5. 瘦包与内容源

lazy 的第二种用法是 Host 自己也不持有字节：分发的 .graft 只含非 lazy 文件与一份 lazy 索引，lazy 字节在发布者的内容源上，按 hash 取。

- **格式**：ZIP 根目录的 `graft.lazy.json` 列出不在包内的文件 `{ "/media/intro.mp4": { "h": "<sha256>", "s": 73400320, "t": "video/mp4" } }`；导入时并入 PackageIndex.files（路径不得与包内文件重复，必须被 lazy.files 匹配），contentHash 照常计算，与"完整包"相同——同一个 App 版本的瘦包与完整包是同一个 contentHash。
- **取字节**：Host 在 ContentStore.has(h) 为假时，按 `lazy.source` 替换 {hash} 后 fetch：`credentials: "omit"`、`referrerPolicy: "no-referrer"`、`redirect: "error"`；边读边算 SHA-256（03 §3.3.4 的增量实现），字节数超过索引的 s 立即中止；hash 不符则丢弃并报 `integrity`。通过后 ContentStore.put（受 Host 存储配额），再按 §3.2 交出。完整性由内容寻址保证，内容源不需要可信，只需要可用。
- **策略**：`policy.lazySources`：允许的内容源源列表，默认空（不允许任何远程取）。理由：Host 代 App 发起网络请求，内容源会得知"哪个用户何时打开了哪个资源"；而且 Host 的 connect-src 可能本不允许这些源。安装审批时展示内容源。
- **Range 与校验的矛盾**：边下边放会让 App 在校验完成前读到字节。本提案选择**先校验后交出**：远程 lazy 文件的首字节要等整个文件下载并校验完。对数百 MB 的文件不理想，后续可在索引中为大文件加分块 hash（如每 1 MiB 一个 hash 的列表 `c`），按块校验后即可交出，留待实测需要时再定。
- **Tauri**：协议处理器（01 §10.2）直接从插件的包仓库出文件，没有运行域缓存，lazy 对本地字节没有意义；瘦包的远程取由 JS 侧 Host 完成后复制进插件仓库，协议处理器在缺字节时通过插件事件请求 Host 补齐再响应。

## 6. 离线语义

"离线"指 Host 页面在没有网络时运行（Host 自身可能是 PWA 或 Tauri 应用）。运行域缓存与 Host 存储都在本机，所以：

| 字节在哪里 | 网络 | 结果 |
|---|---|---|
| 运行域缓存 | 任意 | 正常，不需要 Host 参与 |
| 只在 Host（sys:packages） | 任意 | 经中继取，正常（不需要网络） |
| 只在内容源（瘦包） | 在线 | Host 下载、校验、存储后交出；首次较慢 |
| 只在内容源（瘦包） | 离线 | 503/504，E_RESOURCE_UNAVAILABLE（offline） |
| 任意 | — | 没有中继文档：503，no-relay |

由此：**完整包安装的 App 永远可以离线使用**（字节总在 Host），lazy 只推迟了送到运行域的时刻；瘦包的 App 只有在 `host.apps.fetchLazy` 或 `app.assets.ensure` 之后才离线完整。`app.assets.status` 让 App 能在离线前提示用户。

## 7. 收益估算

| 场景 | 全量推送 | lazy |
|---|---|---|
| 60 MB 包（55 MB 媒体）冷启动 | 加载器写入 60 MB 后才跳转（写入吞吐需实测，按 100–300 MB/s 估 0.2–0.6 s，加上 Host 侧读） | 只写约 5 MB；首屏与小包相同量级（13.1：134–219 ms） |
| 运行域磁盘（每分区、每保留版本） | 60 MB | 只有用到的资源 |
| 第一次请求一个 lazy 文件 | — | 中继往返：SW→文档（同进程，约 20–100 µs）+ 文档→Host 调用（0.1–1 ms，02 §9.6）+ ContentStore.get（IDB 查找与 OPFS 打开，1–5 ms）+ 句柄跨进程（Chromium 约 1.5 ms/MiB，03 §3.11）≈ 小文件 2–10 ms，大文件另加与大小相关的句柄成本 |
| 之后的请求 | SW 缓存命中 < 1 ms | 相同 |
| 版本更新、lazy 资源未变 | 按 hash 跳过 | 相同（/__graft/blob/<hash> 复用） |

## 8. 安全

- App 经 graft.boot.lazy 只能取到自己当前版本的 lazy 文件，与 v1 能拿到的字节集合相同；不扩大能力。
- 运行域仍零数据：字节只在 Host 与本机缓存之间、或从发布者的内容源到 Host 之间流动。
- 内容源由 Host 策略放行，请求不带凭据、不带 Referer，hash 校验保证完整性；内容源能观测访问是已知隐私代价，默认关闭。
- 中继文档是同一 App 的文档；伪造的 lazy-want（App 自己的代码发给自己的 SW）只能取到自己的文件。

## 9. 实现前的验证

1. Cache Storage 的大文件写入吞吐与配额（Chromium、Firefox、Safari 第三方上下文），决定 §7 的收益是否显著。
2. OPFS File 句柄跨进程的成本随大小的变化（Chromium 约 150 ms/100 MiB），决定大文件是否改用分块 PortStream 送达。
3. SW 在 fetch 事件中经 client 往返取 Blob 的可行性与时延：三引擎都需验证 `clients.get(clientId).postMessage` + MessagePort 应答在 respondWith 期间工作，且 SW 不会在等待中途被终止。
4. 媒体元素的 Range 请求序列（Safari 先发 bytes=0-1）在中继路径下的表现。
5. e2e：lazy 文件首次请求经中继、之后命中缓存；Range；没有 SDK 时 503；瘦包的远程取、hash 不符、离线；后台补齐；GC 与跨版本复用。
