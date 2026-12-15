# 服务器监测与注册 IP 审计

「服务器监测」显示 Tuwunel 进程 RSS、CPU 使用率、HAProxy 后端会话数和进程入站连接、磁盘读写速率、网络收发速率、线程数与已建立 TCP 连接，以及部署配置、可选 SIGUSR1 配置热重载和注册审计。采集器 `tuwunel-observer` 用 Rust 编写，和面板一起包含在 `utoptop/tuwunel-admin:1.0`、`:1.7` 镜像内。面板无需 Docker socket，也不会执行任意系统命令。

这些数据不在 Tuwunel 现有 HTTP 管理 API 中。只连接远程 Matrix API 时显示「未接入」，不会用面板容器的 CPU、内存冒充 Tuwunel。通过本地 HAProxy 统计 CSV 采集当前会话、排队深度、峰值、响应速率与响应耗时，未配置时自动从 Tuwunel 进程的 `/proc/<pid>/fd` + `/proc/<pid>/net/{unix,tcp,tcp6}` 统计监听套接字入站活跃连接。

## 面板刷新与图表

运行指标页面每 5 秒检查一次，配置和注册审计按各自页面每 15 秒读取一次。页面隐藏时取消请求，恢复可见时立即刷新。读取超时会退避重试，最长间隔 60 秒。网络异常时保留上次数据并标记为过期，暂停面板上的热重载操作。

首次加载完整趋势窗口，后续按上次采样时间获取新增点。界面展示实际采样数、时间范围、最低和最高值。鼠标悬停可查看采样时间和读数。长间隔断采不绘制连续线。文件句柄按进程上限计算，存储占用按快照文件所在文件系统总空间减去可用空间计算，包含预留空间。该文件系统可能与 Matrix 数据库所在挂载卷不同。

## Docker 部署

1. 在现有 Tuwunel Compose 目录复制 [observer.example.toml](../deploy/observability/observer.example.toml) 为 `observer.toml`。填写面板登录实际使用的 `homeserver` 和 Matrix ID 的 `server_name`；如登录地址为 `https://matrix.example.com`，用户为 `@admin:example.com`，二者分别填写对应值。
2. 创建 `observability` 目录，使采集器用户可写、面板 UID 1000 可读。参考 [Compose 片段](../deploy/observability/compose.example.yaml)，合并到现有文件，替换服务名、Tuwunel 配置路径、UID/GID。采集器只读挂载配置与日志目录，只写快照目录。不要挂载 Docker socket。
3. 将下面内容加到面板 `config.toml`，重启面板和采集器：

```toml
[[observability.sources]]
homeserver = "https://matrix.example.com"
snapshot_file = "/app/observability/server.json"
# 可选：开启页面一键热重载 Tuwunel 配置（需同步在 observer.toml 开启 allow_reload = true）
allow_reload = false
```

允许自定义服务器地址的部署可配置多个来源，按精确 homeserver 隔离；快照的 homeserver 与 server_name 均须匹配当前登录。相对路径以配置文件目录为准。部署者只能在配置文件中指定读取路径，网页无法修改。

采集器默认监控共享 PID 命名空间的 PID 1，并检查 `/proc/1/comm` 是否等于 `tuwunel`。如果容器使用 init 包装器，设置实际 PID；二进制名称不同则填写实际名称。默认每 5 秒写入一次原子快照，页面每 5 秒更新，保留最近 120 个样本。超过 30 秒的快照显示过期。首次采样与计数器重置时不显示速率。

如果磁盘 I/O 显示不可读，检查采集器与目标进程 UID、Linux proc/ptrace 访问限制。不要把不可读当作零 I/O。`cap_drop: [ALL]` 是默认最小权限模板。官方 Tuwunel 镜像以 root 运行时，实测需要 [I/O 覆盖片段](../deploy/observability/compose.io.example.yaml) 中的 `user: "0:0"` 和 `cap_add: [SYS_PTRACE]` 才能读取 `/proc/1/io`。这是明确的额外进程权限，不能视作纯文件读取权限；仅共享目标容器的 PID 命名空间，不使用 host PID、不挂 Docker socket，代码只读取统计文件。也可保持默认权限，让界面标注 I/O 不可用。网络指标统计目标网络命名空间，排除 loopback；host 网络模式会包含同一命名空间其他进程的流量。CPU 100% 代表一个核心；RSS 不等于容器 cgroup 总内存。

## Linux / systemd 与远程主机

同样可直接运行镜像中的 Linux 二进制，或 `cargo build --release --bin tuwunel-observer` 编译。设置 Tuwunel 实际 PID、proc_root、文件路径，使用 systemd 管理 `tuwunel-observer --config /path/observer.toml`。`--once` 只生成一次快照，适合检查接入。

面板和 Tuwunel 不在同一主机时，在 Tuwunel 主机运行采集器，通过受控共享目录或原子复制把 `server.json` 交给面板读取。快照包含管理员可见的 IP 信息，不要放到公共静态目录。当前不提供公网采集 HTTP 服务。没有部署权限时，只能使用现有 Matrix API 功能。

## 服务器配置

配置视图只读展示挂载 TOML 文件中的已知非敏感字段，包括服务器、注册、请求大小、线程/数据库池/流并发参数。支持旧版平铺字段和新版 `global` 分组字段。使用字段白名单，令牌、密码、密钥及未知字段不进入快照。

这是一份**文件配置快照**，不是生效配置的完整导出：默认值、环境变量覆盖和运行时改动不会凭空补齐。关闭某项采集只需从 `observer.toml` 删除 `tuwunel_config` 或 `registration_log` 字段。

## 服务器配置热重载（SIGUSR1）

如需在面板内一键热重载 Tuwunel 配置（无需挂载 Docker socket、不断开客户端连接）：

1. 在 `observer.toml` 中设置 `allow_reload = true`（若使用 `cap_drop: [ALL]` 且采集器与 Tuwunel 同 UID，POSIX 允许同 UID 发送信号；若目标进程为 root，请保持同 UID 或授予最小 `KILL` 权限）。
2. 在面板 `config.toml` 对应的 `[[observability.sources]]` 中设置 `allow_reload = true`，并将 `tuwunel-admin` 的 `./observability:/app/observability` 挂载移除 `:ro`（其余容器根目录仍保持 `read_only: true`）。
3. 点击页面「热重载配置」并确认后，采集器会先核验目标 PID 进程名与 `tuwunel.toml` 语法合法性，再发送 `SIGUSR1`，随后立即刷新配置快照并记入操作审计。修改 `server_name`、监听地址/端口、媒体存储后端或 `http.request_timeout` 等非热更新字段仍需重启容器。

## HAProxy 后端会话与进程入站连接

- **HAProxy 统计**：在 `observer.toml` 中配置内网只读 `haproxy_stats_url = "http://127.0.0.1:8888/;csv;norefresh"`、可选 `haproxy_stats_auth`（建议 `chmod 600 observer.toml`，凭据绝不写入快照或日志）以及 `haproxy_backends = ["..."]`，可采集当前会话（`scur`）、排队数（`qcur`）、各后端会话峰值之和（`smax`）与响应耗时（`rtime`）。会话数不能直接代表精确的 HTTP 在途请求数。多个后端的峰值可能发生于不同时间。响应速率由 HTTP 响应累计计数差计算，首次采样或计数器重置时可能取会话速率作为估计。详见 [HAProxy 统计字段](https://docs.haproxy.org/3.2/management.html#9.1)。
- **零配置自动回退**：未配置 HAProxy 或统计接口暂不可达时，自动统计目标 Tuwunel 进程自身监听的 Unix / TCP 套接字的已建立入站连接，并在界面明确标注数据来源。

## 注册来源与重复失败 IP

Tuwunel 的 whois 只给出设备最近连接 IP，不能用来反推账号创建 IP。必须先收集可信注册审计日志：

- 普通 Nginx：参考 [注册日志配置](../deploy/observability/nginx-registration.conf)，仅写注册 POST 的时间、来源 IP、路径、状态码。能够统计请求结果，但没有账号关联。
- OpenResty：参考 [可选增强配置](../deploy/observability/openresty-registration.conf)，从成功注册响应中提取唯一需要的 `user_id`。不记录请求体、查询参数、Authorization、密码或完整响应。不要把用户提交的 username 当成已创建账号。
- 使用其他代理时输出下列 JSONL 格式；一行一事件。成功事件的 user_id 必须来自服务端成功响应。MAS 账号注册不经过 Matrix `/register` 时，需在 MAS 侧输出同等含义的成功/拒绝事件，再规范化到此事件格式；面板不会推测 MAS 内部日志。

```json
{"time":"2026-11-17T12:00:00+08:00","ip":"192.0.2.42","method":"POST","path":"/_matrix/client/v3/register","status":200,"user_id":"@alice:example.com"}
{"time":"2026-11-17T12:01:00+08:00","ip":"192.0.2.43","method":"POST","path":"/_matrix/client/v3/register","status":403}
```

`ip` 使用代理实际确认的客户端 IP。前置 CDN/代理时，只为已知可信代理地址配置 real_ip 模块；不可无条件相信外部传入的 X-Forwarded-For。将日志目录只读挂载到采集器并填写 registration_log。用日志目录挂载以便日志轮转后的新文件仍可见。

分类：200/201 成功，401 认证挑战，429 限流，其余 4xx 拒绝，5xx 服务错误。「多次」筛选是最近 24 小时可见日志中拒绝加限流至少 3 次；这是请求统计，并非证明用户恶意。UIA 正常会经历 401，不能计为失败。

读取当前文件最后 8 MiB；来源聚合最多 2,000 个 IP、账号关联最多 10,000 个。页面表格每次最多显示 200 个搜索结果，用户详情可查对应创建 IP。页面标出最早可见时间、截断与无效行，日志轮转前的旧文件和接入前的注册无法还原。完整长期审计应保留原始日志或接入专门日志平台。

实现参考：[Nginx JSON 日志格式](https://nginx.org/en/docs/http/ngx_http_log_module.html)、[OpenResty body_filter_by_lua](https://github.com/openresty/lua-nginx-module#body_filter_by_lua_block)、[Tuwunel 源码](https://github.com/matrix-construct/tuwunel)。
