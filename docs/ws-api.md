# WebSocket API

连接同一服务端的 `/ws`：HTTP 对应 `ws://host/ws`，HTTPS 对应 `wss://host/ws`。每个文本消息是一条 JSON-RPC 2.0 请求、响应或通知，不使用 WebSocket 子协议协商。请求需要唯一的字符串或数字 `id`。

新客户端的认证、搜索、分集、任务、状态、文件管理和日志全部通过此连接完成。成品和导出的日志使用返回的 `href` 发起 HTTP GET，支持 Range 续传。现有网页、Cookie API 和 `POST /` 兼容接口继续使用原有方式；HTTP 任务也会出现在 WebSocket 状态和任务事件中。

## 认证和恢复

建立连接后先收到 `hello`，其中有本次服务启动的 `instanceId` 和 `serverTime`。随后提交密码：

```json
{"jsonrpc":"2.0","id":"login-1","method":"auth.login","params":{"password":"<password>"}}
```

```json
{"jsonrpc":"2.0","id":"login-1","result":{"sessionToken":"<session-token>","expiresAt":1800000000000,"serverTime":1799956800000,"instanceId":"<instance-id>"}}
```

密码沿用 Web 控制台的 `auth.passwordHash` / `auth.password` 和对应环境变量，登录失败次数限制也沿用原有配置。客户端保存临时会话和过期时间，重连时通过 `auth.resume` 提交 `sessionToken`；它恢复认证，订阅需要重新建立。有效的连接通过 `auth.renew` 延长临时会话，`auth.logout` 注销会话并断开连接。

会话默认有效 12 小时，沿用 `auth.sessionTtlMs`。服务器在临近到期时发送 `auth.expiring`。已到期的连接停止收取业务事件和发起业务操作，但可以重新登录；服务器发送 `auth.required`，30 秒内没有恢复认证则关闭连接。

断网、过期和注销均不会停止任务。客户端恢复网络后的顺序是：

1. 尝试恢复有效的临时会话；失效、服务器重启或会话已不存在时，使用本机保存的密码调用 `auth.login`。
2. 使用保存的事件游标和任务 ID 重新订阅，先应用事件回放和状态快照。
3. 根据任务记录中的 `outputs` 补齐漏掉的成品，对未完成的本地文件使用 HTTP Range 续传。

如果没有可用的密码或密码已经修改，客户端保留任务恢复上下文，修正密码后再恢复。任务继续在服务器运行；已经取得的 HTTP 下载地址也不会随 WebSocket 会话到期。

客户端服务器详情页的“断开连接”只关闭该服务器的 WebSocket，停止保活和自动重连，并保存任务恢复信息。刷新状态、刷新列表或开始任务会重新连接，恢复订阅并补齐成品；打开页面和自动监测不会解除手动断开。已开始的 HTTP 下载继续进行。

## 提交任务

```json
{"jsonrpc":"2.0","id":"submit-1","method":"task.submit","params":{"url":"1619-3-2,1619-3-3","mod":"mgnacg","resolution":"720p","requestKey":"<stable-request-key>"}}
```

`url` / `input` 支持单个输入和逗号队列。`code` 可选，省略时服务器生成；它是展示编号，稳定身份使用返回的 UUID `taskId`。`file` 的规则与原接口相同：不带 `.mp4`，多个名字用逗号分隔。省略 `resolution` 使用 `api-default`（320×170）。

可选命名能力：传入 `naming: "anime"`（也可通过服务端 `config.json` 的 `"naming": "anime"` 或环境变量 `VIDEO_NAMING_MODE=anime` 设为默认；未指定显式 `file` 时生效）时，成品按 `番剧名-集名-集数.mp4` 保存，自动过滤跨平台非法字符、集名去重、集数两位补零（如 `01`）并限制 UTF-8 字节长度。支持在顶层或 `items[i]` 中可选透传 `animeName`、`episodeName`、`episodeNumber`，缺省字段由插件解析补齐。`naming` 和元数据字段同时参与 `requestKey` 幂等参数校验。

`task.submitBatch` 与 `task.submit` 都接受 `items`，允许批量使用不同插件、分辨率和命名选项：

```json
{"jsonrpc":"2.0","id":"submit-2","method":"task.submitBatch","params":{"requestKey":"<stable-request-key>","naming":"anime","items":[{"input":"episode-a","mod":"mgnacg","resolution":"source","animeName":"葬送的芙莉莲","episodeName":"冒险的终点","episodeNumber":1},{"input":"episode-b","mod":"sorani","resolution":"720p"}]}}
```

一个批次共用一个 `taskId`，最多 500 项，逐项执行、逐项发布成品；单项失败后继续下一项。服务端仍只有一个执行槽，忙碌时返回 `SERVER_BUSY`。

响应为 `{accepted:true, taskId, task}`，确认的是持久化任务记录。重复提交相同的 `requestKey` 和任务参数返回原记录，避免丢失提交响应后重复运行；相同键对应不同参数返回 `IDEMPOTENCY_CONFLICT`。客户端在首次发送前保存键和任务参数，恢复时使用同一份参数。

`task.get` 接受 `taskId` 或 `requestKey`，返回完整记录。`task.list` 接受 `offset` / `limit`。`task.cancel` 接受 `taskId`，`batch.cancel` 也接受 `batchId`；`task.stop` 停止当前执行槽。取消 RPC 请求与取消任务是分开的：`request.cancel` 接受 `requestId`，只取消支持中止的操作，例如搜索和分集解析。

记录状态为 `queued`、`running`、`stopping`、`completed`、`failed`、`cancelled` 或 `interrupted`。服务重启时，未结束的记录变为 `interrupted`，不会重新执行；此前已完成的成品继续可下载。

## 订阅、回放和快照

```json
{"jsonrpc":"2.0","id":"subscribe-1","method":"events.subscribe","params":{"topics":["server.summary","tasks","logs","files"],"taskIds":["<task-id>"],"cursor":{"instanceId":"<instance-id>","seq":123}}}
```

主题可以独立使用；`taskIds` 只过滤 `tasks` 和 `logs`，简略服务器状态始终描述当前执行槽。省略任务 ID 表示接收所有任务。`key` 默认 `main`，同键重新订阅会替换之前的配置；每个连接最多 8 个订阅。`events.unsubscribe` 接受 `subscriptionId`。

订阅响应包含：

```json
{"subscriptionId":"main","mode":"replay","cursor":{"instanceId":"<instance-id>","seq":150},"events":[],"snapshot":{"summary":{},"tasks":[],"missingTaskIds":[],"logs":[],"logPage":{"hasMore":true,"truncated":false},"files":[]}}
```

服务器先注册订阅，再生成快照；生成期间的后续事件缓冲到响应之后发送。客户端先处理回放，再应用快照，随后接收实时通知。事件和成品均按稳定 ID 去重。指定的任务记录不存在时返回 `missingTaskIds`，客户端可以保留已经取得的成品并结束对原任务的等待。

游标是整个服务实例的递增序号，不是某个连接的编号。事件缓冲保留最多 10 分钟、5000 条或 8 MiB；一次回放最多 500 条 / 512 KiB。游标过旧、服务重启或回放过大时，`mode` 为 `snapshot`，通过持久化任务和成品清单恢复。日志历史另有独立的持久化游标，不受事件回放窗口限制。

实时通知格式：

```json
{"jsonrpc":"2.0","method":"event","params":{"instanceId":"<instance-id>","seq":151,"topic":"tasks","type":"task.updated","taskId":"<task-id>","at":1799956801000,"data":{}}}
```

每条连接的业务推送共用最多每秒 5 次的发送预算。进度变化、阶段切换和任务结果优先使用可用的发送时机；200 ms 内连续进度变化合并成最新值。日志搭载在这些通知中发送，只有日志时通常每秒合并一批，错误日志优先发送。没有变化时不发送业务通知。日志事件在同一个通知中批量发送：

```json
{"jsonrpc":"2.0","method":"events","params":{"events":[{"instanceId":"<instance-id>","seq":152,"topic":"logs","type":"log.append","taskId":"<task-id>","at":1799956801000,"data":{}}]}}
```

批量中的事件按 `seq` 递增，客户端逐条处理并在整批结束后保存游标。优先通知同时带上此前等待发送的日志，避免游标越过尚未收到的记录。较大的批次分到后续发送时机，仍遵守连接的总预算。任务进度推送合并中间值；日志历史的过滤和合并规则见下文。

常见类型包括 `task.accepted`、`task.updated`、`task.output`、`task.completed` / `task.failed` / `task.cancelled`、`task.sourceFailed`、`server.summary`、`log.append`、`file.created`、`file.deleted` 和 `files.cleared`。

## 简略服务器状态

仅订阅 `server.summary` 就能获得简略状态，不需要订阅日志。进度变化时按最多每秒 5 次推送，执行期间每秒更新耗时，阶段变化和任务结束优先更新。其订阅快照不会附带任务历史、日志和文件列表。

```json
{"status":"busy","serverTime":1799956801000,"task":{"taskId":"<task-id>","code":123,"status":"running","title":"第 2 集","phase":"download","batch":{"index":2,"total":5},"processedCount":1,"failedCount":0,"startedAt":1799956780000,"elapsedMs":21000,"itemElapsedMs":5000,"phaseElapsedMs":4000,"download":{"downloadedBytes":10485760,"totalBytes":52428800,"bytesPerSecond":2097152,"percent":20,"percentBasis":"bytes"},"processing":null},"lastTask":null}
```

服务器状态为 `idle`、`busy`、`stopping` 或 `cleaning`。空闲时 `task` 为空，`lastTask` 提供最近结束的任务。阶段有 `waiting`、`resolve`、`download`、`compress`、`merge`、`output` 和 `ready`。

下载数据包括已下载字节、总字节、每秒速率、百分比、线路和重试次数。M3U8 总字节无法提前确定时为 `null`，百分比按分片数量计算，`percentBasis` 为 `segments`，附带 `completedSegments` / `totalSegments`。压缩数据包括 `outputBytes`、`processedMediaMs` / `totalMediaMs`、`percent`，裁剪时也包含当前片段编号和总数。未知值使用 `null`，客户端应显示未知或不显示速率，而不是生成一个估计的总大小。

`elapsedMs` 是整个任务或批次耗时，`itemElapsedMs` 是当前批次项耗时，`phaseElapsedMs` 是当前阶段耗时。任务结束后这些数值冻结。

## 成品和文件管理

任务的 `outputs` 包含 `fileId`、`name`、`href`、`bytes`、`modifiedAt` 和批次项 `index`。成品另存于 `/dl/artifacts/<taskId>/<fileId>/<name>`，同名后续任务不会覆盖这个副本；原 `/dl/<name>` 地址继续服务旧客户端和网页。

`files.list` 返回当前输出目录的文件列表，已归档成品的 `href` 指向对应 `fileId` 的不可变副本，`resumable` 为 `true`；未归档的遗留文件返回原下载地址和 `resumable:false`，客户端应完整下载。`files.stat` / `files.delete` 可使用 `fileId`，也可以用 `name` 操作当前同名文件。按 ID 查询或删除历史成品时，不会删除后来生成的同名文件。执行任务期间不允许删除单个文件。

续传应将临时文件绑定服务器地址和 `fileId`，并持久保存 `href` 和总大小。身份记录缺失或变化时重新下载；`206` 的起点和总大小必须匹配。`200` 从头保存，`416` 只有身份和完整长度都确认时才表示已下载完毕。文件名仅用于显示和本地命名，同名新成品会使用新的 `fileId`。

`file.created` 更新同名项对应的成品；`file.deleted` 包含 `name`、`fileId` 和 `aliasDeleted`。只有 `aliasDeleted:true` 且 ID 与当前列表项一致时才移除该名称，删除历史副本不影响当前同名项。

`files.clean` 删除服务器下载、输出和保留成品，任务正在运行时需要传 `{stopRunning:true}`。清理持有执行槽的清理状态，避免新任务与删文件竞争。

通过现有 HTTP 接口清理也会发布同一 `files.cleared` 事件，网页和旧客户端保持原调用方式。

任务记录和对应成品保留最近 7 天，最多 1000 个终态任务。明确清理、删除文件或保留期结束后，旧地址可能返回 404。

## 完整日志

日志独立写入 `data/logs/*.jsonl`，包含 INFO、WARN、ERROR、其他模块的 DEBUG、FFmpeg 命令及其警告和错误，以及可用的任务 ID / code。原网页仍使用近期窗口。磁盘日志每段约 10 MiB，默认保留 7 天 / 最多 128 段，执行任务和导出期间不会清理其日志。

FFmpeg 版本、配置、编码器统计和普通帧输出等 stderr 不再写入日志或推送。警告和错误逐行保留；失败摘要保留有用诊断，避免再次输出整段 stderr。已有磁盘日志在翻页和导出时采用相同的清理规则，原文件保持原有字节位置。

连续的同任务、同阶段、同裁剪片段进度只保存最新值。任务切换、阶段切换、百分比回退及普通日志、警告和错误都会结束当前合并组。实时进度仍持续推送，`progressGroup` 标识可合并的进度组；尚未落盘的进度带 `pending:true`，`startCursor` 和 `cursor` 均指向当时已提交的日志末尾。下一条不同组的日志、历史读取、导出、任务结束或正常退出会提交最新进度，历史读取返回实际落盘范围。

`logs.tail` 读取最后一页，`logs.read` 支持前后翻页；每页最多 500 条 / 256 KiB。`limit`、`maxBytes`、`taskId`、`taskIds`、`level` 可用于限制和筛选。`taskIds` 接受最多 32 个任务 ID，订阅快照与实时日志使用相同的任务过滤条件。

```json
{"jsonrpc":"2.0","id":"logs-1","method":"logs.tail","params":{"limit":100}}
```

响应有 `entries`、`hasMore`、`nextCursor`、`endCursor` 和 `truncated`。每条记录附带 `startCursor` / `cursor`，合并后的进度范围从最早记录开始、到最新记录结束，可跨日志分段。向前翻页传 `after:nextCursor`；读取更旧的一页传 `before:nextCursor` 和 `direction:"backward"`。页数和字节限制按清理、合并后的记录计算；警告、错误不会合并。游标指向保留期外的文件时，`truncated` 为 `true`。

实时日志通过 `logs` 主题接收。客户端仅在显示日志或服务器日志统计时订阅日志，隐藏时暂停订阅，再打开时通过快照和历史翻页补齐。客户端保留有限的显示窗口，阅读历史时把新日志暂存为更新数量，回到最新时重新读取最新一页。

```json
{"jsonrpc":"2.0","id":"export-1","method":"logs.export","params":{"format":"txt"}}
```

导出固定在调用时的日志末尾，返回 `{name,href,bytes,endCursor}`。通过 HTTP GET 下载 `.txt` 或 `.jsonl`；生成后不会被后续日志改写。传 `taskId` / `level` 可以筛选。`logs.clear` 清空近期窗口，完整磁盘历史继续保留。

## 其他方法与连接边界

| 方法 | 参数和用途 |
| --- | --- |
| `system.ping` | 返回服务器时间 |
| `system.describe` | 插件能力、来源和分辨率 |
| `system.snapshot` | 获取状态、任务、日志和文件快照，可传 `taskIds` |
| `mod.list` | 下载插件列表，包含 `none` |
| `mod.search` | 搜索，参数沿用原 `POST /mod` |
| `mod.episodes` | 分集，参数沿用原 `POST /mod` |

错误使用 JSON-RPC `error`，其 `data.reason` 提供稳定原因，例如 `AUTH_REQUIRED`、`AUTH_INVALID`、`AUTH_SESSION_EXPIRED`、`AUTH_RATE_LIMITED`、`SERVER_BUSY`、`IDEMPOTENCY_CONFLICT`、`TASK_NOT_FOUND` 和 `FILE_NOT_FOUND`。

单个请求最多 256 KiB、每个连接最多 32 个未完成请求。服务器每 25 秒发送 WebSocket Ping，连接无响应则断开；发送积压超过 2 MiB 时以 1013 关闭，客户端重连后恢复订阅。反向代理需要转发 `/ws` 的 Upgrade / Connection 头并允许长连接。

默认任务数据写入 `data/`；`VIDEO_DATA_DIR`、`VIDEO_DOWNLOAD_DIR` 和 `VIDEO_OUTPUT_DIR` 可改变磁盘路径。客户端链接 QtWebSockets，原有下载、搜索、文件、任务和设置页面继续使用现有控制器接口。GitHub 后端管理继续调用 GitHub API。
