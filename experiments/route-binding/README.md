# 路径绑定实验：App 侧"虚拟历史"原型

可行性实验，不是产品代码。验证这样一个方案：绑定到 Host 路径的 App 不在 iframe 里产生任何会话历史条目，历史由 Host
拥有；App 内的路由器照常调用 History API，由一个在路由器之前加载的 shim 转换：

- `history.pushState` → iframe 内 `replaceState` + 通知 Host push；`replaceState` → 本地 replace + 通知 Host replace；
- Host 后退/前进（popstate）→ 把该条目的 `{route, state}` 发给 App，shim `replaceState(state, "", route)` 后派发合成
  `popstate`（片段变化时再派发 `hashchange`），路由器按真实遍历处理；
- `history.back/forward/go` 转给 Host；`history.length` 为虚拟值（Host 的索引与长度）；
- 不经 pushState 的条目（片段导航、Navigation API 路由器、同源整页导航）改为 replace 导航 + 通知 Host push。

| 文件 | 作用 |
|---|---|
| `shim/rb-app.js` | App 侧 shim（经典脚本，须早于任何路由器执行） |
| `shim/host.html` | 模拟 Host：`/h/<app>/<子路由>` 绑定 `<app>`，在自己的 URL 上 push/replace，popstate 时通知 App |
| `server.mjs` | Host 在 `localhost:5100`，每个 App 在 `127.0.0.1` 的独立端口（跨站），带 SPA 回退 |
| `run.mjs` | Playwright 场景：深链接、push、replace、浏览器后退/前进、App 内 back/go(-2)、刷新后后退、阻止离开、连续后退、滚动恢复、`location.hash =` |
| `safari.mjs` | 同一场景经 W3C WebDriver 运行（真实 Safari、iOS 模拟器 Safari 或其他驱动），无依赖；`--ablate nonav` 走回退路径 |
| `exp.mjs` | 对照实验：不加 shim 时的联合历史；沙盒 iframe 调原生 `history.back()` |
| `apps/` | 各路由器的同构测试 App（Vite）；`ng22/`（Angular 22，含 Navigation API 模式）、`sveltekit/`、`next/`、`nuxt/` 各自构建 |

## 运行

```sh
cd experiments/route-binding
npm i -D @playwright/test && npx playwright install chromium firefox webkit
(cd apps && npm i --legacy-peer-deps vite@6 @vitejs/plugin-react@4 @vitejs/plugin-vue@5 vite-plugin-solid@2 @preact/preset-vite \
  react@19 react-dom@19 rr6@npm:react-router-dom@6 rr7@npm:react-router@7 rr8@npm:react-router@8 @tanstack/react-router \
  vue@3 vue-router@4 solid-js@1 @solidjs/router@0.15 preact preact-iso preact-render-to-string wouter-preact \
  @angular/core@20 @angular/common@20 @angular/router@20 @angular/compiler@20 @angular/platform-browser@20 rxjs zone.js \
  && for a in rr6 rr7 rr7-decl rr8 tanstack vue vue-hash solid preact-iso preact-iso-navapi wouter-preact angular hash mpa; do APP=$a npx vite build -c vite.config.mjs; done)
(cd sveltekit && npm i @sveltejs/kit @sveltejs/adapter-static @sveltejs/vite-plugin-svelte svelte vite && npx vite build)
(cd next && npm i next react react-dom && npx next build)
(cd nuxt && npm i nuxt vue vue-router && npx nuxi generate)
# Angular 22（含 withExperimentalPlatformNavigation）：把 apps/src/angular 复制成 ng22/src/ng22 与 ng22-navapi，装 @angular/*@22 后同法构建
node server.mjs &
node run.mjs                      # 绑定模式，三引擎；结果写入 results-run.json
BASE=1 node run.mjs               # 同一场景直接打开 App（无 Host、无 iframe），对照各路由器的原生行为
NONAV=1 node run.mjs              # 隐去 window.navigation，走 shim 的回退路径
ABLATE=noseed|nolength|nogo node run.mjs   # 逐项去掉 shim 的机制
APPS=vue,solid ENGINES=webkit node run.mjs # 只跑一部分
node exp.mjs
```

`apps.json` 列出每个 App 的端口、构建目录、是否测阻止离开（`guard`）、hash 路由与 MPA。```sh
cd experiments/route-binding
npm i && npx playwright install chromium firefox webkit
(cd apps && npm i --legacy-peer-deps && for a in rr6 rr7 rr7-decl rr8 tanstack vue vue-hash solid preact-iso preact-iso-navapi wouter-preact angular hash mpa; do APP=$a npx vite build -c vite.config.mjs; done)
(cd ng22 && npm i --legacy-peer-deps && for a in ng22 ng22-navapi; do APP=$a npx vite build -c vite.config.mjs; done)
(cd sveltekit && npm i && npx vite build)
(cd next && npm i && npx next build)
(cd nuxt && npm i && npx nuxi generate)
node server.mjs &
node run.mjs                      # 绑定模式，三引擎；结果写入 results-run.json（TAG=x 改名）
BASE=1 node run.mjs               # 同一场景直接打开 App（无 Host、无 iframe），对照各路由器的原生行为
NONAV=1 node run.mjs              # 隐去 window.navigation，走 shim 的回退路径
ABLATE=noseed node run.mjs        # 逐项去掉 shim 的机制：noseed、nolength、nogo（逗号分隔）
APPS=vue,solid ENGINES=webkit node run.mjs
node exp.mjs                      # 对照实验
node safari.mjs                   # 真实 Safari（safaridriver），默认子集；--capabilities 指定 iOS 模拟器，--ablate nonav
node states.mjs                   # 各路由器写入的 history.state
node matrix.mjs                   # 由 results-*.json 生成矩阵
```路径绑定实验：App 侧"虚拟历史"原型

可行性实验，不是产品代码。验证这样一个方案：绑定到 Host 路径的 App 不在 iframe 里产生任何会话历史条目，历史由 Host
拥有；App 内的路由器照常调用 History API，由一个在路由器之前加载的 shim 转换：

- `history.pushState` → iframe 内 `replaceState` + 通知 Host push；`replaceState` → 本地 replace + 通知 Host replace；
- Host 后退/前进（popstate）→ 把该条目的 `{route, state}` 发给 App，shim `replaceState(state, "", route)` 后派发合成
  `popstate`（片段变化时再派发 `hashchange`），路由器按真实遍历处理；
- `history.back/forward/go` 转给 Host；`history.length` 为虚拟值（Host 的索引与长度）；
- 不经 pushState 的条目（片段导航、Navigation API 路由器、同源整页导航）改为 replace 导航 + 通知 Host push。

| 文件 | 作用 |
|---|---|
| `shim/rb-app.js` | App 侧 shim（经典脚本，须早于任何路由器执行） |
| `shim/host.html` | 模拟 Host：`/h/<app>/<子路由>` 绑定 `<app>`，在自己的 URL 上 push/replace，popstate 时通知 App |
| `server.mjs` | Host 在 `localhost:5100`，每个 App 在 `127.0.0.1` 的独立端口（跨站），带 SPA 回退 |
| `run.mjs` | Playwright 场景：深链接、push、replace、浏览器后退/前进、App 内 back/go(-2)、刷新后后退、阻止离开、连续后退、滚动恢复、`location.hash =` |
| `exp.mjs` | 对照实验：不加 shim 时的联合历史；沙盒 iframe 调原生 `history.back()` |
| `apps/` | 各路由器的同构测试 App（Vite）；`sveltekit/`、`next/`、`nuxt/` 各自构建 |

## 运行

```sh
cd experiments/route-binding
npm i -D @playwright/test && npx playwright install chromium firefox webkit
(cd apps && npm i --legacy-peer-deps vite@6 @vitejs/plugin-react@4 @vitejs/plugin-vue@5 vite-plugin-solid@2 @preact/preset-vite \
  react@19 react-dom@19 rr6@npm:react-router-dom@6 rr7@npm:react-router@7 rr8@npm:react-router@8 @tanstack/react-router \
  vue@3 vue-router@4 solid-js@1 @solidjs/router@0.15 preact preact-iso preact-render-to-string wouter-preact \
  @angular/core@20 @angular/common@20 @angular/router@20 @angular/compiler@20 @angular/platform-browser@20 rxjs zone.js \
  && for a in rr6 rr7 rr7-decl rr8 tanstack vue vue-hash solid preact-iso preact-iso-navapi wouter-preact angular hash mpa; do APP=$a npx vite build -c vite.config.mjs; done)
(cd sveltekit && npm i @sveltejs/kit @sveltejs/adapter-static @sveltejs/vite-plugin-svelte svelte vite && npx vite build)
(cd next && npm i next react react-dom && npx next build)
(cd nuxt && npm i nuxt vue vue-router && npx nuxi generate)
# Angular 22（含 withExperimentalPlatformNavigation）：把 apps/src/angular 复制成 ng22/src/ng22 与 ng22-navapi，装 @angular/*@22 后同法构建
node server.mjs &
node run.mjs                      # 绑定模式，三引擎；结果写入 results-run.json
BASE=1 node run.mjs               # 同一场景直接打开 App（无 Host、无 iframe），对照各路由器的原生行为
NONAV=1 node run.mjs              # 隐去 window.navigation，走 shim 的回退路径
ABLATE=noseed|nolength|nogo node run.mjs   # 逐项去掉 shim 的机制
APPS=vue,solid ENGINES=webkit node run.mjs # 只跑一部分
node exp.mjs
```

`apps.json` 列出每个 App 的端口、构建目录、是否测阻止离开（`guard`）、hash 路由与 MPA。
