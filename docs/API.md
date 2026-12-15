# 管理 API 操作目录

基于官方 Tuwunel 管理路由，查询和写入都通过已登录管理员的服务端会话代理。空白字段代表无默认正文。参数详情以官方文档和上游源码为准。

| 分组 | 操作 | 方法 | 路径 | 说明 |
| --- | --- | --- | --- | --- |
| 用户 | 用户列表 | GET | `/_synapse/admin/v2/users` |  |
| 用户 | 用户列表（v3） | GET | `/_synapse/admin/v3/users` |  |
| 用户 | 用户详情 | GET | `/_synapse/admin/v2/users/{user_id}` |  |
| 用户 | 创建 / 修改用户 | PUT | `/_synapse/admin/v2/users/{user_id}` | 不支持的 user_type、external_ids、approved 字段会被上游忽略。 |
| 用户 | 停用 / 擦除用户 | POST | `/_synapse/admin/v1/deactivate/{user_id}` | erase=true 会标记擦除并清理资料；不是物理删除 Matrix ID，也不会撤回远端副本。 |
| 用户 | 重置密码 | POST | `/_synapse/admin/v1/reset_password/{user_id}` | MAS 模式不提供此端点。 |
| 用户 | 查询管理员权限 | GET | `/_synapse/admin/v1/users/{user_id}/admin` | MAS 模式不提供此端点。修改权限请使用创建 / 修改用户。 |
| 用户 | 已加入房间 | GET | `/_synapse/admin/v1/users/{user_id}/joined_rooms` |  |
| 用户 | 房间成员关系 | GET | `/_synapse/admin/v1/users/{user_id}/memberships` |  |
| 用户 | 推送配置 | GET | `/_synapse/admin/v1/users/{user_id}/pushers` |  |
| 用户 | 账户数据 | GET | `/_synapse/admin/v1/users/{user_id}/accountdata` |  |
| 用户 | 登录连接信息 | GET | `/_synapse/admin/v1/whois/{user_id}` |  |
| 用户 | 暂停 / 恢复用户 | PUT | `/_synapse/admin/v1/suspend/{user_id}` |  |
| 用户 | 生成用户访问令牌 | POST | `/_synapse/admin/v1/users/{user_id}/login` | 敏感操作：返回可代用户操作的令牌。MAS 模式不可用。请勿分享结果。 |
| 用户 | 批量撤回用户事件 | POST | `/_synapse/admin/v1/user/{user_id}/redact` | 异步任务；rooms 为空会撤回用户在所有已加入或被封禁房间中的事件，请谨慎指定范围。 |
| 用户 | 撤回任务状态 | GET | `/_synapse/admin/v1/user/redact_status/{redact_id}` |  |
| 用户 | 允许替换交叉签名密钥 | POST | `/_synapse/admin/v1/users/{user_id}/_allow_cross_signing_replacement_without_uia` | 临时放开交互认证限制，请确认用户身份。 |
| 用户 | 通过邮箱查询用户 | GET | `/_synapse/admin/v1/threepid/{medium}/users/{address}` |  |
| 用户 | 用户名可用性 | GET | `/_synapse/admin/v1/username_available` |  |
| 用户 | 获取共享密钥注册 nonce | GET | `/_synapse/admin/v1/register` | 注册表单使用管理员创建用户，无需共享密钥。此端点供已有 HMAC 注册流程使用。MAS 模式不可用。 |
| 用户 | 共享密钥 HMAC 注册 | POST | `/_synapse/admin/v1/register` | 需要在外部安全计算 HMAC；不要将 registration_shared_secret 填入系统。MAS 模式不可用。 |
| 设备 | 用户设备 | GET | `/_synapse/admin/v2/users/{user_id}/devices` |  |
| 设备 | 创建设备 | POST | `/_synapse/admin/v2/users/{user_id}/devices` |  |
| 设备 | 设备详情 | GET | `/_synapse/admin/v2/users/{user_id}/devices/{device_id}` |  |
| 设备 | 重命名设备 | PUT | `/_synapse/admin/v2/users/{user_id}/devices/{device_id}` |  |
| 设备 | 删除设备 | DELETE | `/_synapse/admin/v2/users/{user_id}/devices/{device_id}` |  |
| 设备 | 批量删除设备 | POST | `/_synapse/admin/v2/users/{user_id}/delete_devices` |  |
| 注册令牌 | 注册令牌列表 | GET | `/_synapse/admin/v1/registration_tokens` |  |
| 注册令牌 | 创建注册令牌 | POST | `/_synapse/admin/v1/registration_tokens/new` |  |
| 注册令牌 | 注册令牌详情 | GET | `/_synapse/admin/v1/registration_tokens/{token}` |  |
| 注册令牌 | 修改注册令牌 | PUT | `/_synapse/admin/v1/registration_tokens/{token}` |  |
| 注册令牌 | 删除注册令牌 | DELETE | `/_synapse/admin/v1/registration_tokens/{token}` |  |
| 房间 | 房间列表 | GET | `/_synapse/admin/v1/rooms` |  |
| 房间 | 房间详情 | GET | `/_synapse/admin/v1/rooms/{room_id}` |  |
| 房间 | 删除房间（同步） | DELETE | `/_synapse/admin/v1/rooms/{room_id}` | 移出本地成员并清理本地存储，不会删除其他服务器的副本。 |
| 房间 | 房间成员 | GET | `/_synapse/admin/v1/rooms/{room_id}/members` |  |
| 房间 | 房间状态 | GET | `/_synapse/admin/v1/rooms/{room_id}/state` |  |
| 房间 | 房间事件 | GET | `/_synapse/admin/v1/rooms/{room_id}/messages` | 端到端加密事件仅返回密文，本系统不能解密。 |
| 房间 | 事件上下文 | GET | `/_synapse/admin/v1/rooms/{room_id}/context/{event_id}` |  |
| 房间 | 按时间定位事件 | GET | `/_synapse/admin/v1/rooms/{room_id}/timestamp_to_event` |  |
| 房间 | 空间层级 | GET | `/_synapse/admin/v1/rooms/{room_id}/hierarchy` | 仅本地已知房间。 |
| 房间 | 封禁状态 | GET | `/_synapse/admin/v1/rooms/{room_id}/block` |  |
| 房间 | 设置房间封禁 | PUT | `/_synapse/admin/v1/rooms/{room_id}/block` |  |
| 房间 | 设置房间管理员 | POST | `/_synapse/admin/v1/rooms/{room_id}/make_room_admin` |  |
| 房间 | 房间前向极值 | GET | `/_synapse/admin/v1/rooms/{room_id}/forward_extremities` |  |
| 房间 | 清理前向极值 | DELETE | `/_synapse/admin/v1/rooms/{room_id}/forward_extremities` |  |
| 房间 | 删除房间（异步） | DELETE | `/_synapse/admin/v2/rooms/{room_id}` |  |
| 房间 | 删除任务状态 | GET | `/_synapse/admin/v2/rooms/delete_status/{delete_id}` |  |
| 房间 | 房间删除任务 | GET | `/_synapse/admin/v2/rooms/{room_id}/delete_status` |  |
| 房间 | 将用户加入房间 | POST | `/_synapse/admin/v1/join/{room_id_or_alias}` |  |
| 房间 | 清理房间历史 | POST | `/_synapse/admin/v1/purge_history/{room_id}` |  |
| 房间 | 历史清理状态 | GET | `/_synapse/admin/v1/purge_history_status/{purge_id}` |  |
| 媒体 | 媒体元数据 | GET | `/_synapse/admin/v1/media/{server_name}/{media_id}` |  |
| 媒体 | 删除单个本地媒体 | DELETE | `/_synapse/admin/v1/media/{server_name}/{media_id}` |  |
| 媒体 | 按时间与大小删除媒体 | POST | `/_synapse/admin/v1/media/delete` | 时间按文件修改时间计算。默认保留头像。此 API 没有 dry-run；调用会立即删除。 |
| 媒体 | 清理远程媒体缓存 | POST | `/_synapse/admin/v1/purge_media_cache` | 按文件修改时间，非最后访问时间。删除后可能从远程重新下载。 |
| 媒体 | 用户媒体列表 | GET | `/_synapse/admin/v1/users/{user_id}/media` |  |
| 媒体 | 删除一页用户媒体 | DELETE | `/_synapse/admin/v1/users/{user_id}/media` | 每次仅删除一页。继续删除应保持 from=0，因为剩余数据会重新排序。 |
| 媒体 | 房间引用媒体 | GET | `/_synapse/admin/v1/room/{room_id}/media` | 只包含未加密事件中的媒体引用。 |
| 媒体 | 用户媒体统计 | GET | `/_synapse/admin/v1/statistics/users/media` |  |
| 联邦 | 联邦目标 | GET | `/_synapse/admin/v1/federation/destinations` |  |
| 联邦 | 联邦目标详情 | GET | `/_synapse/admin/v1/federation/destinations/{destination}` |  |
| 联邦 | 共享房间 | GET | `/_synapse/admin/v1/federation/destinations/{destination}/rooms` |  |
| 联邦 | 重试联邦连接 | POST | `/_synapse/admin/v1/federation/destinations/{destination}/reset_connection` |  |
| 服务器 | 服务器版本 | GET | `/_synapse/admin/v1/server_version` |  |
| 服务器 | 发送服务器通知 | POST | `/_synapse/admin/v1/send_server_notice` |  |
| 服务器 | 发送幂等服务器通知 | PUT | `/_synapse/admin/v1/send_server_notice/{txn_id}` |  |
| 服务器 | 后台任务 | GET | `/_synapse/admin/v1/scheduled_tasks` |  |
| 服务器 | 获取原始事件 | GET | `/_synapse/admin/v1/fetch_event/{event_id}` |  |
| 用户 | 原生账号锁定状态 | GET | `/_matrix/client/v1/admin/lock/{user_id}` |  |
| 用户 | 原生锁定 / 解锁账号 | PUT | `/_matrix/client/v1/admin/lock/{user_id}` |  |
| 用户 | 原生账号暂停状态 | GET | `/_matrix/client/v1/admin/suspend/{user_id}` |  |
| 用户 | 原生暂停 / 恢复账号 | PUT | `/_matrix/client/v1/admin/suspend/{user_id}` |  |

共享密钥注册操作接受已计算的 HMAC，不接收或持久化 registration_shared_secret。日常创建用户使用管理员 PUT users API。

## 1.4 / 1.5 管理台扩展接口

这些是面板自身的认证接口，使用服务器端会话 Cookie；POST 同时要求 Origin 与 X-CSRF-Token。它们组合上游已有 API，不假设 Tuwunel 有原生监测 API。

| 方法 | 路径 | 用途 |
| --- | --- | --- |
| POST | `/api/auth/discover` | 探测目标服务器认证能力；1.5 新增 `nativeOidc`、`issuer`，服务器启用 OIDC 时返回 `password:false` |
| POST | `/api/directory` | 用户目录分页与分类，1.5 新增 `status:"unerased"\|"erased"` 及 `counts.bridgesPending` / `counts.bridgesErased` / `pendingGroups` |
| POST | `/api/rooms` | `{from, search}`，每批 20 个房间，补充头像并保留 `next_batch`、`total_rooms`；详情失败时保留房间 ID |
| GET | `/api/media/jobs` | 当前 homeserver 的媒体任务与逐人进度（1.5 包含 `keepAvatar` 与 `preserved` 头像保留计数） |
| POST | `/api/media/jobs` | `{users:["@alice:example.com"], confirmation:"删除 1 位用户的全部媒体", keepAvatar:true}`，去重后 1–1000 位本地用户；`keepAvatar` 默认 `true` |
| POST | `/api/media/jobs/cancel` | `{id}`，停止后续处理；已经在途的上游请求可能完成 |
| GET | `/api/observability` | 当前 homeserver 的只读采集快照、采集时间与过期状态；未配置返回 `available:false` |

媒体任务默认开启 `keepAvatar: true`：清理前先读取 `GET /_synapse/admin/v2/users/{user_id}` 提取用户当前 `avatar_url`，再分页枚举并并发调用 `DELETE /_synapse/admin/v1/media/{server_name}/{media_id}` 精准跳过头像文件（读取资料失败则直接中止以防误删）；显式关闭 `keepAvatar` 或用户无本地头像时，使用批量 `DELETE /_synapse/admin/v1/users/{user_id}/media?from=0&limit=100` 循环清空。文件总量不设 100 个上限，最多并行 3 位用户。当前服务器只允许一个批量媒体或桥接清理任务运行。失败保留已删除计数，重试只处理仍存在的文件；退出/权限失效或服务重启会中断任务，重启不自动恢复不可逆操作。任务完成、部分失败、取消与中断均有不同状态。

`GET /api/observability` 不带参数仍返回完整快照。可用 `view=metrics`、`view=configuration` 或 `view=registration` 分别读取运行指标、服务器配置或注册审计。各视图均核对管理员登录身份、服务器地址和 Matrix 域名。配置沿用字段白名单。

- 指标首屏读取 `snapshot.history`。后续请求可加 `since=<最后一个样本的 at 毫秒时间戳>`。当 `snapshot.historyDelta` 为真时追加样本，并仅保留最后 `snapshot.historyCount` 条。游标移出窗口、采集器重启或时间戳乱序时用返回的完整窗口替换本地历史。
- `POST /api/observability/account` 接受 `user_id`，校验同源和 CSRF，仅返回注册审计可用性和该账号的 `creation`。没有该记录时不提供 IP。

采集器格式与 Docker 部署参见 [服务器监测](observability.md)。注册 IP 来自可信成功注册日志，而非 whois；读取配置再次使用字段白名单过滤，不向浏览器返回秘密配置。

## 1.7.8 悬空房间

所有接口均需管理员会话，POST 还需同源和 CSRF 校验。

| 方法 | 路径 | 作用 |
|---|---|---|
| POST | `/api/orphan-rooms/preview` | 提交 `{}`。完整扫描房间目录，只返回 `joined_local_members` 明确为零且总人数已知的房间。返回 `planId`、`expiresAt`、`total` 和 `rooms`，空索引单列在 indexes，预检异常见 unavailable 和 issues |
| POST | `/api/orphan-rooms/run` | 传入 `planId`、已选 `rooms` 的 ID 数组及 `confirm`。选择整个已预检集合时以 `all: true` 替代数组。确认文字须为 `删除 N 个房间`，N 对应实际数量 |
| GET | `/api/orphan-rooms` | 返回本服务器最近任务。可查询 `running`、`stage`、`processed`、`deleted`、`failed`、`issues`、`media` |

默认只选择普通房间。处理空索引时传 indexOnly=true，确认文字为「删除 N 个空索引」。两种模式不混选，all 只覆盖当前分类。空索引要求目录中的本服及全部加入人数和状态事件数为零，详情与成员接口均明确返回 404 M_NOT_FOUND，本地及远端媒体引用为空。清理前重新核对，清理后要求条目已从完整目录消失。空索引任务不删除媒体。无法确认的条目不进入可选集合。

预检绑定会话和服务器，返回 `serverTime` 与 `expiresAt`，有效期为 10 分钟。每个 `planId` 只能提交一次。如果仍有未选房间，启动响应额外返回仅供该会话使用的 `nextPlanId`，不会出现在共享进度中。该标识只覆盖原预检中未提交的房间，有效期不延长。仅在同一任务结束且所有选中房间删除成功时使用该标识继续。发生冲突、部分失败或过期时重新预检，禁止自动重复删除请求。同一会话的新预检替换旧预检。任务与历史保留和单房间清理互斥。预检和进度仅驻留内存，逐房结果记录在审计日志。后台任务不会因关闭页面而取消。

删除前复查房间详情、完整成员名单和本服人数。原生 `DELETE /_synapse/admin/v1/rooms/{room_id}` 使用 `purge: true` 与 `block: false`。无原子条件删除，服务器可能在最后检查后接受新的加入。遇到踢人回执或删除后未返回 `404 M_NOT_FOUND` 时报告异常，不把该房间的文件纳入清理。

`media` 包含本地去重数量 `total`、核实删除 `deleted`、原始文件字节数 `bytes`、保留 `kept`、删除失败或未核实 `failed`、远端引用 `remote` 和加密房间数 `encryptedRooms`。清理前核对本地上传者、消息发送者、剩余房间的媒体与状态以及用户头像。无法完整扫描引用时保留所有附件并返回 `media.error`。密文、外部链接及并发产生的引用不能穷尽。不会调用全局远端缓存清理。

## 1.7.4 消息保留与单房间任务

这些管理台接口需要已验证的管理员会话。写请求和预览均需要合法 Origin 与 `X-CSRF-Token`。单房间任务和消息保留策略共享同一 homeserver 的执行锁。任务运行中可通过 `/api/tasks/overview` 的 `roomCleanup` 查看进度。

| 方法 | 路径 | 用途 |
|---|---|---|
| GET / PUT | `/api/history-policy` | 读取或保存消息保留策略。保存时传 `confirm: true`，`syncRedactions` 决定是否在本机清理前发送并验证撤回。新请求默认开启，旧数据中缺失该字段时按关闭读取 |
| POST | `/api/history-policy/preview` | 返回扫描房间的待撤回数、可清理本机事件数、前身房间和乱序标志 |
| POST | `/api/history-policy/run` | 传 `confirm: true`，可传 `background: true`。结果在 `lastResult`，区分 `counts.redactedEvents` 与 `counts.purgedEvents`，仅当 `eventsCountKnown` 为真时本机事件总数完整 |
| POST | `/api/history-policy/cancel` | 请求停止当前策略执行 |
| POST | `/api/room-cleanup/preview` | 只读预览，返回 `planId`、`previewAt`、`matched`、`encryptedSkipped`、`skippedLocal`、`alreadyRedacted`、`purgeableEvents` 和 `outOfOrderTs` |
| POST | `/api/room-cleanup/run` | 提交原预览参数及 `planId`、`previewAt`、`confirmRoom`。确认值须为完整房间 ID。校验会话和目标范围后后台执行 |
| GET | `/api/room-cleanup` | 当前服务器最近一次单房间任务。运行状态只保存在内存中，结束后保留审计。`redactedEvents` 为服务器接受数，`purgedEvents` 为本机清理统计，未知时为 null |
| POST | `/api/room-cleanup/cancel` | 传当前任务 `jobId` 停止后续操作，不会回滚已提交的操作 |

### 历史记录与位置共享

策略的 `redactProfileHistory` 启用旧成员昵称、头像及旧房间名称、头像、主题的撤回。`redactExpiredShares` 为已结束的共享状态卡片启用撤回。两项均要求 `syncRedactions: true`。缺失字段在已保存策略中按关闭读取。新提交的同步策略未指定 `redactExpiredShares` 时按开启处理。面板保存的策略自动开启两项，包含本服事件，且要求成功同步撤回后才清理本机历史。执行前按类型与状态键匹配当前事件 ID，缺失、重复或跨房间的状态会阻止资料清理。普通定位和坐标消息随历史处理。

单房间新增以下参数，执行时原样提交预览输入与确认信息。

- `kind: "redacted"` 需要 `beforeTs`。仅处理具有服务器撤回标记的原记录及撤回通知。第一条未确认撤回的普通事件、时间边界或最后一个事件会形成受保护的排他边界。只调用历史删除接口，不发送新撤回。
- `kind: "location"` 支持可选 `beforeTs`。识别 `m.location`、`m.room.message` 中的定位、编辑、`m.beacon`、`m.beacon_info` 及对应 MSC3488 和 MSC3672 类型，支持带发送者后缀的 `m.beacon_info.@user:server.1`。保留活动的共享卡片，跳过密文。只发送撤回，不删除整段时间线。
- `kind: "time"` 可选 `redactProfileHistory`，并自动处理过期且已结束的共享卡片。其他单房间模式不接受开启资料撤回。
- 范围预览中的 `profileHistory`、`locationHistory` 分别列出资料和位置事件的分类与无法同步数量。这些匹配项已经包含在总数中。`redactionNotices` 统计过期通知，`deferredRedactions` 提示受边界保护的撤回记录。
- 原生任务返回完成后，面板按原排他边界回读本机时间线。若边界丢失或仍有目标记录，任务会报告失败。服务器无法提供统计时 `purgedEvents` 可能为空，`verifiedPurgedEvents` 单独统计经回读确认已移除的预期记录。已提交的删除不能回滚。

单房间媒体预览的请求示例如下。

```json
{
  "roomId": "!example:example.org",
  "kind": "media",
  "deleteLocalEvents": true
}
```

`kind` 可选 `media`、`time`、`event` 或 `replay`。`media` 可选传毫秒时间戳 `beforeTs`，缺省匹配全部可识别媒体消息。`time` 必须传 `beforeTs`，`event` 必须传本房间的 `eventId`。边界不包含在清理范围内。`deleteLocalEvents: false` 仅匹配远端用户。单房间任务使用当前会话发出撤回。媒体模式不会删除文件或提交整段历史清理。

预览有效期 10 分钟。目标、事件边界或筛选条件变化会返回 409，需重新预览。单房间任务不会修改定时策略和下次运行时间。详情见 [消息保留与房间媒体清理](../README.md#16-消息保留与房间媒体清理)。

### 补发撤回与预检凭据

`POST /api/room-cleanup/preview` 接受以下补发请求。只传事件 ID，无需上传消息正文。

```json
{
  "roomId": "!example:example.org",
  "kind": "replay",
  "eventIds": ["$missing1", "$missing2"],
  "deleteLocalEvents": true
}
```

`eventIds` 须为 1 至 400 个不同的有效 ID。禁止同时指定 `beforeTs` 或 `eventId`。预览中的 `presentEvents` 和 `alreadyRedacted` 均被跳过。执行时沿用单房间确认流程，再次检查范围，在时间线中核对每个撤回事件 ID 及目标 ID。补发不会调用 `purge_history`。

预检返回 `executor`，单房间预览及策略预检中的每个房间包含 `executorJoined`。其值为 `null` 代表没有核实，加入状态也不能证明撤回权限。策略预检的 `credentialType` 区分 `oauth`、`token` 和 `session`。后台执行策略可同时提交 `confirm: true`、`background: true` 和 `review`，其中 `review.settings` 为完整保存的策略参数，`review.previewAt` 为预检返回的 `nowTs`。策略不匹配或超过 10 分钟返回 409。策略结果的 `counts.verifiedRedactions` 表示通过服务器时间线复核的数量，不代表每台客户端已同步。

### 房管授权

| 方法 | 路径 | 用途 |
|---|---|---|
| GET | `/api/room-moderator?roomId=…` | 返回房间权限 `roles`、当前授权账号 `owner` 和是否启用 OAuth。权限暂不可读时可继续解除旧授权 |
| POST | `/api/room-moderator/auth/start` | 发起 OAuth 授权，返回跳转 URL。使用一次性浏览器 nonce、state 和 PKCE。回调检查原管理员会话、服务器及房管权限 |
| POST | `/api/room-moderator` | 仅在未启用 OAuth 时接受房管提供的专用 `token` |
| POST | `/api/room-moderator/revoke` | 移除该房间的凭据，尝试撤销专属 OAuth 会话 |

写入均须包含相同的 `roomId` 和 `confirmRoom`，已有授权需要先解除。每台服务器最多保存 500 个授权。面板从 `GET /_synapse/admin/v1/rooms/{room_id}/state` 读取创建、成员和权力等级，筛选本服、已加入且符合发送撤回事件和撤回他人消息两项要求的用户。用 Matrix `whoami` 验证实际身份。房管凭据不用于管理接口。

预检和执行记录中 `moderator` 表示使用房管逐条撤回。后台执行时将预检返回的 `grantsRevision` 原样传入 `review.grantsRevision`。授权发生变化时旧预检返回 409，单房间 `planId` 同样绑定授权版本。执行时重新核实房管权限和身份。启用同步且已有房间授权时优先使用房管，对目标 ID 调用客户端撤回接口。仅清理服务器的策略不使用房管凭据。

### 管理员清理

面板固定使用 `syncRedactions: true` 和 `allowUnsyncedPurge: false`。旧策略和直接调用 API 的客户端保留以下参数。预检、保存和 `review.settings` 须一致。

| syncRedactions | allowUnsyncedPurge | 行为 |
|---|---|---|
| true | true | 管理员清理，预检已识别为无法同步的消息允许仅清理本机 |
| true | false 或省略 | 全部撤回后清理，检测到不支持的目标时停止该房间操作 |
| false | 任意 | 仅清理服务器，不请求撤回 |

没有房管授权且管理员未加入目标房间或没有撤回权限时，按原本地发送者、单一房间和精确毫秒调用 `POST /_synapse/admin/v1/user/{user_id}/redact`。传入非空的单房间 `rooms`、相等的 `after_ts` 和 `before_ts`、本批实际数量 `limit` 与 `use_admin: false`。通过 `GET /_synapse/admin/v1/user/redact_status/{redact_id}` 等待完成，检查 `failed_redactions` 及目标事件的撤回标记。实现适配 Tuwunel 2.1 及之后的 2.x。不会自动入房、提权或为其他用户申请访问令牌。

预检的 `totalUnsynced` 和结果的 `counts.unsyncedEvents` 统计无法同步的目标，不能当作实际清理数。房间明细的 `adminRedaction` 返回 `unsynced`、`remote`、`departed`、`ambiguous`。单房间预览和执行同样支持精确管理员撤回，但始终要求所有目标可撤回。缺失原事件的 `replay` 仍须通过房间成员发起。

## 1.7.7 对象存储

端点要求当前服务器的管理员会话。所有 POST 校验同源和 CSRF。桶标识必须在当前 homeserver 和 Matrix 域名绑定的部署配置中。端点不接收 URL、密钥、原始 XML 或对象删除参数。

- `GET /api/s3` 返回 `buckets` 中最近完整的容量统计、告警级别、可选的本地目录统计 disk 及独立的 usageError、diskError。不会触发存储服务请求。未配置时数组为空。概览接口的 `s3Alerts` 为需注意的配置 ID 列表。
- `POST /api/s3/refresh` 接受 `{"id":"matrix-media"}`，异步扫描并通过 GET 查询进度。并发请求复用运行任务。手动扫描间隔不足 30 秒返回 429。携带 "automatic":true 时复用最近 60 秒结果，返回 running 表示是否需要继续轮询。
- `POST /api/s3/budget` 接受 `{"id":"matrix-media","limitGiB":100,"warnPercent":80}`。设置保存在面板数据卷。预算为零关闭提醒。
- POST /api/s3/users 接受 {"user_id":"@alice:example.org"}，核对当前服务器的上传原件，返回 disk 和 s3 字节数、count 总数、unmatched 未确认数以及 at 清单时间。清单未接入或不可用时对应列为 null。未定位时只能将已确认部分作为下限。
- 已移除桶生命周期端点。媒体任务中的 storageScope 表示 Tuwunel 请求的清理范围。计数来自上游接口，不保证每个存储副本都已删除。
