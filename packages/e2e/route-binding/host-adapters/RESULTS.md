# Host 路由器适配器：对真实实现的结果

环境：Playwright 1.66.1（Chromium 161、Firefox 162、WebKit 27.2 内核），Linux 无头。各 Host 页面均为生产构建（Next.js 为
`next build --webpack && next start`，SvelteKit 为 adapter-node 构建后 `vite preview`，Angular 为 `ng build`）。版本：
react-router 7.18.8 / 8.5.5、vue-router 4.6.5、Next.js 16.5.3、SvelteKit 3.7.0 / Svelte 5.63、Angular 22.3。

被测对象是正式实现：`createHost` + `host.mount({ bind })` / 框架组件的 `bind` / `<graft-app>`，适配器为
`historyAdapter`、`navigationAdapter`、`useHostHistoryAdapter`（React / Vue / Svelte）、`useNextHistoryAdapter` 与 Angular
示例适配器；App 由真实运行域提供，运行域 SW 注入 `/__graft/history.js`；App 本身无路由库、无 SDK。每页两个绑定共存：
路径绑定 `/products`（`hostParams: ["lang"]`）与参数绑定 `?panel=`。

场景（`bound.spec.mjs`）：深链接 `/products/a?x=1` → App push ×2 → 侧栏 App push（参数绑定）→ 后退 ×2 → 前进 → App 内
`history.back()` → 前进 → App replace → Host 自己的链接 `/products/9` → 后退 → 刷新 → 刷新后后退、前进 → （有守卫的页）
打开守卫后后退应停留、关闭后后退。每步检查 Host URL（参数按解码后比较）、两个 App 显示的路由、`history.length`，并检查
绑定的 iframe 元素全程未重建；Next.js 另检查 App 导航之后没有 RSC 请求。

## 总表

| Host 页 | Chromium | Firefox | WebKit |
|---|---|---|---|
| 纯 History（`historyAdapter`） | ✅ | ✅ | ✅ |
| Navigation API（`navigationAdapter`，navigate 事件里的守卫） | ✅ | ✅ | ✅（已知：见下 1） |
| react-router 7 声明式 | ✅ | ✅ | ✅ |
| react-router 7 data router（`useBlocker`） | ✅ | ✅ | ✅ |
| react-router 8 data router（`useBlocker`，`/data8`） | ✅ | ✅ | ✅ |
| vue-router 4（`beforeEach` 守卫） | ✅ | ✅ | ✅ |
| Next.js App Router（`useNextHistoryAdapter`，组件在 `app/products/layout`） | ✅ 0 RSC | ✅ 0 RSC | ✅ 0 RSC |
| SvelteKit（`beforeNavigate` 守卫） | ✅ | ✅ | ✅ |
| Angular 22（`canDeactivate`，`canceledNavigationResolution: "computed"`，`<graft-app>`） | ✅ | ✅ | ✅ |

Firefox 一列需要 shim 对 `ancestorOrigins` 为 `"null"` 的处理（no-referrer 的 iframe 中 Firefox 遮蔽祖先源，改走
`env.json` 核对）；此前 Firefox 中 shim 不激活，App 的 push 成为真实 iframe 条目。

## 已知问题与观察

1. **WebKit + Navigation API 守卫**：Host 在 navigate 事件里 `preventDefault()` 取消一次后退后，下一次后退跳过一个条目
   （前进后退列表与当前条目失步；原型阶段已发现）。`targets.mjs` 把这一步记为已知。Host 要阻止遍历时用 History API 适配器。
2. **vue-router 重新编码查询参数**：vue-router 以自己的编码写参数值（`?panel=/a?x=1`，而不是 `%2Fa%3Fx%3D1`）。绑定按解码后的值
   比较，行为不受影响；地址栏里的形式不同。
3. **SvelteKit + Firefox 守卫**：原型阶段 Firefox 中 `beforeNavigate` 取消后退不恢复 URL；对真实实现，取消与之后的后退在三引擎都
   与预期一致（绑定核心按条目里的槽校验）。
4. **`history.length`**：Firefox 的起始长度比 Chromium / WebKit 少 1（新标签页的空白条目），各步按相对起始值检查。
5. Next.js 需以 webpack 构建（`--webpack`），以便解析仓库外的 Graft 源码（`experimental.externalDir`、`.js` → `.ts`）；用发布的
   npm 包时无此要求。

## 复现

见 README.md。原型阶段（适配器直接由测试驱动、无真实 App）的结论已并入设计文档 07 §9.2。
