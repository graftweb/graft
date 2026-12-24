# Glossary of the design documents

The English design documents use the terms of the [guide](../../guide/README.md). Where a Chinese term has several possible translations, this table decides.

| Chinese | English | Notes |
|---|---|---|
| 宿主、Host | host | the page that embeds apps; "Host SDK" for `@graftweb/host` |
| 应用、App | app | "App SDK" for `@graftweb/app` |
| 小程序 | small app | an app generated for one task |
| 运行域 | runtime origin | where apps run; "the public runtime origin" for graftrun.top |
| 源键、key | origin key, key | the host name label of an app's runtime origin (01 §3.2) |
| 包、App 包 | package | a `.graft` file, a file map or a directory |
| 清单 | manifest | `graft.json` |
| 注册表 | registry | |
| 授权、Grant | grant | what the host approved of what the manifest requests |
| 实例 | instance | |
| 加载器 | loader | the `/__graft/init` page |
| 直达 | direct load | opening the app's route without the loader (01 §5.5) |
| 自愈 | self-healing | |
| 预热、预取 | prewarm, prefetch | |
| 休眠、恢复 | hibernate, resume | |
| 看门狗 | watchdog | |
| 卡死 | unresponsive | |
| 端点 | endpoint | |
| 方法、事件 | method, event | |
| 可等待事件、可取消事件 | awaited event, cancelable event | |
| 普通事件 | plain event | |
| 按需转发 | forwarding on demand | |
| 订阅、退订 | subscribe, unsubscribe | |
| 允许名单 | allow list | |
| 契约 | contract | |
| 线协议 | wire protocol | |
| 通道 | channel | |
| 握手 | handshake | |
| 心跳 | heartbeat | |
| 转移、零拷贝 | transfer, zero-copy | |
| 背压 | backpressure | |
| 存储域 | storage domain | |
| 私有域 | private domain | `app:<appId>` |
| 共享域、命名共享存储域 | shared domain | `shared:<name>` |
| 存储后端 | storage backend | |
| 配额 | quota | |
| 草稿 | draft | |
| 新标签页模式 | tab mode | `host.openTab` |
| 跨源隔离 | cross-origin isolated (COI) | |
| 存储分区 | storage partitioning | |
| 信任域 | the trusted side | the host |
| 实测 | measured | |
| 估 | est. | an estimate, not a measurement |
