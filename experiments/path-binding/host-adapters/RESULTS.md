# Host 路由器适配器实测结果

环境：Playwright 1.66.1，Chromium 161、Firefox 162、WebKit（Safari 27.2 内核），Linux 无头。各 Host 页面均为生产构建
（Next 为 `next build && next start`，SvelteKit 为 adapter-node 构建后 `vite preview`，Angular 为 `ng build`）。
版本：react-router 7.18.8（另以 8.5.5 复测）、vue-router 4.6.5（另以 5.7.7 复测）、Next.js 16.5.3、SvelteKit 3.7.0 / Svelte 5.63、Angular 22.3。

用例（`tests/adapters.spec.mjs`，每个目标 × 三引擎）：载入 `/products/1` → 经适配器 push `/products/2`、push `/products/3`、
replace `/products/3?x=1#h`（各带 graft 槽）→ 后退 ×2、前进 ×2 → 点 Host 自己的链接到 `/products/9` → 后退 → 刷新 →
后退 → 前进 → 打开守卫后后退（应停留）→ 关闭守卫后后退、前进。每步记录 URL、槽、listen 回调（kind）、页面组件挂载次数与 iframe 元素标记、Next 的 RSC 请求。

## 1. 总表

| 适配器 | 槽保留 / pop 取回 | traverse/push/replace 区分 | 子路径变化不重挂载（iframe 不重建） | 刷新后深链接与槽 | 守卫阻止后退 |
|---|---|---|---|---|---|
| 纯 History（`history.state.graft`，包装 push/replaceState 以看到 Host 自己的调用） | ✅ 三引擎 | ✅（popstate = traverse） | ✅ | ✅ | — 无守卫概念 |
| Navigation API（`navigation.navigate` + intercept，state 在 `currentEntry.getState()`） | ✅ 三引擎（三引擎都已提供 Navigation API） | ✅（`currententrychange.navigationType`） | ✅ | ✅ | Chromium / Firefox ✅；**WebKit ❌**：traverse 的 `preventDefault()` 后 URL 不变，但下一次后退跳过一个条目（前进后退列表与当前条目失步） |
| react-router 7 声明式（`navigate(url, { replace, state: { graft } })`，`useNavigationType()`） | ✅ `location.state.graft` | ✅ | ✅ | ✅ | — useBlocker 只在 data router 中可用 |
| react-router 7 data router | ✅ | ✅ | ✅ | ✅ | ✅ `useBlocker`：URL 恢复、无 listen 回调、历史完好（三引擎） |
| vue-router 4（`router.push({ path, query, hash, state: { graft } })`，`history.listen` 标记 pop + `afterEach`） | ✅（vue-router 把用户 state 合并进 history.state） | ✅（push/replace 须包装 router.push/replace 才能区分 Host 自己的调用；初始导航须忽略） | ✅ | ✅ | ✅ `beforeEach` 返回 false：URL 恢复、无回调、历史完好（三引擎） |
| Next.js App Router（原生 `history.pushState`） | ✅，**但**刷新后遍历到原生条目时 Next 重取页面并用自己的 state 替换条目，graft 槽被丢弃 → 适配器在 popstate 时从 `event.state` 读槽并写回（已验证） | ✅，**但** popstate 监听必须在模块加载时（Next 水合之前）注册：Next 在自己的 popstate 监听里同步渲染，晚注册的监听排在 pathname effect 之后 | ✅ 只要 Graft 组件放在 `app/products/layout`；放在 `[[...path]]/page` 时 Host 的 `<Link>` 导航会重挂载页面 | ✅ 深链接可刷新；原生 push/replace/遍历 **0 个 RSC 请求**；刷新后遍历到原生条目有 2 个 RSC 请求（页面重挂载，layout 保留） | — App Router 无守卫 API |
| SvelteKit 3（浅路由 `goto(url, { shallow: true, state: { graft }, replace, persistState: true })`） | ✅ `page.state.graft`；刷新后仍在需要 `persistState: true` | ✅ 大部分来自 `afterNavigate`；**但**从浅条目回到最后一次真实导航的条目时不触发 afterNavigate（SvelteKit 认为没有导航），需 popstate 兜底（100 ms 后 URL 仍未报告则补 traverse） | ✅ | ✅ | Chromium / WebKit ✅ `beforeNavigate` cancel；**Firefox ❌**（稳定复现）：URL 停在目标条目、`page.state` 仍是原条目的，兜底回调以错位的槽报告 traverse |
| Angular 22（`navigateByUrl(url, { replaceUrl, state: { graft } })`，`NavigationStart.navigationTrigger`） | ✅（Router 把 navigationId、页序号合并进同一 history.state） | ✅（replace 由 `getCurrentNavigation().extras.replaceUrl` 得出） | ✅（`**` 子路由复用组件） | ✅ | 默认 `canceledNavigationResolution: "replace"` **❌**：被取消的后退把目标条目的 URL 改写成当前 URL、槽丢失，之后的后退跳过一步（三引擎）；`"computed"` ✅ |

react-router 8.5.5、vue-router 5.7.7 以同一适配器复测，三引擎结果与上表相同。

## 2. 对设计草案的修正

1. **适配器的 listen 必须在 Host 路由器"提交"之后回调**（react-router 的 location effect、vue-router afterEach、Angular NavigationEnd、SvelteKit afterNavigate）。这样被守卫取消的遍历不产生回调，Graft 也就不会叫 App 后退——除 SvelteKit + Firefox 外全部如此。只听原生 popstate 的实现会在取消前先发出 pop。
2. **槽里的 `route` 用作一致性校验**：Graft 核心收到 traverse 时，若槽的 route 与由 URL 推出的路由不同（SvelteKit + Firefox 取消失败、Next 重取后的空槽、Host 其他代码改写 state），丢弃槽、按 state 缺失处理（App 收到 `state: null` 的 pop），并记诊断。原草案的 GraftEntryState 已有 route 字段，这里给它明确用途。
3. **Next.js**：
   - 建条目用原生 `history.pushState`（已证实不发 RSC 请求），Graft 组件放在 `app/<base>/layout`，page 返回 null；
   - `useParams()` 在原生 push 之后停留在旧值（树未变），Host 代码只能读 `usePathname/useSearchParams` 或 `location`；
   - popstate 监听在模块顶层注册（捕获阶段），在 popstate 时从 `event.state` 取槽并缓存，Next 重取后 state 中缺槽时写回；
   - 刷新后遍历到原生条目会重取页面（2 个 RSC 请求），layout 不重挂载，iframe 不受影响。
4. **SvelteKit**：用 `goto(..., { shallow: true, persistState: true })`（3.x 中 pushState/replaceState 已弃用）；`page.url` / `page.params` 停留在最后一次真实导航，适配器读 `location`；回到真实导航条目需 popstate 兜底；Firefox 上守卫取消不可靠，文档注明。
5. **Angular**：适配器文档要求 `withRouterConfig({ canceledNavigationResolution: "computed" })`；默认值下 Host 守卫取消后退会破坏历史（与 Graft 无关，但绑定会把它放大为 App 状态错乱）。
6. **Navigation API 适配器**：三引擎都可用，但 WebKit 中取消 traverse 会让前进后退列表失步。Host 不在 Navigation API 中阻止遍历时没有问题；草案中"不可用时退回 historyAdapter"改为"默认 historyAdapter，Navigation API 适配器为可选"。
7. **vue-router**：push/replace 的区分需要包装 `router.push/replace`；初始导航的 afterEach 必须忽略（否则报告一次多余的 push）。
8. **纯 History**：Host 自己直接调用 `history.pushState` 时，适配器只有包装 pushState/replaceState 才能看到；不包装就只能看到 popstate。草案的 historyAdapter 增加 `observeHostCalls`（默认 true）。
9. 所有被测路由器在子路径变化时都不重挂载通配路由下的组件（Next 需放在 layout），"iframe 不重建"的前提成立。

## 3. 复现

见 README.md。每个目录是一个最小 Host 页面与它的适配器：

| 目录 | 适配器源码 |
|---|---|
| plain | `plain/main.js`：historyAdapter、navigationAdapter |
| react-router | `react-router/src/adapter.js`：useHostHistoryAdapter |
| vue-router | `vue-router/src/main.js`：vueRouterAdapter |
| next | `next/app/products/adapter.js`：useNextHistoryAdapter；`next/app/products/layout.jsx` |
| sveltekit | `sveltekit/src/routes/products/adapter.js`：kitAdapter；`+layout.svelte` |
| angular | `angular/src/app/adapter.ts`：angularAdapter；`app.routes.ts`、`app.config.ts` |

`tests/navapi.spec.mjs` 单独复现 WebKit 中 Navigation API 取消遍历后的失步。真实 Safari 27.3（macOS 27.3，safaridriver，push 由带用户手势的点击产生）中同样复现：traverse 的 navigate 事件可取消，`preventDefault()` 后 URL 与 `navigation.currentEntry.index` 不变，但解除阻止后的下一次后退（浏览器后退或 `history.back()`）越过目标条目，落到更早的条目；不阻止时后退正常。在被阻止的遍历上调用 WebDriver Back 会让 safaridriver 一直等待（会话挂住）。原始结果在 `tests/results/*.json`（不入库），`node tests/summary.mjs [过滤]` 打印摘要。
