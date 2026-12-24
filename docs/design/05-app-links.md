# 05 · 提案：App↔App 直连

> 返回 [设计总览](README.md)

> 状态：**提案，未实现、未确认**。v1 的 App 间调用一律经 Host 转发（02 §2、§12.5），线协议只预留了 `link` 消息（02 §4.2）；04 §SDK.8.5 给过思路。本章给出直连的完整设计，供评审决定是否、何时实现；数值引用 02 §9.6 的实测。名称与错误码在采纳后并入附录。

## 1. 目标与非目标

**目标**

- 一对 App 之间高频或大正文的方法调用不经 Host 主线程：省一次跨进程跳转与 Host 侧的反序列化 + 再序列化，且不受 Host 长任务影响。
- 不改变安全模型的结论：身份仍只由 Host 给出，访问仍须被调用方的允许名单与 Host 策略同意，Host 随时可以收回。
- 对 App 代码透明：同一个 `call` / `remote()`，直连只是另一条传输路径；直连不可用或被收回时自动退回 Router。

**非目标**

- 事件不走直连：订阅聚合、按需转发、可等待事件的全局优先级链（02 §6）都需要 Host 统一排序，只对一对 App 有意义的直连帮不上。
- 不做 App 之间的共享内存：跨站 App 之间同样不能共享 SharedArrayBuffer（02 §1）。
- 不改变流：PortStream 经 Host 转发时本来就是端点移动、两端直连（02 §8.4）。

## 2. 现状与收益估算

| 路径（02 §9.6，ms） | Chromium | Firefox | WebKit |
|---|---|---|---|
| Host → App 空调用往返 p50 / p99（≈ 直连的一跳） | 0.1 / 0.4 | 0 / 2 | 0 / 1 |
| App → Host → App p50 / p99 | 0.2 / 0.7 | 1 / 2 | 1 / 2 |
| 同上，Host 每 100 ms 一个 50 ms 长任务：均值 / 最大 | 0.57 / 52 | 1.18 / 55 | 1.19 / 57 |
| App → Host 参数 16 MiB：克隆 / 转移（一跳） | 48 / 15 | 94 / 54 | 22 / 2 |
| App → Host 参数 64 MiB：克隆 / 转移（一跳） | 163 / 62 | 324 / 163 | 84 / 3 |

据此估算直连的收益（经 Host 转发 = 两跳，且 Host 要反序列化再序列化一次）：

| 负载 | 经 Host | 直连（估计） | 结论 |
|---|---|---|---|
| KB 级 RPC | 0.2 ms（Chromium p50） | 约 0.1 ms | 每次省约 0.1 ms，一般应用感觉不到 |
| Host 有频繁长任务 | 均值 0.57 ms、最大约 52 ms | 与空载一跳相同，不受 Host 影响 | 收益明显：直连只受双方自己的主线程影响 |
| 16 MiB 克隆正文（Chromium） | 约 96 ms，其中约一半占用 Host 主线程 | 约 48 ms，Host 不参与 | 省一半时间，并消除 Host 卡顿 |
| 64 MiB 克隆正文（Chromium / Firefox） | 约 330 / 650 ms | 约 163 / 324 ms | 同上 |
| 64 MiB 转移（Chromium） | 约 124 ms | 约 62 ms | 跨进程仍有一次拷贝，省一跳 |
| WebKit 转移 | 与大小无关（同进程） | 同左 | 几乎无收益 |
| 同站 App 共用渲染进程（默认不入 PSL；04 §SDK.8.8：20 个 App 在 Chromium 上同站为 28 个进程，每 App 一站点为 47 个） | 两跳跨进程 | 同进程 postMessage，约 20–100 µs（02 §9.1） | 一部分 App 对能拿到同进程的延迟 |
| 大流 | 已直连（02 §8.4） | 同左 | 无收益 |

结论：直连的价值集中在三类负载——**每秒上千次的 App↔App 调用**（Router 每条消息的 CPU 成本落在 Host 主线程）、**大的克隆正文**、**Host 主线程常有长任务**。普通 KB 级 RPC 的收益可忽略。建议先补基准（§10），有真实负载需要时再实现。

其他已有手段的覆盖面：Router 移入 Worker（02 §9.3 第 4 条）消除 Host 长任务的影响，但不省跳数与双重克隆；大正文预编码（02 §9.3 第 3 条）省 Host 侧解析，但仍是两跳。直连同时解决三者，代价是 Host 失去逐次调用的观测与权威校验（§5）。

## 3. 模型

- **链路（link）**：Host 为一对**实例**（调用方实例 A、被调用方实例 B）建立的一条专用 MessageChannel，A 持一端、B 持另一端，链路 id 为 lid。方向固定：A 调 B 的方法；B 若也要调 A，另建一条。
- **作用域（scope）**：建立时由 Host 计算的方法名列表 = B 中声明了 `direct: true`、allow 匹配 A、清单 `exports` 允许、且 Host 策略同意的方法。只有作用域内的方法走链路，其余调用照常经 Router。
- **身份**：链路上的消息不带 from。B 的 SDK 以 Host 在 `link` 消息里写入的 peer（A 的 Source）作为这条链路上所有调用的 ctx.caller。端口即身份，与主 Channel 相同（02 §7.1）。
- **生命周期**：链路属于两端的**当前文档**。任一端的 Channel 失效（导航、刷新、休眠、崩溃、终止，02 §3.3）时链路结束。
- **三方同意**：调用方声明意愿、被调用方声明接受、Host 策略允许，缺一不建：

~~~ts
// 被调用方 B：这个方法接受直连（默认 false）
app.expose("render.tile", renderTile, { allow: ["com.acme.viewer"], direct: true });

// 调用方 A：对这个目标优先直连（默认 "never"）
const r = app.remote("com.acme.renderer", Renderer, { direct: "prefer" });
await r.renderTile(spec);                      // 第一次调用经 Router，同时后台建链；之后作用域内的调用走链路
await app.with({ direct: "prefer" }).call("com.acme.renderer", "render.tile", spec);

// Host：默认不允许任何直连
createHost({ policy: { directLinks: false | true | ((caller, callee, methods) => boolean | string[]) } });
~~~

`directLinks` 为函数时可返回允许的方法子集。Host 的 `debug: true` 模式下一律不建链，以便 devtools 看到全部流量（§7）。

## 4. 协议

### 4.1 建立

~~~mermaid
sequenceDiagram
  participant A as App A（调用方）
  participant H as Host Router
  participant B as App B（被调用方实例）
  A->>H: call graft.link.open { to:{kind:"app",appId:"b"}, methods:["render.tile"] }
  H->>H: 解析目标实例（02 §5.4，须已在线、已注册这些方法）；policy.directLinks；逐个方法：direct:true ∧ allow ∋ A ∧ exports ∧ canCall
  H->>H: 计算 scope（可能为空 → E_ACCESS_DENIED）；new MessageChannel()
  H->>B: {t:"link", id, lid, role:"callee", peer:{kind:"app",appId:"a",instanceId}, scope, xs:[port2]}
  B->>B: SDK 再核对 scope 中每个方法仍是 direct:true 且 allow ∋ peer
  B->>H: {t:"ret", id, v:{ scope: 接受的子集 }}
  H->>A: {t:"ret", v:{ lid, peer:{kind:"app",appId:"b",instanceId}, scope }, xs:[port1]}
  A->>B: 链路上：{t:"call", id, m:"render.tile", a, dl, xs}（无 to、无 from）
  B->>A: {t:"ret", id, v, xs?}
~~~

- `graft.link.open` 是 Host 内置的保留方法（02 §4.4），与 `graft.fs.connect` 一样经 Router 鉴权后交出端口。
- `link` 是 02 §4.2 预留的 Host→App 消息，本章补全字段：lid、role（"caller" | "callee"）、peer、scope；端口在 xs。被调用方以 ret 接受（可只接受子集）或以 err 拒绝；Host 等到 B 接受后才把另一端交给 A，避免 A 拿到一个 B 不认的端口。
- A 的 SDK 在第一次 `direct: "prefer"` 的调用时发起建链，建链期间及失败时调用照常经 Router；建链失败（E_ACCESS_DENIED、目标不在线）记住结果，同一目标 60 s 内不再尝试。
- 同一对实例、同一方向最多一条链路；每个实例的链路数有上限（`policy.maxLinksPerInstance`，默认 16）。

### 4.2 链路上的消息

链路运行 02 §4 线协议的一个子集：`call`、`ret`、`err`、`cancel`、`ping` / `pong`、`bye`、`batch`。不允许 `sync`、`reg`、`sub`、`emit`、`port` 等其余类型，收到即按协议违规关闭链路。

| 调用特性 | 在链路上 |
|---|---|
| 截止时间 dl（剩余毫秒）、超时 | 相同，少一跳的耗时 |
| 取消（AbortSignal → cancel） | 相同，直接到 B |
| 转移（xs） | 相同，一跳；跨进程只拷贝一次 |
| 流（PortStream） | 相同；流端口在链路上直接转移，全程不经 Host |
| 运行时 schema 校验（04 §SDK.5.3） | 不变：参数由 B 校验，结果由 A 的 remote() 校验 |
| waitForProviderMs | 不适用：作用域只含建链时已注册的方法 |
| retry（E_DISCONNECTED） | 链路断开时自动改走 Router 重试（§6） |
| instances: "any"（轮询） | 这类方法不进入作用域：直连绑定一个具体实例，会绕过轮询 |
| concurrency | 不变，在 B 本地排队 |

### 4.3 收回

- Host → 两端：`{t:"unlink", lid, reason}`，reason 为 "closed"（对端文档走了）、"revoked"（Host 收回）、"scope"（B 的方法或策略变化）、"hibernate"、"limit"。
- 收到 unlink 的一端立即关闭端口：A 的在途调用以 E_DISCONNECTED 失败（按 §6 自动改走 Router）；B 中正在执行的调用的 ctx.signal 被 abort。
- App 自己结束：`graft.link.close(lid)`，Host 再通知对端。
- Host API：`host.links.list(filter?)`、`host.links.revoke(filter)`（按 appId、实例或 lid）。卸载、升级、Grant 变化、`policy` 变化时 Host 自动收回相关链路。

## 5. 安全

### 5.1 权威校验从 Router 移到建链时刻与被调用方 SDK

v1 中 Router 对每次调用做权威校验，被调用方 SDK 的二次校验只是纵深防御（02 §7.2）。直连后：

- **建链时**由 Host 做完整的权威校验（身份、allow、exports、canCall、directLinks），结果固化为 scope；
- **每次调用**由 B 的 SDK 校验：方法 ∈ scope，且 allow 与 `check(caller)` 对 peer 仍成立。

这一转移是安全的，理由是链路保护的是 B：B 的 SDK 是 B 自己的代码，B 不会帮外人绕过自己的允许名单；B 被攻破时它的方法本来就不可信。A 无法伪造身份（peer 由 Host 写入，链路上没有可自报的 from），也无法扩大作用域（B 拒绝作用域外的方法）。

### 5.2 代价与对策

| 代价 | 说明 | 对策 |
|---|---|---|
| Host 失去逐次调用的策略判断 | `canCall` 等逐次谓词只在建链时执行一次 | 需要逐次判断的 Host 不开启直连，或让 `directLinks` 对这些方法返回空子集；策略变化时 `host.links.revoke` |
| 收回依赖被调用方合作 | 端口转移后 Host 不再持有任何一端，不能强行关闭 | unlink 由 B 的 SDK 执行，而 B 正是被保护的一方；Host 的**硬收回**是 reload 或 terminate 任一端的实例：文档销毁，端口随之失效 |
| A 可把链路端口转给第三方 | 端口是能力，持有者即可以 A 的身份调用 | 等价于 A 代为转发，A 本来就能这样做（混淆代理问题与经 Router 时相同）；scope 限定了能调的方法 |
| 绕过 Router 的资源限额 | 02 §7.4 的在途调用数、消息速率、maxMessageBytes 只作用于经 Router 的流量 | B 的 SDK 对每条链路自设上限：在途调用 1024、令牌桶 5000 msg/s；超限回 E_BACKPRESSURE；体积上限只保护 Host 主线程，直连不经 Host，不再需要 |
| 观测性下降 | Host 看不到链路上的调用 | §7 |
| 隐蔽信道 | 两个合谋的 App 有了一条 Host 看不到的通道 | 不新增能力：合谋的 App 已可借同站 Cookie 等通道（02 §7.1、README §4）；且建链需要 Host 策略同意 |

## 6. 生命周期与失败

| 事件 | 链路 | 调用方看到的 |
|---|---|---|
| 任一端导航、刷新、崩溃、terminate | Host 由 Channel 失效（02 §3.3）得知，向存活端发 unlink("closed") | 在途调用 E_DISCONNECTED；之后的调用自动经 Router（目标重新加载后会再次按需建链） |
| B 休眠（hibernate、LRU） | 发 graft.lifecycle.suspend 后、移除 iframe 前，Host 向两端发 unlink("hibernate") | 之后的调用经 Router，按 02 §5.4 唤醒或得到 E_HIBERNATED |
| A 休眠 | 同上 | — |
| B 卡死（看门狗 unresponsive） | 链路不受 Host 心跳管辖 | 调用按截止时间 E_TIMEOUT，与经 Router 时相同；Host 若按策略 terminate，则同第一行 |
| Host 收回（策略、Grant、卸载、升级） | unlink("revoked" / "scope") | 同第一行 |
| 端口悄然失效（浏览器未通知） | A 的 SDK 对静默超过 15 s 的链路发 ping，看门狗时限内无应答则自行关闭 | 改走 Router |

**自动退回**：A 的 SDK 对作用域内方法的调用，若链路在调用发出前已结束，直接改走 Router；若调用在途时链路断开（E_DISCONNECTED），对 retry 允许的调用改走 Router 重试，否则把错误交给调用方——与 v1 中 retry 只对 E_DISCONNECTED 生效的规则一致（02 §5.5）。

**顺序**：经 Router 与经链路是两条路径，先后发出的两个调用可能以相反顺序到达。v1 中并发调用的执行顺序本来也不作保证（handler 是异步的，且有 concurrency 排队），需要顺序的调用方应 await 前一个调用。

**多实例**：链路绑定具体实例。目标 App 的主实例更替（02 §5.4）时已有链路不迁移，仍指向原实例，直到它结束。

## 7. 观测

- devtools 与 `host.trace()` 显示链路的建立、作用域与收回。
- B 的 SDK 每 5 s 经主 Channel 上报一次链路统计 `{lid, calls, errors, p50Ms}`（App 自报，仅供展示，不作安全依据）。
- Host `debug: true` 时不建链，所有调用经 Router，便于排查；生产中需要逐次审计的 Host 保持 `directLinks: false`（默认）。

## 8. SDK 与清单

| 位置 | 新增 |
|---|---|
| @graftweb/app | `expose(..., { direct?: boolean })`；`with({ direct?: "never" \| "prefer" })`；`remote(target, Contract, { direct? })`；`app.links()`（只读：当前链路与作用域） |
| @graftweb/host | `policy.directLinks`（默认 false）、`policy.maxLinksPerInstance`（默认 16）；`host.links.list / revoke`；实例事件 `link` / `unlink` |
| 线协议 | `link`（补全字段）、`unlink`；保留方法 `graft.link.open` / `graft.link.close` |
| 清单 | 可选 `exports.direct: ["render.*"]`：安装审批时展示"这些方法会接受直连"，与代码中的 direct 取交集（同 exports 与 allow 的关系，02 §7.3） |
| 错误码 | 不新增：建链被拒为 E_ACCESS_DENIED，断开为 E_DISCONNECTED，超限为 E_BACKPRESSURE |

体积：A 侧的建链与路由选择、B 侧的链路分发与限额约 1–1.5 KB（min+gzip）。App 核心的预算已接近上限（04 §SDK.2），这部分应作为 SDK 的按需 chunk，只在第一次出现 `direct` 选项或收到 `link` 消息时加载。

## 9. 备选方案

| 方案 | 不选的原因 |
|---|---|
| 不需要被调用方同意，Host 一方决定 | 被调用方失去"只经 Router"这一假设，而它的 check 谓词可能依赖 Host 的逐次策略 |
| 自动直连（调用频率超过阈值时 SDK 自行建链） | 行为难以预测，且与 Host 审计需求冲突；可在 `direct: "prefer"` 的基础上作为后续选项 |
| 双向链路（一条链路两个方向都能调） | 两个方向的作用域与同意各自独立，合在一起使校验与收回更复杂；需要双向时建两条 |
| Host 保留中继能力（链路两端各接 Host 的端口，Host 可随时切回中继） | 又回到经 Host 转发，失去收益 |
| 直连也承载事件 | 见 §1 非目标 |

## 10. 实现前的验证

1. **基准**（02 §9.5 增补）：两 App 间裸 MessageChannel 的空调用往返与 16/64 MiB 克隆、转移，对比 App→Host→App；Host 有 50 ms 长任务时的对比；同站共用进程与各自进程两种部署；1 万次小调用时 Host 主线程的 CPU 时间。若收益与 §2 的估计不符，重新评估是否实现。
2. **e2e**：建链与作用域；作用域外的方法走 Router；B 拒绝时 A 退回 Router；导航、休眠、terminate、收回后的退回与 E_DISCONNECTED；端口被 A 转给第三方 App 时仍只能以 A 的身份、在作用域内调用；debug 模式不建链。三引擎。
3. **新标签页模式与 Tauri**：MessagePort 在窗口之间与自定义协议源之间同样可转移，预期无差别，需各验证一次。
