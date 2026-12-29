# 附录 · API/协议对齐表

> 返回 [设计总览](README.md)

> 本附录是各章 API 形态、协议字段与错误码的统一定稿：API 形态以 04 为准，协议语义以 02 为准；各章与此表不一致时以此表为准。

## 1. 方法调用

| 项 | 定稿 |
|---|---|
| 动态调用 | `app.call(target, method, ...args)` |
| 目标 Target | `"host" \| AppId \| { app: AppId, instance: InstanceId }`；缺省实例按 02 §5.4 选主实例（最早连接）|
| 带选项调用（动态）| `app.with(opts).call(target, method, ...args)` |
| 带选项调用（契约）| `app.remote(target, C).m.with(opts)(...args)`（返回同签名函数；不用 `.call` 以免与 Function.prototype.call 冲突）|
| CallOptions | `signal, timeoutMs, transfer, waitForProviderMs, retry` |
| 零拷贝标记 | `transfer(value, list?)`（`@graftweb/protocol` 导出）+ 契约 `Transfer<T>` 自动收集 |
| 处理函数 | `(…args, ctx)`，`ctx = { caller: Source, signal, deadline }` |
| expose 选项 | `allow, check, concurrency, instances: "primary" \| "any", transferResult` |
| 宿主按需启动 | 清单 `activation / wakeOn` + `policy.onDemand?(appId)`；不启动时 `E_TARGET_UNAVAILABLE`（休眠则 `E_HIBERNATED`）|

## 2. 事件

| 项 | 定稿 |
|---|---|
| emit 选项 | `{ await, cancelable, timeoutMs, transfer, subscriberTimeoutMs (默认 3000), onError: "continue" \| "abort" (默认 continue) }` |
| 拼写 | **cancelable / cancelled**（错误码仍为 `E_ABORTED`）|
| 结果 EmitResult | `{ cancelled: false, payload, errors[] } \| { cancelled: true, payload, by: Source, reason?, errors[] }`；`errors: { by: Source, error: GraftError }[]`；fire-and-forget 返回 `void` |
| 处理器 | `(payload, ev) => newPayload \| undefined`；返回 undefined 时使用（可原地修改的）payload；取消 `return ev.cancel(reason)` |
| ev 字段 | `source, name, awaitable, cancelable, signal`（signal：事件超时/发出方中止时 abort）|
| 订阅选项 | `{ from?: "host" \| AppId \| "*" \| Array<"host" \| AppId>, priority? }` |
| on() 返回 | `Subscription`：可调用即退订，`.subscribed: Promise`（02 §6.5 语义），`.onRevoked(fn)` |
| 声明 | `declareEvent(name, { allow, await, cancelable })`；契约 `event<P>({ await, cancelable })` |
| 顺序 | priority 降序，同级按 Host 收到 sub 的全局序（02 §6.3）|

## 3. 身份与访问控制

| 项 | 定稿 |
|---|---|
| Source/Caller 形状（SDK 与线协议同形）| `{ kind: "host" } \| { kind: "app", appId, instanceId }` |
| App 方法未设 allow | 仅 Host 及同 appId 其他实例；`allow: "*"` 显式开放 |
| 可等待/可取消事件未设 allow | 仅 Host 可订阅 |
| fire-and-forget 事件未设 allow | 开放 |
| Host 方法未设 allow | 所有已安装 App |
| 清单 `exports` 与代码 `allow` | 取交集（清单不能被代码放宽）|
| 防探测 | 生产：无权调用与不存在统一 `E_NOT_FOUND_METHOD`；`createHost({ debug: true })`：`E_ACCESS_DENIED` + hint |
| 订阅被拒 | 始终明确 `E_ACCESS_DENIED`（经 `subscribed` reject / `onRevoked`）；理由：订阅不泄露可利用的能力，明确失败便于排错 |
| Host 策略字段 | `policy.defaultMethodAccess / defaultEventAccess / defaultWaitableEventAccess / canCall / canSubscribe / wildcardSource / maxTimeoutMs / sharedStorage / storageQuota / onDemand / maxMessageBytes / enforceCsp` |
| `ctx.caller` / `ev.source` | 均为 `Source`；调用方版本另给 `ctx.callerVersion`（kind 为 "app" 时） |
| 派生 appId（草稿/预览） | 格式 `"<appId>--draft-<n>"`；普通 appId 禁止包含 `"--"`；允许名单通配（如 `com.acme.*`）不隐式匹配派生 id；草稿 Grant 单独裁决（01 §2.4/§3.2）；Host SDK：`apps.install(src, { draft: true })`、`apps.publish(draftId)` |

## 4. 统一错误码表（`GraftError { code, message, detail?, hint?, name?, stack?(仅开发), cause? }`）

| 码 | 含义 |
|---|---|
| E_NOT_FOUND_METHOD | 方法不存在；生产模式下也用于无权调用 |
| E_ACCESS_DENIED | 无权（调用仅 debug 模式；订阅始终）|
| E_TIMEOUT | 调用/事件/连接超时 |
| E_ABORTED | 调用方 signal 中止或对方取消 |
| E_DISCONNECTED | 对端文档消失（导航/关闭/崩溃）|
| E_TARGET_UNAVAILABLE | 目标 App 未运行且不按需启动；App 侧 `connect()` 找不到 Host |
| E_HIBERNATED | 目标休眠且不允许唤醒 |
| E_NOT_FOUND_APP | 目标 appId 未安装 |
| E_SERIALIZE | 参数/返回值不可克隆，或 schema 校验失败（detail.issues）|
| E_REMOTE | 对方处理函数抛出普通 Error（保留 name/message）|
| E_RESERVED | 注册/定义 `graft.*` |
| E_EXISTS | 同一实例重名注册方法；路由绑定的路径前缀或参数已被另一实例占用（07 §4.1） |
| E_INVALID_NAME | 方法/事件名不合正则或超长 |
| E_BACKPRESSURE | 本地队列/在途上限/速率超出 |
| E_MESSAGE_TOO_LARGE | 单条消息估算克隆体积超过 Host 上限（`policy.maxMessageBytes`，默认 64 MiB；转移的 buffer 不计；detail: { size, limit }）|
| E_PROTOCOL | 畸形消息（一般不暴露给 App 代码，计数/断开）|
| E_PROTOCOL_VERSION | 协议版本不兼容（welcome 带 error）|
| E_MANIFEST_INVALID · E_PACKAGE_INVALID | 安装/校验 |
| E_PACKAGE_MISMATCH | 安装的包不是 expect 指定的那个（内容哈希、appId 或版本不同），未写入 |
| E_RUNTIME_UNREACHABLE | 运行域不可达/init 加载失败 |
| E_CRASHED | 实例 ready 超时或失联（`instance.ready` reject）|
| E_RUNTIME_UNSUPPORTED | 运行域不可用（`detail.reason`: sw-unavailable / storage-blocked …，01 §9）|
| E_SINGLE_INSTANCE | 清单 `instances.multiple: false` 且 Host 策略拒绝第二个实例（默认是返回已有实例）|
| E_UNSUPPORTED_OPERATION | 实例在其模式下不能做这件事：标签页实例的 hibernate / moveTo；路由绑定（07）`detail.reason`：`tab`、`not-bindable`（清单未声明 `routing.bindable`）、`no-history`（Host 没有页面历史）|
| E_STORAGE_*（NOT_FOUND/EXISTS/NOT_DIR/IS_DIR/NOT_EMPTY/INVALID/DENIED/BUSY/CONFLICT/QUOTA/CLOSED/IO/UNSUPPORTED）| 存储，`detail.errno` 给 POSIX 名（03 定义）|

## 5. 单位与命名约定

- 所有时长字段 `…Ms` 毫秒：`timeoutMs, waitForProviderMs, subscriberTimeoutMs, maxTimeoutMs, readyTimeoutMs, callTimeoutMs`。
- SDK 层实例 id 统一 `instanceId`（目标对象中为 `instance`）；线协议内部缩写（`inst`、`m`、`a`）不出现在 API。
- 名称：`/^[a-z][a-z0-9-]*(\.[a-z][a-z0-9-]*)*$/i`，≤ 128；`graft.*` 保留；订阅仅末段通配 `ns.*`。`defineContract` 在定义时校验（`E_INVALID_NAME` / `E_RESERVED`）。

## 6. Host SDK 加载面与清单

| 项 | 定稿 |
|---|---|
| 安装 | `apps.install(source, { activate, draft, keepVersions, trust, grant, provenance })`；`apps.validate(source)`；`apps.export(appId, version?)` |
| 版本切换与发布 | `apps.setActiveVersion(appId, version)`；草稿发布 `apps.publish(draftId)` |
| 卸载 | `apps.uninstall(appId, { deleteStorage, purgeRuntime })` |
| 挂载 | `host.mount(appId, el, { version, route, params, instanceId, keepAlive, prefetchOnly, … })`；后台 `host.launch(appId, opts)` |
| 实例状态 | `loading \| booting \| ready \| hibernated \| crashed \| terminated` |
| 实例方法 | `reload / navigate / hibernate / resume / moveTo / terminate` |
| 实例事件 | `on("state" \| "error" \| "navigate" \| "title")`（"error" 含运行时诊断） |
| 预热 | `host.prewarm(appIds?: AppId[])`：按 App 推包 + 激活 SW，无通用空闲池 |
| 运行域 | `createHost({ runtime: { origin, originSalt?, provider?: RuntimeProvider, sandbox?, allow? } })`；RuntimeProvider 接口以 01 §10 为准 |
| 清单 activation | `"on-open"`（默认）或 `"on-demand"`（被调用或 `wakeOn` 列出的事件/方法到来时启动，受 `policy.onDemand`） |
| 清单基础字段 | `"$schema": "https://cdn.jsdelivr.net/npm/@graftweb/protocol@0/schema/graft.v1.json"`、`"graft": 1`、`"entry": "/index.html"`（默认） |
| 清单 diagnostics | `boolean \| { errors?: boolean, console?: boolean, early?: boolean }`：errors 默认 true（SDK 捕获），console 默认 false，early 默认 false（SW 注入 early.js） |
| 清单 update | `"reload" \| "prompt" \| "next-launch"`；运行中实例收到 `graft.lifecycle.update`（01 §8.1） |
| 清单 routing | `{ bindable?: boolean }`（默认 false）；其余键按未知键 warning。scope、search、hash 是 Host 的绑定选项，不是清单字段（07 §10.1） |
| iframe allow | Grant 批准的 `permissions.browser` ∩ `runtime.allow`（Host 上限，默认空） |
| 存储后端 | `createHost({ storage: webObjectBackend() \| idbBackend() \| memoryBackend() \| tauriBackend({ root }) })`，省略时自动探测（03 §3.4.2） |
| 单实例 | `instances.multiple: false` → 再次 mount 返回已有实例（容器不同则 moveTo），Host 策略可改为 `E_SINGLE_INSTANCE` |
| 生命周期事件 | Host 内置 `graft.lifecycle.suspend / resume / update`（总是定向投递给目标实例）；App SDK 封装为 `app.onSuspend`（时限 3 s）/ `onResume` / `onUpdate` |

## 7. 存储相关约定

- 清单共享存储字段为顶层 `"storage": { "quota", "shared": [{ "name", "access" }] }`，共享名带命名空间（`"<ns>/<name>"`，如 `acme.crm/contacts`）。
- `policy.sharedStorage` 默认 `"acl"`；未在清单声明的共享域一律拒绝。
- `useStorageFile` 封装 `file.watch()`，不直接依赖事件名 `graft.fs.change`。
- 存储写入的转移：标准写法 `f.write(transfer(bytes))`；`f.write(bytes, { transfer: true })` 为存储 API 专有简写（03 §3.5.1）。

## 8. 路由绑定（07）

| 项 | 定稿 |
|---|---|
| 绑定方式 | 路径绑定 `bind: { path }`（每页至多一个，嵌套也冲突）、参数绑定 `bind: { param }`（按参数名唯一，可多个）、实例选项 `history: "isolated"`；都要求清单 `routing.bindable` |
| 绑定选项 | 共用 `adapter, scope, hash, fallback: "mirror" \| "refuse", allowLeave, title, filter(route), hostNavigation: "pop" \| "reload"`；路径绑定另有 `search: "app" \| "host", hostParams, paramPrefix (默认 "app."), trailingSlash: "never" \| "always"`；参数绑定的 `hash` 只能是 `"host"` |
| 绑定键 | `"path:<规范化的 path>"` / `"param:<参数名>"`；isolated 实例在诊断中为 `"isolated:<instanceId>"` |
| Host API | `host.mount(appId, el, { bind \| history: "isolated" })`（同步返回实例，绑定错误使实例 crash）；`host.bindings.bind(instance, opts): Promise<Binding>`、`get(key)`、`list()`；`instance.binding`、`instance.historyMode`；`host.diagnostics().bindings` |
| Binding | `mode, key, instanceId, appId, route, hostUrlFor(route), routeFor(url), release()` |
| 适配器 | `HostHistoryAdapter { current, navigate(url, { replace, state }), listen(fn), go?, stateful?, dispose? }`；`HostLocation { pathname, search, hash, state? }`；条目 state 中的 `graft`：`GraftEntryState { v: 2, b: { [key]: GraftSlot } }`，`GraftSlot { app, id, route, state?, ref?, scroll?, i }` |
| 适配器函数 | `@graftweb/host/bind`：`historyAdapter({ observeHostCalls })`、`navigationAdapter()`、`graftStateOf`、`withGraftState`；框架包 `/host`：`useHostHistoryAdapter`（React / Vue / Svelte）、`useNextHistoryAdapter`（React） |
| URL 映射 | `@graftweb/host/bind` 的 `resolveMapping, bindingKey, mappingsConflict, canonicalRoute, toHostUrl, fromHostUrl, sameRoute` |
| 窗口级消息 | `{ graft: "history", t }`：App→Host `ready / push / replace / go`，Host→App `pop / sync`；`isHistoryAppMessage` / `isHistoryHostMessage` |
| 种子 | frame name `graft:<appId>\n<JSON>`：`{ v: 1, route, state? \| ref: true, i, length, host, mode: "host" \| "isolated", seq? }`；`encodeFrameName` / `decodeFrameName` |
| 运行域 | `/__graft/history.js`；BootPolicy `history`；env.json `caps: ["history"]` |
| App SDK | `globalThis.__graftHistory`（`v, mode, bound, index, length, onPop(fn, { traverse }), onChange`）；`app.history`、`app.onNavigate(fn, { pop })`、`app.context.binding: { mode: "path" \| "param" \| "isolated" } \| null`；子入口 `@graftweb/app/history` |
| `<graft-app>` 属性 | `bind-path \| bind-param, bind-host-params, bind-param-prefix, bind-search, bind-hash, bind-scope, bind-trailing-slash, bind-fallback, bind-host-navigation, bind-allow-leave, bind-title`；`history="isolated"`；`element.adapter` |
| 诊断码 | `stale-ack, rate-limited, unattended-push, out-of-scope, filtered, invalid-route, too-large, state-dropped, slot-mismatch, late-document, go-clamped, message-flood, history-shim-missing, seed-missing, host-navigation-failed`（07 §9.8） |
