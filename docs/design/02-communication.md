# 02 · 通信：传输、方法、事件与安全

> 返回 [设计总览](README.md)

> 本章定义 Host 与 App 之间、App 与 App 之间（经 Host）的全部通信：底层 Channel 与握手、线协议、方法 RPC、事件、身份与允许名单、流与背压，以及性能分析与已定的取舍。术语见 [README](README.md)。SDK 的 API 形态以 04 为准（名称与错误码见附录），本章定义协议层语义；文中代码为接口草图。

## 1. 目标与约束

**目标**

- App 只依赖 @graftweb/app 即可与 Host 及其他 App 通信；连接建立、重连、路由、序列化、超时、取消、背压全部由 Graft 处理。
- 方法：在 Host 或 App 侧注册，Host 或其他 App 远程调用；跨 App 调用由 Host 转发；Buffer 等参数可声明零拷贝转移。
- 事件：发出者决定是否等待；可等待事件的 payload 按订阅者顺序链式更新；可声明为可取消；按需转发（无订阅者则不跨侧）。
- 安全：Host 是信任域，调用者/发出者身份始终由 Host 注入；App 可为每个方法/事件设置允许名单。

**浏览器约束（设计依据）**

| 约束 | 影响 |
|---|---|
| App 运行在跨站 iframe（独立运行域），与 Host 只能通过 postMessage 通信 | 底层只能是 window.postMessage + MessageChannel |
| 站点隔离（Chrome/Edge 桌面默认，Firefox Fission）下跨站 iframe 在不同渲染进程 | 每条消息是一次跨进程 IPC；"转移"在 JS 语义上零拷贝，但物理上通常仍有一次进程间拷贝（见 §9） |
| SharedArrayBuffer 只能在同一 agent cluster 内共享，且要求 crossOriginIsolated | Host 与跨站 App 之间**不能**共享 SAB；"零拷贝"只能是所有权转移（transfer），不能是共享内存 |
| iframe 内文档导航（init → 应用首页、MPA 跳转、刷新）会销毁旧文档，其 MessagePort 随之失效 | 每个文档都要重新握手；Channel 生命周期 = 文档生命周期，实例生命周期 = iframe 生命周期 |
| MessagePort 关闭没有跨浏览器可靠的通知 | 用 iframe load 事件、pagehide 时的 bye 消息、心跳组合检测断开 |
| postMessage 没有背压，接收方队列无上限 | 大数据必须走带信用窗口的流 |
| Transferable ReadableStream 在 Safari 不可用，且经中间 realm 再转移时行为/性能不确定 | 流的默认实现基于 MessagePort（PortStream），原生流仅作可选优化 |
| 同源兄弟 iframe 可经 parent.frames[i] 互相脚本化 | 每个 App 必须有独立源（对运行域的硬要求，§7.1；01 §3.1） |

## 2. 分层

~~~
┌──────────── App SDK (@graftweb/app) ────────────┐   ┌──────────── Host SDK (@graftweb/host) ───────────┐
│ 方法 expose/call · 事件 on/emit · 存储代理    │   │ 方法 expose/call · 事件 · 存储服务 · 策略       │
│ ── RPC 层：id 分配、超时、取消、错误、转移   │   │ ── Router：身份注入、ACL、转发、订阅聚合       │
│ ── 流层：PortStream（信用窗口）               │   │ ── 流层                                       │
│ ── Channel：MessagePort、批处理、心跳、重连   │   │ ── ChannelManager：握手、实例↔Channel 映射     │
└──────────────── MessagePort ─────────────────┘   └───────────────────────────────────────────────┘
                      ▲  握手时由 Host 经 window.postMessage 转交
~~~

- **Channel**：Host 与某 App 实例某个文档之间的一条 MessagePort。每个 App 实例同一时刻最多一条主 Channel，另可有若干附加 port（Worker、SW、流）。
- **Router**：只在 Host。所有 App 间流量经 Router；Router 维护方法表、订阅表、在途调用表，并在转发时写入身份。
- App 之间没有直接通道（v1）。例外：MessagePort/流经 Host 转发后成为两端直连（§8.4）。

## 3. 传输与握手

### 3.1 握手（每个文档一次）

文档（init 加载器页或 App 页面）就绪后由**文档发起**，因为 Host 无法知道 iframe 中新文档何时可接收消息。

~~~mermaid
sequenceDiagram
  participant H as Host (ChannelManager)
  participant F as iframe 文档 (App SDK)
  H->>H: createInstance(appId) → instanceId，创建 iframe，记录 {window, expectedOrigin}
  F->>H: window.parent.postMessage({graft:"hello", v:[1,1], role, sdk, caps, contentHash?}, "*")
  H->>H: 校验 e.source === iframe.contentWindow 且 e.origin === expectedOrigin
  H->>H: new MessageChannel()；若该实例已有旧 Channel → 关闭并清理（§3.3）
  H->>F: e.source.postMessage({graft:"welcome", v:1, instanceId, appId, host:{origin, caps}, docSeq}, e.origin, [port2])
  F->>F: 校验 e.source === window.parent 且 e.origin ∈ 允许的 Host 源
  F->>H: port: {t:"sync", methods:[...], subs:[...], events:[...]}
  H->>F: port: {t:"ready", interest:[...]}（该文档可发出的、已有订阅者的事件）
~~~

要点：

- hello 用 targetOrigin "*" 是安全的：它不含机密，只是"我已就绪"的信号；机密（port）只沿 welcome 方向传递，而 welcome 的 targetOrigin **必须精确为 e.origin**，这样若 iframe 在此期间被导航到别处，port 不会落到别的文档手中。
- 文档校验 welcome 的来源：e.source === window.parent，且 e.origin 是允许的 Host 源。加载器页（role:"loader"）以运行域静态部署的 /__graft/runtime.json 的 hosts 为准；App 页面（role:"app"）以 SW 生成的同源虚拟资源 /__graft/env.json 的 hostOrigins 为准，并在浏览器给出 location.ancestorOrigins[0] 时额外要求 e.origin 与之相等（较早的 Firefox 没有 ancestorOrigins，故 env.json 是必需的依据；Firefox 在 iframe 带 referrerpolicy="no-referrer" 时把它遮蔽为 "null"，而 Host 的 iframe 都带这个属性，所以值为 "null" 时不做这项比较）。frame-ancestors 双重下发（静态服务器对加载器页、SW 对每个 App HTML，取自 runtime.json.hosts / env.hostOrigins，见 01 §3.5、§5.4），进一步保证父页面是允许的 Host。
- App 页面的 hello 携带 env.json 中的 contentHash，Host 与期望版本不符时按增量更新流程处理（01 §5.5）。
- 身份**只**由"哪个 iframe 窗口 + 哪个源"决定，Host 在创建 iframe 时就把 instanceId→appId 绑定好（appId 来自 Host 自己的包注册表），从不采信消息内容中的身份。
- 同一页面中 App 自己嵌套的子 iframe（如第三方广告）发来的 hello，因 e.source 不匹配而被忽略。
- **窗口级消息只有四种**：hello（建立 Channel）、diag（运行域的 early.js 在 SDK 连接前用 postMessage({graft:"diag", …}, hostOrigin) 上报早期错误）、history（路由绑定的历史 shim 与 Host 之间的消息，07 §7）与 size（运行域的 context.js 上报文档高度，仅限 MountOptions.autoHeight，04 §SDK.3.2）。Host 对 diag、history 与 size 做与 hello 相同的 e.source + e.origin 校验；diag 的内容只作诊断展示（instance.on("error")），history 只交给该实例的绑定，size 只用来设置该实例 iframe 的高度（裁剪、限速）；它们都不建立 Channel、不作身份依据、限速限长；其余 graft 窗口消息一律丢弃。之后的所有通信都走 MessagePort。
- **新标签页模式**（01 §10.4）：实例的"窗口"是 Host 用 window.open 得到的 WindowProxy 而非 iframe.contentWindow。Host 以该 WindowProxy 做 e.source 校验；文档侧校验 welcome 时用 e.source === window.opener（opener 存在且无 iframe 父级时）。本章其余处所说"iframe 窗口"均指"Host 为该实例创建的 iframe 或窗口"。
- 版本协商：hello 携带支持的协议主版本区间 v:[min,max]，Host 选定版本写入 welcome；不兼容时 welcome 带 error，App SDK 抛 E_PROTOCOL_VERSION。caps 列出可选能力（batch、native-streams、…）。
- role："loader"（运行域的 init 加载器页）或 "app"。loader 的 Channel 上只开放 Host 内置的 graft.boot.* 方法组（status / index / want / ready / error 与 blob 流，见 01 §5.3），不参与 App 方法表与事件，避免加载器被当作 App。

### 3.2 App 侧连接状态与排队

App SDK 在 ready 之前收到的 call/emit/expose/on 都入本地队列，ready 后按序发送（队列上限可配，默认 1000 条，超出抛 E_BACKPRESSURE）。SDK 暴露 ready（Promise）与 state（connecting | ready | disconnected）。

### 3.3 导航、刷新与断开

一个实例（iframe）在生命周期内会经历多个文档：init → 首页 → （MPA）其他页面 → 刷新。每个文档一条 Channel，docSeq 递增。整页导航后**会话按 instanceId 恢复**：instanceId、appId、Host 侧的实例级状态（实例元数据、Host 为该实例保存的上下文）保持不变；**文档级**状态（方法、订阅、事件声明、在途调用、附加 port、存储的 FileHandle）随旧文档清除，由新文档的 sync 快照重建。

断开信号（任一触发即视为旧 Channel 失效）：

1. 同一实例的新 hello（最可靠，导航后必然发生）；
2. iframe 的 load 事件（跨源 iframe 也会触发；在新文档 hello 之前就能告知旧文档已走）；
3. 旧文档 pagehide 时 SDK 尽力发送的 {t:"bye"}；
4. 心跳与看门狗：Host 对静默的 Channel 发 ping（周期为看门狗时限的 1/4，最长 15 s），文档在看门狗时限内（Host 策略 watchdog.timeoutMs，默认 10 s）没有任何消息即报告 unresponsive（只针对主文档；App 的 Worker 可以长时间计算），之后收到任何消息即报告 responsive。Host 自己的定时器明显迟到时（标签页被冻结或节流、电脑休眠）只重新 ping、不作判定。心跳只标记"疑似卡死"，是否 terminate 由 Host 策略决定（04 §SDK.8.4），不直接视为断开；
5. 浏览器支持 MessagePort close 事件时作为加速信号（特性探测，不依赖）。

Channel 失效时 Router 执行清理：

- 删除该文档注册的方法、订阅、事件声明；重算按需转发表并向相关发出者发送 interest 增量（§6.5）；
- 该文档作为**被调用方**的在途调用：向调用方返回 E_DISCONNECTED；
- 该文档作为**调用方**的在途调用：向被调用方发送 cancel；
- 该文档参与中的可等待事件：视为该订阅者出错（按事件的 onError 策略继续或中止，§6.3）；
- 触发 Host 侧 instance 的 disconnect 钩子（存储层在此关闭该文档的存储数据面端口，回收 FileHandle、释放 rw 文件锁与 storage.lock 代持的锁、关闭在途流，见 03 §3.6、§3.7）。

不做在途调用的跨文档迁移：文档一旦销毁，其 JS 状态也不存在了，迁移没有意义。调用方可对幂等方法使用 retry 选项（§5.5）。

### 3.4 附加 port（Worker / Service Worker）

App 的 Dedicated Worker 或运行域 SW 也可能需要直接与 Host 通信（例如 Worker 中解码大文件、运行域 SW 按需向 Host 拉取包文件，01 §11）。经 App 主线程代理会多一次中转，因此提供：

~~~ts
const port = await app.requestPort({ purpose: "worker" }); // Host 新建 MessageChannel，经主 Channel 转移 port 过来
worker.postMessage({ graftPort: port }, [port]);             // Worker 内：connectPort(port)
~~~

附加 port 与主 Channel 同属一个实例、同一身份，Host 在其上运行同一套协议。主 Channel 失效时，该文档申请的附加 port 一并失效（它们属于该文档的会话）；SW 的生命周期独立于文档，其 port 的续期方式随 v2 的按需拉取在 01 中定义。

## 4. 线协议

所有消息都是可结构化克隆的普通对象。Host 对收到的每条消息做 schema 校验，非法消息丢弃并计数（多次违规可断开该实例）。

### 4.1 公共字段

~~~ts
type Msg = {
  t: MsgType;          // 消息类型
  id?: number;         // 请求 id，发送方 port 内单调递增 uint32；应答复用该 id
  xs?: Transferable[]; // 本消息需转移的对象，与正文中出现的是同一引用（见 §5.3）
};
~~~

Host 转发时不改写原消息，而是构造新消息：重新分配 id（维护映射 (srcChannel,id) ↔ (dstChannel,id')），写入 from，并以 msg.xs 作为 transfer 列表继续转移。

### 4.2 消息类型

| t | 方向 | 正文 | 说明 |
|---|---|---|---|
| sync | App→Host | methods, subs, events | 连接建立后的完整快照（方法、订阅、事件声明） |
| ready | Host→App | interest | 握手完成；初始的按需转发表 |
| reg / unreg | App→Host | m, opts | 增量注册/注销方法 |
| call | 双向 | to, m, a, dl?, opts? | 方法调用；Host 转发时加 from |
| ret | 双向 | id, v | 返回值 |
| err | 双向 | id, e | 错误（§5.6） |
| cancel | 双向 | id, reason? | 取消在途调用/事件 |
| wait | Host→App | id | 这次调用到了交互式 Host 方法（等待用户）：调用方停止自己的计时，只有取消能结束它 |
| decl | App→Host | ev, opts | 声明事件（允许名单、可取消、是否可等待） |
| sub | App→Host | id, sid, ev, from, prio, filter? | 订阅；sid 为订阅者本地订阅 id；Host 以 ret（已生效）或 err（E_ACCESS_DENIED 等）应答，即 Subscription.subscribed |
| unsub | App→Host | sid | 退订 |
| revoke | Host→App | sid, e | 已接受的订阅被撤销（发出方后来的声明不允许它，§6.4） |
| interest | Host→App | id?, add[], del[] | 按需转发表增量：哪些（事件名/模式）有订阅者；带 id 时文档以 ret 确认（§6.5 的生效保证） |
| emit | App→Host | id?, ev, p, wait, cancelable, dl? | 发出事件；wait 时带 id |
| ev | Host→App | id?, ev, p, from, sids[], wait, cancelable | 向订阅者投递（sids 为本实例中需依次执行的订阅） |
| evack | App→Host | id, p?, cancelled?, reason?, errs? | 订阅者处理完一段链后回传 |
| evret | Host→App | id, p, cancelled, by?, reason?, errs[] | 可等待事件的最终结果 |
| port | App→Host | id, purpose | requestPort 的请求；Host 以 ret 应答，xs 中携带 port |
| ping / pong | 双向 | — | 心跳 |
| bye | 双向 | — | App→Host：文档即将卸载；Host→App：Host 关闭了该 Channel（实例终止、被替换或违规），文档的在途调用立即以 E_DISCONNECTED 失败 |
| appready | App→Host | — | App 已完成注册（app.ready()），Host 视实例为 ready |
| link | Host→App | peer, xs:[port] | 预留：Host 为一对 App 建立直连通道（v1 不实现，§12.5） |
| batch | 双向 | ms: Msg[] | 同一任务内的多条小消息合并（§9.3） |

### 4.3 目标寻址

~~~ts
// SDK 层：target = "host" | AppId | { app: AppId; instance: InstanceId }
// 线协议层：
type Target = { kind: "host" } | { kind: "app"; appId: string; instanceId?: string }; // instanceId 缺省时按 §5.4 选择
type Source = { kind: "host" } | { kind: "app"; appId: string; instanceId: string };  // 调用者/发出者，只由 Host 写入
~~~

### 4.4 名称

- 方法与事件名：/^[a-z][a-z0-9-]*(\.[a-z][a-z0-9-]*)*$/i，最长 128 字符，按点号分命名空间，如 orders.create、ui.theme-changed。
- graft.* 为保留命名空间，仅 Host 内置实现可注册/发出：存储入口方法 graft.fs.connect / graft.fs.requestShared（03 §3.6；文件操作本身走其返回的数据面端口，不经 Router）、加载器方法 graft.boot.*（01 §5.3）、生命周期事件 graft.lifecycle.*（suspend / resume / update；suspend 可等待、不可取消（App 只能在 3 s 时限内保存状态，不能否决休眠），update 可等待、可取消，resume 为 fire-and-forget；对应 04 §SDK.4.2 的 app.onSuspend/onResume 封装）；App 注册返回 E_RESERVED。
- 订阅可用后缀通配 orders.*（只支持末段通配，便于按需转发表做前缀匹配）。
- 名称违规注册/订阅返回 E_INVALID_NAME。04 §SDK.5.1 的 defineContract(namespace, spec) 生成的全名（namespace + "." + key，camelCase 合法）同样须满足上述正则与长度；namespace 为 graft 或以 graft. 开头时直接抛 E_RESERVED（仅 Host 内置契约例外）。

## 5. 方法（RPC）

### 5.1 注册

~~~ts
app.expose("orders.create", async (input, ctx) => { ... }, {
  allow: ["com.acme.*", "erp.reports"],   // 允许的调用者 appId 模式；"*" = 所有 App；缺省 = 仅 Host（§7.3）；通配不匹配派生 id（§7.2）
  check?: (caller) => boolean,            // 可选，本地额外校验（只在被调用方 SDK 执行）
  transferResult?: "auto" | "none",       // 返回值中 ArrayBuffer 等是否自动转移
  concurrency?: number,                   // 本实例同时执行上限，超出排队
  instances?: "primary" | "any",          // 多实例时的目标选择（§5.4），默认 primary
});
// ctx（处理函数末参数；expose 选项 context: "first" 时为首参数，04 §SDK.5.2）: { caller: Source; callerVersion?: string; signal: AbortSignal; deadline: number /* performance.now() 基准 */ }
// callerVersion：调用方 App 的版本（由 Host 按实例注入，Host 调用时缺省）；身份判断只用 caller
~~~

注册只发送声明性元数据（名称、allow 模式、选项）到 Host；函数留在本地。Host 中同名方法在同一 App 的多个实例都可注册（多实例），但同一实例内重名报 E_EXISTS。

Host 侧 host.expose(name, fn, opts) 相同；Host 方法未设 allow 时对所有已安装 App 开放（Host 可用 allow 或策略收紧）。

### 5.2 调用

~~~ts
const r = await app.call("erp", "orders.create", input);                 // 默认选项
const r2 = await app.with({
  timeoutMs: 30_000,        // 默认 30 s；0 = 不超时（Host 策略可设上限）
  signal,                   // AbortSignal：取消
  transfer: [buf],          // 显式转移列表（或参数内 transfer(value, list) 标记）
  waitForProviderMs: 5_000, // 目标尚未注册该方法时等待的最长时间（启动竞态），默认 = min(timeoutMs, 10 s)
  retry: 0,                 // 仅对 E_DISCONNECTED 重试，适合幂等方法
}).call({ app: "erp", instance: id }, "orders.create", input);
// 契约形态：app.remote("erp", Erp).createOrder.with({ signal })(input)（04 §SDK.5.2）
~~~

跨 App 调用流程：

~~~mermaid
sequenceDiagram
  participant A as App A
  participant H as Host Router
  participant B as App B
  A->>H: {t:"call", id:7, to:{kind:"app",appId:"b"}, m:"x.y", a:[...], dl:30000, xs:[buf]}
  H->>H: 解析目标实例；ACL：from=A 是否在 x.y 的 allow 中；Host 策略
  H->>B: {t:"call", id:91, from:{kind:"app",appId:"a",instanceId:"i3"}, m:"x.y", a:[...], dl:29990, xs:[buf]}
  B->>B: SDK 本地二次校验（allow + check），执行 handler(…, ctx)
  B->>H: {t:"ret", id:91, v, xs?}
  H->>A: {t:"ret", id:7, v, xs?}
~~~

- 截止时间以**剩余毫秒**传递（各文档的 performance.timeOrigin 不同，不能传绝对时间），每跳减去已耗时。被调用方 ctx.signal 在截止时自动 abort。
- 调用方超时或 abort 时：本地立即 reject（E_TIMEOUT / E_ABORTED），并发送 cancel；Host 将 cancel 转给被调用方，被调用方的 ctx.signal 触发 abort。之后到达的 ret/err 被丢弃。
- Host 调用 App、App 调用 Host 是同一流程的单跳情形。
- **交互式 Host 方法**（`host.expose(name, fn, { interactive: true })`：确认弹窗、文件选择等要等用户的方法）没有截止时间：调用方的 timeoutMs、policy.callTimeoutMs 与 maxTimeoutMs 都不适用，ctx.deadline 为 Infinity，只有取消（调用方的 signal、调用方文档消失）能结束它。Router 在交给方法之前向调用方发 `{t:"wait", id}`，调用方 SDK 收到后停止这次调用的计时；不认识 wait 的旧 SDK 按未知 t 丢弃，仍按自己的超时结束。能力描述里这类方法带 `interactive: true`。

### 5.3 转移声明（零拷贝）

- **参数**：调用方在 transfer 选项中列出要转移的对象，或用 @graftweb/protocol 的标记 transfer(value, [buf])（同 Comlink 习惯）；也可在 expose 时声明 transferArgs:"auto"，由调用方 SDK 自动收集参数中的 ArrayBuffer/MessagePort/ImageBitmap 等（需要契约共享，04 §SDK.5 的类型化契约可在编译期生成）。
- **返回值**：被调用方返回 transfer(value, list)，或使用 transferResult:"auto"。
- **转发**：消息把转移对象同时放在正文和 xs 中。结构化克隆在一条消息内保持引用同一性，所以接收方拿到的 xs[i] 就是正文中的那个对象；Host 转发时直接以 msg.xs 为 transfer 列表，不需要遍历正文，也不会意外复制。
- **语义**：转移后发送方的 ArrayBuffer 被 detach（byteLength 变为 0）。若转发失败（目标断开、ACL 拒绝），缓冲区已不在调用方手中，错误中不返回它——这一点在 SDK 文档中明确；需要保留副本的调用方自行 slice()。
- 可转移类型：ArrayBuffer、MessagePort、ImageBitmap、OffscreenCanvas、VideoFrame、AudioData、ReadableStream/WritableStream/TransformStream（见 §8）、RTCDataChannel（部分浏览器）。TypedArray 需转移其 .buffer。

### 5.4 实例选择

目标为 AppId（未指定 instance）时：

1. 若该 App 恰有一个已注册该方法的实例 → 它；
2. 若有多个 → 默认选**最早连接且仍在线**的实例（主实例，结果可预测）；expose 可声明 instances:"any"，则改为轮询（默认 "primary"）；
3. 若该 App 有实例但尚未注册该方法（加载中）→ 按 waitForProviderMs 等待注册；
4. 若该 App 未运行 → 按清单 activation/wakeOn 与 policy.onDemand?(appId) 决定是否启动；不启动时 E_TARGET_UNAVAILABLE，休眠且不允许唤醒时 E_HIBERNATED；未安装为 E_NOT_FOUND_APP。

### 5.5 并发、排队与重试

- 每个 Channel 在途调用上限默认 1024（双向分别计），超出时调用方 SDK 本地排队；Router 对每个实例另设上限，防止单个 App 占满 Host。
- concurrency 在被调用方 SDK 本地排队；排队时间计入截止时间。
- retry 只对 E_DISCONNECTED（被调用方文档消失）生效，按 100 ms / 400 ms 退避，期间受 waitForProviderMs 约束。

### 5.6 错误

结构化克隆虽支持 Error，但会丢失自定义属性、name 限于内置类型，且 stack 会泄露对方信息。统一序列化：

~~~ts
type WireError = {          // 即 GraftError{code,message,detail,hint,…}；完整码表见附录 §4
  code: string;        // 通信层相关：E_NOT_FOUND_APP | E_NOT_FOUND_METHOD | E_ACCESS_DENIED | E_TIMEOUT | E_ABORTED
                       // | E_TARGET_UNAVAILABLE | E_DISCONNECTED | E_HIBERNATED | E_SERIALIZE（不可克隆）
                       // | E_PROTOCOL_VERSION | E_RESERVED | E_EXISTS | E_INVALID_NAME | E_BACKPRESSURE | E_MESSAGE_TOO_LARGE
                       // | E_PROTOCOL（畸形消息，通常不暴露给 App 代码）| E_REMOTE（handler 抛出）
  message: string;
  name?: string;       // handler 抛出的原始错误名（E_REMOTE 时）
  detail?: unknown;    // handler 抛出 GraftError 时附带的可克隆数据
  hint?: string;       // 面向开发者/AI 的修复提示（如 "在 expose 的 allow 中加入 com.acme.crm"）
  stack?: string;      // 仅 Host 开发模式下转发
  cause?: WireError;
};
~~~

App SDK 将其还原为 GraftError（instanceof 可判断，带 code）。handler 抛出普通 Error 时，code 为 E_REMOTE，保留 name/message。不可克隆的参数（函数、DOM 节点）在**发送方**就以 E_SERIALIZE 同步失败（postMessage 抛 DataCloneError 时捕获），不会到达对方。

### 5.7 不做的事（v1）

不支持把函数/对象代理（Comlink 式 proxy）作为参数传递：它引入跨 realm 引用计数和 GC 问题，且使 ACL 难以推理。回调需求用事件或流满足；有状态资源由 Host 以句柄 id 表示（存储的 FileHandle 采用"值对象 + 服务端句柄 id"，生命周期绑定 Channel，见 §3.3、03 §3.5）。

## 6. 事件

### 6.1 模型

- **事件由发出方拥有**：一个事件的身份是（发出方, 名称）。发出方可以是 Host 或任一 App。订阅时指定来源：

~~~ts
app.on("orders.created", handler, { from: "erp" });        // 只收 erp 发出的
app.on("ui.*", handler, { from: "host" });                 // Host 发出的 ui.* 事件
app.on("orders.created", handler, { from: ["erp", "crm"] });
app.on("orders.created", handler, { from: "*" });          // 任意来源（是否允许见 §7.3）
~~~

这样"名称冲突/冒名发出"不是问题：subscriber 看到的 ev.source 由 Host 写入，订阅本身就按来源过滤。

- **声明（可选）**：发出方可预先声明事件以设置允许名单和语义；未声明的事件按 Host 默认策略处理。

~~~ts
app.declareEvent("orders.before-save", { allow: ["com.acme.*"], await: true, cancelable: true });
~~~

- **发出**：

~~~ts
app.emit("orders.created", payload);                                        // fire-and-forget，返回 void
const r = await app.emit("orders.before-save", payload, {
  await: true, cancelable: true, timeoutMs: 10_000, subscriberTimeoutMs: 3_000, onError: "continue", transfer: [],
});
// r: { cancelled: false; payload; errors } | { cancelled: true; payload; by: Source; reason?: string; errors }
// errors: { by: Source; error: GraftError }[] —— onError:"continue" 时被跳过的订阅者
~~~

- **处理**：

~~~ts
app.on("orders.before-save", async (payload, ev) => {
  ev.source; ev.name; ev.awaitable; ev.cancelable; ev.signal;  // signal：事件超时或被发出方中止
  if (invalid) return ev.cancel("库存不足");                   // 仅 cancelable 时可用，否则抛错
  return { ...payload, total: recompute(payload) };            // 返回新 payload；或原地修改 payload 后返回 undefined
}, { from: "erp", priority: 10 });
~~~

on() 返回 Subscription：可直接调用以退订；.subscribed 为 Promise（§6.5 的生效语义，被拒时以 E_ACCESS_DENIED reject）；.onRevoked(fn) 在订阅事后被撤销时回调。

handler 返回值不为 undefined 时作为新 payload；否则取（可能被原地修改过的）payload。ev.cancel(reason) 返回取消标记，return 它即中止链。

### 6.2 Fire-and-forget

- 发出方 SDK 查本地 interest 表：无匹配则**不发送任何消息**（只执行本地订阅者）；有匹配则发送一条 emit（不带 id）。
- Host 按订阅表并行扇出：每个有匹配订阅的实例一条 ev 消息（sids 列出本实例内匹配的订阅，SDK 依次调用），不等应答。
- 投递保证：至多一次；同一来源发出的事件到达同一订阅者时保持发出顺序（单 port FIFO + Router 顺序转发）；不同来源之间无全局顺序。

### 6.3 可等待事件与链式 payload

**顺序定义**：全局顺序 = priority 降序，同优先级按 Host 收到 sub 的先后（Router 分配的全局 seq）。所有订阅（包括发出方自身文档内的订阅）都上报 Host，因此 Host 能计算唯一的全局链。理由：可预测、与订阅者所在侧无关，便于 AI 生成的插件型 App 用 priority 表达"校验先于补全"之类的意图。

**执行**：Host 把全局链切成**连续同实例的段**，逐段投递，每段一次往返：

~~~mermaid
sequenceDiagram
  participant A as 发出方 App A
  participant H as Host Router
  participant B as App B（订阅 s1 prio 10, s2 prio 0）
  participant C as App C（订阅 s3 prio 5）
  A->>H: {t:"emit", id:3, ev:"orders.before-save", p, wait:true, cancelable:true, dl:10000}
  H->>H: 链 = [B.s1(10), C.s3(5), B.s2(0)] → 段 [B:s1] [C:s3] [B:s2]
  H->>B: {t:"ev", id:40, sids:[s1], p, from:A, wait:true}
  B->>H: {t:"evack", id:40, p'}
  H->>C: {t:"ev", id:41, sids:[s3], p'}
  C->>H: {t:"evack", id:41, p'', cancelled:true, reason:"库存不足"}
  H->>A: {t:"evret", id:3, p'', cancelled:true, by:C, reason, errors:[]}
  Note over H,B: 已取消：B.s2 不再收到
~~~

- 若全链都在发出方自身文档内（无远程 interest），SDK 本地执行，**零消息**。
- 发出方自身的订阅若位于链中间，Host 也会把那一段投递回发出方（一次额外往返），以保证全局顺序一致。
- 每段受 subscriberTimeoutMs（默认 3 s，按段内订阅数累计）约束，整体受 timeoutMs 约束。段超时或订阅者抛错时：onError:"continue"（默认）记录到 errors 并以上一个 payload 继续；"abort" 则立即结束，evret 带 E_REMOTE/E_TIMEOUT。
- 取消：仅当发出时 cancelable:true。ev.cancel() 后 Router 停止向后续订阅者投递，evret.cancelled=true 并给出 by 与 reason。发出方也可通过 signal 中止整个事件（已投递的订阅者 ev.signal 触发 abort）。
- 订阅者在链执行中断开：视为该段出错，按 onError 处理。
- payload 每跳都要克隆一次（两次跨进程：Host→订阅者、订阅者→Host）。大块数据应放 ArrayBuffer 并 transfer（evack 也可带 xs），或者只在 payload 中放引用（如存储路径）。

**不可等待事件不改 payload**：fire-and-forget 时 handler 的返回值与 ev.cancel() 被忽略（cancel 抛错提示）。

### 6.4 订阅允许名单

- 发出方用 declareEvent 的 allow 指定哪些 App 可订阅。Host 在 sub 时校验：不在名单内 → sub 返回 E_ACCESS_DENIED（明确失败，便于开发者发现，而不是静默收不到）。
- 声明晚于订阅（发出方后加载）：订阅先以"待定"状态登记；声明到达时 Host 重新评估，被拒的订阅者收到撤销通知（SDK 使对应 Subscription 的 subscribed 以 E_ACCESS_DENIED reject，或已 resolve 时触发 onRevoked）。
- Host 自身订阅不受 App 名单限制（Host 是信任域）。

### 6.5 按需转发（订阅聚合与增量通告）

Router 维护：

~~~ts
interestTable: Map<SourceKey /* "host" | appId */, Map<Pattern, Set<SubEntry>>>
// SubEntry: { instanceId, sid, prio, seq, filter? }
~~~

- 订阅变化时，Router 计算每个**来源实例**的有效模式集（只计 ACL 通过的订阅），与其上次已通告集合求差，发送 interest {add, del}。interest 只含模式，不含订阅者身份（发出方不必知道谁在听）。
- 来源为某 appId 的订阅对该 App 的所有实例生效（新实例在 ready 中拿到初始 interest）。
- 发出方 SDK 用本地 interest 表做前缀匹配，决定是否 emit。
- **订阅生效保证**：on() 返回的 subscribed Promise 在 Host 确认订阅、且所有在线的相关来源实例都已确认收到 interest 更新后才 resolve（有界等待，默认 1 s，超时也 resolve 但置 partial）。这样"订阅完成之后才发出的事件"一定会被转发，消除 interest 与 emit 的竞态。
- **Host 发出的事件**：§7.3 的默认访问规则（defaultEventAccess / defaultWaitableEventAccess）只约束 **App 发出**的事件；Host 发出的事件默认所有 App 可订阅，Host 可用 host.defineEvent(name, { allow }) 收紧。host.emit(name, payload, { to }) 可**定向**投递：to 为 instanceId（单个实例）、appId（该 App 的所有实例）或其数组；未指定 to 则投递给所有匹配订阅者。graft.lifecycle.* 总是定向到目标实例（例如休眠某实例时只有该实例收到 suspend），可等待链也只在该实例的订阅者间执行。
- **定向投递（按订阅 filter）**：订阅可带不透明 filter（可克隆的普通对象）。Host 内置事件源用 host.defineEvent(name, { match(filter, payload, sub) }) 逐订阅过滤，只投递匹配的实例；按需转发也按此计算（例如存储的 graft.fs.change，03 §3.10：每个 watch 带 domain+path 前缀，只有被 watch 的路径变更才投递）。v1 中 filter 仅对 Host 发出的事件生效，App 发出的事件按订阅广播。

## 7. 安全模型

### 7.1 身份从哪里来

1. Host 创建实例时生成 instanceId 并绑定 appId（来自 Host 的包注册表，非 App 自报）。
2. 握手时以 e.source（iframe 窗口）+ e.origin（运行域源）确认这是哪个实例的文档，然后交付 port。
3. 此后 port 即身份：Router 对来自该 port 的所有消息写入 from，覆盖任何自报字段。
4. 跨 App 转发时 from 由 Host 写入；被调用方/订阅者看到的 ctx.caller / ev.source 因而可信。

**对运行域的硬要求**：每个 App（每个 appId）必须有**独立源**。默认部署为与 Host 不同站的独立站点下的每 App 子域，如 <key>.graftrun.example（01 §3.2、§3.3），所有响应发送 Origin-Agent-Cluster: ?1；运行域服务器不发 Cookie。该站点暂不列入 PSL：运行域本身不存放 App 数据（数据在 Host 侧，03），与 Host 不同站即可保证不影响 Host 所在域，大部分场景足够。已知残余风险：App 之间同站跨源，合谋的 App 可借 Domain=<运行域> 的 Cookie 形成绕过允许名单的隐蔽信道，同站 App 可能共用渲染进程（侧信道隔离较弱）；列入 PSL 是未来可选的加强项（01 §3.3、§6.4）。独立源的原因：

- 同源的兄弟 iframe 可以通过 parent.frames[i] 拿到对方 WindowProxy 并直接脚本化其文档——取得对方的 MessagePort 即可冒用身份，也能直接读其存储。单源路径方案会让身份保证失效。
- iframe 的 sandbox 不带 allow-same-origin 会变成不透明源，无法注册 Service Worker，因此不能用 sandbox 代替独立源。
- 同一 App 的多个实例共享源是可接受的（它们本就是同一主体）。

### 7.2 允许名单在哪里校验

| 位置 | 校验内容 | 理由 |
|---|---|---|
| Host Router（权威） | 方法 allow 模式、事件 allow 模式、Host 策略 | Host 是唯一可信的转发点；被拒的请求不会到达目标，也不泄露目标是否存在（统一 E_ACCESS_DENIED 或 E_NOT_FOUND_METHOD，见下） |
| 被调用方 SDK（纵深防御） | 再次比对 allow，执行本地 check(caller) 谓词 | 函数式谓词无法发到 Host 执行；也防止 Host 路由缺陷 |

**允许名单匹配规则**：模式为精确 appId、"*"，或以 ".*" 结尾的前缀通配（com.acme.* 匹配 com.acme.crm 及其下级，不匹配 com.acme 本身）。**派生 appId**（草稿/预览，格式 "<appId>--draft-<n>"，见 01 §2.4/§3.2；普通 appId 禁止包含 "--"）是独立主体：前缀通配（如 com.acme.*）不隐式匹配派生 id，只有精确写出派生 id 或 "*" 才匹配；草稿的 Grant 由 Host 单独裁决。Host 匹配前先按 "--" 识别派生 id，避免 com.acme.* 误放行 com.acme.crm--draft-3。

为避免探测，生产模式下调用方无权调用的方法与不存在的方法返回同一错误码 E_NOT_FOUND_METHOD；Host debug 模式下返回 E_ACCESS_DENIED 并附 hint（如 "Method 'erp.getOrder' allows ['com.acme.*']; caller is 'org.other.app'"）。订阅被拒始终返回 E_ACCESS_DENIED（事件名不构成可利用的探测面，明确失败更利于排错）。

### 7.3 Host 策略层

默认值遵循"安全默认"：App 不写 allow 时，方法只对 Host（及同一 App 的其他实例）开放；要对其他 App 开放必须显式写 allow：列出 appId 模式，或写 allow:"*" 允许任意其他 App 调用（事件同理：declareEvent 的 allow:"*" 允许任意 App 订阅）。

~~~ts
app.expose("report.render", render);                            // 仅 Host（及本 App 的其他实例）可调
app.expose("report.render", render, { allow: ["com.acme.*"] }); // 指定 App
app.expose("report.render", render, { allow: "*" });            // 任意其他 App 可调
~~~

可等待/可取消事件的订阅者能改写 payload 或中止流程，权力更大，未声明 allow 时同样仅 Host 可订阅；普通 fire-and-forget 事件只是通知，默认开放。这样"允许名单可选"仍成立（写不写由 App 决定），但遗漏时失败于安全一侧，且错误的 hint 会提示如何开放——对 AI 生成的 App 尤其重要。Host 策略在 App 名单之上，可以全局收紧或放开：

~~~ts
createHost({
  policy: {
    defaultMethodAccess: "host-only" | "open", // 未设 allow 的方法：默认 host-only（仅 Host 可调；同 appId 的其他实例也可）
    defaultEventAccess: "open" | "host-only",  // 未声明 allow 的 fire-and-forget 事件：默认 open
    defaultWaitableEventAccess: "host-only" | "open", // 未声明 allow 的可等待/可取消事件：默认仅 Host 可订阅
    canCall?(caller, target, method): boolean | Promise<boolean>, // 例如结合清单中的权限声明；Promise 时调用挂起等待裁决，计入调用的 deadline
    canSubscribe?(subscriber, source, event): boolean, // 同步：每次投递都会询问
    wildcardSource: boolean,                  // 是否允许 from:"*" 订阅
    maxTimeoutMs: 120_000,
    onDemand?(appId): boolean | Promise<boolean>, // 目标未运行时是否按需启动（§5.4）
    // sharedStorage 等存储策略见 03 §3.3
  },
});
~~~

策略谓词失败于安全一侧：`canCall`、`canSubscribe` 返回 true 放行、false 拒绝，返回其他任何值（undefined、字符串、对象）都按拒绝处理，并记一条 error 日志（每个谓词一次）。`canCall` 可以返回 Promise（例如要查服务器或弹窗），Router 挂起这次调用等它落定；等待时间计入调用的 deadline，超时为 E_TIMEOUT，被取消为 E_ABORTED，Promise 被拒绝则这次调用以该错误失败；剩余时间才交给目标方法。能力描述（`graft.describe`）是同步的：`canCall` 对某个方法返回 Promise 时，该方法不列出。`canSubscribe` 必须同步回答，因为每次事件投递都会询问；返回 Promise 按拒绝处理。

graft.json 中的方法/事件声明（exports，01 §2.4）可让 Host 在 App 运行前就知道其暴露面，并据此在安装时展示/审批（例如 AI 生成的 App 申请调用 erp.orders.*）。

### 7.4 其他防护

- **输入校验**：Host 对每条消息做类型/字段校验；名称正则；拒绝未知 t。
- **资源限制**（每实例）：在途调用数（每通道 1024）、订阅数（默认 1000）、文档注册的方法与声明的事件（各 1000，超出计为协议违规）、附加端口（每文档 64；再申请时关掉最久没有消息的那个，因为 worker 结束而未发 bye 的端口会一直开着）、单条消息克隆体积上限（见下）、消息速率（默认 5000 msg/s，文档与其所有附加端口合计；超出时 call/sub/emit/port 回 E_BACKPRESSURE，其余丢弃）、窗口消息（hello、diag：每实例每秒 50 条，该秒其余忽略）。这些限额只作用于经 Router 的流量；Host 签发但不经 Router 的端口由其服务方自设限额——存储数据面端口见 03 §3.11/§3.12（每端口并发 64、句柄 256、流 8、域配额），经 Router 转发后两端直连的 PortStream 受其信用窗口约束。
- **单条消息体积上限**（`policy.maxMessageBytes`，默认 64 MiB）：Router 对 App 文档发来的每条消息（批量消息逐条）估算克隆体积——复制的 ArrayBuffer 字节数（同一 buffer 只算一次）、字符串每字符 2 字节、其余每个值几个字节；消息 xs 中转移的 buffer 与 Blob 不计。超限的 call、sub、带 id 的 emit 回 E_MESSAGE_TOO_LARGE（detail: { size, limit }，hint 建议 transfer() 或流）；超限的 ret / err / evack 让等它的那次调用或事件链以同一错误失败；不等待的 emit 丢弃并记日志；其他类型计为协议违规。检查发生在浏览器已经投递之后，所以它阻止的是消息继续走（进 Host 方法、转发给别的 App 再克隆一次），不阻止接收本身。估算是对消息的一次遍历，超过上限即停。
  - 64 MiB 的依据：结构化克隆约数百 MB/s（§9.2），64 MiB 在 Host 主线程上克隆一次约 0.1–0.3 s，已是可感知卡顿的上限，转发给另一个 App 还要再克隆一次；更大的数据本应用 transfer() 或 PortStream（§8）。正常 RPC 是 KB 级，存储单条消息上限 256 KiB（03），这个上限不会误伤。
  - 只在 Host 侧检查：App SDK 体积预算已近上限，且 App 侧检查拦不住恶意 App。
- **信息最小化**：stack 仅开发模式转发；interest 不暴露订阅者身份；from 只含 appId/instanceId。
- **Host 方法的安全**：Host 方法收到的 ctx.caller 是可信的，但参数不可信——Host 实现方必须当作外部输入校验（文档中强调；可用 04 §SDK.5.3 的可选运行时 schema 校验）。
- **点击劫持/导航**：与通信层无关的 iframe sandbox、CSP 见 01 §4、§5.4；通信层只要求 iframe 不被允许 allow-top-navigation。

## 8. 流与背压

### 8.1 PortStream（默认实现）

方法参数或返回值中出现 ReadableStream / WritableStream 时，SDK 自动替换为 PortStream：新建 MessageChannel，把一端随消息转移过去，另一端在本地泵送。

~~~
发送端                               接收端
  ←───────── {t:"credit", n:4} ────────  （初始窗口）
  ── {t:"chunk", seq, data, xs:[buf]} ─→
  ── … 最多 n 块未确认 …               ─→
  ←───────── {t:"credit", n:1} ────────  （每消费一块归还一块）
  ── {t:"end"} / {t:"error", e} ───────→
  ←──── {t:"cancel", reason} ──────────  （读端取消，发送端 reader.cancel）
~~~

- 默认块 ≤ 1 MiB（大块拆分，小块在 4 KiB 以下时合并），窗口 4 块（与 03 §3.6.3 一致），即每流在途 ≤ 4 MiB；可按流配置。
- ArrayBuffer 块一律转移；非二进制块（字符串、对象）结构化克隆。
- 映射为标准 Web Streams：接收端得到一个 ReadableStream，其 highWaterMark 与窗口对应，消费者的读取速度自然形成背压。
- 错误、取消、abort 双向传播。流的标记可出现在参数/返回值的顶层、数组与普通对象中（深度 ≤ 8）。
- 与 Host 相关的流（Host 方法的参数或返回值、Host 发起调用的参数或返回值）登记在对应 Channel 上，Channel 关闭时以 E_DISCONNECTED 结束。经 Host 转发、两端直连的 App↔App 流（§8.4）不经过 Host，一端文档消失时另一端无法得知：读端应使用超时或 AbortSignal 取消。

### 8.2 原生 Transferable Streams（可选优化）

Chromium 与 Firefox 支持 postMessage(stream, [stream])，Safari 不支持；且一个已被转移进 Host 的流再转移给另一 App 时，数据可能仍经 Host realm 中转。因此仅当双方 caps 都包含 native-streams 且为单跳（Host↔App）时才使用，默认关闭，待实测收益后再定。

### 8.3 何时用流、何时用转移

| 场景 | 建议 |
|---|---|
| < 64 KiB 的结构化数据 | 直接克隆 |
| 已在内存中的大缓冲区（图像、文件全文） | ArrayBuffer transfer，一次消息 |
| 大小未知/超过数十 MiB/边生成边消费（文件读写、导出、日志） | 流 |
| 高频小消息（光标、进度） | fire-and-forget 事件 + 批处理，或专用 port |

### 8.4 跨 App 的大流：端点移动

PortStream 的 MessagePort 经 Host 转发时是**端点移动**而不是中转：Host 收到 port 后在转发消息的 xs 中再转移它，之后 A 与 B 之间的块直接在两端 port 间流动，不经过 Host 主线程。身份仍有保证：这个 port 是在一次经 Host 鉴权的调用中建立的，两端各自知道对端是谁（ctx.caller / 调用目标）。这使跨 App 大数据传输只付一次鉴权成本，且不占用 Host 主线程。

## 9. 性能与资源分析

以下数值为量级估计，依据是 Chromium 中 postMessage 的实现方式（跨进程经 Mojo IPC，同进程走任务队列）和公开的基准经验；实现阶段用 §9.5 的基准套件实测替换；实测见 §9.6。

### 9.1 单条消息开销

| 路径 | 往返延迟（空载，量级） | 说明 |
|---|---|---|
| 同进程（App 主线程 ↔ 自己的 Worker） | 20–100 µs | 任务调度 + 克隆 |
| Host ↔ App（站点隔离，跨进程） | 0.1–0.5 ms | 每方向一次 IPC，接收方需排入任务队列 |
| App A → Host → App B 调用 | 0.3–1 ms | 两次跨进程往返 + Host 主线程处理 |
| 可等待事件，k 个远程段 | k × (0.2–0.5 ms) | 顺序链，延迟随段数线性增长 |

Host 主线程繁忙（长任务、渲染）时延迟会被放大：Router 与 Host UI 同线程，任何 > 50 ms 的长任务都会直接叠加到所有 App 间通信上。

### 9.2 数据开销

- **结构化克隆**：对普通对象/数组，序列化 + 反序列化吞吐量级为数百 MB/s；1 MB 的类 JSON 对象约 5–20 ms（两侧合计），且会产生同等大小的临时内存。跨 App 经 Host 转发时 Host 也要反序列化再序列化一次（Router 必须读取正文以注入 from，见下方优化）。
- **ArrayBuffer 转移**：JS 语义零拷贝（发送方 detach）。同进程是真正的零拷贝；跨进程时浏览器需要把字节送到另一进程，通常是一次 memcpy（大缓冲区可能走共享内存段），约等于内存带宽（GB/s 级），100 MiB 约数十 ms，但没有逐字段序列化，也不在 JS 堆上产生副本。
- **SharedArrayBuffer**：Host 与跨站 App 间不可用（§1）。

### 9.3 优化点

1. **批处理**：同一任务内产生的控制消息（reg、sub、interest、cancel 等）与 Host 投递的 fire-and-forget 事件（无转移对象时）在微任务末尾合并为 batch（每批至多 256 条），接收方一次任务处理。对事件风暴、启动时的大量 reg/sub 收益明显（postMessage 固定开销与接收方任务调度占主导，实测见 §9.6）。带用户数据的请求与应答即时发送，以便不可克隆的值同步报 E_SERIALIZE。
2. **按需转发**：无订阅者的事件零消息（§6.5）；本地可满足的可等待事件零消息。
3. **信封与正文分离（Router 不碰正文）**：Router 只需信封（t、id、to、m、from）。转发调用时，把正文 a 放在单独的字段中原样转发——结构化克隆无法避免 Host 侧反序列化，但可选地由调用方 SDK 把大正文预先编码为 ArrayBuffer（如 MessagePack/CBOR）并转移，Host 只转移不解析。阈值（例如 > 256 KiB）以上自动启用，作为 v1.1 优化，需实测克隆与编码的成本差。
4. **Router 移入 Worker（备选）**：把 ChannelManager 握手之后的 port 全部转移给 Host 内的一个 Dedicated Worker 运行 Router，Host 主线程只处理 Host 自己的方法。优点：Host UI 长任务不阻塞 App 间通信；缺点：Host 方法调用多一跳（同进程，约 50 µs），实现复杂度上升。Router 设计为纯逻辑、无 DOM 依赖，以便后续迁移。
5. **端点移动**：大流与 port 的转发不经 Host 中转（§8.4）。
6. **订阅聚合**：同一实例内对同一（来源, 名称）的多个订阅在 fire-and-forget 时只收一条 ev（sids 列表），本地分发。

### 9.4 资源占用

- Router 状态：每方法条目约 200 B，每订阅约 150 B，每在途调用约 200 B。100 个 App × 50 方法 × 50 订阅也只在 MiB 以下，可忽略。
- 每个 Channel：一个 MessagePort（浏览器内部少量 KB），心跳每 15 s 一次。
- 主要成本不在通信层：每个跨站 iframe 一个渲染进程（数十 MiB 起，见 04 §SDK.8.1）。通信层的内存风险在于**无背压的消息堆积**：限额与流窗口（§7.4、§8.1）是为此而设。

### 9.5 基准套件（实现阶段）

已实现为 `packages/e2e/bench/`（`npm run bench`），结果见 §9.6；尚未覆盖：预编码、批处理开/关的对比（批处理之前的数字保留在 §9.6）。


- 调用往返：Host↔App、App→Host→App，空载与 Host 主线程有 50 ms 长任务时的 p50/p99；
- 克隆 vs 转移 vs 预编码：1 KiB–100 MiB；
- 事件：fire-and-forget 扇出 1/10/100 订阅者；可等待事件 1–10 段；
- 流：1 GiB 文件经 PortStream 的吞吐与峰值内存，窗口 1/4/16；
- 批处理开/关下 10k 条小事件的总耗时；
- 三大浏览器（Chromium、Firefox、Safari）分别测量。

### 9.6 实测

环境：Playwright 1.49 无头浏览器（Chromium 131、Firefox 132、WebKit 18.2），Linux x86-64；Host 页面 `localhost`，运行域 `<key>.localhost`（每 App 一个站点），真实 `createHost` + App SDK，最小 App。命令 `npm run bench`（`packages/e2e/bench/`，结果 `bench/results/*.json|md`）。Firefox 与 WebKit 在非跨源隔离页面上把 `performance.now()` 粗化到 1 ms，表中它们的 0 表示 < 1 ms。

| 路径（ms，p50 / p99） | Chromium | Firefox | WebKit |
|---|---|---|---|
| Host → App 空调用往返 | 0.1 / 0.4 | 0 / 2 | 0 / 1 |
| App → Host | 0.1 / 0.6 | 0 / 2 | 0 / 2 |
| App → Host → App | 0.2 / 0.7 | 1 / 2 | 1 / 2 |
| 同上，Host 主线程每 100 ms 一个 50 ms 长任务：均值 / 最大 | 0.23 / 51（Host→App）；0.57 / 52（App→Host→App） | 0.63 / 54；1.18 / 55 | 0.59 / 52；1.19 / 57 |

| App → Host 参数（ms p50：克隆 / 转移） | Chromium | Firefox | WebKit |
|---|---|---|---|
| 64 KiB | 0.9 / 0.2 | 1 / 1 | 0 / 0 |
| 1 MiB | 3.4 / 1.4 | 5 / 3 | 1 / 1 |
| 16 MiB | 48 / 15 | 94 / 54 | 22 / 2 |
| 64 MiB | 163 / 62 | 324 / 163 | 84 / 3 |
| PortStream 256 MiB Host → App | 1525 MB/s | 409 MB/s | 1802 MB/s |

| 事件 | Chromium | Firefox | WebKit |
|---|---|---|---|
| 可等待事件，1 / 2 / 5 / 10 段（p50 ms） | 0.2 / 0.4 / 0.8 / 1.8 | 0 / 1 / 2 / 3 | 0 / 1 / 2 / 4 |
| 1 万个 fire-and-forget 事件发给 10 个 App：Host 发出循环 / 全部送达（ms） | 71 / 159 | 151 / 934 | 154 / 490 |
| （批处理之前） | 1323 / 1330 | 1126 / 12596 | 306 / 1147 |
| 1000 个 fire-and-forget 事件扇出：1 个订阅者（1 个 App）/ 10 个（10 个 App 各 1）/ 100 个（20 个 App 各 5）全部送达（ms） | 19 / 23 / 52 | 31 / 94 / 187 | 36 / 63 / 116 |

| PortStream 1 GiB Host → App（1 MiB 块） | Chromium | Firefox | WebKit |
|---|---|---|---|
| 窗口 1 / 4 / 16：吞吐（MB/s） | 759 / 1512 / 1778 | 278 / 335 / 348 | 1063 / 1598 / 2265 |
| 窗口 1 / 4 / 16：传输期间所有浏览器进程 PSS 峰值高出基线（MiB） | 68 / 65 / 18 | 715 / 76 / 787 | 16 / 22 / 41 |

结论：

- §9.1 的量级成立：跨进程空调用往返 0.1–0.3 ms，经 Host 转发约翻倍，可等待事件每段约 0.15–0.3 ms 线性增长。
- Host 长任务只影响撞上它的调用（每次最多等一个长任务，约 50 ms），p50 不变、均值增加 0.1–0.6 ms；只有 Host 频繁出现长任务时才值得做 §9.3 的“Router 移入 Worker”。
- 转移在 Chromium 上比克隆快约 3 倍，在 Firefox 上约 2 倍（跨进程仍有一次拷贝），WebKit 中 iframe 与 Host 同进程，转移与大小无关（64 MiB 3 ms）——与 §9.2 一致。
- PortStream 在 Chromium/WebKit 达 1.5–1.8 GB/s，Firefox 约 0.4 GB/s。窗口 1 时每块都要等一次往返，Chromium 与 WebKit 掉到窗口 4 的约一半到三分之二；窗口 16 比 4 只多 4–40%。在途数据按定义不超过窗口 × 块（4 MiB），PSS 峰值主要由生产端新分配、等待回收的块决定（Firefox 有两次接近 0.8 GiB，与窗口无关），所以默认窗口保持 4。
- 扇出按订阅文档计费：Host 对每个有匹配订阅的文档发一批消息，文档内的多个订阅在本地依次调用，所以 100 个订阅者（20 个文档）的送达时间只有 10 个订阅者（10 个文档）的约 2 倍，而不是 10 倍；摊到每事件每订阅者为 0.5–1.9 µs。
- **fire-and-forget 事件批处理**：最初每个事件对每个订阅实例一条 `ev` 消息，Firefox 中 10 个 App 各收 1 万条要 12.6 s。现在 Host 投递的 fire-and-forget `ev`（无转移对象时）走 §9.3 第 1 条的微任务批处理，一阵事件到每个文档只需几条消息（每批至多 256 条）；不可克隆的那一条在 flush 时单独丢弃并记日志，其余照常送达。App 侧 fire-and-forget 处理器同步调用、共享一个不会中止的 signal，不再为每条事件建 AbortController 与 Promise。结果：全部送达 Chromium 1330 → 159 ms、Firefox 12.6 s → 0.93 s、WebKit 1147 → 490 ms。App 发出的 fire-and-forget `emit` 仍即时发送，以保留同步的 E_SERIALIZE。

## 10. 需考虑的问题与风险

| 问题/风险 | 应对 |
|---|---|
| 共享运行域导致身份被冒用 | 每 App 独立源（硬要求，§7.1） |
| 导航竞态把 port 交给错误文档 | welcome 的 targetOrigin 精确为 e.origin；校验 e.source |
| 旧文档消失不可感知，调用永远挂起 | 新 hello / iframe load / bye / 心跳 多重信号；所有调用默认有超时 |
| 启动竞态：调用方先于提供方就绪 | waitForProviderMs；on() 的 subscribed 语义 |
| 消息堆积导致内存暴涨 | 每实例限额、令牌桶、流信用窗口 |
| 可等待事件链过长或某订阅者卡死 | subscriberTimeoutMs、onError 策略、整体 timeoutMs |
| 转移失败导致缓冲区丢失 | 在 SDK 文档中明确语义；需要保留时 slice() |
| 恶意 App 探测其他 App 的方法 | 无权与不存在统一返回 E_NOT_FOUND_METHOD；ACL 在 Host 校验 |
| Host 主线程长任务拖慢所有通信 | 监控 + 可选 Router Worker（§9.3） |
| Safari 不支持原生可转移流 | PortStream 为默认 |
| 后台标签页冻结导致心跳误判 | 心跳只标记"疑似失联"，不销毁实例 |
| 错误信息泄露（stack） | 仅开发模式转发 |
| 协议演进 | hello 版本区间 + caps 协商；未知字段忽略，未知 t 丢弃 |

## 11. 与其他章节的接口

- **01（应用包、加载与运行域）**：每 App 独立源 + Origin-Agent-Cluster（01 §3）；文档发起 hello 的握手，含 role:"loader"（01 §5.3）；加载器按 /__graft/runtime.json 的 hosts、App 页面按 SW 生成的 /__graft/env.json 的 hostOrigins（+ ancestorOrigins）校验 welcome（01 §3.4）；App hello 携带 contentHash（01 §5.5）；loader Channel 只开放 graft.boot.*；生命周期事件 graft.lifecycle.*（01 §7.3、§8.1）；加载器用 Channel(role:"loader") + PortStream 传包，包存运行域 Cache Storage（内容寻址），SW 只读本地缓存（01 §5.2、§5.6）；SW 按需拉取（lazy 资源）放 v2，届时用 requestPort；清单 exports 中的方法/事件声明供 Host 策略使用（01 §2.4）。
- **03（文件存储与共享）**：graft.fs.connect / graft.fs.requestShared 为 Host 内置保留方法（经 Router，身份由 Host 注入）；connect 返回一个转移过来、绑定该实例身份的数据面 MessagePort，之后文件操作直连 Host 的 Storage Worker，不经 Router（03 §3.2、§3.6），错误形状用 GraftError，流复用 PortStream（≤1 MiB 块、窗口 4）；数据面端口、FileHandle、rw 文件锁与 storage.lock 代持的锁经 instance disconnect 钩子回收；变更通知用 Host 事件 graft.fs.change + 订阅 filter 定向投递（03 §3.10）。
- **04（SDK API）**：API 形态以 04 为准，名称、选项与错误码以附录为准：call(target, method, ...args) + with(opts)、emit 选项 {await, cancelable, timeoutMs, subscriberTimeoutMs, onError, transfer}、处理器 (payload, ev)、ctx 为处理函数末参数（或 context: "first" 时为首参数）；按需启动走清单 activation/wakeOn 与 policy.onDemand（04 §SDK.3.4）；§9 的数值与 04 §SDK.8 的资源分析一并使用。

## 12. 已定的取舍

1. **可等待事件顺序**：全局优先级顺序（§6.3）。备选"发出方本地订阅者优先，再远程"少一些往返，但顺序依赖订阅者所在侧，不利于推理。
2. **未写 allow 的默认访问**：安全默认（§7.3）——方法与可等待/可取消事件默认仅 Host（及同 appId 的其他实例），fire-and-forget 事件默认开放；App 可显式写 allow:"*" 允许任意其他 App 调用或订阅。
3. **from:"*" 通配来源订阅**：默认允许，但仍受每个来源的事件 allow 约束；Host 可用 policy.wildcardSource 关闭。
4. **Router 位置**：v1 在 Host 主线程，代码保持无 DOM 依赖，待基准显示长任务影响显著时迁移到 Worker（§9.3）。
5. **App↔App 直连通道**（Host 鉴权后为一对 App 建立专用 MessageChannel，后续调用不经 Host）：v1 不做，仅预留 link 消息。它降低延迟，但 Host 无法在 port 转移后撤销访问、也无法观测流量；只有流/port 使用端点移动（§8.4）。完整设计（含收回与观测的对策）见 [05](05-app-links.md)（已通过评审，未实现）。
6. **函数/对象代理参数**：v1 不支持（§5.7）。
7. **大正文预编码**（MessagePack/CBOR + 转移）：作为 v1.1 优化，阈值由基准确定（§9.3）。
8. **多实例下的方法目标**：默认"主实例"（最早连接），expose 可选 instances:"any" 轮询；不做广播式调用（对所有实例调用并汇总），用事件代替。
9. **同一 App 的实例之间**：同 appId 视为同一主体，互相调用默认允许，不经 allow 名单。
10. **运行域站点**：默认独立站点 + 每 App 子域、不入 PSL；PSL 为未来可选加强项（§7.1、01 §3.3）。
