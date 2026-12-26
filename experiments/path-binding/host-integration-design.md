# 路径绑定（Path Binding）· Host 侧集成与 API 设计草案

> 状态：**草案 v2，供评审**。只做设计，不含实现。v2 按 Host 路由器适配器的浏览器实测（Chromium / Firefox / WebKit，各路由器的生产构建）修正了 §4.6、§5，实测结论见 experiments/path-binding/host-adapters/RESULTS.md。依赖两项并行调研的结论（浏览器联合会话历史实测、App 侧框架路由兼容性），文中以"需实测"标出依赖点。
> 术语沿用 docs/design；与现有 API 的对照见 §6。

## 0. 结论摘要

1. **可行，采用"Host 拥有历史"**：绑定期间，App 的每一次路由变化都在 Host 的历史里产生（或替换）一个条目，iframe 自己不向联合会话历史添加任何条目。App SDK 把 iframe 内的 pushState 改写为 replaceState 并上报 `{ route, kind, state }`；Host 在自己的 URL 上 push / replace；Host popstate 时把 `{ route, state }` 发回 App，由 SDK 合成 popstate。这与初步方案一致，本文补全 Host 侧。
2. **Host URL 是唯一事实来源**：Host URL → App 路由是单向的确定映射；App 上报只是"请求 Host 改 URL"，冲突时 Host 胜（序号机制，§4.6）。深链接、刷新、休眠恢复、版本更新都从 Host URL 推出 App 路由。
3. **Host 路由器经适配器接入**：Graft 不直接调 `history.pushState`（会绕过 Host 自己的路由器），而是通过一个 4 个方法的适配器（读当前位置、push/replace、监听变化、可选的 state 槽）。提供原生 History、Navigation API、react-router、vue-router、Next.js App Router、SvelteKit、Angular 的适配器或示例。
4. **每个 Host 路径前缀只绑定一个实例**（绑定表按 base 唯一，嵌套前缀也冲突）；一页多个 App 时只有一个可以占用路径，其余保持现状或用"查询参数槽"扩展（§3.3，非首期）。
5. **显式声明 + 能力协商**：清单 `routing.bindable: true`，且 App SDK 在 hello 的 caps 中带 `route-bind`；两者缺一时 Host 拒绝绑定或退化为"镜像模式"（§9.1），旧 App / 旧 SDK 行为不变。
6. **安全边界清楚**：App 只能改变 Host URL 中 base 之下的路径、它拥有的 search/hash；路由先在 App 自己的 URL 空间里规范化再拼接，拼接后再校验仍在 base 下；长度、state 体积、push 速率都有上限。

## 1. 模型

| 术语 | 含义 |
|---|---|
| 绑定（binding） | Host 页面上一个路径前缀（base）与一个 App 实例之间的关联。绑定存在期间，该实例的路由与 Host URL 双向同步 |
| base | Host 侧的路径前缀，例 `/products`。Host 服务器（或 Host 的 SPA 回退）须对 `/products/**` 都返回 Host 页面 |
| scope | App 侧被映射的路由前缀，默认 `/`（清单 `routing.scope`）。`base + (route − scope)` 即 Host 路径 |
| 条目所有权 | 绑定期间，App 的历史条目全部是 Host 文档的条目；iframe 的会话历史始终只有一个条目（它的初始条目），由 SDK 用 replaceState 改写 |
| 绑定 state | App 为某个条目保存的 history.state，存放在 Host 条目里属于 Graft 的槽中，后退/前进时原样交还 |

~~~text
Host URL:   https://erp.example/products/42/edit?tab=price&lang=zh#notes
            └──── Host 页面 ────┘└ base ┘└── App 拥有 ──────────┘
App 路由:                          /42/edit?tab=price#notes   （lang 由 Host 保留，不给 App）
iframe URL: https://<key>.graftrun.example/42/edit?tab=price#notes
~~~

为什么不选"App 拥有历史、Host 镜像 URL"：iframe 条目在联合历史里，Host 只能 replace 自己当前条目的 URL；Host 刷新后 iframe 的条目丢失、后退直接离开页面；Host 路由器看不到这些条目（它的 idx/position 不变），与 Host 自己的导航拦截、滚动恢复冲突；iframe 被移除（休眠、卸载）时遗留的 iframe 条目行为各引擎不一（需实测）。它保留为旧 SDK 的降级模式（§9.1）。

## 2. URL 映射

### 2.1 规则

| 方向 | 规则 |
|---|---|
| Host → App | Host pathname 去掉 base 得到 rest（`base` 或 `base/` 得 `/`）；App 路由 = `scope⊕rest + search' + hash'`。search' = Host search 去掉 Host 保留的参数；hash' 见 §2.2 |
| App → Host | 先把 App 路由在 App 自己的 URL 空间里规范化（解析 `..`、`.`、百分号编码，见 §2.3）；不在 scope 下的路由不映射；Host 路径 = `base⊕(path − scope)`，search = App search ∪ Host 保留参数，hash 见 §2.2；拼接结果再解析一次，必须仍在 base 之下 |
| 根路径 | App 路由 `/` ↔ Host `base`（`trailingSlash: "never"`，默认）或 `base/`（`"always"`）；只影响根，其余路径的尾斜杠原样保留（App 的 `trailingSlash` / `cleanUrls` 由运行域 SW 决定，见 §2.4） |

例（base `/products`，scope `/`，保留参数 `lang`）：

| App 路由 | Host URL（当前 Host URL 为 `/products?lang=zh`） |
|---|---|
| `/` | `/products?lang=zh` |
| `/42/edit?tab=a#x` | `/products/42/edit?tab=a&lang=zh#x` |
| `/中文/` | `/products/%E4%B8%AD%E6%96%87/?lang=zh` |
| `/a%2Fb` | `/products/a%2Fb?lang=zh`（编码的斜杠不解码，仍是一个段） |
| `/../admin`、`/%2e%2e/admin` | `/products/admin?lang=zh`（在 App 空间先解析，逃不出 base） |
| `//evil.com`、含 `\` 或控制字符 | 拒绝（与 safeRoute 相同的规则） |
| `/42?lang=en` | `/products/42?lang=zh`（App 不能覆盖 Host 保留的参数） |

scope 不为 `/` 的例：scope `/app`、base `/products`：App `/app/42` ↔ Host `/products/42`；App 去到 `/login`（scope 外）时 Host URL 不变，绑定发出 `outOfScope` 诊断（App 常见的登录重定向不应污染 Host URL）。

### 2.2 search 与 hash 的归属

~~~ts
interface BindingUrlOptions {
  /**
   * "app"（默认）：Host search 整体属于 App，keep 列出的参数除外（Host 自己的 lang、utm_* 之类）。
   * "host"：search 属于 Host，App 路由不带 search（App 的 search 变化不写进 Host URL，只在 iframe 内）。
   */
  search?: "app" | "host";
  /** search 为 "app" 时 Host 保留、不交给 App、App 也不能改的参数名；支持尾部 "*"（"utm_*"）。 */
  keep?: string[];
  /** "app"（默认）：hash 属于 App；"host"：Host 保留自己的 hash，App 的 hash 只在 iframe 内。 */
  hash?: "app" | "host";
}
~~~

- 不提供"App search 放在 Host 的一个参数里（`?_r=/42`）"作为默认：URL 难看，且与 Host 服务器端的查询参数语义冲突。作为一页多 App 的扩展（§3.3）。
- 保留参数用 URLSearchParams 合并会改变编码（`%20` → `+`）。比较 search 时按参数逐项比较，不按字符串，避免"上报 → 改写 → 再上报"的循环。

### 2.3 编码与规范化

- App 上报的路由来自 iframe 的 `location.pathname + search + hash`，已是 URL 解析器序列化后的百分号编码形式；Host 的 `location` 同样是编码形式。**拼接只用编码形式，永不先解码再编码**（否则 `%2F`、`%25` 会变义）。
- 规范化 = `new URL(route, "https://app.invalid")` 后取 pathname/search/hash，要求源不变（挡掉 `//host`、`/\host`），再按 §2.1 拼接，再 `new URL(hostPath, location.origin)` 校验仍在 base 下。
- **比较**（判断"是否同一路由"、回声抑制、循环防护）用 `decodePathname`（@graftweb/protocol，与运行域 SW 相同：逐段解码 + NFC）后的 pathname，加按参数比较的 search 与原样 hash。原因：URL 解析器不统一百分号的大小写（`%e4` 与 `%E4` 原样保留），也不做 NFC；不这样比较，Host 与 App 会因编码差异互相 replace。
- 不能解码的路径（孤立的 `%`）：Host → App 原样交给 App（SW 会回 400/404，与直接访问一致）；App → Host 拒绝并诊断。

### 2.4 与运行域路由规则对齐

- 深链接首次加载时，iframe 以映射出的路由直达（或 `/__graft/init?to=`），SW 按清单 routes 解析；若 SW 301 重定向（`trailingSlash`、`cleanUrls`），App 实际落在另一个路由上。**App 启动后的第一次上报一律按 replace 处理**（`initial: true`），Host 用规范后的 URL 替换当前条目，不新增条目。
- `routes.mode: "static"`（多页站点）也能绑定：每次整页导航是一个新文档，SDK 在新文档启动时上报 `kind: "push"`（前一文档在离开前把导航标记为 push，§8.3）。但多页站点的后退需要 iframe 重新加载对应页面（App 不处理 navigate → Host 按路由重载 iframe，现有回退路径），体验较慢；文档中说明。

### 2.5 安全限制

| 风险 | 对策 |
|---|---|
| App 把 Host URL 改到 base 之外（`..`、`//`、编码的点段） | §2.3：先在 App 空间规范化，拼接后再校验前缀；不在 base 下即拒绝 |
| 注入 Host 保留参数（`?lang=`、`?token=`）或 Host 的 hash | keep 列表与 `hash: "host"`：App 的值被丢弃，Host 的值始终覆盖 |
| 把 Host 路由器引向 `javascript:` / 外部 URL | 适配器只接收以 base 开头的同源路径字符串；Graft 从不把路由写进 innerHTML |
| 超长 URL、超大 state 拖垮 Host（或触发服务器 414） | 路由 ≤ 2 KiB（规范化后），Host URL ≤ 8 KiB，state ≤ 64 KiB（与快照上限相同，按 Router 的克隆体积估算），超限拒绝并诊断 |
| 高频 push 刷屏历史、耗尽浏览器的 history API 配额 | 每个绑定一个令牌桶：push 10 次/秒、突发 30，超出改为 replace；replace 以 100 ms 合并为一次（尾沿）。浏览器自身对 pushState/replaceState 有频率限制（Safari 约每 10 s 100 次，Chromium / Firefox 约每 10 s 200 次，超出抛错或忽略；需实测），iframe 内 SDK 的 replaceState 也计入 iframe 自己的配额，所以 SDK 侧同样要合并 |
| App 用 `history.go(-n)` 把用户带离 Host 页面 | `graft.app.history` 的 delta 被夹到"本绑定在当前会话中创建且仍在后退方向上的条目数"之内；更远的后退由 Host 决定（`allowLeave` 选项，默认 false） |
| URL 中出现误导性文字（钓鱼式路径） | 只能出现在 base 之下，与 App 在 iframe 内能显示的文字同等；Host 若在意，可用 `filter(route)` 钩子拒绝 |
| 绑定 state 中的数据被 Host 读取 | Host 本来就是信任域；state 仍只交给同一绑定的同一 App（按 appId 校验槽） |

## 3. "Host 每个路径唯一"

### 3.1 绑定表

- Host 维护一张绑定表：键为规范化的 base。新绑定的 base 与任何活动绑定的 base 相同、或是其前缀/后代（`/products` 与 `/products/archive`），报 `E_EXISTS`（detail: `{ base, holder: { appId, instanceId } }`）。理由：嵌套的两个绑定会对同一个 Host URL 都声称拥有，pop 时无法确定交给谁。
- 一个实例同时只能有一个绑定；同一个 keepAlive 实例可以先后绑定到不同 Host 页面（先 release 再 bind）。
- 绑定的生命周期跟随 Host 页面组件：组件挂载时 bind，卸载时 release。release 不改 Host URL（Host 正在离开该页面）。
- 绑定可以先于实例 ready：bind 时实例在 loading / hibernated，Host URL 的变化只更新 `instance.route` 与待交付的 state；ready 时若 App 路由不同，补发一次 `navigate(kind: "replace")`。

### 3.2 注册方式

两种入口，等价：

~~~ts
// 1. 挂载时直接绑定（常用）：初始路由由 Host URL 推出，不要再传 route
const inst = host.mount("com.acme.products", el, {
  bind: { base: "/products", adapter: historyAdapter(), keep: ["lang"] },
});

// 2. 对已有实例绑定 / 解绑
const binding = host.bindings.bind(inst, { base: "/products", adapter });
binding.release();
~~~

### 3.3 一页多个 App

- 只有一个实例可以绑定该页面的 base。其余实例：
  - 不绑定（现状）：它们的 SDK 照常 push，条目进入联合历史，后退会先在它们的 iframe 里后退——与今天的行为相同。
  - **建议新增 `history: "isolated"`**（实例选项，不需要清单声明，SDK 有 `route-bind` 能力即可）：SDK 同样把 push 改为 replace，但 Host 不写 URL、不建条目。App 内导航不再影响浏览器后退，适合侧栏、面板类 App。
- 扩展（非首期）：**查询参数槽**——`bind: { param: "panel" }` 把 App 路由整体编码进 Host 的一个查询参数（`/inbox?panel=%2Fthread%2F7`）。唯一性按 (base, param) 计。这样一页可以有多个绑定，但 URL 可读性差、长度受限，等有需求再做。

## 4. 时序

### 4.1 深链接（直接访问 `/products/42?tab=a`）

~~~mermaid
sequenceDiagram
  participant U as 浏览器
  participant H as Host 页面 / Host 路由器
  participant B as Graft 绑定
  participant F as iframe（App）
  U->>H: GET /products/42?tab=a（Host 服务器对 /products/** 回 Host 页面）
  H->>B: 页面组件挂载：mount(appId, el, { bind: { base: "/products" } })
  B->>B: adapter.current() → route "/42?tab=a"，state = Host 条目中的 Graft 槽（刷新时仍在）
  B->>F: iframe src = <origin>/42?tab=a（或 /__graft/init?to=…）；welcome.context: { route, routeState, history: "host" }
  F->>B: SDK：graft.app.route { route: 实际路由, kind: "replace", initial: true }
  B->>H: 与当前 URL 相同则无操作；不同（SW 301 等）则 adapter.navigate(url, { replace: true })
~~~

### 4.2 App 内前进（用户点 App 里的链接）

~~~mermaid
sequenceDiagram
  participant F as App 路由器 + SDK
  participant B as Graft 绑定
  participant H as Host 路由器
  F->>F: 路由器调用 pushState(s, "", "/43")；SDK 改为原生 replaceState(s, "", "/43")
  F->>B: graft.app.route { route: "/43", kind: "push", state: s, ack: hseq }
  B->>B: 校验、规范化、限速；记 pending = "/products/43"
  B->>H: adapter.navigate("/products/43", { replace: false, state: { graft: { app, route, state: s } } })
  H-->>B: listen 回调（push，URL = pending）→ 识别为自己的回声，忽略
~~~

### 4.3 浏览器后退 / 前进

~~~mermaid
sequenceDiagram
  participant U as 用户
  participant H as Host 路由器
  participant B as Graft 绑定
  participant F as App SDK + 路由器
  U->>H: 后退（iframe 没有自己的条目，只有 Host 文档的条目变化）
  H->>H: Host popstate → Host 路由器更新位置（页面组件保持挂载）
  H->>B: listen(loc, "pop")
  B->>F: graft.lifecycle.navigate { route: "/42", kind: "pop", state: s42, seq: ++hseq }
  F->>F: SDK：原生 replaceState(s42, "", "/42")，派发合成 PopStateEvent(state: s42)
  F->>F: 路由器按后退处理（读 history.state 的 idx/position 计算 delta）
  F-->>B: 路由器可能再 replaceState（保存滚动等）→ kind "replace"，作用于当前条目，合并
~~~

### 4.4 Host 发起的导航（Host 菜单里的链接指向 `/products/7`，或 Host 代码调用 `instance.navigate`）

- Host 路由器 push 了新条目 → listen(loc, "push")，URL ≠ pending → 绑定发 `navigate { route: "/7", kind: "replace", seq }`：**条目已经由 Host 建好，App 只需原地切到该路由，不得再产生条目**。SDK 优先调用已注册的 `onNavigate`（路由器适配器，其内部 push 会被 SDK 改写为 replace 并上报；上报与当前 URL 相同 → 无操作），否则 replaceState + 合成 popstate。
- 绑定状态下 `instance.navigate(route, { replace? })` 不直接发给 App，而是先 `adapter.navigate(hostUrl)`，再走上面的路径。Host URL 始终先变。

### 4.5 App 调用 history.back() / go(n)

- SDK 代理 `history.back/forward/go`，发 `graft.app.history { delta }`；绑定检查 delta 范围（§2.5）后调用 `adapter.go(delta)`（默认 `window.history.go`，任何 Host 路由器都会把随后的 popstate 当作普通后退）。
- 即使 SDK 没有代理成功，iframe 里的 `history.back()` 遍历的也是联合历史；由于 iframe 没有自己的条目，效果同样是 Host 后退（需实测：沙盒 iframe 是否允许遍历影响顶层文档，以及各引擎差异）。
- 路由器的"阻止离开"（react-router useBlocker、vue-router 的 beforeEach 取消）常以 `history.go(±1)` 撤销 pop：经上面的代理，会在 Host 上前进一步，绑定再发一次 pop，最终一致。顺序依赖序号（§4.6）。

### 4.6 竞态与序号

- 绑定为每次 Host→App 的 navigate 分配递增的 `seq`；SDK 在每次上报中带 `ack` = 它最后处理的 seq。
- 绑定丢弃 `ack < 当前 seq` 的 push/replace 上报（它们基于 App 已经过时的位置；典型：App 的 push 在途时用户按了后退）。App 处理完新的 navigate 后会再上报一次与 Host URL 一致的路由，系统收敛到 Host URL。
- 回声抑制：绑定记住自己发起的 adapter.navigate 的目标 URL（pending，按 §2.3 比较），listen 收到相同 URL 的 push/replace 时忽略一次。
- 同一 seq 期间 App 的多次 replace 合并为一次（§2.5）。
- **槽的一致性校验**：traverse 时若槽的 `route` 与由 Host URL 推出的路由不同，丢弃槽，按 state 缺失交给 App（`state: null`），并记诊断。实测中会出现错位槽的情形：SvelteKit 在 Firefox 中取消后退失败（URL 已到目标条目，page.state 仍是原条目的）、Next.js 重取页面后用自己的 state 替换条目、Host 其他代码改写 history.state。

## 5. Host 路由器适配器

### 5.1 接口

~~~ts
/** Graft 与 Host 自己的路由器之间的唯一接口。Host 的路由器拥有历史，Graft 只通过它读写。 */
export interface HostHistoryAdapter {
  /** 当前 Host 位置：编码形式的 pathname / search / hash，及 Graft 槽里的 state（没有为 undefined）。 */
  current(): HostLocation;
  /** 建一个新条目或替换当前条目；url 为同源绝对路径（以 base 开头）。state 为 Graft 槽，适配器须原样存进条目、pop 时交回。 */
  navigate(url: string, opts: { replace: boolean; state?: GraftEntryState }): void | Promise<void>;
  /**
   * 位置每次变化都回调，kind 说明原因：traverse（后退/前进）、push、replace；无法区分时报 "unknown"（Graft 按 traverse 处理）。
   * 必须在 Host 路由器提交导航之后回调（路由器的 after 钩子），被 Host 守卫取消的导航不回调：只听原生 popstate 会在取消前先报 traverse。
   * 初始导航不回调。
   */
  listen(fn: (loc: HostLocation, kind: "traverse" | "push" | "replace" | "unknown") => void): () => void;
  /** 默认 window.history.go(delta)。 */
  go?(delta: number): void;
  /** 适配器能否把 state 存进条目并在 pop 时交回；false 时 Graft 用会话内的旁表（§5.3）。 */
  readonly stateful?: boolean;
}

export interface HostLocation { pathname: string; search: string; hash: string; state?: GraftEntryState }

/** Host 条目中属于 Graft 的槽（放在 Host 路由器允许的用户 state 里，键 "graft"）。 */
export interface GraftEntryState { v: 1; app: string; route: string; state?: unknown; n: number }
~~~

设计取舍：

- **为什么要适配器而不是直接改 window.history**：Host 路由器（react-router、vue-router、Next、Angular）在 history.state 里存自己的键（idx、position、`__NA`、navigationId…），并在 popstate 时依赖它们。Graft 直接 pushState 会让 Host 路由器看到"没有自己键的条目"，各自的处理不同（重置索引、整页刷新、忽略）。经路由器自己的 API 建条目，Host 的导航守卫、滚动恢复、过渡动画也照常工作。
- `n`：本绑定在本会话中创建条目的序号，用于 §2.5 的 delta 夹取与 devtools。
- 适配器放在 `@graftweb/host/bind`（按需 chunk，Host 核心不增加体积）；默认 historyAdapter，Navigation API 适配器为可选（见 §5.2 的 WebKit 问题）；框架相关的放在各框架绑定包里，**不依赖**具体路由库，只接收路由库的对象或函数（与 App 侧 `useGraftRouteSync` 的做法相同）。

### 5.2 各路由器

| Host 路由器 | 建条目 | 监听与区分 | state 槽 | Graft 组件的位置 | 实测要点 |
|---|---|---|---|---|---|
| 纯 History（默认 `historyAdapter()`） | `history.pushState({ graft }, "", url)`；replace 合并当前 state | popstate = traverse；包装 `history.pushState/replaceState` 才能看到 Host 代码自己的调用（`observeHostCalls`，默认 true） | `history.state.graft` | 任意；服务器对 `base/**` 回退到 Host 页面 | 三引擎全部通过 |
| Navigation API（可选 `navigationAdapter()`） | `navigation.navigate(url, { state, history })`，自身 navigate 事件中 intercept | `currententrychange.navigationType` | `navigation.currentEntry.getState().graft` | 同上 | 三引擎都已提供 Navigation API 且通过；但 **WebKit 中 traverse 的 preventDefault() 会让前进后退列表失步**（下一次后退跳过一个条目），Host 用它阻止遍历时不要选这个适配器 |
| react-router 7 / 8 | `navigate(url, { replace, state: { graft } })` | location 变化的 effect 中读 `useNavigationType()`，"POP" = traverse；首次渲染不报 | `location.state.graft` | `<Route path="/products/*">` 的元素 | 声明式与 data router 都通过；`useBlocker`（仅 data router）取消后退时无回调、历史完好 |
| vue-router 4 / 5 | `router.push({ path, query, hash, state: { graft } })` / `replace` | `router.options.history.listen` 标记 pop，`afterEach`（无 failure）回调；包装 `router.push/replace` 才能区分 Host 自己的 push 与 replace；`isReady()` 之前的初始导航忽略 | `history.state.graft`（vue-router 合并用户 state） | `/products/:rest(.*)*` 的组件 | 通过；`beforeEach` 返回 false 取消后退时无回调、历史完好 |
| Next.js App Router（16） | **原生** `window.history.pushState({ graft }, "", url)`：Next 把它同步进 `usePathname/useSearchParams`，**0 个 RSC 请求**，并保留 state 中的 graft | popstate 监听**在模块顶层、捕获阶段注册**（Next 在自己的 popstate 监听里同步渲染，晚注册的会排在 pathname effect 之后）；其余变化（`<Link>`、`router.push`）为 push | `history.state.graft`；popstate 时从 `event.state` 读出并缓存，Next 重取页面后条目里缺槽时写回 | **`app/products/layout`**（page 返回 null）：放在 `[[...path]]/page` 中时 Host 的 `<Link>` 导航会重挂载页面 | `useParams()` 在原生 push 后停留在旧值，只读 `usePathname` / `location`；刷新后遍历到原生条目，Next 重取页面（2 个 RSC 请求）并用自己的 state 替换条目，槽由适配器写回；无守卫 API |
| SvelteKit 3 | 浅路由 `goto(url, { shallow: true, replace, state: { graft }, persistState: true })`（3.x 中 pushState/replaceState 已弃用；不加 persistState 刷新后槽丢失） | `afterNavigate`（type "popstate" = traverse）；从浅条目回到最后一次真实导航的条目时**不触发**，popstate 兜底（100 ms 后 URL 仍不是最后报告的则补 traverse） | `page.state.graft` | `src/routes/products/+layout.svelte` | `page.url` / `page.params` 停留在最后一次真实导航，只读 `location`；`beforeNavigate` cancel 在 Chromium / WebKit 有效，**Firefox 中不恢复 URL**（稳定复现，靠 §4.6 的槽校验兜住） |
| Angular 22 | `router.navigateByUrl(url, { replaceUrl, state: { graft } })` | `NavigationStart.navigationTrigger === "popstate"` = traverse，否则 `getCurrentNavigation().extras.replaceUrl`；`NavigationEnd` 回调 | `history.state.graft`（与 navigationId 合并） | `{ path: "products", component, children: [{ path: "**", … }] }` | 子路由复用组件；**必须 `withRouterConfig({ canceledNavigationResolution: "computed" })`**：默认 "replace" 时守卫取消的后退把目标条目改写成当前 URL、槽丢失、之后跳步（三引擎） |

示例（react-router，Host 页面）：

~~~tsx
import { GraftApp, useHostHistoryAdapter } from "@graftweb/react";
import { useLocation, useNavigate, useNavigationType } from "react-router";

// <Route path="/products/*" element={<ProductsPage />} />
function ProductsPage() {
  const adapter = useHostHistoryAdapter({ location: useLocation(), navigationType: useNavigationType(), navigate: useNavigate() });
  return <GraftApp appId="com.acme.products" keepAlive bind={{ base: "/products", adapter, keep: ["lang"] }} />;
}
~~~

示例（无框架）：

~~~ts
import { historyAdapter } from "@graftweb/host/bind";
host.mount("com.acme.products", document.getElementById("app")!, { bind: { base: "/products", adapter: historyAdapter() } });
~~~

示例（Angular，示意）：

~~~ts
const adapter: HostHistoryAdapter = {
  current: () => ({ ...splitUrl(location), state: history.state?.graft }),
  navigate: (url, o) => router.navigateByUrl(url, { replaceUrl: o.replace, state: { graft: o.state } }).then(() => {}),
  listen: (fn) => {
    let trigger: "traverse" | "push" | "replace" = "push";
    const sub = router.events.subscribe((e) => {
      if (e instanceof NavigationStart) trigger = e.navigationTrigger === "popstate" ? "traverse" : "push";
      if (e instanceof NavigationEnd) fn({ ...splitUrl(location), state: history.state?.graft }, trigger);
    });
    return () => sub.unsubscribe();
  },
  stateful: true,
};
~~~

### 5.3 state 无法存进条目时

实测中被测的 7 种接法都能把槽存进条目并在遍历时交回（Next.js 需在它重取页面后写回），旁表只作兜底：适配器 `stateful: false`（或某路由器丢弃用户键）时，绑定把 App state 存在 Host 页面 `sessionStorage` 的旁表中，键为 `graft:bind:<base>:<条目指纹>`，条目指纹优先用 Host 路由器自己的条目 key（react-router `location.key`、Navigation API `entry.key`），没有时用"路由 + 本会话出现次数"近似。旁表有上限（每绑定 200 条、总计 2 MiB，LRU）。近似指纹在同一路由多次出现时可能交还错误的 state；App 路由器对 state 缺失或错位的容忍度由 App 侧调研给出，SDK 对 state 为 null 的 pop 仍派发 popstate。

## 6. 与现有 API 的衔接

| 现有 | 绑定后的行为 |
|---|---|
| `AppInstance.route` | 仍是 App 当前路由（App 空间）。绑定时由 Host URL 推出，App 上报后更新 |
| `instance.on("navigate", fn)` | 保留；回调增加第二个参数 `{ kind: "push" \| "replace" \| "pop", hostUrl?: string }`（只加参数，兼容） |
| `instance.navigate(route)` | 未绑定：不变。绑定：改 Host URL（push，`{ replace: true }` 时 replace），App 随后以 kind "replace" 跟随（§4.4）；返回的 Promise 在 App 处理后 resolve |
| 新增 `instance.binding` | 当前绑定或 null；`binding.base / hostUrlFor(route) / routeFor(url) / release()` |
| React `<GraftApp route onRouteChange>` | 新增 `bind` prop；与 `route` 同时给出时报错（受控路由与绑定是两种模式）；`onRouteChange` 照常触发 |
| Vue `<GraftApp>` / Svelte `use:graftApp` | 同上：`bind` prop / 参数 |
| `<graft-app>` 元素 | 新增属性 `bind-base`、`bind-keep`（逗号分隔）、`bind-search`、`bind-hash`；默认 historyAdapter；`element.adapter = …` 可换。`route` 属性在绑定时忽略并警告 |
| 休眠 / 恢复（hibernate、LRU、keepAlive） | 绑定保留，iframe 移除；期间 Host URL 变化只更新 `instance.route`。resume 以当前 Host URL 对应的路由直达，welcome.context 带当前条目的 `routeState`。休眠前 iframe 没有自己的条目，移除 iframe 不影响联合历史（这正是 Host 拥有历史的好处） |
| `reload()` / 版本更新（`update: "reload"`） | 以当前路由重建，Host 条目不变；`routeState` 同上 |
| 崩溃 / autoRestart | Host URL 不变；重启后按 Host URL 定位 |
| `prefetchOnly` / `park` | 可以先绑定后加载；resume 时按 Host URL |
| 标签页模式 `host.openTab` | 不支持绑定（App 在自己的标签页里拥有自己的 URL），`bind` 报 `E_UNSUPPORTED_OPERATION`；context.history 为 "own"，SDK 不改写 push |
| Tauri | 相同模型：Host 页面在 WebView 中，iframe 为 `graft://<key>`；没有地址栏，但鼠标侧键、触控板手势、Tauri deep-link 插件都走 Host 的历史与路由。需实测 WebView2 / WKWebView / WebKitGTK 中自定义协议 iframe 的联合历史行为与历史干预策略 |
| vite-plugin 模拟 Host | 新增 `graft({ devHost: { bind: "/app" } })`：模拟 Host 页面挂在 `/__graft/dev/app/**`（dev server 对该前缀回退到模拟 Host），用 historyAdapter 绑定，日志区显示每次 push/replace/pop 与 seq，可在开发时测试后退、前进、深链接、刷新 |
| devtools | 新增"Bindings"面板：base、实例、当前 Host URL ↔ App 路由、本会话创建的条目数、最近 100 次历史操作（kind、seq、被合并/限速/过时丢弃/越界拒绝的原因） |
| `host.diagnostics()` | `bindings: { base, instanceId, entries, dropped }[]` |

## 7. 清单字段

~~~jsonc
{
  "routing": {
    "bindable": true,          // 声明支持路径绑定（默认 false）
    "scope": "/",              // 映射的 App 路由前缀（默认 "/"）
    "search": true,            // App 的 search 是路由的一部分（默认 true）；false 时 Host 可按 search: "host" 处理
    "hash": true               // App 的 hash 是路由的一部分（默认 true）
  }
}
~~~

校验（`validateManifest`，写入 `ResolvedManifest.routing`，加入 KNOWN）：

| 字段 | 规则 | issue |
|---|---|---|
| `routing` | 对象 | type |
| `routing.bindable` | 布尔 | type |
| `routing.scope` | 以 `/` 开头、不以 `//` 开头、无 `\`、无控制字符、无点段，≤ 256 字符；尾斜杠去掉（`/` 除外） | type / scope |
| `routing.search` / `routing.hash` | 布尔 | type |
| `routing.bindable` 且 `routes.mode === "static"` | warning：多页站点的后退需要重载 iframe | static-binding |
| `routing.scope` 被 `routes.exclude` 覆盖 | warning：scope 下的导航不会落到 SPA fallback | scope-excluded |

- 放在新的顶层 `routing` 而不是 `routes` 中：`routes` 编译进 SW 的运行索引（CompiledRoutes），绑定是 Host 侧行为，SW 不需要知道。
- `bindable` 是声明而不是能力：真正能否绑定还要看 SDK 能力（§8.1）。安装审批界面可展示"此 App 可绑定 Host 路径"。
- JSON Schema（`packages/protocol/src/manifest/schema.ts`）与 `docs/guide/manifest.md` 同步增加。

## 8. 协议扩展与向后兼容

### 8.1 能力协商

- `CAPS.routeBind = "route-bind"`：新 SDK 在 hello 的 caps 中带它，新 Host 在 welcome 的 `host.caps` 中带它。
- welcome.context 新增：
  - `history: "own" | "host" | "isolated"`：SDK 据此决定是否改写 push（own = 现状）。
  - `routeState?: unknown`：当前条目的 App state（深链接刷新、resume、reload 时）。
- 绑定或解除绑定发生在 App 运行期间时，Host 以 `graft.context` 事件下发新的 `history`，SDK 切换模式（切到 host 时不追溯已有的 iframe 条目，只影响之后的导航）。

### 8.2 消息

| 消息 | 现状 | 扩展 |
|---|---|---|
| `graft.app.route`（App → Host 调用） | 参数为 `route: string` | 参数可为 `RouteReport`：`{ route, kind: "push" \| "replace" \| "pop", state?, ack?: number, initial?: boolean }`；字符串等价于 `{ route, kind: "replace" }`。kind "pop" 只在 SDK 发现一次非它合成的 popstate（漏网的 iframe 条目，§9.2）时出现 |
| `graft.app.history`（新，App → Host） | — | `{ delta: number }`；返回 `{ ok: boolean }`（越界为 false，不抛错） |
| `graft.lifecycle.navigate`（Host → App，可等待事件） | 载荷 `{ route }`，应答 `{ route, handled: true }` | 载荷增加 `kind?: "push" \| "replace" \| "pop"`、`state?`、`seq?`。缺省 kind = "push"（与现状语义相同：App 自己导航）。应答不变 |
| `graft.context`（Host → App 事件） | 上下文更新 | 可带 `history`、`routeState` |

App SDK 的 `onNavigate` 钩子签名扩展为 `(route, info: { kind, state }) => …`（多一个参数，旧适配器不受影响）。kind 为 "pop" 时 SDK 默认不调用钩子，而是 replaceState + 合成 popstate（让路由器走自己的后退逻辑）；App 可用 `app.onNavigate(fn, { pop: true })` 接管。

### 8.3 SDK 侧（只列 Host 依赖的契约，细节归 App 侧设计）

1. `history: "host"` 时：pushState → 原生 replaceState + 上报 push；replaceState → 原生 replaceState + 上报 replace（合并）；back/forward/go → `graft.app.history`。
2. 收到 kind "pop" / "replace" 的 navigate：原生 replaceState(state, "", route)，pop 时派发合成 PopStateEvent（route 的 hash 与原 hash 不同时再派发 HashChangeEvent），然后应答 handled。
3. 每次上报带 `ack` = 最后处理的 seq。
4. 拦截会产生 iframe 条目的非 History API 导航：hash 链接与 `location.hash =`、同源整页导航（MPA）、表单提交。可用 Navigation API 的 `navigate` 事件时用它（取消后改为 replace 语义），否则拦截 `<a>` 点击；整页导航用 `location.replace`，并在 sessionStorage 中留一个标记，让新文档启动时上报 kind "push"。
5. 第一次上报带 `initial: true`。

### 8.4 兼容矩阵

| App SDK | Host SDK | 清单 bindable | 结果 |
|---|---|---|---|
| 旧 | 旧 | — | 现状 |
| 新 | 旧 | 任意 | 旧 Host 不发 `history`，SDK 保持 own；旧 Host 把 RouteReport 对象当作非字符串忽略 → **新 SDK 只在 welcome caps 含 route-bind 时发对象形式**，否则仍发字符串 |
| 旧 | 新 | false / 缺省 | 不能绑定：`bind` 报 `E_UNSUPPORTED_OPERATION`（detail: `{ reason: "not-bindable" }`） |
| 旧 | 新 | true（新清单、旧 SDK 打包） | 按 Host 选项 `fallback`：`"mirror"`（默认，§9.1，警告）或 `"refuse"`（报错，detail: `{ reason: "sdk-too-old" }`） |
| 新 | 新 | false / 缺省 | 不能绑定（同上，reason "not-bindable"）；`history: "isolated"` 可用 |
| 新 | 新 | true | 完整绑定 |
| 不用 SDK | 新 | 任意 | 不能绑定（没有上报通道）；reason "no-sdk" |

检查发生在 App 的文档 hello 之后（caps 只有那时才知道）：`bind` 先登记，文档连接时若能力不足，绑定转为 mirror 或失败（触发 binding 的 `error` 事件），不阻塞挂载。

## 9. 降级与失败

### 9.1 镜像模式（mirror）

旧 SDK（只上报字符串路由、会真的 pushState）时：iframe 拥有条目；Host 对每次上报做 replace（不 push），使 Host URL 始终反映 App 当前路由；后退由浏览器在 iframe 条目中遍历，App 上报新路由后 Host 再 replace。得到：深链接、刷新后定位、地址栏可复制。失去：Host 刷新后后退直接离开页面、Host 路由器的条目索引与真实历史不符、休眠/卸载时的遗留 iframe 条目（行为以实测为准）。

### 9.2 漏网的 iframe 条目

SDK 没能拦截的导航（老浏览器上的 `location.hash =`、第三方脚本）仍会在 iframe 里留下条目。用户后退时先遍历它：Host 收不到 popstate，SDK 收到一次非它合成的 popstate，上报 kind "pop"；绑定以 replace 把 Host URL 改到对应路由。结果正确但多一步后退，devtools 记为 stray。

### 9.3 Host 路由器离开页面

pop 到 base 之外的 URL：Host 路由器卸载页面组件，绑定 release（不发 navigate），实例按 keepAlive 休眠或终止——与今天卸载组件相同。

### 9.4 历史干预

Chromium 会让"文档未获得用户激活时添加的条目"在后退时被跳过。用户激活从 iframe 向祖先文档传播，所以 App 内点击引起的 push 一般不受影响；但 App 无交互的程序化 push（例如定时重定向）建出的 Host 条目可能被跳过。这与普通 SPA 的行为一致，不做特殊处理；需实测跨站沙盒 iframe 中的激活传播是否满足该策略。

## 10. 需实测 / 待定

| # | 问题 | 影响 |
|---|---|---|
| 1 | iframe 只 replaceState、Host push 时联合历史是否确实零额外条目；Graft 冷启动（init?to= → reload）、直达、iframe 重建是否产生条目 | 方案前提 |
| 2 | Host popstate → postMessage → iframe replaceState + 合成 popstate 的时延与顺序；连续快速后退时是否丢步 | §4.3、§4.6 |
| 3 | 沙盒 iframe 中 `history.back()` 能否遍历到 Host 条目 | §4.5 的兜底 |
| 4 | 各引擎 pushState/replaceState 频率限制的确切数值与表现 | §2.5 的限速参数 |
| 5 | ~~Next.js 原生 pushState 是否保留用户 state 键；SvelteKit 浅路由 pop 时的事件；vue-router / Angular 合并用户 state 的方式~~ 已实测，结论并入 §5.2 | §5.2 的适配器 |
| 6 | 各 App 路由器对"合成 popstate + 原 state"的兼容性，对 state 缺失/错位的容忍 | §5.3 旁表是否够用 |
| 7 | Navigation API 在跨站 iframe 中拦截 hash/整页导航的可用性 | §8.3 第 4 条 |
| 8 | Tauri 三种 WebView 中自定义协议 iframe 的联合历史 | §6 Tauri |
| 9 | bfcache：Host 页面从 bfcache 恢复时 iframe 文档状态与绑定是否一致（pageshow persisted 时绑定是否需要重新对齐） | 建议 pageshow 时以 Host URL 发一次 replace |

开放问题（需决策）：

1. 绑定的 Host 页面标题：是否默认把 `app.setTitle` 同步到 `document.title`？建议提供 `title: true | (appTitle) => string` 选项，默认 false（Host 往往有自己的标题规则）。
2. `allowLeave`：是否允许 App 的 `history.go(-n)` 越过本绑定创建的条目？建议默认 false。
3. 查询参数槽（§3.3）与 `history: "isolated"` 是否进入首期。建议 isolated 进入首期（实现成本低，解决一页多 App 的后退干扰），参数槽延后。

## 11. 实施步骤（建议顺序，不含排期）

1. 协议：`CAPS.routeBind`、RouteReport、`graft.app.history`、navigate 载荷与 context 字段；清单 `routing` 的类型、校验、Schema、文档。
2. 映射纯函数（`@graftweb/host/bind`）：canonicalRoute / toHostUrl / fromHostUrl / sameRoute，与运行域路由向量同法建 JSON 测试向量（编码、点段、尾斜杠、保留参数、越界）。
3. 绑定核心：绑定表与唯一性、seq/ack、回声抑制、限速与合并、旁表、mirror 降级；`host.mount({ bind })`、`host.bindings`、`instance.binding`。
4. App SDK 的 `history: "host" | "isolated"` 模式（按 App 侧调研结论）。
5. 适配器：history、navigation；React / Vue / Svelte 的 `useHostHistoryAdapter` 与 `bind` prop；`<graft-app>` 属性；Next / SvelteKit / Angular 示例。
6. e2e（三引擎，跨站）：深链接、App push/replace、后退/前进、Host 发起导航、App back/go、阻止离开、刷新、休眠恢复、版本更新、竞态（push 在途时后退）、越界与限速、旧 SDK 的 mirror 与拒绝；Safari / iOS 真机复核关键用例；Tauri 一次。
7. devtools 面板、vite-plugin 模拟 Host 绑定、指南文档（Host 指南的"路径绑定"一节、App 清单字段、各框架示例）。
