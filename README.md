# Tuwunel Admin

中文 Tuwunel / Matrix 管理中心。**Rust + Tokio + Axum 后端，React / TypeScript 前端**。生产镜像不再需要 Node.js，所有运行设置通过 `config.toml` 管理，不读取 `.env`。

当前版本 **1.7.8**。双架构镜像 `utoptop/tuwunel-admin:1.7.8`，同步更新 `:1.7` 和 `:1.0` 标签。支持 `linux/amd64` / `linux/arm64`。MIT License。

## 1.7.8 悬空房间清理

- 修复远端用户 ID 含斜杠或历史账号本地部分为空时误报本服成员的问题。删除前仍会检查本服人数、完整成员清单和房间详情。
- 「房间管理 → 悬空房间」把有记录的房间和仅剩目录的空索引分开列出。全选和确认仅作用于当前分类。空索引需要再次核对零成员、零状态事件、无媒体引用，完成后从完整目录验证移除。
- 批量处理会合并各房间的头像保护清单。房间头像即使同时作为普通图片发送，也不会纳入该批附件清理。

## 1.7.7 存储用量和清理范围

- 「S3 存储桶」只读统计 R2 或 S3 的对象数量与容量，可设置容量告警。页面可见时每分钟自动更新，后台按配置更新。已移除桶生命周期接口，已有服务商规则保持原样。
- 「存储用量」按用户展示上传合计、本地磁盘与 S3 副本。可只读挂载媒体目录。跨存储复制的原件各计一次，无法定位的原件有单独提示。
- 「Tuwunel 生命周期」按来源清理本服上传，影响磁盘与 S3 上的匹配副本。接入 S3 后强制保留用户和房间头像，阻止无法保护头像的联邦缓存清理。冲突的旧策略需核对后重新保存。[配置和统计口径](docs/s3.md)

## 1.7.5 连续清理与服务器监测

- 打开「房间管理 → 悬空房间」后自动扫描。可以用行尾的删除按钮处理单个房间，也可以勾选多个房间，核对后一次确认。删除成功后保留搜索条件、滚动位置和剩余房间，继续清理无需手动扫描。
- 预检有效期为 10 分钟，连续操作不会延长。需要重新核对、预检过期或出现部分失败时，面板自动刷新并清空勾选。每次删除仍需单独确认，执行前会复查成员。
- 「服务器监测」把指标、配置和注册审计分开请求。图表使用增量采样，显示区间最低和最高值。页面切到后台时暂停网络请求，回到前台立即同步。HAProxy 后端会话数和进程入站连接分别标注。
- 监测快照仍兼容原有采集容器。详见[指标来源与部署说明](docs/observability.md)。

## 消息保留

进入「房间管理 → 消息保留」，设置保留天数和房间范围，按需开启定时执行。点击「预检清理范围」，检查截止时间、事件数和房间权限，确认后执行。旧定时策略在重新保存前保留原有行为。

1. 面板自动查找过期消息、编辑、坐标更新、已结束的共享卡片和已替换的历史资料。位置卡片同时识别标准、MSC3672 和带发送者后缀的事件类型。活动中或无法判断结束时间的共享卡片、当前成员资料与房间权限会保留。
2. 执行账号通过管理员任务或房间权限发送撤回。某个房间包含管理员任务不支持的事件时，先在预检明细授权一位有撤回权限的本服房管。面板会跳过权限不足的房间，其他房间可以继续处理。
3. 回读撤回结果后，面板清理安全边界内的本机记录和过期撤回通知，再次查询时间线。新的撤回通知需要保留供其他设备同步。客户端的占位、离线设备副本和联邦服务器上的历史无法由本机强制擦除。
4. 只需处理某一类内容时，进入「房间列表 → 查看 → 消息清理 → 按类型清理或补发撤回」。单独选择位置共享时无法识别密文中的位置。按时间清理会包含过期密文。

## 悬空房间

进入「房间管理 → 悬空房间」即可查看自动扫描结果。结果包含没有已加入的本服成员、仍有远端成员的联邦房间。勾选要删除的房间，核对确认窗口内的完整清单并输入提示文字。删除不可撤销，建议先在测试房间验证，并确保有可恢复的主服务器备份。

- 面板按每个房间复查成员列表、总人数和本服人数。发现刚加入的本服账号（包括桥接用户）、信息变化或无法核对时跳过。上游没有“仅在仍为空时删除”的原子操作，最后一次检查到删除之间仍有并发加入风险。活跃服务器建议在低峰期操作。
- 调用 [Tuwunel 原生房间删除接口](https://github.com/matrix-construct/tuwunel/blob/main/src/api/admin/rooms/delete_room.rs) 并启用 `purge`，不封禁房间。只有回读确认房间不存在后才回收附件。联邦房间今后仍可能再次加入。
- 本服媒体由多个房间共享。面板只处理能核对上传者和发送者、在其他房间可见媒体和当前状态以及用户头像中未发现引用的本地文件。保留无法核实的文件。服务器不能看见密文内部的引用，也没有按房间清理远端媒体缓存的接口。不要用全站清缓存替代单房间清理。
- 在「悬空房间」查看核实删除数、异常、附件大小和保留数。附件大小按文件元数据统计，数据库压缩和实际磁盘释放可能延后。删除本服副本无法清除其他服务器或客户端已缓存的气泡。无需修改 HAProxy。

## 1.7.2 本服房管授权与消息保留

服务器管理员可以在房间外扫描和清理本机历史。Matrix 单独判断谁有权撤回房间里的消息。房间由本服用户创建时，面板会识别创建者、房间版本和当前权限。管理员已具备房间权限时，直接用当前执行账号即可。

1. 在「房间管理 → 消息保留 → 设置策略」选择「仅指定房间」，添加房间。点击「预检清理范围」。
2. 在「核对范围」中展开目标房间。如果有联邦用户、已离房成员等无法按原发送者撤回的消息，点击「房间权限与授权」。也可以从已选房间旁的「授权」直接进入。
3. 请列表中的本服房管本人通过 Matrix OAuth 授权。未启用 OAuth 的服务器可使用该房管专门提供的访问令牌。授权仅用于面板上该房间的手动和定时撤回，实际发出的撤回会显示房管身份。服务器管理员无需入房。
4. 重新预检并核对房间、截止时间与撤回账号，确认执行。在「执行记录」查看提交、核验和本机清理结果。单房间的「消息清理」也可以管理授权、撤回媒体消息或补发撤回。

房管需在房间内并拥有撤回他人消息的权限。面板按 [Matrix v12](https://spec.matrix.org/latest/rooms/v12/) 识别创建者和额外创建者，旧房间检查当前权限等级。授权失效时请解除后重新授权。已下载文件、客户端缓存和未同步的联邦副本可能保留。

Matrix 令牌可能具备更广的账号权限。面板按服务器、房间和账号加密绑定，后台仅在核验身份和发送该房间撤回时使用房管的 Matrix 访问令牌。授权适用于该服务器的面板管理员及定时任务。请保护数据卷和备份，勿把令牌发送给他人。解除授权会移除本地凭据，并尝试撤销对应 OAuth 会话。手工导入的令牌需由持有人在 Matrix 端另行注销。

## 管理员免入房撤回的范围

未设置房间授权，且执行账号未入房或已确认没有房间撤回权限时，面板用服务器管理员凭据调用 [Tuwunel 管理员撤回任务](https://github.com/matrix-construct/tuwunel/blob/main/src/api/admin/users/redact.rs)。Tuwunel 以原发送者身份生成撤回事件。范围限于仍在房间的本地账号发送的普通消息和加密消息。只要同一毫秒的筛选范围还涉及其他记录或成员事件，就不会发起该批撤回。联邦发送者、已离房的发送者及其他事件类型可能无法同步。正式提交的任务失败或回读核验失败时，面板不会继续删除该房间的历史。

## 1.7 撤回预检与补发

在「房间管理 → 消息保留」预检时，先核对执行账号、截止时间和各房间匹配数。策略优先使用后台授权账号，单房间清理使用当前登录账号。对已经删除原始记录的补发任务，仍需使用具备房间撤回权限的成员账号。面板不会自动加入房间。

- 执行记录分别显示匹配数量、服务器接受的撤回、时间线核验结果和本机清理数量。提交后核验失败会停止该房间后续的本机清理。定时任务与手动运行继续使用已保存的范围和凭据。
- 旧版本如果已清理本机历史且客户端仍有副本，可在单房间「补发撤回」中粘贴消息链接、事件 ID 或 Matrix 事件 JSON，也可导入 JSON / TXT。浏览器仅提取事件 ID。编辑事件 `m.replace` 只对应一次编辑，原消息需单独核对。每批最多 400 个 ID。
- 预览会跳过仍在时间线中的事件和已有撤回记录的事件。核对房间后输入完整房间 ID 确认，补发只产生撤回事件。缺失事件无法靠服务器还原其房间归属，请优先使用带房间 ID 的来源。原消息仍在的情况应使用常规清理。
- 面板按预检时的截止时间重新扫描。更改已保存策略或预检超过 10 分钟后需重新预检。实际送达情况取决于客户端后续同步，已下载文件不会被远程擦除。

## 1.6 消息保留与房间媒体清理

1. 在「房间管理 → 消息保留」配置保留天数和房间范围，先预检。预检最多展示 20 个目标房间，实际执行覆盖所选范围。建议先选一个测试房间。
2. 通过客户端接口发送撤回需要房间权限。未入房时，1.7.1 会对支持的本地消息使用管理员撤回任务。定时任务和手动运行策略优先使用已配置的后台凭据。未配置时可用当前管理员会话手动执行。面板不会自动加入房间或提升权限。
3. 在「房间管理 → 房间列表 → 查看 → 消息清理」可按时间、事件 ID 或媒体类型单独处理一个房间。选择「媒体消息」并留空时间即可扫描全部历史媒体消息。预览后输入完整房间 ID 确认。任务在后台执行，可从活动中心查看或停止。已发出的撤回和已提交的本机任务无法取消。
4. 媒体模式识别图片、视频、音频、语音、文件、贴纸及媒体编辑。无法从 `m.room.encrypted` 确定类型时跳过并计数。按时间或事件边界清理历史则会包含范围内的密文。仅撤回媒体消息会保留 MXC 文件，避免影响其他引用。要释放文件空间，请单独评估「媒体与存储」的清理范围。

### 撤回和本机清理如何配合

Tuwunel 的 [历史清理实现](https://github.com/matrix-construct/tuwunel/blob/main/src/service/rooms/timeline/purge.rs) 只处理本机记录。面板分页读取 [房间事件](https://matrix-construct.github.io/tuwunel/development/compliance/synapse-admin.html#rooms)，通过管理员任务或 [Matrix 撤回接口](https://github.com/matrix-construct/tuwunel/blob/main/src/api/client/redact.rs) 逐条发出撤回，再读取时间线核验。时间线读取失败、权限不足或核验未通过时，不提交该房间的历史删除。已撤回事件及撤回通知不会重复撤回。

本机删除使用排他事件边界，保留边界本身和房间状态。时间戳乱序时，只清理第一条未过期事件之前的连续历史，后面的过期消息仍可单独撤回。单次扫描超过 100 万个事件或 2 万页会停止，不会以不完整的预览执行删除。大房间可按较早的事件 ID 分段处理。

客户端在后续 `/sync` 中接收撤回通知，具体显示由各客户端决定。撤回计数表示服务器接受的请求数，不能证明每个设备已处理。长期离线设备、已下载的副本、远端服务器及之前已由本机直接删除的消息都无法保证清除。原始 API 工具中的 `purgeHistory` 和 `purgeHistoryByEvent` 仍直接调用本机接口。

## 1.5.0 改进

- **桥接用户清理与归档优化**：区分「待清理」与「已擦除归档」桥接账号（清理后自动归档并标示 `已擦除`，不再与未清理账号混淆）；加固停用后的资料清空、设备注销、逐项媒体删除回退与历史封禁房间账户数据兼容。
- **用户媒体清理默认保护头像**：清理单个或批量用户媒体时默认开启「保留用户当前头像」，自动读取 `avatar_url` 并逐项精准跳过头像 MXC；用户媒体列表高亮标记「当前头像」防止误删。
- **原生 OIDC 纯净登录**：服务器启用原生 OIDC / OAuth 认证时，登录页自动隐藏账号密码登录与管理员令牌入口，仅展示 OIDC 认证入口，后端同步拦截密码登录请求。
- **全新 Apple / macOS 现代通透 UI**：全面重构界面设计与双主题系统，采用温润中性底色、细腻毛玻璃侧栏与顶栏、macOS 分段控件与原生开关、渐变折线监测图及更清晰的文字层级。

![浅色房间管理](docs/rooms-v14-light.jpg)
![深色用户管理](docs/users-v14-dark.jpg)

## 部署

```bash
git clone https://github.com/utoptop/tuwunel-admin.git
cd tuwunel-admin
cp config.example.toml config.toml
# 按下方示例编辑 config.toml
docker compose up -d
```

Compose 只读挂载 `config.toml`，持久化 `/app/data`，默认绑定宿主机 `127.0.0.1:8080`。更改端口映射请编辑 `compose.yaml`，不使用 `.env`。服务器启动时读取配置，更改后运行 `docker compose restart`。

### 固定并锁定 Matrix 服务器

```toml
[server]
listen = "0.0.0.0:8080"
public_url = "http://localhost:8080"
cookie_secure = false
static_dir = "./dist"

[matrix]
homeserver = "https://matrix.example.com"
locked = true
allowed_homeservers = []

[storage]
data_dir = "./data"
```

登录页只展示固定服务器信息，不提供地址输入框。是否允许更换服务器只能由部署者修改此配置并重启决定；后端会拒绝其他地址，不能通过直接调用 API 绕过。

密码登录的上游是 Docker 内网服务时，可以直接配置 `homeserver = "http://tuwunel:8008"`，并将两个容器加入同一网络。Matrix 地址应是实际客户端 API 的 origin，不一定等于 Matrix ID 中的域名。

### 允许自定义输入服务器

```toml
[matrix]
locked = false
homeserver = "https://matrix.example.com" # 可留空；非空时作为默认地址
allowed_homeservers = []
```

使用面板的人可输入自己的 Matrix 服务器完整地址。修改地址后会清空旧密码及登录方式，自动重新检测；不能修改部署配置中的固定/开放规则。

未在配置中指定的自定义地址仅允许公网 HTTPS：连接时 DNS 解析结果必须全部是公网 IP；拒绝回环、私网、链路本地、保留地址及 IP 映射绕过，不跟随重定向，不继承系统代理。这样自定义输入不会成为任意内网代理。

如需限定可选服务器或使用内网 HTTP，明确列入配置：

```toml
[matrix]
locked = false
homeserver = "https://matrix.example.com"
allowed_homeservers = [
  "https://matrix.example.com",
  "https://chat.example.org",
  "http://tuwunel:8008"
]
```

非空列表将限制登录目标为这些地址以及默认 `homeserver`。显式配置的目标受到部署者信任，可以使用内网地址和 HTTP；不要将不受信任的域名加入此列表。每个地址独立绑定会话和策略，登录后不能通过管理请求更换上游。

### HTTPS 反向代理

```toml
[server]
listen = "0.0.0.0:8080"
public_url = "https://admin.example.com"
cookie_secure = true
static_dir = "./dist"
```

Caddy 在同一宿主机运行时：

```caddyfile
admin.example.com {
    reverse_proxy 127.0.0.1:8080
}
```

`public_url` 必须与浏览器实际访问的协议、域名、端口一致；HTTPS 必须配合 `cookie_secure = true`。Matrix 请求从 Rust 后端发出，无需给浏览器配置上游 CORS。后端始终验证 TLS 证书。

## 自动识别认证方式

系统读取 `/_matrix/client/v3/login` 和 `/_matrix/client/v1/auth_metadata`，兼容旧版 unstable metadata / issuer 发现接口。登录能力短暂缓存 60 秒；连接时自动检测，切换地址会丢弃旧结果。

| 服务器提供的方式 | 登录页与行为 |
| --- | --- |
| `m.login.password` | 显示 Matrix ID / 用户名和密码输入框 |
| `m.login.sso` + `m.login.token` | 点击「前往认证登录」，跳转到服务器的 SSO 入口；返回的一次性登录令牌由后端交换 |
| OAuth 授权服务器 | 自动注册公共客户端，使用授权码 + PKCE S256；后端交换、续期、撤销令牌 |
| 同时支持认证与密码 | 优先认证跳转，也可使用服务器确实提供的密码方式 |
| 仅能使用已有令牌 | 展开「使用已有管理员令牌」；不会伪造上游未提供的密码登录 |

认证回调固定为：

```text
https://admin.example.com/api/auth/callback
```

使用 OAuth 网页登录时，应通过 **HTTPS** 访问面板，并配置正确的 `server.public_url`、`cookie_secure = true`。自动注册使用本面板的公开 URL 作为 `client_uri`，认证服务器必须允许此域名和回调地址。若服务器关闭动态注册，请预注册 `token_endpoint_auth_method = none` 的公共 PKCE 客户端：

```toml
[[auth.clients]]
issuer = "https://auth.example.com/" # 必须与服务器公布的 issuer 完全一致
client_id = "your-public-client-id"
```

多个服务器可以配置多项。自动注册取得的公共客户端 ID 存入数据卷，重启后复用；兑换后的 Access Token 和 Refresh Token 由后端加密持久化，不存入浏览器本地存储或审计；回调授权码仅用于一次交换。

认证地址取自 Matrix 服务器的公开元数据，不手写或猜测 `/auth` 页面。Tuwunel 接入 MAS 作为上游时，客户端仍应连接 Tuwunel 的地址和其公布的 issuer，由服务器继续跳转到 MAS；不要直接拿 MAS Token 当作 Tuwunel Token。参见 [Tuwunel MAS 集成说明](https://matrix-construct.github.io/tuwunel/authentication/providers/mas.html)、[OIDC 服务说明](https://matrix-construct.github.io/tuwunel/authentication/oidc-server.html) 和 [Matrix OAuth 规范](https://spec.matrix.org/latest/client-server-api/#oauth-20-api)。

浏览器必须能访问跳转到的服务器/认证域名。因此需要 SSO 时，`matrix.homeserver` 应使用浏览器可访问的地址，不能只填写 Docker 内部的服务名。独立内网认证服务必须在配置中显式允许：

```toml
[auth]
allowed_origins = ["http://auth.internal:8080"]
```

这只信任认证端点，不开放其他 Matrix 登录目标。公共认证端点仍执行 HTTPS、DNS/IP 校验和禁止自动重定向的后端请求策略。

每次认证都绑定当前浏览器、所选服务器、一次性 state 和 10 分钟期限；OAuth 同时使用 PKCE、issuer 检查、续期互斥。授权完成后通过 Matrix `whoami` 和管理员 API 校验身份，普通用户无法进入面板。退出会撤销本次创建的上游会话；从其他客户端导入的令牌不会被退出操作撤销。面板重启时从数据卷恢复有效会话。

![自动识别认证服务器](docs/auth-v12.jpg)

## 用户头像

用户列表和详情读取 Tuwunel 管理 API 的真实 `avatar_url`。后端优先使用 `/_matrix/client/v1/media/thumbnail` 携带当前会话的令牌读取，兼容旧媒体端点和原图回退；浏览器只请求本面板，不接收管理员令牌。

仅代理当前登录服务器上的 MXC 媒体请求，不直接访问头像的来源域名。不跟随媒体重定向，限制单张响应 2 MiB 和 8 路并发，接受 PNG、JPEG、GIF、WebP、AVIF，拒绝 SVG/HTML；图片缺失、格式不支持、权限不足或过大时显示姓名占位。列表使用懒加载，头像变更后刷新列表即可更新。

## 功能

| 模块 | 功能 |
| --- | --- |
| 用户 | 真实头像、搜索分页、创建、修改资料/权限/密码、锁定、暂停、停用并擦除、重新启用 |
| 用户详情 | 加入的房间、设备增删与重命名、媒体、连接信息、成员关系、账户数据 |
| 房间 | 成员、状态、事件、媒体；加入成员、设置管理员、封禁、清理历史、异步删除 |
| 媒体 | 存储排行、MXC 查询、单个/按用户/按时间大小删除、远程缓存清理 |
| 生命周期 | 每个服务器独立的保留天数、间隔、头像保护、加密凭据、重启恢复、运行结果 |
| 注册与联邦 | 注册令牌管理、联邦目标/共享房间/重试、服务器通知 |
| 系统 | 后台任务、审计、73 个高级 API 操作、中文响应式 UI |

API 映射保存在 [backend/catalog.json](backend/catalog.json)，完整清单见 [docs/API.md](docs/API.md)。基于 [Tuwunel 官方文档](https://matrix-construct.github.io/tuwunel/development/compliance/synapse-admin.html) 与 [已核对的官方源码](https://github.com/matrix-construct/tuwunel/tree/2a0ae4be1c7f036714cecb91edd9247cf06c09d0)。已完成官方 Tuwunel 2.0.0 真实联调；旧服务器可能缺少部分 API，系统会显示实际错误。

**实际语义：**

- 删除用户采用停用和 `erase=true`，不物理删除 Matrix ID，不删除其他服务器副本；撤回事件需单独执行。
- 加密房间事件仍是密文，管理系统没有解密密钥。
- 媒体清理按存储文件修改时间，不是最后访问时间；没有 dry-run；本地删除会影响消息附件。
- MAS / SSO / OAuth 登录按服务器公布的流程跳转。认证方式不扩大服务器 API 权限；MAS 模式关闭的密码重置、注册令牌等操作不能通过本系统绕过。
- 媒体隔离、举报等上游未实现的 API 不提供虚假实现。本系统也不替代 Tuwunel 原生配置、备份或进程管理。

## 配置项

完整注释见 [config.example.toml](config.example.toml)。相对路径以配置文件所在目录为基准。程序支持 `--config /path/config.toml`、`--health-check`、`--version`，运行时不从环境变量读取设置。

| 配置 | 默认值 | 说明 |
| --- | --- | --- |
| `server.listen` | `0.0.0.0:8080` | HTTP 监听地址 |
| `server.public_url` | `http://localhost:8080` | Origin/CSRF 校验基准 |
| `server.cookie_secure` | `false` | HTTPS 时必须为 true |
| `server.static_dir` | `dist` | 前端构建目录 |
| `matrix.homeserver` | 空 | 默认或锁定的上游地址 |
| `matrix.locked` | `false` | 部署级锁定 |
| `matrix.allowed_homeservers` | `[]` | 允许/信任的精确 origin 列表 |
| `auth.allowed_origins` | `[]` | 明确信任的独立内网认证 origin |
| `auth.clients` | `[]` | 可选的 issuer / 公共 client_id 配对 |
| `storage.data_dir` | `data` | 策略、审计、密钥目录 |
| `storage.encryption_key_file` | 空 | 可选的外部 32 字节原始密钥文件 |
| `limits.session_hours` | `12` | 会话寿命，1–168 小时 |
| `limits.login_attempts` | `10` | 每个直接连接 IP 的登录尝试上限 |
| `limits.login_window_seconds` | `600` | 登录限速窗口 |
| `limits.max_sessions` | `1024` | 活跃会话上限 |
| `limits.request_timeout_seconds` | `30` | 单次 Matrix 请求超时 |
| `limits.max_response_bytes` | `8388608` | Matrix 响应大小上限 |
| `scheduler.enabled` | `true` | 是否运行已保存的自动清理计划 |
| `scheduler.poll_seconds` | `60` | 到期任务检查间隔 |

请求体上限 128 KiB。写操作需要 Origin、CSRF 和显式确认；只有固定目录中的 API 能被代理。异步 Rust 客户端复用连接池，每次读取上游响应均限制大小和时间。详情见 [测试与性能说明](docs/TESTING.md)。

## 媒体生命周期与持久化

登录目标服务器后，在「媒体与存储 → 生命周期」配置保留规则和一个独立的管理员 Access Token。计划不依赖浏览器会话；首次执行在一个配置间隔后，也可立即执行已保存规则。每次运行前验证凭据仍有管理员权限。

不同服务器独立保存规则和令牌，按当前地址规则重新验证目标；切换到锁定模式后，其他服务器的旧计划将记录失败而不会访问。停用计划需先登录对应服务器。`scheduler.enabled = false` 可全局暂停自动计划，仍允许管理员手动执行。

同一服务器的运行和保存互斥；不同服务器至多 4 个后台任务并行。部分失败保留已完成计数。进程关闭时暂停计划，重启后执行到期任务。

数据目录包含公共 OAuth 客户端注册记录、`state.json`、`encryption.key` 和进程锁 `state.lock`。策略凭据以 AES-256-GCM 加密，密钥默认与数据一起存放；整个卷的读取权限等于解密权限。需要密钥分离时，将 32 字节原始密钥文件只读挂载后设置 `encryption_key_file`。**必须一并备份密文和密钥**，不能直接更换密钥后期待解密旧数据。

会话仅保存在内存，重启需重新登录。密码不持久化。正常退出会异步注销网页登录创建的 Matrix / OAuth 令牌，导入令牌只退出本地会话；异常退出遗留的设备可在客户端或本系统设备管理中清理。

审计最多保留本实例最近 2,000 条，仅向对应服务器的管理员展示，不包含密码、令牌或请求正文；不是不可篡改审计。一个数据目录只允许一个进程持有，不支持多个副本共享调度。

## 1.4：全量媒体清理、服务器监测与双主题界面

- **全部媒体、多位用户**：媒体用量表勾选用户，或进入用户详情的媒体页，输入确认文字后启动后台清理。持续从第 0 页删除，直到上游确认没有剩余文件；每批 100 个只是内部批次大小，不是总量上限。最多同时处理 3 位用户，单次最多选择 1,000 位。显示逐人删除数量、剩余量、失败原因，支持取消与重试。账号和房间保留。重启后未完成任务标记中断，不自动重放删除。
- **服务器监测**：独立 Rust 只读采集容器提供 Tuwunel RSS、CPU、磁盘读写、网络收发、线程与 TCP 连接趋势；按服务器隔离读取快照。配置页展示 TOML 中的安全字段，密钥和令牌不会输出。部署方式见 [采集器与注册审计配置](docs/observability.md)。没有接入采集器时显示未接入，不伪造指标。
- **注册 IP 审计**：统计最近 24 小时可见日志内的成功、拒绝、限流、认证挑战及服务错误；筛选重复拒绝/限流来源。仅从成功注册日志中关联用户创建 IP，用户详情也可查看。原有历史无法从 whois 反推，MAS 需提供相应注册审计事件。
- **自动下拉加载**：用户、服务器房间及媒体用量列表自动追加后续结果，保留手动「继续加载」作为后备；搜索/切换分类重新开始，重复用户/房间去重。房间目录同时显示头像、名称与 ID。
- **全新布局，深浅双主题**：白色侧栏、蓝色操作按钮、紧凑表格与监控图表；提供浅色、深色、跟随系统三种外观，浏览器记住选择。窄屏导航、弹窗和表格单独适配。

从 1.3 升级可保留原 TOML 和数据卷；媒体清理、下拉列表和新 UI 直接可用，采集器是可选新增服务。`utoptop/tuwunel-admin:1.0` 同步更新，固定版本为 `:1.4`。继续使用原 Compose，执行 `docker compose pull && docker compose up -d`。

## 1.3：身份、房间与桥接用户

- 右上角显示当前管理员的真实头像和显示名称；侧栏与概览顶部显示上游 Tuwunel 的实际版本，区别于面板版本。
- 用户详情 → 加入房间：保留房间 ID，同时显示名称、头像及成员数。每页 20 个房间，最多 8 个并行详情请求；无法读取资料的房间仍保留 ID 和错误说明。
- 用户管理默认显示普通用户；桥接用户在独立分类中，可按 Signal、Telegram、名称、状态筛选。
- 默认按 `@signal_<UUID>:server`、`@telegram_<数字>:server` 识别。Tuwunel 的管理员用户 API 不提供 appservice 归属信息，所以此处是 **ID 格式匹配**，不是上游归属证明；清理前必须核对预览。

自定义桥接 / bot 可在管理面板的 TOML 中添加服务器隔离的规则。前缀必须从 `@` 开始，是普通文本，**不是正则或通配符**；设置为尽量具体的前缀。规则只对指定的完整 Matrix HTTP 地址生效：

```toml
[bridges]
detect_common = true

[[bridges.rules]]
homeserver = "https://matrix.example.com"
name = "Telegram bot"
user_prefix = "@telegrambot"
```

桥接清理支持所选账号或当前筛选的全部账号，每批最多 10,000 个。预览包含具体 ID、匹配依据和清理范围，有效期 10 分钟；输入准确确认文字后才能开始。后台先重新验证管理员和目标账号，再停用并 `erase=true`，循环从第 0 页删除该用户上传的本地媒体及缩略图，最后核实资料、设备、加入房间、账户数据及媒体是否清空。管理员、系统账号、远程账号及未匹配桥接规则的账号不能被清理。部分失败会保留结果，可重新预览未完成目标。

**这是 Tuwunel 管理 API 范围内的账号与媒体清理，不是底层数据库的物理删库。** 用户 ID、历史事件、密钥备份等没有对应管理员删除接口的数据、共享房间、其他服务器上的副本、桥接程序自己的数据库，以及无法归属到该用户的远程媒体缓存，不会被此流程删除。请先停止对应桥接，避免其继续创建用户或媒体。退出管理面板会中断后续清理；进程重启会把任务标为中断，不自动重放删除。任务记录不保存登录凭据，按服务器隔离，最多保留 20 个任务。

目录按完整分页数据分类后再分页，避免在一页中过滤导致漏人。缓存 30 秒、最多 4 个服务器；手动刷新或发起清理预览会重新读取。超过 50,000 个账号时明确报错，不以部分结果冒充完整清单。

![桥接用户分类](docs/bridges-v13.jpg)
![管理员头像与房间资料](docs/rooms-v13.jpg)

## 配置文件注册令牌

`M_FORBIDDEN: Tokens set in the config file can't be updated` 是 Tuwunel 对配置令牌的限制。由 Tuwunel 的 `registration_token` 或 `registration_token_file` 定义的令牌，不能通过管理 API 修改或删除。请修改 **Tuwunel 自身的配置/令牌文件**并重启；需要次数或过期限制时，在面板创建新的数据库令牌。

上游列表没有来源字段，未使用且无限制的数据库令牌与配置令牌无法仅从列表区分。本面板不会把“无限次”误判为配置令牌：首次收到明确的配置拒绝后，会显示中文说明，并记住只读状态，后续列表禁用编辑和删除。持久化标记只保存服务器和令牌摘要，不保存令牌明文。

## 构建、发布与自动清理

```bash
# 在 Apple Silicon Mac 上运行，先登录 Docker Hub
python3 scripts/release.py --check-nodes
npm run check
python3 scripts/release.py --version 1.7.8

# 仅预览将清理的旧镜像
python3 scripts/release.py --version 1.7.8 --cleanup-only --dry-run
```

发布脚本固定使用现有的 Docker Buildx 构建器 `hybrid`。两个原生节点并行工作，Mac 只编译一份前端。发布机需要安装 Tailscale CLI，SSH 别名 `utop` 指向在线节点的 Tailscale IP。

| 节点 | Docker 上下文 | 平台 |
| --- | --- | --- |
| `mac-arm` | `desktop-linux` 本机 Unix 套接字 | `linux/arm64` |
| `utop-amd64` | `utop` 通过 `ssh://utop` 连接 | `linux/amd64` |

首次设置时，如果缺少上述上下文和构建器，可依次运行以下命令。已有 `hybrid` 时只需运行节点检查。

```bash
docker context create utop --docker host=ssh://utop
docker buildx create --name hybrid --node mac-arm --driver docker-container --platform linux/arm64 desktop-linux
docker buildx create --name hybrid --append --node utop-amd64 --platform linux/amd64 utop
docker buildx inspect hybrid --bootstrap
```

节点缺失、离线、平台绑定错误或编译主机与目标架构不同时，发布会停止。生产机 r 只拉取已发布的镜像。GitHub 的发布工作流只校验 Docker Hub 双架构清单。

推送后核对 `:1.7.8`、`:1.7` 和 `:1.0` 的双架构清单是否一致。脚本清理 Mac 上本项目的旧镜像，保留当前版本、容器引用的镜像及其他项目标签。两个节点分架构复用 Rust 依赖缓存，每次后端源码变化时重新编译本项目。共享构建器、业务卷和远端历史镜像均保留。

需要回收本项目的依赖缓存时，可追加 `--legacy-builder hybrid`，只清理描述明确包含 `tuwunel-admin` 且未被使用的记录。下次构建将重新下载相关依赖。

## 从 Rust 1.2 升级

保留原 TOML 和数据卷即可；桥接默认规则无需新增配置。`utoptop/tuwunel-admin:1.0` 同步更新，固定版本可使用 `:1.3`。执行 `docker compose pull && docker compose up -d`。旧 `:1.2` 仍在远端保留，本地未使用副本可由发布清理脚本移除。

## 从 Rust 1.1 升级

原 TOML 的 `matrix.locked` 语义保持不变；不需要新增字段也可启动。网页锁定偏好会自动清除，部署配置是唯一依据。使用认证跳转前设置公开 HTTPS URL 和 Cookie，检查回调允许规则。继续使用原数据卷；更新镜像后运行 `docker compose up -d`。原 `:1.1` 镜像保持原版本，当前更新发布为 `:1.3` 并更新约定的 `:1.0`。

## 从 Node 1.0 升级

1. 备份原数据卷及密钥，保留旧镜像摘要以便回滚。
2. 复制 `config.example.toml` 为 `config.toml`，将旧 `.env` 的服务器地址、公开 URL、Cookie 设置转入对应 TOML 字段。**环境变量不再生效。**
3. 单服务器部署设置 `matrix.homeserver` 为原地址、`locked = true`。旧审计没有服务器字段，迁移时使用旧策略的地址，或配置的默认地址进行归属；两者都没有而存在旧审计时拒绝启动，防止错误归属。
4. 更新 Compose，挂载配置文件，并继续挂载原数据卷到 `/app/data`。容器 UID 仍为 1000。
5. 若旧部署设置了 `ENCRYPTION_KEY`，先将其 base64 解码为独立的 32 字节密钥文件，设置 `storage.encryption_key_file`；不要在聊天或日志中输出密钥。
6. 启动后自动备份旧 JSON 并迁移到 schema 2，原密钥和加密格式不变。重新登录确认策略与审计。回滚时停止新版本并恢复备份的 `state.json` 与原密钥。

## 开发和测试

需要 Rust 1.93.1+，Node.js 24+ 仅用于前端构建及测试工具。

```bash
npm ci
cp config.example.toml config.toml
# 开发时 server.public_url="http://localhost:5173"
# server.listen="127.0.0.1:8080"；配置 Matrix 地址
npm run server
# 另一个终端
npm run dev
```

```bash
npm run check                # Rust 单元测试、HTTP 集成测试、前端类型检查/构建
cargo build --release        # 优化的单一后端二进制
npm start                    # 读取 config.toml
cargo fmt --all -- --check
```

真实联调使用独立临时 Tuwunel，操作流程见 [docs/TESTING.md](docs/TESTING.md)。生产运行目录只需 Rust 二进制、`dist/`、配置文件和可写数据目录。

CI 验证 Rust、前端与 Docker 构建。发布时在 Mac 上登录 Docker Hub 并执行 `scripts/release.py`。推送版本标签或手动运行 GitHub 的验证工作流可再次检查公开镜像的平台清单。

## 排错

- 来源不匹配：核对 `server.public_url`，修改后重启。
- 自定义内网地址被拒绝：部署者将其精确 origin 写入 `homeserver` 或 `allowed_homeservers`；无需关闭全局地址防护。
- 固定服务器不能更改：部署者编辑 `matrix.locked` 后重启；网页没有锁定/解锁开关。
- OAuth 注册失败：使用 HTTPS 面板地址，核对 `server.public_url`，在认证服务器允许回调域名；关闭自动注册时配置 `auth.clients`。
- 认证失败或超时：重新发起；同一浏览器同时开始多次认证会使较早的流程失效。检查认证服务器权限和 issuer。
- 头像不显示：检查用户 MXC 地址、媒体是否被删除、格式/大小和服务器是否允许认证媒体读取。
- API 不支持：检查 Tuwunel 版本和 MAS 模式；不会通过聊天命令模拟未实现接口。
- 容器无法写入：数据目录必须允许 UID 1000 写入。配置挂载为只读，数据卷必须可写。
- 健康检查失败：检查配置监听端口、配置文件路径和数据卷占用。

这是独立管理工具，与 Tuwunel 官方项目无隶属关系。
