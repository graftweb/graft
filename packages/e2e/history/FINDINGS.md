# 路径绑定可行性：联合会话历史与跨站沙盒 iframe 实测

本文是 `packages/e2e/history/` 实验的结论。原始数据见 `results/*.jsonl`，逐项矩阵见 `results/raw.md`（`node report.mjs` 生成），复现方法见 README.md。

## 环境

| 列 | 浏览器 | 驱动 | 说明 |
|---|---|---|---|
| chromium / firefox / webkit | Playwright 1.66 自带的 Chromium、Firefox、WebKit（Linux） | Playwright | `page.goBack()` 不走浏览器“后退按钮”的逻辑（见 §8） |
| chrome-webdriver | Chrome for Testing 159（headless） | chromedriver | 有 bfcache；WebDriver Back 同样不经过 Chrome 的历史干预（history manipulation intervention） |
| safari | macOS 27.3 上的 Safari 27.3 | safaridriver | WebDriver Back 即 Safari 自己的后退；点击是真实用户手势 |
| safari-gesture | 同上 | safaridriver | 只有一条（见 §8） |
| ios-26 | iOS 26.0 模拟器（iPhone 17）中的 Safari | safaridriver | 第一版脚本的结果：Xcode 27 没有 Simulator.app，WebDriver 的点击送不到页面，凡是“click”的行无效；同名 key 当时会互相覆盖 |

Host 在 `http://localhost:<port>`，App 在 `http://127.0.0.1:<port>`（跨站）；iframe 的 sandbox 与 `sandboxFor` 一致：`allow-scripts allow-same-origin allow-forms`，不含 `allow-top-navigation`。`history.length` 在 Chromium/WebKit 中比 Firefox 多 1（保留了新标签页最初的 about:blank 条目），所以只比较差值（“adds”行）。

## 结论摘要

1. **“Host 拥有历史”方案可行，所有引擎行为一致**：Host `pushState` + iframe `replaceState` 每个路由恰好 1 个条目、iframe 0 个；Host popstate → postMessage → App `replaceState` + 派发合成 `PopStateEvent`，往返 0.5–5 ms（Safari 1–3 ms），后退、前进、`go(±2)`、浏览器后退按钮、刷新、bfcache 恢复都正确。
2. **iframe 自己产生的条目在多处会“坏掉”**，这是选“Host 拥有历史”的主要理由：移除、移动（`appendChild`，甚至 `moveBefore`）、刷新顶层页后，Chromium/WebKit/Safari 中这些条目变成“死条目”（后退一次没有任何可见变化）或直接丢失；Firefox 则在移除/刷新时直接剪掉。Graft 的 `reload()`（teardown + 新 iframe）与 `hibernate()`（移除 iframe）都会触发这一问题。
3. **iframe 能把顶层后退出 Host 页面（Firefox、WebKit、Safari）**：沙盒不含 `allow-top-navigation` 也挡不住 `history.back()/go(-n)` 越过 iframe 自己的条目，顶层直接回到上一页面，或遍历 Host 自己的 `pushState` 条目。只有 Chromium 会整个忽略这类遍历（连同 `go(-2)` 中属于 iframe 的那一步）。所以 SDK 必须把 `history.back/go/forward` 转给 Host，而且没法阻止恶意 App 绕过（影响仅限用户自己的会话历史）。
4. **除 `pushState` 以外，还有很多导航会在 iframe 里加条目**：`location.hash=`、`<a href="#x">`、`location.assign`、普通链接、表单提交、Host 设置 `iframe.src`、Host 设置 `frames[0].location.href` 都 +1；`location.replace`、`location.reload`、Host 调 `frames[0].location.replace()` 为 0。Graft 冷启动（`/__graft/init?to=` → `location.replace`，及 catch-all → `location.reload`）不产生条目。
5. **Navigation API 可用作“兜底”**：Chromium、Firefox、WebKit、Safari 27.3 的跨站 iframe 都有 `window.navigation`（iOS 26.0 没有）。`navigate` 事件在 iframe 内对 pushState、hash、链接、表单、assign、replace、reload 都触发且 `cancelable`：`preventDefault()` 后 0 条目；“prevent + replaceState”（下称 redirect）0 条目；`intercept()` 仍 +1。遍历（traverse）事件不可取消；Host 设 `iframe.src` 不会在 iframe 中触发 `navigate`。
6. **Safari 的后退按钮会跳过“脚本在没有用户交互时添加的条目”**（Host 和 iframe 都一样），但 iframe 内的点击算作整页的交互：iframe 内点击 → Host 在 1 s、甚至 6 s 后 `pushState`，Safari 的后退仍停在该条目上。所以“Host 拥有历史”不会因为 `pushState` 发生在 Host（而不是被点击的 iframe）而被 Safari 跳过；无交互的程序化 push（例如加载时重定向）会被跳过，这与原生页面一致，SDK 应把它们变成 replace。

## 1. iframe 内 pushState/replaceState 与顶层后退（q1）

| | Chromium | Firefox | WebKit | Safari 27.3 | iOS 26 |
|---|---|---|---|---|---|
| iframe `pushState` | +1 | +1 | +1 | +1 | +1 |
| iframe `replaceState` | 0 | 0 | 0 | 0 | 0 |
| iframe 读到的 `history.length` 等于顶层 | 是 | 是 | 是 | 是 | 是 |
| 顶层 `history.back()` 先遍历 iframe 条目（iframe 收到 popstate 与正确的 state，Host URL 不变，Host 无 popstate） | 是 | 是 | 是 | 是 | 是 |
| 浏览器后退（WebDriver Back） | 遍历（chromedriver） | — | — | **跳过脚本添加的 iframe 条目，直接离开 Host** | 同 Safari |

## 2. 哪些导航新增条目（q2）

| 操作（在 iframe 内，除非注明 Host） | Chromium | Firefox | WebKit | Safari | 是否新文档 |
|---|---|---|---|---|---|
| `location.hash = "x"` | +1 | +1 | +1 | +1 | 否（popstate + hashchange） |
| 点击 `<a href="#x">` | +1 | +1 | +1 | +1 | 否 |
| `location.assign(新 URL)` | +1 | +1 | +1 | +1 | 是 |
| `location.assign(当前 URL)` | 0 | 0 | 0（`navigate` 报 push） | — | 是 |
| 点击普通链接 | +1 | +1 | +1 | +1 | 是 |
| 表单 GET 提交 | +1 | +1 | +1 | +1 | 是 |
| `location.replace` | 0 | 0 | 0 | 0 | 是 |
| `location.reload` | 0 | 0 | 0 | 0 | 是 |
| Host：`iframe.src = 新 URL` | +1 | +1 | +1 | +1 | 是 |
| Host：`iframe.src = 同一 URL` | +1 | **0** | +1 | +1 | 是 |
| Host：`iframe.src = 同一 URL + #h` | +1 | +1 | +1 | — | 否 |
| Host：`frames[0].location.href = 新 URL` | +1 | +1 | +1 | — | 是 |
| Host：`frames[0].location.replace(新 URL)` | 0 | 0 | 0 | 0 | 是 |
| 冷启动：`/__graft/init?to=` → `location.replace` | 0 | 0 | 0 | 0 | — |
| 冷启动：catch-all → `location.reload` | 0 | 0 | 0 | 0 | — |
| iframe 在 Host 加载后才插入 / 写在 Host 初始标记中 | 0 / 0 | 0 / 0 | 0 / 0 | 0 / 0 | — |
| 新标签页直接打开深链接（Host + init） | 只有 1 个 Host 条目，App 位于深路由 | 同 | 同 | 同 | — |

对 Graft 的影响：`AppInstance.navigate(route)` 在 App 不处理时“按路由重载”，现在是 teardown + 新 iframe（0 条目，但旧 iframe 的条目会变死，见 §4）。若改为就地导航，应使用 `contentWindow.location.replace()`（跨域可调用，0 条目），不要设 `iframe.src`。

## 3. iframe 内 history.back()/go(-n) 能否离开 Host（q3）

| | Chromium | Firefox | WebKit | Safari | iOS 26 |
|---|---|---|---|---|---|
| iframe 无自身条目时 `history.back()` | **无反应** | 顶层回到上一页 | 顶层回到上一页 | 顶层回到上一页 | 顶层回到上一页 |
| iframe 有 1 个条目时 `history.go(-2)` | **整个无反应**（iframe 也不动） | 回到上一页 | 回到上一页 | 回到上一页 | 回到上一页 |
| Host 有一个 `pushState` 条目时 iframe `history.back()` / `forward()` | 无反应 | Host popstate，Host URL 变化 | 同 Firefox | 同 Firefox | 同 Firefox |
| sandbox 加上 `allow-top-navigation` 后 `history.back()` | 回到上一页 | 回到上一页 | 回到上一页 | — | — |

即：只有 Chromium 把“沙盒 iframe 不得导航顶层”的限制用在了历史遍历上，而且一旦越界，整个遍历都被丢弃。SDK 包装 `history.back/forward/go` 并转给 Host 是必需的（Chromium 中不转就不会动，其他引擎中不转会让 Host 收到它无法预料的 popstate 或离开页面）。

## 4. 移除、移动 iframe 后的后退（q4）

| | Chromium | Firefox | WebKit | Safari |
|---|---|---|---|---|
| 有 2 个 iframe 条目时移除 iframe：`history.length` | 不变 | **减 2**（条目被剪掉） | 不变 | 不变 |
| 之后顶层 `history.back()` | 前 2 次无任何可见变化（死条目），第 3 次才离开 | 第 1 次即离开 | 同 Chromium | 同 Chromium |
| 浏览器后退 | 同上（chromedriver） | — | — | 直接离开（条目本来就被跳过） |
| 移除后立即挂一个新 iframe，再后退 | 新 iframe 不参与，前 2 次仍是死条目 | 第 1 次即离开 | 同 Chromium | — |
| 有 1 个 iframe 条目时 `appendChild` 移动 iframe | iframe 重新加载；后退直接离开（条目丢失） | 条目被剪掉 | 同 Chromium | — |
| 同上，用 `moveBefore`（保留文档状态） | iframe 保持在 /a/p1，但后退直接离开（条目丢失） | 同 | 不支持 `moveBefore` | — |

结论：只要 iframe 自己在联合历史里有条目，Graft 的休眠、卸载、重载、移动都会破坏后退体验。“Host 拥有历史”让 iframe 永远没有条目，从根本上避开这一类问题。

## 5. “Host pushState + iframe replaceState”（q5）

| | Chromium | Firefox | WebKit | Safari | Chrome (WebDriver) |
|---|---|---|---|---|---|
| 3 个路由新增条目 | 3 | 3 | 3 | 3 | 3 |
| 后退/前进/`go(-2)`/`go(+2)`：Host popstate 携带 `{route, appState}`，App 收到合成 popstate（`isTrusted=false`，state 正确），Host URL 与 App URL 同步 | 是 | 是 | 是 | 是 | 是 |
| Host popstate → App 完成 replaceState + 派发 的耗时 | 0.4–0.8 ms | 1–2 ms | ~1 ms | 1–3 ms | 4–5 ms |
| App 的 `replaceState` 在 iframe 中触发 `navigate`(replace) 事件 | 是 | 是 | 是 | 是 | 是 |
| 同一任务里连续调用 3 次 `history.back()` | 3 次全部生效 | 只生效 2 次 | 只生效 1 次 | 只生效 1 次 | — |
| 浏览器后退/前进 | 正确 | 正确 | 正确 | 见 §8：脚本添加的条目被跳过 | 正确 |
| 顶层刷新后（Host URL 编码了 App 路由）：iframe 显示 Host 给的路由，后退照常 | 是 | 是 | 是 | 是 | 是 |

要点：

- 合成 `PopStateEvent` 之前先 `replaceState(state, "", route)`，这样框架读 `location` / `history.state` 时已是目标值；若只有 hash 不同，还应派发 `HashChangeEvent`（基于 hash 的路由只听 hashchange）。
- App 的 state 对象要原样存在 Host 条目里并在 popstate 时还给 App（SvelteKit 等在 `history.state` 中存索引来计算 delta）。
- 多次 back 的合并各引擎不一致：SDK 应把 App 的 `back/go` 合并成一次 `go(n)`，或等上一次 popstate 到达后再发下一次。
- SDK 自己的 `replaceState` 会触发 App 内 Navigation API 的 `navigate` 事件；SDK 的 navigate 监听器必须识别并放过自己的调用（见 §6 的重入）。

## 6. Navigation API（q6）

| | Chromium | Firefox | WebKit | Safari 27.3 | iOS 26.0 |
|---|---|---|---|---|---|
| Host 与跨站 iframe 都有 `window.navigation` | 是 | 是 | 是 | 是 | **否** |
| iframe 的 `navigation.entries()` | 只含 iframe 自己的同源条目 | 同 | 同 | 同 | — |
| `navigate` 对 pushState / hash / 链接 / 表单 / assign / replace / reload 触发且 cancelable | 是 | 是 | 是 | 是（已测 pushState、hash、链接、表单、assign） | — |
| prevent：`preventDefault()` | 0 条目，不导航 | 同 | 同 | 同 | — |
| redirect：prevent + `replaceState(目标)` | 0 条目，URL 变为目标 | 同 | 同 | 同 | — |
| `intercept()` | 变成同文档导航，但仍 +1 | 同 | 同 | 同 | — |
| redirect 内的 `replaceState` 再次触发 `navigate` | 是（需防重入） | 是 | 否 | 否 | — |
| 遍历（Host 或 iframe 发起的 back）可取消 | 否 | 否 | 否 | — | — |
| Host 设置 `iframe.src` 时 iframe 收到 `navigate` | 否 | 否 | 否 | — | — |

用法建议：SDK 在支持 Navigation API 的环境里监听 `navigate`，把 iframe 中会新增条目的 push 型导航改走 Host：同文档的（hash、未被框架接管的 `<a href="#x">`）用 redirect；跨文档的（普通链接、GET 表单、`location.assign`）先 `preventDefault()`，通知 Host push，再 `location.replace(目标)`（0 条目，§2）。POST 表单的请求体无法用 `location.replace` 重放，只能放行（+1 条目）或提示。iOS 26.0 等不支持的环境，退而在捕获阶段拦截 `<a>` 点击和 `hashchange`，剩余漏网的条目可借 iframe 可读的联合 `history.length` 检测并上报。

## 7. 刷新、bfcache、深链接（q7）

| | Chromium | Firefox | WebKit | Safari | Chrome (WebDriver) |
|---|---|---|---|---|---|
| 有 iframe 条目时刷新顶层：iframe 加载 Host 给的 src（不是 iframe 最后的 URL） | 是，条目失效 | 是，条目被剪掉 | 是，条目失效 | 是 | — |
| 离开 Host 再后退回来：bfcache | 未命中（Playwright） | 未命中 | 未命中 | **命中**，iframe 状态完整 | **命中**，iframe 状态完整 |
| 未命中 bfcache 时 iframe 显示 | Host 给的 src | Host 给的 src | **iframe 离开时的 URL**（WebKit 从会话历史恢复了子 frame） | — | — |
| “Host 拥有历史”下 bfcache 恢复后再后退：Host popstate → App 同步 | — | — | — | 是 | 是 |

要点：Host 必须由自己的 URL 推导 App 路由来创建 iframe（`<运行域>/<route>` 或 `/__graft/init?to=<route>`），并容忍 WebKit 在非 bfcache 返回时把子 frame 恢复到历史中的 URL——在“Host 拥有历史”下二者一致（App 每次都 replaceState 到 Host 记录的路由），不会冲突。bfcache 恢复时（`pageshow.persisted`）无需任何动作。

## 8. 浏览器后退按钮与用户交互（q8）

Safari 的后退（以及 iOS Safari）跳过“没有用户交互时由脚本添加的条目”；Chrome 有类似的 history manipulation intervention（未能自动化验证，见下）。

| Safari 27.3，WebDriver Back | 后退落在该条目上？ |
|---|---|
| Host 脚本 `pushState`（无交互） | 否，直接离开 Host |
| Host 内点击 → Host `pushState` | 是 |
| iframe 脚本 `pushState`（无交互） | 否，直接离开 Host |
| iframe 内点击 → Host 在 1 s 后 `pushState` | 是 |
| iframe 内点击 → Host 在 6 s 后 `pushState` | 是 |
| iframe 内点击 → Host 立即 `pushState` | 用例因 WebDriver 的 “no such window” 失败，未得到数据（预计同上） |
| iframe 内点击 → iframe `pushState` | safaridriver 的 Back 卡住不返回（它等顶层页面加载，而只遍历 iframe 条目不会有加载）。若条目被跳过，顶层会离开 Host 而命令正常返回；因此推断后退停在了 iframe 条目上 |

Chromium 方面：Playwright 的 `goBack` 与 chromedriver 的 Back 都直接按条目遍历，不应用 Chrome 后退按钮的跳过逻辑；Chromium 的用户激活会传播到祖先 frame，iframe 内点击后 Host 的 `pushState` 预计同样不被跳过，但需在真实 Chrome 中手动按后退按钮复核。

## 对设计的建议

- 采用“Host 拥有历史”：iframe 永不向联合历史添加条目。App SDK 把 `pushState` 改为 `replaceState` + 通知 Host（kind=push，带 state）；`replaceState` 同样通知（kind=replace）；Host 在自己的 URL 上 push/replace，state 中保存 `{ appId, route, appState }`。
- Host popstate → 发给 App `{ route, state }` → App SDK `replaceState(state, "", route)`，派发合成 `PopStateEvent`（hash 变化时再派发 `HashChangeEvent`）。
- App 的 `history.back/forward/go` 由 SDK 转给 Host，合并连续调用。不要依赖 sandbox 阻止 App 遍历顶层历史（Firefox/WebKit/Safari 不阻止）。
- 用 Navigation API（有则用）兜底拦截 SDK 包装之外会加条目的导航；无 Navigation API 时拦截链接点击与 hashchange，并用 `history.length` 检测残余条目。
- Host 侧换路由一律用 `contentWindow.location.replace` 或重建 iframe，不设 `iframe.src`。
- 无用户交互的程序化路由变更（加载时重定向、守卫跳转）应作为 replace 交给 Host：Safari 会跳过无交互的 push，Chrome 也可能如此。
- 休眠、卸载、重载、移动 iframe 在该方案下安全（没有 iframe 条目可坏）；Host 只需在重新挂载时用当前 Host URL 推导的路由创建 iframe。

## 未覆盖 / 待复核

- 真实 Chrome 的后退按钮（history manipulation intervention）与 iOS Safari 实机的边缘右滑后退：已人工确认正常（iframe 内有输入后 Host push 的条目不被跳过）；长按后退列表未单独测试。
- iOS 上的点击类用例（模拟器没有窗口，点击送不到页面）与 Navigation API（iOS 26.2+ 待测）。
- Playwright 的 Chromium/Firefox/WebKit 未命中 bfcache（自动化环境所致），bfcache 结论来自 Safari 与 chromedriver。
