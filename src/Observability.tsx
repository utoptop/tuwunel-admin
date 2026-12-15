import { useState } from "react";
import { useObservation } from "./useObservation";
import {
  Activity,
  ArrowDownLeft,
  ArrowUpRight,
  CheckCircle2,
  Clock3,
  Cpu,
  ExternalLink,
  Gauge,
  HardDrive,
  MemoryStick,
  Network,
  RotateCw,
  Search,
  ShieldCheck,
  X,
  XCircle,
  Zap,
} from "lucide-react";
import { request, bytes, fmtDate, toast, type Data } from "./api";
import {
  Badge,
  Button,
  Empty,
  ErrorBox,
  Loading,
  PageTitle,
  Panel,
  Refresh,
  type Operation,
} from "./ui";
function Trend({
  history,
  field,
  format,
  source,
}: {
  history: Data[];
  field: string;
  format: (v: number) => string;
  source?: string;
}) {
  const [hover, setHover] = useState<number>();
  const first = history[0]?.at,
    last = history.at(-1)?.at;
  const points = history
    .map((sample, i) => ({
      value: sample[field],
      at: sample.at,
      i,
      valid:
        Number.isFinite(sample[field]) &&
        (!source || sample.http_source === source),
    }))
    .filter((p) => p.valid);
  if (points.length < 2 || !(last > first))
    return <div className="chart-wait">等待连续采样…</div>;
  const max = Math.max(...points.map((p) => p.value)),
    min = Math.min(...points.map((p) => p.value));
  const low = max > min ? Math.max(0, min - (max - min) * 0.1) : 0;
  const range = max - low || 1;
  const cadence = (last - first) / (history.length - 1);
  const x = (at: number) => ((at - first) * 300) / (last - first);
  const y = (v: number) => 54 - ((v - low) / range) * 46;
  const segments: string[][] = [];
  points.forEach((point, index) => {
    const prev = points[index - 1];
    if (!prev || point.i > prev.i + 1 || point.at - prev.at > cadence * 2.5)
      segments.push([]);
    segments
      .at(-1)!
      .push(x(point.at).toFixed(1) + "," + y(point.value).toFixed(1));
  });
  const focus =
    hover === undefined
      ? points.at(-1)!
      : points.reduce((a, b) =>
          Math.abs(x(a.at) - hover) < Math.abs(x(b.at) - hover) ? a : b,
        );
  const label = "最低 " + format(min) + " · 最高 " + format(max);
  return (
    <>
      <svg
        className="trend"
        viewBox="0 0 300 64"
        preserveAspectRatio="none"
        onPointerMove={(e) => {
          const rect = e.currentTarget.getBoundingClientRect();
          setHover((300 * (e.clientX - rect.left)) / rect.width);
        }}
        onPointerLeave={() => setHover(undefined)}
        aria-label={label}
        role="img"
      >
        <path
          d="M0 54H300 M0 31H300 M0 8H300"
          stroke="currentColor"
          opacity=".12"
        />
        {segments.map((seg, i) => (
          <polyline
            key={i}
            points={seg.join(" ")}
            fill="none"
            stroke="currentColor"
            strokeWidth="2"
            strokeLinecap="round"
            strokeLinejoin="round"
            vectorEffect="non-scaling-stroke"
          />
        ))}
        {hover !== undefined && (
          <line
            x1={x(focus.at)}
            x2={x(focus.at)}
            y1="3"
            y2="59"
            stroke="currentColor"
            strokeDasharray="3 3"
          />
        )}
        <circle
          cx={x(focus.at)}
          cy={y(focus.value)}
          r="3"
          fill="currentColor"
        />
      </svg>
      <small className="metric-range">
        {hover === undefined
          ? label
          : new Date(focus.at).toLocaleTimeString("zh-CN", { hour12: false }) +
            " · " +
            format(focus.value)}
      </small>
    </>
  );
}

function Capacity({
  title,
  used,
  total,
  format,
}: {
  title: string;
  used?: number;
  total?: number;
  format: (v: number) => string;
}) {
  const valid = typeof used === "number" && Number.isFinite(used) && used >= 0;
  const ratio =
    valid && total && total > 0 ? Math.min(100, (100 * used) / total) : null;
  return (
    <div className="obs-capacity">
      <div>
        <span>{title}</span>
        <b>{ratio === null ? "—" : ratio.toFixed(1) + "%"}</b>
      </div>
      <progress
        aria-label={title}
        max={100}
        value={ratio ?? 0}
        className={ratio == null ? "unknown" : ratio >= 90 ? "high" : ""}
      />
      <small>
        {valid ? format(used) : "—"} / {total ? format(total) : "—"}
      </small>
    </div>
  );
}
export default function Observability({
  operate,
}: {
  operate: (operation: Operation) => void;
}) {
  const [tab, setTab] = useState("metrics"),
    [filter, setFilter] = useState(""),
    [configFilter, setConfigFilter] = useState(""),
    [repeated, setRepeated] = useState(false);
  const { data, busy, error, refresh: load } = useObservation(tab);
  const s = data?.snapshot,
    m = s?.metrics,
    history = s?.history || [],
    r = s?.registrations;
  const rate = (v: number) => bytes(Math.round(v)) + "/s";
  const fmtReqRate = (v: number) =>
    v >= 10 ? `${v.toFixed(1)} 次/s` : `${v.toFixed(2)} 次/s`;
  const fmtUptime = (sec?: number | null) => {
    if (sec === undefined || sec === null) return "—";
    const d = Math.floor(sec / 86400);
    const h = Math.floor((sec % 86400) / 3600);
    const min = Math.floor((sec % 3600) / 60);
    return d > 0
      ? `${d} 天 ${h} 小时`
      : h > 0
        ? `${h} 小时 ${min} 分`
        : `${min} 分钟`;
  };
  const isHaproxy = m?.http_source === "haproxy";
  const isProcSocket = m?.http_source === "proc_socket";
  const span =
    history.length > 1 ? (history.at(-1).at - history[0].at) / 1000 : 0;
  const available = m?.disk_available_bytes;
  const total = m?.disk_total_bytes;
  const reloadDisabledHint = !data?.available
    ? "请先接入采集器"
    : data.stale
      ? "采集器快照已过期，请先检查 tuwunel-observer 是否正常运行"
      : !data.reloadConfigured
        ? "未启用热重载：请在 config.toml 的 [[observability.sources]] 与 observer.toml 中开启 allow_reload = true"
        : !s?.reload_enabled
          ? "采集器侧未启用热重载：请在 observer.toml 中开启 allow_reload = true 并重启采集器"
          : "";
  const triggerReload = () =>
    operate({
      title: "热重载服务器配置 (SIGUSR1)",
      description:
        "向 Tuwunel 进程发送 SIGUSR1 信号，热重载所有支持热更新的配置项（如 OIDC、登录与注册策略、日志级别、限流与缓存参数等），不会中断现有客户端与联邦连接。重载前会自动校验 TOML 语法；修改 server_name、监听端口、媒体存储后端或 http.request_timeout 等仍需重启容器。",
      submitLabel: "立即热重载",
      run: () => request("/observability/reload", "POST", { confirm: true }),
      onDone: () => {
        toast("服务器配置热重载完成，快照已刷新", "success");
        void load();
      },
    });
  const metricCards = [
    [
      isHaproxy ? "HAProxy 当前会话" : "入站连接",
      "active_http_requests",
      Zap,
      (v: number) => v.toLocaleString(),
      isHaproxy
        ? `排队 ${m?.queued_http_requests ?? "—"} · 后端峰值合计 ${m?.max_http_requests ?? "—"}`
        : isProcSocket
          ? "Tuwunel 监听套接字入站连接"
          : "等待并发指标采样",
    ],
    isHaproxy
      ? [
          "HTTP 响应速率",
          "http_requests_per_second",
          Gauge,
          fmtReqRate,
          m?.http_avg_response_ms !== undefined &&
          m?.http_avg_response_ms !== null
            ? `HAProxy 后端 · 平均响应 ${m.http_avg_response_ms} ms`
            : "HAProxy 后端响应计数差值",
        ]
      : [
          "已建立 TCP 连接",
          "tcp_connections",
          Network,
          (v: number) => v.toLocaleString(),
          "目标网络命名空间 ESTABLISHED",
        ],
    [
      "常驻内存",
      "rss_bytes",
      MemoryStick,
      (v: number) => bytes(v),
      "Tuwunel 进程 RSS",
    ],
    [
      "CPU 使用率",
      "cpu_percent",
      Cpu,
      (v: number) => v.toFixed(1) + "%",
      "100% 等于使用一个 CPU 核心",
    ],
    [
      "网络接收",
      "received_bytes_per_second",
      ArrowDownLeft,
      rate,
      "目标网络命名空间 · 不含 loopback",
    ],
    [
      "网络发送",
      "sent_bytes_per_second",
      ArrowUpRight,
      rate,
      "目标网络命名空间 · 不含 loopback",
    ],
    [
      "磁盘读取",
      "read_bytes_per_second",
      HardDrive,
      rate,
      "进程实际磁盘读取字节",
    ],
    [
      "磁盘写入",
      "write_bytes_per_second",
      HardDrive,
      rate,
      "进程实际磁盘写入字节",
    ],
  ];
  return (
    <>
      <PageTitle
        eyebrow="OPERATIONS"
        title="服务器监测"
        description="查看 Tuwunel 进程、HAProxy 会话与资源使用趋势。"
      >
        {data?.available && tab === "metrics" && (
          <Button
            kind={data.reloadAvailable ? "primary" : ""}
            disabled={!data.reloadAvailable}
            title={
              data.reloadAvailable
                ? "向 Tuwunel 发送 SIGUSR1 热重载配置"
                : reloadDisabledHint
            }
            onClick={triggerReload}
          >
            <RotateCw size={14} />
            热重载配置
          </Button>
        )}
        <Refresh onClick={load} busy={busy} />
      </PageTitle>
      <div className="tabs page-tabs">
        {[
          ["metrics", "运行指标"],
          ["configuration", "服务器配置"],
          ["registration", "注册审计"],
        ].map(([key, title]) => (
          <button
            key={key}
            className={tab === key ? "active" : ""}
            onClick={() => setTab(key)}
          >
            {title}
          </button>
        ))}
      </div>
      <ErrorBox error={error} />
      {!data ? (
        error ? null : (
          <Loading />
        )
      ) : !data?.available ? (
        <Panel>
          <div className="observer-empty">
            <span className="observer-icon">
              <Activity size={32} />
            </span>
            <h2>连接服务器的运行数据</h2>
            <p>{data?.message}</p>
            <div className="observer-steps">
              <div>
                <span>01</span>
                <strong>部署只读采集器</strong>
                <small>与 Tuwunel 共享进程和网络命名空间</small>
              </div>
              <div>
                <span>02</span>
                <strong>关联服务器地址</strong>
                <small>在面板 TOML 中指定该服务器的快照</small>
              </div>
              <div>
                <span>03</span>
                <strong>接入并发与热重载</strong>
                <small>可选接入 HAProxy 统计与 SIGUSR1 热重载</small>
              </div>
            </div>
            <a
              className="btn primary"
              href="https://github.com/utoptop/tuwunel-admin/blob/main/docs/observability.md"
              target="_blank"
              rel="noreferrer"
            >
              查看部署说明
              <ExternalLink size={15} />
            </a>
          </div>
        </Panel>
      ) : (
        <>
          <div className="monitor-status">
            <span>
              <span
                className={`dot ${data.stale || (tab === "metrics" && !m) ? "offline" : ""}`}
              />
              {error
                ? "刷新失败"
                : data.stale
                  ? "快照已过期"
                  : tab === "metrics" && !m
                    ? "进程指标不可用"
                    : "采集器已连接"}
              <Badge>{s.server_name}</Badge>
              {isHaproxy ? (
                <Badge tone="indigo">HAProxy</Badge>
              ) : isProcSocket ? (
                <Badge>进程套接字</Badge>
              ) : null}
              {data.reloadAvailable && <Badge tone="green">支持热重载</Badge>}
            </span>
            <small>
              {span > 0 && (
                <>
                  最近{" "}
                  {span >= 60
                    ? Math.round(span / 60) + " 分钟"
                    : Math.round(span) + " 秒"}{" "}
                  · {history.length} 次采样 ·{" "}
                </>
              )}
              采集于 {fmtDate(s.generated_at)}
            </small>
          </div>
          {data.stale && !error && (
            <p className="notice warning">
              当前显示的是历史快照，不能代表服务器此刻的状态。请检查采集器是否运行。
            </p>
          )}
          {s.diagnostics?.map((v: string) => (
            <p className="notice warning" key={v}>
              {v}
            </p>
          ))}
          {tab === "metrics" ? (
            <>
              <div className="metrics-grid">
                {metricCards.map(([name, field, Icon, format, note]: any) => (
                  <div className="metric-card" key={field}>
                    <div>
                      <span>{name}</span>
                      <Icon size={18} />
                    </div>
                    <strong>
                      {m?.[field] === null || m?.[field] === undefined
                        ? "—"
                        : format(m[field])}
                    </strong>
                    <Trend
                      history={history}
                      field={field}
                      format={format}
                      source={
                        field === "active_http_requests" ||
                        field === "http_requests_per_second"
                          ? m?.http_source
                          : undefined
                      }
                    />
                    <small>{note}</small>
                  </div>
                ))}
              </div>
              <div className="concurrency-grid">
                <Panel
                  title="进程与连接"
                  subtitle="来自当前 Tuwunel 进程及其网络命名空间"
                >
                  <div className="runtime-row">
                    <Clock3 size={19} />
                    <span>进程运行时长</span>
                    <strong>{fmtUptime(m?.uptime_seconds)}</strong>
                  </div>
                  <div className="runtime-row">
                    <Cpu size={19} />
                    <span>进程线程数</span>
                    <strong>{m?.threads ?? "—"}</strong>
                  </div>
                  <div className="runtime-row">
                    <Network size={19} />
                    <span>已建立 TCP 连接</span>
                    <strong>{m?.tcp_connections ?? "—"}</strong>
                  </div>
                  <div className="runtime-row">
                    <Activity size={19} />
                    <span>入站套接字</span>
                    <strong>{m?.inbound_connections ?? "—"}</strong>
                  </div>
                  {isHaproxy && (
                    <div className="runtime-row">
                      <Gauge size={19} />
                      <span>后端响应耗时</span>
                      <strong>
                        {m.http_avg_response_ms == null
                          ? "—"
                          : m.http_avg_response_ms + " ms"}
                      </strong>
                    </div>
                  )}
                </Panel>
                <Panel
                  title="资源余量"
                  subtitle="存储数据来自采集快照所在文件系统"
                >
                  <div className="panel-body">
                    <Capacity
                      title="存储占用（含预留）"
                      used={
                        total != null && available != null
                          ? total - available
                          : undefined
                      }
                      total={total}
                      format={bytes}
                    />
                    <Capacity
                      title="打开文件句柄"
                      used={m?.open_fds}
                      total={m?.max_fds}
                      format={(n) => n.toLocaleString()}
                    />
                    <small>
                      存储可用 {available == null ? "—" : bytes(available)}
                      ，数据库可能使用其他挂载卷。
                    </small>
                  </div>
                </Panel>
              </div>
              <details className="obs-notes">
                <summary>采样口径和最近一次配置热重载</summary>
                <div className="panel-body">
                  {s.last_reload && (
                    <div
                      className={`reload-status ${s.last_reload.ok ? "ok" : "err"}`}
                    >
                      <div className="reload-status-head">
                        <span className="inline">
                          {s.last_reload.ok ? (
                            <CheckCircle2 size={16} />
                          ) : (
                            <XCircle size={16} />
                          )}
                          <strong>最近一次热重载</strong>
                        </span>
                        <Badge tone={s.last_reload.ok ? "green" : "red"}>
                          {s.last_reload.ok ? "成功" : "失败"}
                        </Badge>
                      </div>
                      <p>{s.last_reload.message}</p>
                      <small>
                        {fmtDate(s.last_reload.at)} · 操作人{" "}
                        {s.last_reload.actor} · PID {s.last_reload.pid}
                      </small>
                    </div>
                  )}
                  <p>
                    运行指标每 5
                    秒检查一次。图表按采样时间绘制，悬停可查看具体值，长时间断采会留空。
                  </p>
                  <p>
                    HAProxy 会话统计来自后端
                    scur。多个后端的峰值可能发生在不同时间。响应速率按计数差计算，首次采样或计数器重置时可能使用会话速率估计。套接字计数表示进程入站连接。
                  </p>
                  <p>
                    网络收发不包含回环接口。共享宿主机网络时，统计中可能含其他进程的流量。
                  </p>
                </div>
              </details>
            </>
          ) : tab === "configuration" ? (
            <Panel
              title="部署配置快照"
              subtitle="已配置的非敏感字段 · 修改 tuwunel.toml 后可一键热重载"
              action={
                <Button
                  kind={data.reloadAvailable ? "primary" : ""}
                  disabled={!data.reloadAvailable}
                  title={
                    data.reloadAvailable
                      ? "校验 TOML 语法并向 Tuwunel 发送 SIGUSR1 热重载"
                      : reloadDisabledHint
                  }
                  onClick={triggerReload}
                >
                  <RotateCw size={14} />
                  热重载配置
                </Button>
              }
            >
              <div className="toolbar">
                <div className="search">
                  <Search size={15} />
                  <input
                    aria-label="筛选配置项"
                    placeholder="搜索配置项，例如 timeout / oidc / media…"
                    value={configFilter}
                    onChange={(e) => setConfigFilter(e.target.value)}
                  />
                  {configFilter && (
                    <button
                      type="button"
                      className="search-clear"
                      aria-label="清空搜索"
                      onClick={() => setConfigFilter("")}
                    >
                      <X size={14} />
                    </button>
                  )}
                </div>
                <div className="toolbar-spacer" />
                <Badge>共 {Object.keys(s.configuration || {}).length} 项</Badge>
              </div>
              <div className="panel-subnote">
                来自挂载的 Tuwunel TOML
                文件，仅包含显式填写的非敏感安全字段；令牌、密码与密钥不会输出。
              </div>
              {(() => {
                const entries = Object.entries(s.configuration || {}).filter(
                  ([k, v]) =>
                    !configFilter.trim() ||
                    `${k} ${JSON.stringify(v)}`
                      .toLowerCase()
                      .includes(configFilter.trim().toLowerCase()),
                );
                return entries.length ? (
                  <div className="table-scroll">
                    <table className="data-table config-table">
                      <colgroup>
                        <col className="col-config-key" />
                        <col className="col-primary" />
                      </colgroup>
                      <thead>
                        <tr>
                          <th>配置项</th>
                          <th>文件中的值</th>
                        </tr>
                      </thead>
                      <tbody>
                        {entries.map(([k, v]) => (
                          <tr key={k}>
                            <td>
                              <code className="cell-code" title={k}>
                                {k}
                              </code>
                            </td>
                            <td>
                              <code className="break">{JSON.stringify(v)}</code>
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                ) : (
                  <Empty
                    text={
                      configFilter
                        ? "没有匹配的配置项"
                        : "尚未挂载 Tuwunel 配置文件，或文件中没有支持展示的字段"
                    }
                  />
                );
              })()}
            </Panel>
          ) : (
            <>
              <div className="audit-context">
                <ShieldCheck size={20} />
                <div>
                  <strong>注册来源需要注册审计日志</strong>
                  <p>
                    只记录接入后的可见日志。401
                    通常是正常认证挑战，单独计数；没有成功注册响应中的用户
                    ID，就无法关联账号的创建 IP。MAS 注册需在 MAS
                    一侧提供相同格式的审计事件。
                  </p>
                </div>
              </div>
              {!r.available ? (
                <Panel>
                  <Empty text="未接入注册日志，无法判断历史创建 IP 或注册失败来源" />
                </Panel>
              ) : (
                <>
                  <div className="toolbar">
                    <input
                      aria-label="搜索注册 IP 或账号"
                      value={filter}
                      onChange={(e) => setFilter(e.target.value)}
                      placeholder="搜索 IP 或 Matrix 用户 ID"
                    />
                    <label className="check-field">
                      <input
                        type="checkbox"
                        checked={repeated}
                        onChange={(e) => setRepeated(e.target.checked)}
                      />
                      仅看多次拒绝 / 限流（≥3）
                    </label>
                  </div>
                  <Panel
                    title="注册请求来源"
                    subtitle="最近 24 小时 · 当前日志可见范围"
                  >
                    <div className="table-scroll">
                      <table className="data-table">
                        <colgroup>
                          <col className="col-primary" />
                          <col className="col-stat" />
                          <col className="col-stat" />
                          <col className="col-stat" />
                          <col className="col-stat" />
                          <col className="col-stat" />
                          <col className="col-time" />
                        </colgroup>
                        <thead>
                          <tr>
                            <th>来源 IP</th>
                            <th>成功</th>
                            <th>拒绝</th>
                            <th>限流</th>
                            <th>认证挑战</th>
                            <th>服务错误</th>
                            <th className="col-right">最近请求</th>
                          </tr>
                        </thead>
                        <tbody>
                          {r.ips
                            .filter(
                              (v: Data) =>
                                v.ip.includes(filter) &&
                                (!repeated || v.refused + v.limited >= 3),
                            )
                            .slice(0, 200)
                            .map((v: Data) => (
                              <tr key={v.ip}>
                                <td>
                                  <code className="cell-code" title={v.ip}>
                                    {v.ip}
                                  </code>
                                </td>
                                <td className="num">{v.success}</td>
                                <td className="num">
                                  <Badge tone={v.refused ? "red" : ""}>
                                    {v.refused}
                                  </Badge>
                                </td>
                                <td className="num">{v.limited}</td>
                                <td className="num">{v.challenges}</td>
                                <td className="num">{v.server_errors}</td>
                                <td className="num nowrap muted col-right">
                                  {fmtDate(v.last_seen)}
                                </td>
                              </tr>
                            ))}
                        </tbody>
                      </table>
                    </div>
                    {!r.ips.length && (
                      <Empty text="可见日志中没有最近 24 小时的注册请求" />
                    )}
                  </Panel>
                  <Panel
                    title="已确认的账号创建来源"
                    subtitle="仅关联成功注册响应的用户 ID；最多展示 200 条搜索结果"
                  >
                    <div className="table-scroll">
                      <table className="data-table">
                        <colgroup>
                          <col className="col-primary" />
                          <col className="col-ip" />
                          <col className="col-time" />
                        </colgroup>
                        <thead>
                          <tr>
                            <th>Matrix 用户 ID</th>
                            <th>创建 IP</th>
                            <th className="col-right">注册时间</th>
                          </tr>
                        </thead>
                        <tbody>
                          {r.accounts
                            .filter((v: Data) =>
                              (v.user_id + " " + v.ip).includes(filter),
                            )
                            .slice(0, 200)
                            .map((v: Data) => (
                              <tr key={v.user_id}>
                                <td>
                                  <code className="cell-code" title={v.user_id}>
                                    {v.user_id}
                                  </code>
                                </td>
                                <td>
                                  <code className="cell-code" title={v.ip}>
                                    {v.ip}
                                  </code>
                                </td>
                                <td className="num nowrap muted col-right">
                                  {fmtDate(v.at)}
                                </td>
                              </tr>
                            ))}
                        </tbody>
                      </table>
                    </div>
                    {!r.accounts.length && (
                      <Empty text="日志没有包含成功注册的用户 ID，暂不能关联创建 IP" />
                    )}
                  </Panel>
                  <p className="footnote">
                    最早可见事件：{fmtDate(r.since)}。读取当前日志最后 8 MiB；
                    {r.truncated
                      ? "当前结果已截断，"
                      : "日志轮转后的旧文件不在此范围，"}
                    请保留原始日志用于完整审计。无效日志行：{r.invalid_lines}
                    。来源表最多展示 200 个匹配 IP。
                  </p>
                </>
              )}
            </>
          )}
        </>
      )}
    </>
  );
}
