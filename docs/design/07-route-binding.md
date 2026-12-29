# 07 · 路由绑定（Route Binding）

> 返回 [设计总览](README.md)

> 状态：**设计 v3.2（已确认，实现中）**。本章依据三项实测：浏览器联合会话历史与跨站沙盒 iframe（Chromium / Firefox / WebKit、Chrome、macOS Safari 27.3、iOS 26.0 模拟器）、App 侧 17 种路由器/模式的兼容性与原型 shim、Host 侧 7 种路由器的适配器。测试见 §15。名称与错误码见附录。

## 0. 决定摘要

1. **Host 拥有历史**。绑定期间 App 的每次路由变化都对应 Host 文档的一个条目；iframe 自己永不向联合会话历史添加条目。实测（§15）：iframe 的条目在 Graft 的 reload、hibernate、移动与 Host 刷新后会变成"死条目"或被剪掉，而 Host push + iframe replace 在所有引擎都是"每个路由恰好 1 个条目"，往返 0.5–5 ms。
2. **App 只声明能否绑定，怎样绑定由 Host 决定**。清单只有 `routing.bindable`；Host 可把 App 绑定到自己的一个路径前缀（路径绑定），或绑定到一个查询参数（参数绑定，一页可有多个）。路径绑定下 App 的查询参数与 Host 声明的参数同名时，App 的参数加前缀（§3）。
3. **App 侧是一个由运行域 SW 注入的历史 shim**（`/__graft/history.js`，在 HTML `<head>` 最前，与 early.js 同法、同 CSP 判定）。它只在清单 `routing.bindable` 时注入、只在 Host 声明绑定时激活。**绑定不依赖 App 引入 SDK**：不用 SDK 的 SPA 与多页站点（MPA，完全支持，§12）都能绑定；SDK 只做增强（自己处理 pop、显式 API）。所测 17 种路由器/模式都不需要逐框架适配器。
4. **同步种子放在 frame name**：Host 在 iframe 文档加载前把 `{ route, state, i, length, host }` 写进 iframe 的 name（`graft:<appId>` 后接种子），shim 在路由器初始化之前同步读取。
5. **通道是窗口级 `history` 消息**（与 hello、diag 并列）：Host 按 e.source + e.origin 校验。shim 在 SDK 连接前后都用它，不转到 Channel（§7.1 给出理由）。消息集：App→Host 的 ready / push / replace / go，Host→App 的 pop / sync，带 seq/ack、滚动位置和虚拟的 index/length。
6. **Host URL 是唯一事实来源**：Host URL → App 路由是确定的映射；App 的上报只是"请求改 Host URL"；冲突时 Host 胜（seq/ack），晚到的文档报告与条目不符时 Host 重发 pop。
7. **Host 路由器经适配器接入**（current / navigate / listen / go + 条目中的 graft 槽），给出纯 History、react-router、vue-router、Next.js、SvelteKit、Angular 的接法；Navigation API 适配器只作可选。
8. Host 侧换 iframe 路由一律用 `contentWindow.location.replace()`（0 条目），不设 `iframe.src`（+1 条目）；没有用户交互的程序化 push 改为 replace（Safari 后退时跳过这类条目）。

## 1. 目标与非目标

**目标**：Mini App 可声明支持路由绑定；Host 决定是否绑定、绑定到自己的路径前缀还是某个查询参数（每个路径前缀、每个参数只绑定一个实例，一页可有多个参数绑定）；Host URL 与 App 路由双向同步；浏览器后退/前进、刷新、直接打开深链接都定位到正确的 App 路由；SPA、常见前端框架与多页站点都无需改造。

**非目标**：同一页面多个 App 同时占用路径（其余 App 用参数绑定或 isolated，§4.3）；拦截恶意 App 的原生历史遍历（§13）；App 自己的 Navigation API 条目语义的完整模拟（§13）；标签页模式下的绑定（App 已拥有自己的标签页 URL）。

## 2. 模型

~~~text
┌──────────────── Host 页面 ────────────────┐            ┌──────── iframe（运行域，跨站沙盒）────────┐
│ Host 路由器（react-router / Next / …）     │            │ <head> 最前：/__graft/history.js（shim）   │
│   ▲ navigate(url, {replace, state:{graft}})│            │   包装 history.pushState/replaceState/go   │
│   │ listen(loc, kind)                      │            │   虚拟 history.length、滚动、导航转换       │
│ HostHistoryAdapter                         │            │   Navigation API 兜底 / 点击拦截            │
│   ▲                                        │  window    │ App 的路由器（不改）                        │
│ 绑定核心（host.bindings）                   │◄─history──►│ App SDK（可选）：onNavigate 接管、显式 API  │
│   URL 映射、seq/ack、限速、槽、种子          │  消息      │                                            │
│ AppInstance（frame.name = 种子）            │            │                                            │
└────────────────────────────────────────────┘            └────────────────────────────────────────────┘
~~~

| 术语 | 含义 |
|---|---|
| 绑定（binding） | Host 页面上的一个路径前缀（路径绑定）或一个查询参数（参数绑定）与一个 App 实例的关联；键为 `path:<前缀>` 或 `param:<参数名>` |
| path / scope | 路径绑定的 Host 侧前缀（如 `/products`）/ App 侧被映射的路由前缀（默认 `/`，Host 的绑定选项） |
| 槽（graft slot） | Host 条目 state 中属于 Graft 的部分：`{ v: 2, b: { <绑定键>: { app, id, route, state?, ref?, scroll?, i } } }`，一个条目可同时带多个绑定的槽 |
| 种子（seed） | Host 写进 frame name、供新文档同步读取的当前条目信息 |
| 虚拟历史 | shim 让 App 看到的历史：pushState 变成本地 replaceState + 通知 Host，遍历来自 Host 的 pop，length/index 来自 Host |

为什么不选"App 拥有历史、Host 镜像 URL"：iframe 条目在 Chromium / WebKit / Safari 中于 iframe 被移除、移动（含 `moveBefore`）、Host 刷新后变成后退无反应的死条目，在 Firefox 中被剪掉；Safari 后退按钮跳过 iframe 中无交互添加的条目、直接离开 Host；Host 路由器看不到这些条目。镜像模式只保留为降级（§10.4）。

## 3. URL 映射

绑定方式由 Host 选择（§4.2）：**路径绑定** `bind: { path }` 把 App 路由映射到 Host 的一个路径前缀之下；**参数绑定** `bind: { param }` 把 App 路由整体编码进 Host 的一个查询参数。两种方式共用同一套规范化、比较与限额（§3.3、§3.5）。

### 3.1 路径绑定

| 方向 | 规则 |
|---|---|
| Host → App | Host pathname 去掉 path 得 rest（`path` 或 `path/` 得 `/`）；App 路由 = `scope ⊕ rest` + App 的 search（§3.2）+ hash（归 App 时） |
| App → Host | 先在 App 自己的 URL 空间规范化（`new URL(route, "https://app.invalid")`，解析 `..`、`%2e%2e`、`.`，源必须不变）；不在 scope 下的路由不映射；Host 路径 = `path ⊕ (路径 − scope)`；search 按 §3.2 合并；拼接后再解析一次，必须仍在 path 之下 |
| 根 | App `/` ↔ Host `path`（`trailingSlash: "never"`，默认）或 `path/`（`"always"`） |

例（path `/products`，hostParams `["lang"]`，当前 Host URL `/products?lang=zh`）：

| App 路由 | Host URL |
|---|---|
| `/` | `/products?lang=zh` |
| `/42/edit?tab=a#x` | `/products/42/edit?lang=zh&tab=a#x` |
| `/中文/` | `/products/%E4%B8%AD%E6%96%87/?lang=zh` |
| `/a%2Fb` | `/products/a%2Fb?lang=zh`（编码的斜杠不解码） |
| `/../admin`、`/%2e%2e/admin` | `/products/admin?lang=zh`（直接拼接 `path + route` 会逃出前缀：URL 解析器把 `/products/../admin` 解析为 `/admin`） |
| `//evil.com`、含 `\` 或控制字符 | 拒绝（与 safeRoute 相同） |
| `/42?lang=en` | `/products/42?lang=zh&app.lang=en`（与 Host 参数同名，加前缀，§3.2） |

scope 不为 `/` 时（scope `/app`）：App `/app/42` ↔ Host `/products/42`；App 去到 scope 外（如 `/login`）时 Host URL 不变，记诊断。

### 3.2 查询参数的归属与前缀

路径绑定下 search 默认属于 App，但 Host 自己也会用一些参数（`lang`、`utm_*`、同页参数绑定的参数）。Host 在 `hostParams` 中声明它们；App 的同名参数不丢弃、不覆盖 Host 的值，而是**加前缀**后与 Host 参数并存：

| 方向 | 规则 |
|---|---|
| App → Host | App 的参数名 n 匹配 hostParams，**或 n 本身以 paramPrefix 开头**时，写成 `paramPrefix + n`；其余原样。当前 Host URL 中匹配 hostParams 的参数原样保留，排在前面；App 的参数按 App 的顺序排在后面 |
| Host → App | 以 paramPrefix 开头的参数去掉**一层**前缀交给 App；匹配 hostParams 的参数不交给 App；其余交给 App |

"以前缀开头也加前缀"使映射可逆：App 参数恰好叫 `app.x` 时写成 `app.app.x`，回到 App 时仍是 `app.x`。例（hostParams `["lang", "utm_*"]`，Host 当前 `?lang=zh&utm_source=m`）：

| App 路由 | Host URL |
|---|---|
| `/42?lang=en&q=1` | `/products/42?lang=zh&utm_source=m&app.lang=en&q=1` |
| `/42?utm_source=x` | `/products/42?lang=zh&utm_source=m&app.utm_source=x` |
| `/42?app.x=1` | `/products/42?lang=zh&utm_source=m&app.app.x=1` |

同页的参数绑定（§3.3）的参数名自动并入路径绑定的 hostParams。参数的名与值保留编码形式拼接，不经 URLSearchParams 重新序列化（它会把 `%20` 改成 `+`）。

~~~ts
interface PathBindOptions extends CommonBindOptions {
  /** Host 路径前缀。 */
  path: string;
  /** "app"（默认）：search 属于 App，hostParams 之外的参数交给 App；"host"：search 属于 Host，App 路由不带 search。 */
  search?: "app" | "host";
  /** Host 自己使用的查询参数名，支持尾部 "*"（"utm_*"）。 */
  hostParams?: string[];
  /** App 参数与 Host 参数冲突时加的前缀，默认 "app."。 */
  paramPrefix?: string;
  trailingSlash?: "never" | "always";
}
interface CommonBindOptions {
  adapter?: HostHistoryAdapter;   // 默认 historyAdapter()
  /** App 侧被映射的路由前缀，默认 "/"。 */
  scope?: string;
  /** "app"：hash 属于 App（路径绑定的默认）；"host"：Host 保留自己的 hash（参数绑定只能是 "host"，App 的 hash 在参数值里）。 */
  hash?: "app" | "host";
  fallback?: "mirror" | "refuse"; // shim 不可用时，默认 "mirror"（§10.4）
  allowLeave?: boolean;           // App 的 go 能否越过本页绑定的条目，默认 false
  title?: boolean;                // 把 App 标题同步到 document.title，默认 false
  filter?(route: string): boolean;
  /** Host 自己的导航到达 App 的方式："pop"（默认）合成 popstate；"reload"：frame 就地 location.replace(route)（§8.4）。 */
  hostNavigation?: "pop" | "reload";
}
~~~

### 3.3 参数绑定

| 方向 | 规则 |
|---|---|
| App → Host | App 路由（规范化后的 path + search + hash，去掉 scope）经 `encodeURIComponent` 成为参数值；App 在根 `/` 时**删除该参数**；Host 的 pathname、其他参数与 hash 不变 |
| Host → App | 参数缺失或为空 = App 根；否则 `decodeURIComponent` 后按 App 路由规范化（同 §3.1 的拒绝规则），不合法时按根处理并诊断 |

例（param `panel`，Host 当前 `/dash?tab=1#top`）：

| App 路由 | Host URL |
|---|---|
| `/` | `/dash?tab=1#top` |
| `/42/edit?tab=a#x` | `/dash?tab=1&panel=%2F42%2Fedit%3Ftab%3Da%23x#top` |

~~~ts
interface ParamBindOptions extends CommonBindOptions {
  /** Host 查询参数名。 */
  param: string;
}
type BindOptions = PathBindOptions | ParamBindOptions;
~~~

### 3.4 编码与比较

- App 上报的路由与 Host 的 location 都是 URL 解析器序列化后的百分号编码形式。**拼接只用编码形式，永不先解码再编码**（参数绑定的参数值是整条路由的 encodeURIComponent，解出来就是编码形式的路由）。
- **比较**（回声抑制、循环防护、槽校验、晚到文档判定）用 `decodePathname`（@graftweb/protocol，与运行域 SW 相同：逐段解码 + NFC）后的 pathname，search 按参数逐项比较，hash 原样比较。URL 解析器不统一 `%e4` / `%E4`、不做 NFC。不这样比较，Host 与 App 会因编码差异互相 replace。
- 启动后第一次上报（`ready`）一律按 replace 处理：吸收运行域 SW 的 `trailingSlash` / `cleanUrls` 重定向。

### 3.5 限额

| 项 | 默认 | 超出时 |
|---|---|---|
| 路由（规范化后） | 2 KiB | 拒绝并诊断 |
| Host URL | 8 KiB | 拒绝并诊断 |
| 每条目 App state（结构化克隆体积，按 Router 的估算） | 内联 64 KiB；64 KiB–1 MiB 溢出到 sessionStorage 旁表（§9.4）；超过 1 MiB 丢弃（App 得到 state null） | 见 §9.4 |
| 种子中的 state | 32 KiB | 种子不带 state（`ref: true`），shim 发 ready 后由 Host 的 sync 补上（路由器初始化时看到 null） |
| push 速率（每绑定） | 令牌桶 10 次/秒、突发 30 | 超出的 push 降为 replace |
| replace 合并 | 100 ms 尾沿 | — |
| `go` 的 delta | 夹到本页的绑定在当前会话中创建、且仍在该方向上的条目数之内 | 越界部分丢弃（`allowLeave` 为 true 时放行） |

浏览器本身对 pushState / replaceState 有频率限制（Safari 约每 10 s 100 次，Chromium / Firefox 约每 10 s 200 次），shim 在 iframe 内的 replaceState 也计入 iframe 自己的配额，所以两侧都合并。

## 4. 绑定表与一页多个 App

### 4.1 唯一性

- 一个页面上：**路径绑定至多一个**，键为规范化的 path；与活动路径绑定的 path 相同、或互为前缀/后代（`/products` 与 `/products/archive`）时报 `E_EXISTS`：嵌套的两个绑定会对同一 URL 都声称拥有，pop 时无法决定交给谁。**参数绑定按参数名唯一**，可以有多个。路径绑定与参数绑定可以共存。冲突的 detail：`{ key, holder: { appId, instanceId } }`。
- 一个实例同时只有一个绑定；keepAlive 实例可先后绑定到不同页面（先 release 再 bind）。
- 绑定跟随 Host 页面组件：挂载时 bind，卸载时 release（不改 Host URL）。绑定可以先于实例 ready：期间 Host URL 的变化只更新 `instance.route` 与种子。

### 4.2 注册

~~~ts
// 挂载时绑定：初始路由由 Host URL 推出，不再传 route
const inst = host.mount("com.acme.products", el, { bind: { path: "/products", hostParams: ["lang"] } });
const side = host.mount("com.acme.chat", el2, { bind: { param: "chat" } });

// 对已有实例
const binding = await host.bindings.bind(inst, { path: "/products", adapter });
binding.release();
~~~

- 绑定核心、URL 映射与默认 historyAdapter 在按需加载的块里（`@graftweb/host/bind`），Host 核心只含接入代码：第一次 `mount({ bind })`、`mount({ history: "isolated" })` 或 `host.bindings.bind` 时加载，与读注册表并行。
- `host.mount({ bind })` 仍同步返回实例；`instance.binding` 在块加载后才有值（实例在建 iframe 之前等它，所以种子不受影响）。绑定失败（`E_EXISTS`、`E_UNSUPPORTED_OPERATION`、选项的 TypeError）不同步抛出，而是实例进入 crashed：`instance.ready` 以原错误码 reject，框架组件走现有的崩溃路径（errorFallback、onCrash、`graft-error`）。
- `host.bindings.bind(instance, opts)` 返回 `Promise<Binding>`；`host.bindings.get(key)` / `list()` 列出本页的绑定。
- `bind` 与 `route` 同时给出、`bind` 与 `history: "isolated"` 同时给出时 `mount` 抛 TypeError。

### 4.3 多个绑定共用 Host 历史

- **条目**：任一 App push → Host push 一个条目，只改该绑定的部分（路径绑定改 pathname 与 App 的参数，参数绑定只改自己的参数）；新条目中其他绑定的槽从当前条目复制。
- **槽**：`state.graft = { v: 2, b: { "path:/products": 槽, "param:chat": 槽 } }`；写一个绑定的槽时保留其他绑定的槽。槽的 `id` 在写入时生成、复制到新条目时保留。
- **遍历**：Host 提交遍历后，每个绑定由 URL 推出自己的路由；只有路由或槽 id 变化的绑定收到 pop，其余不动。
- **go**：App 的 `go(delta)` 夹到本页所有绑定在本会话中创建的条目之内。Host 历史是一条线，App 的后退可能退到另一个 App 的上一个条目，这与用户按浏览器后退的结果相同。
- **isolated**：不需要进入 Host URL 的实例用 `history: "isolated"`（实例选项，同样要求 bindable）：shim 激活，在 iframe 内维护虚拟栈（push 记条目，back/go 在本地遍历并合成 popstate），Host 不写 URL、不建条目，App 内导航不影响浏览器后退。
- 不绑定也不 isolated 的实例保持现状：它们的 iframe 条目进入联合历史，带来 §2 的问题。

## 5. App 侧：历史 shim

### 5.1 注入与激活

- 运行域 SW 在 HTML 响应（`text/html`）的 `<head>` 起始处插入 `<script src="/__graft/history.js"></script>`（多页站点为 `data-mode="mpa"`，由 `routes.mode === "static"` 决定），与 early.js 在同一处改写、共用同一个 HTML 改写函数；同时需要两者时 history.js 在前。只在清单 `routing.bindable: true` 时注入。
- **经典同步脚本，在 App 的任何脚本之前执行**：Solid Router 在模块求值时就调用 replaceState，vue-router、TanStack 在创建 history 时读写 state，npm 引入的 SDK 无法保证先于它们。
- **激活条件**：iframe 的 name 带绑定种子（§6）。没有种子（未绑定、旧 Host、标签页模式）时 shim 立即返回，App 行为与今天完全相同（SDK 的 watchRoute 照常上报）。
- vite-plugin 的开发服务器在发给 App 的每个 HTML 响应里注入同一脚本，不论由哪个中间件渲染（Vite 的 index.html，或框架自己的渲染器，如 React Router 的 framework mode）；Tauri 的协议处理器与 SW 同法注入。
- 源码在 `@graftweb/protocol/history-shim`：`installHistoryShim(window, { mode, seed })`，无副作用；运行域构建时把它打成经典脚本 `/__graft/history.js`，App SDK 的 `@graftweb/app/history` 子入口（§5.2）调用同一个函数。runtime 与 app 都只依赖 protocol，这是两者唯一的共同依赖。
- 体积目标：min+gzip ≤ 5 KB（原型约 350 行；实现中保留 protocol 的消息校验函数、origin 核对、name 虚拟化、isolated、表单拦截、sessionStorage 中的种子与 ack 交接，约 4.4 KB）。

### 5.2 CSP 判定与退化

运行域在 SW、vite-plugin 开发服务器与 Tauri 协议处理器中用同一套规则（`packages/runtime/src/inject.ts`，`tauri-plugin/src/inject.rs`）。看决定 `<script src>` 的指令（`script-src-elem` → `script-src` → `default-src`）：

| 情形 | 做法 |
|---|---|
| 含 `'self'` 且无 `'strict-dynamic'`（Graft 默认生成的策略属此类） | 直接插入同源脚本 |
| 否则，列表里已有 `'nonce-X'` | 标签用 `nonce="X"`，CSP 不改；文档每次相同，照常 ETag / no-cache |
| 否则，iframe 受 CSP Embedded Enforcement 约束（`BootPolicy.embedded`：Host 的 `policy.enforceCsp` 生效时加载器置位，01 §6.3） | 不注入：Host 等不到 `ready`，按 `fallback` 处理并诊断 `history-shim-missing`。原因（Chromium 实测）：frame 带 csp 属性时文档的 CSP 必须 subsume 属性；响应里多出属性没有的 nonce 会被拒（除非属性里本来就有 nonce，Chromium 把 nonce 当作一类比较），多出 hash 或缺少 `'strict-dynamic'` 也会被拒 |
| 否则 | SW 为这次响应生成 128 位 nonce，写进 CSP 头的该指令与注入的标签；这样的响应不带 ETag、`Cache-Control: no-store`（304 会复用旧 nonce）。加入 nonce 会使原本生效的 `'unsafe-inline'` 失效时（列表中没有 nonce、hash 或 `'strict-dynamic'`；CSP 中出现 nonce 即忽略 `'unsafe-inline'`）不注入 |
| App 的 HTML 里另有 `<meta http-equiv="Content-Security-Policy">` 且它拒绝同源脚本 | 不注入。退化：App 若引入了 SDK，SDK 的子入口 `@graftweb/app/history`（作为入口文件的第一条 import）在模块阶段安装同一个 shim——对在模块求值时就改历史的路由器（Solid）不够早，其余路由器可用；没有 SDK 时实例收不到 `ready`，绑定按 §10.4 退化为镜像模式或失败，并诊断 `history-shim-missing` |

**加载页与 csp 属性**（与 shim 无关，先于它）：Grant 后的 script 指令带 nonce、hash 或 `'strict-dynamic'` 时，在 `enforceCsp` 下运行域加载页（`script-src 'self'`）不能 subsume 完整的 csp 属性，首次加载会被拒；只去掉属性中的 nonce / hash / `'strict-dynamic'` 也不行（加载页能过，App 文档被拒）。做法是两段属性：加载阶段 iframe 用去掉 nonce / hash / `'strict-dynamic'` 的属性，`graft.boot.ready` 之后、加载页导航到 App 文档之前换成完整属性（实测属性的变化对 frame 内发起的下一次导航生效）；SW 已有该包时（直达）直接用完整属性；加载页被拒时按 hello 超时以加载阶段的属性重来。隔离不因此削弱。实现：`loaderCsp(required)`（host/src/runtime/csp.ts）从 script-src / script-src-elem / default-src 去掉 nonce、hash、`'strict-dynamic'`（及 `'none'`）并保证有 `'self'`，没有这些时返回 null（默认策略的 App 不受影响）；启动计划冷启动时 `csp` 为加载属性、`appCsp` 为完整属性，直达时 `csp` 为完整属性并带经 `/__graft/init` 的 `fallback` 计划；加载页的 `graft.boot.ready` 在应答之前经 `Runtime.onLoaderReady` 让实例以 `Dom.setCsp(frame, appCsp)` 换属性；hello 重试改用 `fallback ?? plan`。**导航由 Host 发起**：属性的变化来自 Host 页的进程，加载页自己发起的导航来自运行域的进程，Chromium 不保证二者的先后，偶尔导航先到、按加载阶段的属性被拒（`ERR_BLOCKED_BY_CSP`，frame 停在错误页，没有 hello，直到 readyTimeoutMs）。所以加载页在 `graft.boot.ready` 里带上它接下来要去的路径（`BootReady.navigate`），实例换完属性后自己以 `Dom.navigateFrame(frame, origin + navigate)`（`contentWindow.location.replace`，不留历史记录）导航，并答复 `{ navigated: true }`（`BootReadyAnswer`），加载页就不再导航；两者出自同一进程，属性一定先到。旧的加载页不带 `navigate`，Host 照旧只换属性；旧的 Host 答复里没有 `navigated`，加载页照旧自己导航。

### 5.3 机制

| 机制 | 做法 | 依据 |
|---|---|---|
| push | 包装 `history.pushState`：本地 replaceState + 发 `push { route, state, scroll }` | 不包装时 iframe 条目进入联合历史 |
| replace | 本地 replaceState + 发 `replace`；应用 Host 的 pop 时不回发 | vue-router 等在 push 前 replace 当前条目以保存滚动 |
| pop | 收到 Host 的 `pop { route, state, scroll, i, length }`：replaceState(state, "", route) → 派发合成 PopStateEvent → fragment 变化时派发 HashChangeEvent → `scrollRestoration === "auto"` 时恢复滚动 | 所有 History 路由器按真实遍历处理；合成事件 `isTrusted === false`，所测路由器都不检查 |
| back / forward / go | 改为发 `go { delta }`，同一任务内的多次调用合并为一次；`go(0)` 本地 reload | Chromium 中沙盒 iframe 的原生 back 遍历不到 Host 条目（静默无效）；同一任务里连续 3 次 back，Chromium 生效 3 次、Firefox 2 次、WebKit/Safari 1 次 |
| 虚拟 `history.length` | 实例上定义 getter：push 时 `vidx + 1`；Host 每次 push / ready / pop 回传真实 index 与 length（`sync`） | Solid Router 用 `history.length - 1` 作 `_depth`，在 pushState 后同步读取 |
| 滚动 | push 时取"触发导航的最近一次用户输入（≤ 1 s）时"的位置交给 Host 存进离开的条目；pop 后逐帧重试恢复（≤ 30 帧，用户滚轮/触摸/按键即停）；仅 `scrollRestoration === "auto"` | Solid 等先渲染新页面再 pushState；路由器自管滚动（manual）时不插手 |
| 片段导航 | 有 Navigation API：`navigate` 事件（push 且 hashChange）preventDefault → 按 push 处理 + 合成 hashchange + scrollIntoView；没有：捕获阶段拦截 `<a href="#…">` 点击 | 否则 `location.hash =` 与片段链接各 +1 条目 |
| 未被路由器处理的同源链接、`location.assign`、GET 表单 | 有 Navigation API：`navigate` 事件 preventDefault 后以 `navigation.navigate(url, { history: "replace" })` 或 `location.replace` 重做，并按 push 通知；没有：链接点击与 GET 表单的 `submit` 在所有监听器之后（window 冒泡末尾，未被 preventDefault 时）拦截，以 `location.replace` 重做；只有 `location.assign` 与 POST 表单无法拦截（§13） | 这些导航都 +1 条目；`location.replace` 为 0 |
| Navigation API 路由器 | 包装 `navigation.navigate`（push → replace）、`NavigationPrecommitController.prototype.redirect`（`history: "push"` → replace）、`navigation.back/forward`（转给 Host）；跟随遍历的 push 视为 replace；路由器取消 pop 引起的 replace（navigateerror）时发 `go` 撤销 Host 的遍历 | preact-iso navigation-api、Angular `withExperimentalPlatformNavigation` |
| redirect 防重入 | shim 自己的 replaceState 也会触发 `navigate` 事件（Chromium、Firefox），用标志放过 | 实测 |
| 整页导航（MPA、`location.replace` 重做的导航） | 离开前在 iframe 的 sessionStorage 写"本次加载来自 push"标记，新文档启动时报告 push；pop 到另一文档时 `location.replace`，并把最新遍历目标写进 sessionStorage，正在加载的文档会继续导航到它 | Chromium 中卸载前 postMessage 的消息会丢；连续后退时 pop 会送到正在卸载的文档 |
| 漏网的真实条目 | 受信任的 popstate / hashchange（浏览器自己遍历了 iframe 条目）→ 发 `replace { real: true }`，Host URL 跟随；没有 Navigation API 时还用联合 `history.length` 与虚拟值的差检测 | 兜底 |
| 按 state 驱动遍历的路由器 | Host 建的条目里没有 App 的 state（Host 自己的导航 `pop { cause: "host" }`，以及之后遍历回这类条目）。检测到 Next.js（`__next_f` / `__NEXT_DATA__`）或 SvelteKit（`__sveltekit_*` 全局）时，pop 的条目没有 App state 且路径或查询变了，就按整页导航的同一路径 `location.replace`（0 条目；新文档由种子与 ack 接上，路由器初始化时为该条目写的 state 经 replace 上报，Host 存进槽，之后再遍历到它就有路由器认得的 state）；其余路由器照常合成 popstate。有 SDK 的 App 用 `app.onNavigate` 接管时不走这条 | 实测：Next.js 16（静态导出）的 popstate 处理对 state 为 null 的条目直接返回，App 不动；SvelteKit 3 对没有它的 history index 的 state 只更新 URL，之后从这类条目退回它自己建的条目时也不导航 |
| isolated | 种子 mode 为 `isolated`：push 记入 shim 本地的虚拟栈并以 replace 形式上报（只更新 `instance.route`）；back / go 在虚拟栈内遍历、合成 popstate，不发 `go` | Host 不建条目 |
| 无交互的 push | push 消息带 `user`：自上一次 push / pop 以来 App 文档内是否有可信用户输入（pointerdown、keydown、touchstart、click；shim 为滚动已记录输入时间）；Host 结合自己自上一个条目以来的交互判断（§9.5） | Safari 跳过无交互条目 |

shim 修改的全局：`History` 实例的 pushState / replaceState / back / forward / go / length，`navigation.navigate/back/forward`，`NavigationPrecommitController.prototype.redirect`；直接调用 `History.prototype.pushState.call(history, …)` 的代码会绕过（所测路由器都不这样做）。

### 5.4 SDK 的增强（可选）

shim 激活时在 `globalThis.__graftHistory` 上定义一个不可写的接口：

~~~ts
interface GraftHistoryShim {
  readonly v: 1;
  readonly mode: "host" | "isolated";
  readonly bound: boolean;          // mode === "host"
  readonly index: number;           // App 看到的 index / length（Host 的 sync 后更新）
  readonly length: number;
  /**
   * 接管 pop：shim 收到 Host 的 pop 时先 replaceState(state, "", route)（location 与 history.state 与条目一致），
   * 然后调用 fn，而不是派发合成 popstate / hashchange；fn 返回（或 resolve）后照常恢复滚动。
   * traverse 为 false 时只接管 cause "host" 的 pop，后退/前进仍合成 popstate。同时只有一个接管者（后注册的替换先注册的）。
   */
  onPop(fn: (e: { route: string; state: unknown; cause: "traverse" | "host" }) => void | Promise<void>, opts?: { traverse?: boolean }): () => void;
  /** index / length 变化（push、pop、sync）。 */
  onChange(fn: () => void): () => void;
}
~~~

SDK 连接后检测到它（`v === 1`）：

- 关闭自己的 watchRoute（路由由 shim 上报，避免重复）；
- `app.onNavigate(fn, { pop })`：fn 的签名为 `(route, info: { cause: "navigate" | "host" | "traverse", state? })`；同时注册生命周期的 navigate 与 `onPop(…, { traverse: pop })`，带 `{ pop: true }` 时后退/前进也交给 App；
- `app.history`（只读）：`{ bound, mode, index, length }`，未绑定时 `mode` 为 null、index / length 取原生 history；
- `app.context.binding`：welcome.context 的 `{ mode: "path" | "param" | "isolated" } | null`。

未绑定时 SDK 行为不变；`useGraftRouteSync` 等不需要改。App SDK core 的体积预算因此调到 10.5 KB（04 §SDK.2）。

**不带 SDK 的 App 的 ready**：绑定（或 isolated）实例收到 shim 的 `ready` 后，Host 停掉"等 hello、到时重载"的计时；该文档的 frame load 事件之后再过 1 s 仍没有 App 的 hello（SDK 的 `connect()` 在模块求值时就发 hello，早于或接近 load），实例按"无 SDK"进入 ready（`instance.timings` 标出，诊断中 `sdk: false`）；对它的方法调用照常等到超时。有 SDK 的 App 不受影响：hello 先到就走原路径。未绑定的实例仍需要 SDK。

## 6. 同步种子（frame name）

### 6.1 格式

```text
graft:<appId>                         未绑定（现状）
graft:<appId>\n{"v":1,"route":"/42?tab=a","state":…,"i":3,"length":5,"host":"https://erp.example","mode":"host"}
```

- 现有 frame name `graft:<appId>` 保持为前缀（appId 不含换行），种子是换行后的一段 JSON。只用前缀的代码（按名称找 frame、`target="graft:…"`）不受影响。
- 字段：`route`（当前条目对应的 App 路由）、`state`（当前条目的 App state）、`ref`（为 true 时 state 过大或不是纯 JSON、未带）、`i` / `length`（Host 条目的 index 与联合历史长度，供虚拟 length）、`host`（Host 源）、`mode`（`"host"` 绑定 / `"isolated"`）、`seq`（Host 最后发出的 pop 的 seq：没收到过那个 pop 的新文档——多页站点的下一页、Host 以 `location.replace` 换出的文档——从它开始 ack，§7.3）、`titles`（为 true 时 Host 跟随文档标题：shim 观察 `document.title`，以 `title` 消息上报，§7.2）。
- 编解码：`encodeFrameName(appId, seed)` / `decodeFrameName(name)`（@graftweb/protocol）；state 不是纯 JSON（Date、Map、稀疏数组、非有限数）或超过 32 KiB 时自动改为 `ref: true`。
- 上限：整个 name ≤ 40 KiB（state ≤ 32 KiB，见 §3.5）。

### 6.2 时机

- Host 在 iframe 插入文档**之前**设置 name（新建 iframe 时由 `dom.createFrame` 写入），所以新 iframe 的第一个文档读到的是当前条目。
- **之后改 name 属性不一定传给后来的文档**：按现行 HTML 规范，浏览上下文名称只在创建时取自 name 属性。实测（Playwright 1.66）：iframe 加载后再改 `iframe.name`，Chromium 与 WebKit 中浏览上下文名称不变，之后的新文档（`location.replace`、多页导航、App 自己 reload）读到的仍是创建时的种子；只有 Firefox 跟着改。所以：
  - shim 在 iframe 的 sessionStorage 里保存最新的种子（每次 pop / sync 更新 route、state、i、length、seq）；新文档启动时在 name 中的种子与 sessionStorage 中的种子里取 `seq` 较大的一个（相同时取 sessionStorage 的）。name 中的种子只对新 iframe 的第一个文档可靠。
  - Host 仍在每次当前条目变化（push、replace、pop、sync）时整体重写 name（Firefox 与之后新建的 iframe 用得上）；`ready` 后的 `sync` 带 `seq`，ready 的路由与当前条目一致时也带当前条目的 state。
- shim 读种子后：`seed.route` 与当前 location 相同且 `history.state === null` 时，replaceState(seed.state)，路由器初始化时读到它为该条目写过的 state（刷新、深链接到旧条目）。去掉种子时 Solid 刷新后的阻止离开失败，其余路由器会重新播种。
- **App 自己写 `window.name`**（少数库用它跨页传数据）会覆盖种子。对策：
  - shim 在文档启动时读取种子一次并缓存，之后只用缓存与 Host 的 `sync`，不再读 name；
  - shim 把 `window.name` 换成虚拟属性（Window 上的常规属性是实例自有、可配置的访问器）：App 读写的是 shim 保存的值（跨文档时存在 iframe 的 sessionStorage），浏览上下文的真实名称不被改动（已实测：Chromium、Firefox、WebKit 中 `window.name` 都是实例自有、可配置的访问器，重定义后 App 写入只改虚拟值，下一个文档读到的仍是原来的种子）；
  - Host 每次更新 name 时整体重写，不依赖 App 没有改动它；
  - 仍然读不到种子时（重定义不可用，且 App 在上一个文档里改了 name），shim 先不激活；Host 在该 iframe 每次 `load` 后补发一次带完整种子的 `sync`，shim 收到后激活。激活前的 push 会产生真实 iframe 条目，由 §5.3 的"漏网条目"兜底；按 state 缺失处理并诊断（`seed-missing`）。

### 6.3 安全

- name 只含该 App 自己的路由与 state、Host 的 index/length 和 Host 源：都是 App 本来就能得到的信息，不含 Host 的任何其他数据。
- 运行域页面带 `frame-ancestors <runtime.json 的 hosts>`，只有允许的 Host 能嵌入；在其他顶层站点中，运行域的 SW 与缓存按顶层站点分区，App 根本不在那里，伪造种子得不到 App 文档。
- shim 的消息目标源为 `seed.host`，并要求它等于 `location.ancestorOrigins[0]`（Chromium、WebKit 给出真实的源）；没有 ancestorOrigins、或它的条目为 `"null"` 时先读 `/__graft/env.json` 的 hostOrigins 核对，核对前的消息排队（与 early.js 相同）。Firefox 现在也有 ancestorOrigins，但 iframe 带 `referrerpolicy="no-referrer"`（Graft 的 iframe 都是）时按规范把条目遮蔽为 `"null"`，所以 Firefox 中走 env.json 核对。
- App 可把自己的 iframe 导航到外部站点并读出 name：泄露的只是它自己的 state，与 App 主动外发等价。

## 7. 通道与消息

### 7.1 为什么是窗口级消息

- shim 必须在 SDK 连接前工作，且很多绑定的 App 根本没有 SDK；
- 同一条有序通道：push / replace / go 与 pop 的顺序关系不会被 Channel 的建立与重连打乱（多页站点每次导航都换文档、Channel 重建）；
- Host 侧校验方式与 hello、diag 相同（e.source 为该实例的 iframe 窗口、e.origin 为其运行域源），身份不弱于端口；
- 代价：每条消息多一次窗口级结构化克隆，量级与 diag 相同，可忽略。

所以 history 消息始终走窗口级，不转到 Channel。02 §3.1 的"窗口级消息只有 hello 与 diag"改为三种（hello、diag、history）。

### 7.2 消息集

所有消息为 `{ graft: "history", t, … }`。

| 方向 | t | 字段 | 含义 |
|---|---|---|---|
| App → Host | `ready` | route, state, mode, v, ack? | 文档启动（shim 已激活）。Host 回 `sync`；与当前条目不符且有待确认的 pop 时重发 pop（§7.4） |
| App → Host | `push` | route, state, scroll?, user, arrived?, ack | App 新建条目（user：自上一次 push / pop 以来 App 内有无可信用户输入；arrived：整页导航后由新文档报告，user 取离开前文档记录的值） |
| App → Host | `replace` | route, state, real?, ack | 改写当前条目（real：漏网条目被浏览器遍历后的跟随） |
| App → Host | `go` | delta, ack | App 请求遍历（已合并） |
| App → Host | `title` | title | 文档标题（`document.title`）变了，或文档启动时已有标题；只在种子带 `titles` 时发送。同一任务内的变化合并为一条，空标题不报，最长 500 字符。Host 当作实例标题（instance 的 `title` 事件；`bind.title` 时写到 Host 的 `document.title`），所以不用 SDK 的 App 也有标题；用 SDK 的 `app.setTitle` 照常生效 |
| Host → App | `pop` | route, state, scroll?, i, length, seq, cause | 当前条目变了：cause `"traverse"`（后退/前进）或 `"host"`（Host 自己导航到一个改变该绑定路由的新 URL，条目已由 Host 建好） |
| Host → App | `sync` | i, length, state?, seq?, seed? | 回传 index/length；种子未带 state 时补发；shim 读不到种子时带完整种子（§6.2） |

### 7.3 seq / ack

- Host 每发一个 pop，seq + 1；shim 在每条上报中带 `ack` = 它最后应用的 seq；新文档的初值为种子的 `seq`（§6.1）。
- Host 丢弃 `ack < seq` 的 push / replace（它们基于 App 已过时的位置：例如 App 的 push 在途时用户按了后退）。App 应用新 pop 后会再上报与 Host 条目一致的状态，系统收敛到 Host URL。
- `go` 在 Host 有遍历未完成（已发 `history.go`、尚未收到 popstate）时累加，popstate 后再发，避免各引擎合并规则不同。

### 7.4 以条目为准

- 晚到文档：Host 发出 pop 后，若收到的 `ready` 路由与该 pop 不符（多页站点连续后退时，前一个 pop 送到了正在卸载的文档），Host **不**用它覆盖条目，而是重发 pop，最多 3 次。
- 槽一致性：traverse 时若槽的 route 与由 Host URL 推出的路由不同（Host 路由器取消遍历失败、Host 其他代码改写了 history.state、Next.js 重取页面后替换了 state），丢弃槽，按 state 缺失交给 App，并诊断。

### 7.5 Host 侧校验与限速

窗口级 history 消息每实例每秒 ≤ 100 条（超出丢弃并诊断），单条 ≤ 1 MiB（state 另按 §3.5），字段类型不符即丢弃；未绑定实例的 history 消息丢弃。

## 8. 时序

### 8.1 深链接与刷新

~~~mermaid
sequenceDiagram
  participant H as Host 路由器
  participant B as 绑定核心
  participant F as iframe（shim + App）
  H->>B: 页面组件挂载：mount(appId, el, { bind })
  B->>B: adapter.current() → route；槽（刷新时仍在条目中）→ state
  B->>F: 创建 iframe：name = graft:<appId>\n{route, state, i, length, host}；src = <origin>/<route>（或 /__graft/init?to=）
  F->>F: SW 注入的 shim 先执行：读种子、replaceState(state)；然后 App 路由器初始化
  F->>B: history ready { route }
  B->>F: sync { i, length }；ready 路由与当前不同（SW 重定向）→ Host replace
~~~

### 8.2 App 内前进

~~~mermaid
sequenceDiagram
  participant F as App 路由器 + shim
  participant B as 绑定核心
  participant H as Host 路由器
  F->>F: 路由器 pushState(s, "", "/43") → shim：原生 replaceState(s, "", "/43")，虚拟 length + 1
  F->>B: history push { route: "/43", state: s, scroll, ack }
  B->>B: 校验、规范化、限速；无用户交互 → 改为 replace（§9.5）；离开的条目写入 scroll
  B->>H: adapter.navigate("/products/43", { replace: false, state: { graft: 槽 } })
  H-->>B: listen(push, URL = pending) → 自己的回声，忽略
  B->>F: sync { i, length }；更新 frame name
~~~

### 8.3 浏览器后退 / 前进

~~~mermaid
sequenceDiagram
  participant U as 用户
  participant H as Host 路由器
  participant B as 绑定核心
  participant F as shim + App 路由器
  U->>H: 后退（iframe 没有自己的条目，只有 Host 文档的条目变化）
  H->>H: Host 路由器处理遍历；Host 守卫可在此取消（取消时不回调 listen）
  H->>B: listen(loc, "traverse")（提交后）
  B->>B: 槽 route 与 URL 推出的路由一致？不一致 → 丢弃槽
  B->>F: history pop { route, state, scroll, i, length, seq, cause: "traverse" }
  F->>F: replaceState(state, "", route) → 合成 popstate（+ hashchange）→ 恢复滚动
  F-->>B: App 守卫取消（路由器 history.go(-delta) 回滚）→ shim 转为 go { delta } → Host 再遍历回来
~~~

### 8.4 Host 发起的导航与 `instance.navigate`

- Host 路由器建了新条目（Host 菜单链接到 `/products/7`）→ listen(push)，URL ≠ pending → 绑定发 `pop { cause: "host" }`：条目已存在，App 只需原地切换，不再产生条目。SDK 注册了 `onNavigate` 时交给它（路由器 push 被 shim 改写为 replace，上报与当前条目相同 → 无操作），否则 replaceState + 合成 popstate。
- 绑定状态下 `instance.navigate(route, { replace? })` 先 `adapter.navigate(hostUrl)`，再走上面的路径：Host URL 始终先变。
- **按 state 驱动遍历的路由器**不跟随这种 pop：Host 建的条目里没有 App 的 state（槽里没有，合成的 popstate 中 state 为 null）。实测：Next.js 16（静态导出）的 popstate 处理对 state 为 null 的条目直接返回，App 不动；SvelteKit 3 对没有它的 history index 的 state 只更新 URL，之后从这类条目后退到它自己建的条目时也不导航。其余所测路由器与多页站点都正常。两层处理：Next.js 与 SvelteKit 由 shim 自动识别（§5.3），默认设置下零配置可用；对其他同样依赖自己 state 的路由器，Host 有显式开关——绑定选项 `hostNavigation`：`"pop"`（默认，即上面的做法）或 `"reload"`——Host 自己的导航（`instance.navigate`、Host 的链接或路由器导航到绑定之下）不发 pop，而是让 frame 就地 `location.replace(route)`（§9.6，0 条目）；新文档启动时路由器自己为该条目写 state，经 shim 以 replace 上报，Host 存进该条目的槽，于是之后遍历到这个条目、以及从它后退到路由器自己的条目都带着路由器认得的 state。代价是 Host 导航时 App 整页加载（SW 命中缓存时很快）。有 SDK 的 App 仍可用 `app.onNavigate` 接管 `pop { cause: "host" }`。Next.js 与 SvelteKit 不需要设置它（shim 已按 §5.3 处理）；Host 遇到其他不跟随 Host 导航的 App 时设 `hostNavigation: "reload"`。两者不冲突：`"reload"` 下 Host 不发 pop，shim 的自动识别也就不触发；默认 `"pop"` 下，只有 shim 识别出的路由器、且 pop 的条目没有 App state、路径或查询变了时才整页换路由，只有 hash 变化时仍合成 popstate / hashchange。

### 8.5 App 内后退、多页站点、取消

- App 调用 `history.back()` / `go(-2)` / `navigation.back()` → shim 合并后发 `go` → 绑定夹取 delta → `adapter.go`（默认 `window.history.go`）→ 随后的 popstate 按 §8.3 处理。
- 多页站点：链接点击被转为 `location.replace` + sessionStorage 标记 → 新文档发 `push { arrived: true }` → Host push；后退时 shim 对另一文档的 pop 执行 `location.replace`，Host 对晚到文档重发 pop（§7.4）。
- Navigation API 路由器的守卫取消了 pop 引起的 replace → shim 发 `go` 撤销 Host 的遍历（与真实被取消的遍历结果相同）。

## 9. Host 侧

### 9.1 绑定核心的职责

URL 映射（§3）；绑定表（§4）；seq/ack、回声抑制、限速与合并、go 夹取与累加（§7）；条目槽的读写与一致性校验；种子维护（§6）；state 存储与旁表（§9.4）；无交互 push 的降级（§9.5）；就地换路由（§9.6）；诊断与 devtools 事件。

### 9.2 Host 路由器适配器

~~~ts
export interface HostHistoryAdapter {
  /** 当前 Host 位置（编码形式）与条目中的 graft 槽。 */
  current(): HostLocation;
  /** 建条目或替换当前条目；url 为同源路径（路径绑定时以 path 开头）；state 须原样存进条目、遍历时交回。 */
  navigate(url: string, opts: { replace: boolean; state?: GraftEntryState }): void | Promise<void>;
  /**
   * 每次位置变化回调。必须在 Host 路由器提交导航之后（路由器的 after 钩子）：被 Host 守卫取消的导航不回调。
   * 初始导航不回调。kind 无法确定时报 "unknown"（按 traverse 处理）。
   */
  listen(fn: (loc: HostLocation, kind: "traverse" | "push" | "replace" | "unknown") => void): () => void;
  /** 默认 window.history.go(delta)。 */
  go?(delta: number): void;
  /** 能否把槽存进条目；false 时 Graft 只用旁表。 */
  readonly stateful?: boolean;
  /** 释放适配器装的监听与包装；本页最后一个绑定 release 时调用。 */
  dispose?(): void;
}
export interface HostLocation { pathname: string; search: string; hash: string; state?: GraftEntryState }
/** 条目中属于 Graft 的整个对象，适配器原样存取、不解释；键为绑定键（"path:/products"、"param:chat"）。 */
export interface GraftEntryState { v: 2; b: Record<string, GraftSlot> }
export interface GraftSlot { app: string; id: string; route: string; state?: unknown; ref?: string; scroll?: { x: number; y: number }; i: number }
~~~

适配器放在 `@graftweb/host/bind`（按需 chunk）；同一 window 上的 historyAdapter 是单例（多个绑定共用，包装只装一次，dispose 按引用计数）；被别人再次包装时 dispose 不拆掉对方的包装。`@graftweb/host/bind` 另导出 `graftStateOf(state)` / `withGraftState(state, graft)`，供其他路由器的适配器读写条目中的 `graft` 键并保留其他键。

框架相关的放在各框架绑定包的 `/host` 入口中，只接收路由库的对象或函数，不依赖路由库：

| 包 | 函数 |
|---|---|
| `@graftweb/react/host` | `useHostHistoryAdapter({ location, navigationType, navigate, basename? })`（react-router 的 hooks 的值）；`useNextHistoryAdapter({ pathname: usePathname(), searchParams: useSearchParams() })`（Next.js App Router：独立模块，模块顶层以捕获阶段注册 popstate，原生 pushState / replaceState 建条目，Next 重取页面后补回槽） |
| `@graftweb/vue/host` | `useHostHistoryAdapter(router)`（vue-router；同一 router 只包装一次 push / replace，引用计数，setup 结束时 dispose） |
| `@graftweb/svelte/host` | `useHostHistoryAdapter({ goto, afterNavigate, page, popFallbackMs? })`（SvelteKit；浅路由 + persistState，popstate 100 ms 兜底） |

Angular 没有绑定包：Host 指南给出基于 `router.navigateByUrl` 与路由事件的适配器示例。

| Host 路由器 | 建条目 | 监听与区分 | 槽 | Graft 组件的位置 | 实测要点 |
|---|---|---|---|---|---|
| 纯 History（默认 `historyAdapter()`） | `history.pushState({ graft }, "", url)`；replace 合并当前 state | popstate = traverse；包装 `history.pushState/replaceState` 才能看到 Host 代码自己的调用（`observeHostCalls`，默认 true） | `history.state.graft` | 任意；服务器对 `path/**` 回退到 Host 页面 | 三引擎通过 |
| Navigation API（可选 `navigationAdapter()`） | `navigation.navigate(url, { state, history })`，自身 navigate 事件中 intercept | `currententrychange.navigationType` | `currentEntry.getState().graft` | 同上 | 三引擎通过；但在 WebKit 与真实 Safari 27.3 中，traverse 被 preventDefault 后下一次后退会越过目标条目（前进后退列表失步）：Host 要阻止遍历时不要用它 |
| react-router 7 / 8 | `navigate(url, { replace, state: { graft } })` | location effect 中读 `useNavigationType()`（"POP" = traverse），首次渲染不报 | `location.state.graft` | `<Route path="/products/*">` 的元素 | 声明式与 data router 通过；`useBlocker`（仅 data router）取消后退时无回调、历史完好 |
| vue-router 4 / 5 | `router.push({ path, query, hash, state: { graft } })` / `replace` | `router.options.history.listen` 标记 pop，`afterEach`（无 failure）回调；包装 `router.push/replace` 区分 Host 自己的 push 与 replace；`isReady()` 前的初始导航忽略 | `history.state.graft` | `/products/:rest(.*)*` 的组件 | `beforeEach` 返回 false 取消后退时无回调、历史完好 |
| Next.js App Router（16） | **原生** `window.history.pushState({ graft }, "", url)`：同步进 `usePathname/useSearchParams`，**0 个 RSC 请求**，保留 graft 键 | popstate 监听在**模块顶层、捕获阶段**注册（Next 在自己的 popstate 监听里同步渲染）；其余变化（`<Link>`、`router.push`）为 push | `history.state.graft`；popstate 时从 `event.state` 读出缓存，Next 重取页面后条目缺槽时写回 | **`app/products/layout`**（page 返回 null）；放在 `[[...path]]/page` 时 Host 的 `<Link>` 会重挂载页面 | `useParams()` 在原生 push 后停在旧值，只读 `usePathname` / `location`；刷新后遍历到原生条目时 Next 重取页面（2 个 RSC 请求）并替换 state；无守卫 API |
| SvelteKit 3 | 浅路由 `goto(url, { shallow: true, replace, state: { graft }, persistState: true })`（3.x 弃用 pushState/replaceState；不加 persistState 刷新后槽丢失） | `afterNavigate`（"popstate" = traverse）；从浅条目回到最后一次真实导航的条目时不触发，popstate 兜底（100 ms 后 URL 仍未报告则补 traverse） | `page.state.graft` | `src/routes/products/+layout.svelte` | `page.url` / `page.params` 停在最后一次真实导航，只读 `location`；`beforeNavigate` cancel 在 Chromium / WebKit 有效，**Firefox 中不恢复 URL**（由 §7.4 的槽校验兜住） |
| Angular 22 | `router.navigateByUrl(url, { replaceUrl, state: { graft } })` | `NavigationStart.navigationTrigger === "popstate"` = traverse，否则 `getCurrentNavigation().extras.replaceUrl`；`NavigationEnd` 回调 | `history.state.graft` | `{ path: "products", component, children: [{ path: "**", … }] }` | **必须 `withRouterConfig({ canceledNavigationResolution: "computed" })`**：默认 "replace" 时守卫取消的后退把目标条目改写成当前 URL、槽丢失、之后跳步 |

示例（react-router）：

~~~tsx
// <Route path="/products/*" element={<ProductsPage />} />
function ProductsPage() {
  const adapter = useHostHistoryAdapter({ location: useLocation(), navigationType: useNavigationType(), navigate: useNavigate() });
  return <GraftApp appId="com.acme.products" keepAlive bind={{ path: "/products", adapter, hostParams: ["lang"] }} />;
}
~~~

### 9.3 Host 页面的服务器要求

路径绑定时，Host 服务器（或 Host 自己的 SPA 回退）对 `path/**` 都返回 Host 页面；参数绑定没有额外要求；各框架的通配路由写法见 §9.2 表。

### 9.4 state 的存放

- 槽内联在 Host 条目里：App state ≤ 64 KiB 时直接放 `slot.state`。App 侧的 state 可能较大（Next.js 静态导出的树 state），且丢失时 Next 会整页 reload，所以必须原样保存（结构化克隆，不做 JSON 化）。
- 64 KiB–1 MiB：放进 Host 页面 sessionStorage 的旁表，键 `graft:bind:<绑定键>:<slot id>`，槽中只留 `ref`；旁表每绑定 ≤ 200 条、合计 ≤ 4 MiB，LRU。sessionStorage 只存字符串：旁表中的 state 以结构化克隆不变形的部分为限，非 JSON 值（Date、Map）诊断后按 JSON 存。
- 超过 1 MiB 或旁表满：丢弃 state，App 收到 null（Next 会整页 reload iframe 文档：0 条目，体验较慢）。
- 种子中的 state ≤ 32 KiB，更大的由 ready 后的 sync 补发。

### 9.5 无用户交互的 push

Safari 的后退按钮跳过"没有用户交互时由脚本添加的条目"（Host 与 iframe 都一样）；iframe 内的点击算作整页交互：iframe 内点击后，Host 在 1 s、6 s 后的 pushState 都不被跳过。这更接近"自上一个条目以来是否有用户交互"，而不是页面是否曾经有过交互：`navigator.userActivation.hasBeenActive` 是粘性的，页面有过一次交互后永远为 true，之后定时器、守卫重定向之类的无交互 push 仍会建出被跳过的条目。所以：

- shim 在 push 中报告 `user`：自上一次 push / pop 以来，App 文档内是否有可信用户输入（`pointerdown`、`keydown`、`touchstart`、`click`，`isTrusted` 为 true）；整页导航后由新文档报告的 push 取离开前文档记录的值（随 sessionStorage 标记一起传）。
- Host 记录自己自上一个条目以来是否有可信用户输入（Host 文档上同样的监听，包括 Host 自己的导航控件）。
- 两者都没有时，push 降为 replace，并记诊断（`unattended-push`）。
- `ready` 与启动后的第一次上报一律 replace（§3.4）。
- **已在真实浏览器中确认**：真实 Chrome 的后退按钮（Chromium 的 history manipulation intervention）不跳过 iframe 内有输入后 Host push 的条目，即 iframe 内输入在 Chromium 中同样算作用户交互；iOS Safari 实机的边缘滑动后退同样正常。自动化后退不经过这些逻辑，这两项由人工按后退按钮与实机手势确认（§13 第 4 条）。

### 9.6 就地换路由

- 需要让 iframe 去另一个路由而 App 不处理时（`instance.navigate` 未处理的回退、多页站点、shim 未激活的镜像模式），**一律 `frame.contentWindow.location.replace(origin + route)`**：跨源可调用，0 条目，iframe 元素与其他状态保留，新文档重新 hello（现有的"ready 应用整页导航"路径）。不设 `iframe.src`（+1 条目；同一 URL 时 Chromium/WebKit/Safari 也 +1）。
- 现有 `AppInstance.navigate` 的"按路由重载"（teardown + 新 iframe）改为上面的做法。版本切换的 reload 仍然重建 iframe（需要经 `/__graft/init?to=`），在 Host 拥有历史时不留坏条目。

### 9.7 与现有 API 的衔接

| 现有 | 绑定后的行为 |
|---|---|
| `AppInstance.route` | App 当前路由（App 空间），由 Host URL 推出、随上报更新 |
| `instance.on("navigate", fn)` | 保留，回调增加第二个参数 `{ kind: "push" \| "replace" \| "pop", hostUrl }` |
| `instance.navigate(route)` | 未绑定：发 `graft.lifecycle.navigate`，未处理时就地 `location.replace`（§9.6）。绑定：改 Host URL，App 经 `pop { cause: "host" }` 跟随（`hostNavigation: "reload"` 时 frame 就地 `location.replace`，§8.4） |
| 新增 `instance.binding` | 当前绑定或 null（`mount({ bind })` 后在绑定块加载后才有值，§4.2）：`mode`（`"path"` / `"param"`）、`key`、`route`、`hostUrlFor(route)`、`routeFor(url)`、`release()`；`instance.historyMode` 为 `"path" \| "param" \| "isolated" \| null` |
| React / Vue / Svelte 的 `<GraftApp>` / `use:graftApp` | 新增 `bind` 与 `history`；`bind` 与 `route` 或 `history` 同时给出时报 TypeError。挂载时 `mount({ bind })`；选项（JSON 与 adapter 身份）变化时 `host.bindings.bind` 重绑或 release，失败交给 onAppError；卸载时先 release 再休眠或终止 |
| `<graft-app>` | 新增属性 `bind-path` 或 `bind-param`，以及 `bind-host-params`（逗号分隔）、`bind-param-prefix`、`bind-search`、`bind-hash`、`bind-scope`、`bind-trailing-slash`、`bind-fallback`、`bind-host-navigation`、布尔属性 `bind-allow-leave` 与 `bind-title`；`history="isolated"`。默认 historyAdapter，设置 `element.adapter` 即以它重绑。绑定时忽略 `route`；`bind-*` 变化即重绑或释放；元素移除时先 release；绑定失败派发 `graft-error` |
| 休眠 / 恢复 / keepAlive | 绑定保留；iframe 移除时没有 iframe 条目可坏；resume 以当前 Host URL 推出的路由与当前条目的种子创建 iframe |
| reload / 版本更新 | 以当前路由与种子重建；Host 条目不变 |
| 崩溃 / autoRestart | 同上 |
| bfcache | Safari 与 Chrome 命中 bfcache 时 iframe 完整恢复，无需动作；WebKit 未命中时会把子 frame 恢复到历史中的 URL，在本方案下它等于 Host 记录的路由，不冲突 |
| 标签页模式 | 不支持，`bind` 报 `E_UNSUPPORTED_OPERATION` |
| Tauri | 同一模型；协议处理器注入 shim；需验证三种 WebView 的历史行为 |
| vite-plugin 模拟 Host | `graft({ devHost: { bind: "/app" } })`：模拟 Host 挂在 `/__graft/dev/app/**`，开发服务器注入 shim，日志区显示每条 history 消息。它不经 `host.mount`，用 `@graftweb/host/internal` 的 `createBindingController({ appId, instanceId, origin, frame, options, … })`：建 iframe 时写 `frameName()`，插入后 `frameCreated()`，load 时 `frameLoaded()`，router 的 `history` 通道事件交给 `receive(data)` |
| devtools | "Bindings"面板：读 `host.diagnostics().bindings`（§9.8）：绑定键、实例、Host URL ↔ App 路由、可后退/前进的条目数、shim 状态、各诊断的计数、最近 100 条 history 消息（倒序，诊断高亮，可过滤） |

### 9.8 诊断

`host.diagnostics().bindings` 列出本页的绑定与 isolated 实例：

~~~ts
interface BindingDiagnostics {
  key: string;                  // "path:/products" | "param:panel" | "isolated:<instanceId>"
  mode: "path" | "param" | "isolated";
  appId: string; instanceId: string;
  route: string; hostUrl: string;          // isolated 时 hostUrl 为 ""
  shim: "waiting" | "active" | "mirror";   // fallback "refuse" 超时即 release，不再出现在列表里
  seq: number;
  entries: { back: number; forward: number };   // go 可夹到的条目数（本页所有绑定）
  counts: Partial<Record<BindingDiag, number>>;
  messages: BindingLogEntry[];  // 最近 100 条
}
interface BindingLogEntry { at: number; dir: "in" | "out" | "host"; t: string; route?: string; seq?: number; ack?: number; delta?: number; diag?: BindingDiag }
~~~

`dir: "host"` 是 Host 自己的位置变化（t 为 traverse / push / replace / unknown）。`diag` 表示消息被丢弃或被改变（push 降为 replace 时 t 为 "push"、diag 为 "unattended-push"）：

| BindingDiag | 含义 |
|---|---|
| `stale-ack` | ack 落后于 seq 的上报，丢弃（§7.3） |
| `rate-limited` | 超出令牌桶，push 降为 replace（§3.5） |
| `unattended-push` | 无用户交互的 push，降为 replace（§9.5） |
| `out-of-scope` · `filtered` | App 路由不在 scope 下 / 被 `filter` 拒绝，Host URL 不变 |
| `invalid-route` · `too-large` | 不是合法路由（含参数绑定中不合法的参数值，按根处理）/ 超出限额 |
| `state-dropped` | state 超过 1 MiB 或旁表已满，App 得到 null（§9.4） |
| `slot-mismatch` | 遍历后槽的 route 与 URL 推出的不符，丢弃槽（§7.4） |
| `late-document` | 晚到文档的 ready 与条目不符，重发 pop（§7.4） |
| `go-clamped` | App 的 go 越过本页绑定的条目，被夹取 |
| `message-flood` | 每秒超过 100 条 history 消息，丢弃（§7.5） |
| `history-shim-missing` · `seed-missing` | 等不到 shim 的 ready，按 `fallback` 处理 / 文档读不到种子，补发带种子的 sync（§6.2） |
| `host-navigation-failed` | 适配器的 navigate 失败或被 Host 守卫拒绝，App 被拉回 Host URL |

## 10. 清单、协议与兼容

### 10.1 清单

~~~jsonc
{
  "routing": {
    "bindable": true    // 声明支持路由绑定：运行域注入历史 shim（默认 false）
  }
}
~~~

App 只声明能否绑定。是否绑定、绑定到路径还是参数、scope、search 与 hash 的归属、参数前缀都由 Host 在 `bind` 中决定（§3）：同一个 App 在不同 Host、甚至同一 Host 的不同页面上可以有不同的绑定方式。

校验（写入 `ResolvedManifest.routing`，加入 KNOWN）：`routing` 为对象；`bindable` 为布尔；其他键按清单的未知键规则给 warning。放在顶层 `routing` 而不是 `routes`：`routes` 编译进 SW 运行索引，绑定是 Host 侧行为；SW 只需要知道"是否注入"，由启动计划的 BootPolicy 带一个 `history: boolean`（Host 的加载器按 `routing.bindable` 置位），多页站点由 `routes.mode === "static"` 推出。

### 10.2 协议

| 位置 | 变化 |
|---|---|
| 窗口级消息 | 新增 `{ graft: "history", … }`（§7.2）；02 §3.1 的窗口级消息改为 hello、diag、history 三种。类型与形状校验在 @graftweb/protocol：`isHistoryAppMessage` / `isHistoryHostMessage`、`HISTORY_VERSION`、`HISTORY_LIMITS`；Host 的 router 把通过 e.source + e.origin 校验的 history 消息作为通道事件 `history` 交给该实例的绑定，单独限速，不占 hello / diag 的配额 |
| frame name | `graft:<appId>` 后可接换行与种子 JSON（§6） |
| 运行域 | 新文件 `/__graft/history.js`；SW 的 HTML 改写增加 history 注入与按需 nonce；env.json 增加 `caps: ["history"]`（`RUNTIME_CAPS.history`）；BootPolicy 增加 `history: boolean`，Host 的加载器按清单 `routing.bindable` 置位 |
| welcome.context | `binding: { mode: "path" \| "param" \| "isolated" } \| null`（SDK 据此决定是否接管） |
| App SDK | 检测 `globalThis.__graftHistory`，绑定时关闭 watchRoute；`app.onNavigate(fn, { pop: true })`；`app.history`；子入口 `@graftweb/app/history`（CSP 退化路径） |
| `graft.lifecycle.navigate` | 未绑定实例照旧；绑定实例不用它（由 pop 代替） |

### 10.3 兼容矩阵

| 运行域 | Host SDK | 清单 bindable | 结果 |
|---|---|---|---|
| 任意 | 旧 | 任意 | 现状：旧 Host 不写种子，shim 不激活 |
| 旧（无 history.js） | 新 | true | 收不到 ready（Host 等待 readyTimeoutMs 的一半）→ 按 `fallback` 选项：`"mirror"`（默认，§10.4）或 `"refuse"`；诊断 `history-shim-missing` |
| 新 | 新 | false / 缺省 | 不能绑定：`bind` 报 `E_UNSUPPORTED_OPERATION`（`reason: "not-bindable"`；另有 `"tab"`：标签页模式，`"no-history"`：没有页面历史的 Host）；`history: "isolated"` 同样需要 bindable |
| 新 | 新 | true，CSP 允许注入 | 完整绑定，**不需要 SDK** |
| 新 | 新 | true，CSP 拒绝注入 | App 有 SDK 且导入了 `@graftweb/app/history`：绑定（Solid 等在模块求值时改历史的路由器除外）；否则同"旧运行域"一行 |

### 10.4 镜像模式（降级）

shim 不可用时：iframe 拥有条目；Host 对每次路由上报（SDK 的 `graft.app.route`）只做 replace，使地址栏反映 App 路由。得到：深链接、刷新后定位、可复制的 URL。失去：§2 中 iframe 条目的全部问题。没有 SDK 时连路由上报都没有，不能绑定。

## 11. 安全

| 风险 | 对策 |
|---|---|
| App 把 Host URL 改到 path 之外 | §3.1：先在 App 空间规范化，拼接后校验前缀；参数绑定只改自己的参数 |
| 覆盖 Host 的参数或 hash | hostParams 的同名参数加前缀（§3.2），`hash: "host"` |
| 把 Host 路由器引向 `javascript:` 或外部 URL | 适配器只收同源路径；从不写进 innerHTML |
| 超长 URL、超大 state、刷屏历史 | §3.5 的限额、令牌桶与合并 |
| App 用 `go(-n)` 把用户带离 Host | 经 shim 的 go 被夹到本页绑定的条目内（§3.5）。**恶意 App 绕过 shim、调用原生 `history.back/go`**：Firefox / WebKit / Safari 中可以遍历 Host 的历史甚至离开 Host（沙盒不含 allow-top-navigation 也挡不住），Chromium 忽略这类遍历。影响限于用户自己的会话历史，Host 无法阻止，文档注明 |
| 伪造的 history 消息 | e.source + e.origin 校验、限速、字段校验（§7.5）；未绑定实例的消息丢弃 |
| 种子泄露 | §6.3 |
| 误导性路径文字 | 只能出现在 path 之下或自己的参数里；`filter(route)` 钩子可拒绝 |

## 12. 多页站点（MPA）

多页站点与 SPA 一样完全支持：同一套绑定方式、同一组功能项（深链接、push/replace、后退/前进、App 内 back 与 go、刷新、连续后退、滚动恢复）与同样的测试覆盖（三引擎、真实 Safari、iOS 模拟器）。区别只在 App 侧的机制：

- `routes.mode: "static"` 的 App 注入 `data-mode="mpa"` 的 shim；每个文档启动时都由种子激活。
- 同源链接点击与 GET 表单提交转为 `location.replace` + sessionStorage 标记（有 Navigation API 时在 `navigate` 事件中拦截，没有时在 window 冒泡末尾拦截 click 与 submit），新文档启动时报告 `push { arrived: true }`。
- 后退/前进时对另一文档的 pop 执行 `location.replace`，并把最新目标存进 sessionStorage，正在加载的文档会继续导航到它；Host 对晚到文档重发 pop（§7.4）。
- 每次导航与后退都是整页加载（运行域 SW 命中缓存时很快）；滚动位置随 push 存进 Host 条目，新文档加载后恢复。
- `target="_blank"`、下载、跨源链接不处理；POST 表单与没有 Navigation API 时的 `location.assign` 保留原生行为（§13）。

## 13. 已知限制

1. **Navigation API 路由器的遍历语义**：它们看到的是 replace 而不是 traverse。Angular 22 `withExperimentalPlatformNavigation` 的滚动恢复失败（其恢复绑定在 traverse 上）；`navigation.entries()` / `currentEntry.index` / `canGoBack` 只反映 iframe 的单个条目；`navigation.currentEntry.getState()` 中的状态未经 Host 保存（刷新后丢失）。
2. **没有 Navigation API 时**（iOS 26.0 Safari 没有；Safari 27.3、Chromium、Firefox 有）：`location.hash =` 与 `location.assign` 无法拦截（链接与 GET 表单可以），产生真实 iframe 条目，只能兜底让 Host URL 跟随；其中 `location.hash =` 之后的后退在 Firefox / WebKit 中失败。片段链接点击可拦截，不受影响。
3. **POST 表单**：请求体无法用 `location.replace` 重放，任何情况下都保留原生行为（+1 条目）。
4. **Chromium 的真实后退按钮**（history manipulation intervention）：自动化后退不经过它；已在真实 Chrome 中人工确认，iframe 内有输入后 Host push 的条目不被跳过。iOS Safari 实机的边缘滑动后退也已人工确认正常。
5. **恶意 App 的原生遍历**：见 §11。
6. **滚动恢复是近似**：取最近一次用户输入时的位置；键盘与程序化导航取当前位置；路由器自管滚动时不插手。真实 Safari（27.3）中 Solid Router 的 App 后退后不恢复滚动位置（Chromium、Firefox 与 Playwright 的 WebKit 中恢复；shim 在后退后 2 秒内反复设置位置也无效）。
7. **Host 路由器的守卫**：Angular 默认配置会破坏历史（需 `"computed"`）；SvelteKit 在 Firefox 中取消后退不可靠；Next.js App Router 没有守卫；Navigation API 适配器在 WebKit 中不要用于阻止遍历。
8. **CSP 的 meta 策略**拒绝注入且无 SDK 时只能镜像模式。
9. **直接调用 `History.prototype.pushState.call(history, …)`** 的代码绕过 shim（所测路由器都不这样做）。
10. **无交互 push 的判定**（§9.5）依据自动化实测，并已在真实 Chrome 的后退按钮与 iOS Safari 实机的手势后退中确认；规则本身是近似：判定过严会把用户期望的条目变成 replace，过松会建出被跳过的条目。
11. **ready 之后运行域的 SW 丢了包**（浏览器回收、运行域更新）——已处理：iframe 此时带完整的 csp 属性（§5.2），App 自己的整页导航（reload、多页站点的下一页、Host 的 `location.replace`）拿到的是运行域的加载页，在 Chromium 中被拒。实例因此在每次 frame load 时看这次 load 有没有文档宣告（SDK 的 hello、shim 的 `ready` 或 `push { arrived }`；晚于 load 到达的也算）：实例曾 ready、iframe 用两段属性（`enforceCsp` 且脚本策略带 nonce / hash / `'strict-dynamic'`），且这次 load 没有宣告时，readyTimeoutMs 的三分之一后经加载页重建 iframe（启动计划跳过直达），绑定与种子保留。带 SDK 的 App 还要求这次 load 之前其文档已断开 channel。误触发面：这类 App 在自己的 frame 里打开非 HTML 文档（PDF、图片、下载失败页）或 `about:blank` 时，不带 SDK 的会被重建，带 SDK 的在旧文档断开后同样会被重建。默认策略的 App 不受影响。
12. **按 state 驱动遍历的路由器**（Next.js、SvelteKit，§5.3）：不带 SDK 时，Host 自己的导航与遍历到 Host 建的条目都是 App 的整页加载（运行域 SW 命中缓存时很快），而不是原地切换。检测按这两个框架的全局变量，其他同样依赖自己 state 的路由器不在其内：Host 可为它们设 `hostNavigation: "reload"`（§8.4）；有 SDK 的 App 可用 `app.onNavigate(fn, { pop: true })` 自己处理。

## 14. 实施步骤

1. 协议与清单：`routing.bindable` 的类型、校验、Schema 与文档；窗口级 `history` 消息的类型与校验函数；frame name 种子的编码/解码（含上限）；env.json 的 caps。
2. URL 映射纯函数（`@graftweb/host/bind`）：路径与参数两种绑定的 canonicalRoute / toHostUrl / fromHostUrl / sameRoute，含 hostParams 与前缀规则，按运行域路由向量的做法建 JSON 测试向量。
3. 运行域：`/__graft/history.js`（由原型 shim 整理）；SW 的 HTML 改写统一 early 与 history 两种注入，按需 nonce；Tauri 协议处理器与 vite-plugin 同法注入；BootPolicy 增加 `history`。
4. Host 绑定核心：绑定表与唯一性（一个路径绑定 + 多个参数绑定）、多绑定槽、isolated、种子维护（dom.createFrame 写 name、条目变化时更新）、history 消息处理（seq/ack、回声抑制、限速与合并、go 夹取与累加、以条目为准、槽校验）、state 内联与旁表、无交互 push 降级、镜像降级；`host.mount({ bind })`、`host.bindings`、`instance.binding`。
5. 就地换路由：`AppInstance.navigate` 的回退改为 `contentWindow.location.replace`。
6. Host 适配器：historyAdapter（observeHostCalls）、navigationAdapter（可选）；React / Vue / Svelte 的 `useHostHistoryAdapter` 与 `bind` prop；`<graft-app>` 属性；Next / SvelteKit / Angular 的示例与文档要求（layout 放置、persistState、canceledNavigationResolution）。
7. App SDK：检测 shim、关闭 watchRoute、`onNavigate(fn, { pop: true })`、`app.history`、`@graftweb/app/history` 子入口。
8. devtools 面板、`host.diagnostics().bindings`、vite-plugin 模拟 Host 绑定。
9. 文档：附录的名称与错误码、Host 指南"路由绑定"一节、清单指南、各框架示例。

## 15. 测试计划

方案依据的三套实验在 `packages/e2e` 中对真实实现（真实 Host + 真实运行域与 SW 注入的 history.js）运行：

| 套件 | 覆盖 |
|---|---|
| 联合会话历史（Playwright 三引擎 + safaridriver 的 Safari 与 iOS 模拟器 + chromedriver） | 哪些导航加条目、iframe 条目的失效、沙盒与遍历、bfcache、Safari 的无交互跳过；作为浏览器行为回归（引擎升级时重跑），Host 侧换路由与冷启动 0 条目的断言针对真实 Host |
| App 侧路由器兼容（17 种路由器/模式，含 MPA） | 深链接、push/replace、后退/前进、App 内 back 与 go(-2)、刷新、阻止离开、连续后退、滚动、location.hash；无 Navigation API 与逐项消融作为回退路径测试 |
| Host 路由器适配器（7 种接法） | 槽保留、kind 区分、不重挂载、Next RSC 与深链接、Host 守卫 |

另有：URL 映射测试向量（`packages/host/test/bind-url-vectors.json`，单元，含参数绑定与前缀可逆性，其他实现可读同一文件）；一页一个路径绑定加多个参数绑定的条目与遍历；端到端的 seq/ack 竞态（push 在途时后退）、限速与合并、go 夹取、槽不一致、晚到文档重发、state 旁表与超限；isolated；CSP 三种情形（含 Chromium 中 iframe `csp` 属性下带 nonce 的响应 CSP 能否被判定为 subsume）；旧运行域 / 旧 Host 的兼容矩阵；休眠恢复与版本更新后的种子对齐；Tauri 一轮；真实 Safari 与 iOS 模拟器跑代表性子集（有、无 Navigation API 各一轮）；真实 Chrome 后退按钮与 iOS Safari 实机手势后退（人工，已确认）。
