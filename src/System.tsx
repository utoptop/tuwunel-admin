import { useEffect, useState } from "react";
import {
  AlertCircle,
  ArrowRight,
  ArrowUpRight,
  CheckCircle2,
  Clock3,
  Code2,
  Copy,
  Download,
  Globe2,
  HardDrive,
  LoaderCircle,
  MessageSquareOff,
  Play,
  Plus,
  Search,
  Send,
  StopCircle,
  Terminal,
  Trash2,
  Users,
  X,
} from "lucide-react";
import {
  admin,
  fmtDate,
  fmtDuration,
  notifyAudit,
  notifyTasks,
  request,
  toast,
  type Data,
  type Endpoint,
} from "./api";
import type { TasksOverview } from "./ActivityCenter";
import {
  Badge,
  Button,
  Empty,
  ErrorBox,
  JsonView,
  Loading,
  PageTitle,
  Pagination,
  Panel,
  Refresh,
  useLoad,
} from "./ui";
import type { Operate } from "./UsersRooms";

export function TokensPage({ operate }: { operate: Operate }) {
  const result = useLoad(() => admin("tokens"));
  const [copied, setCopied] = useState("");
  const fields = (row: Data = {}) => [
    {
      key: "uses_allowed",
      label: "允许使用次数（留空为不限）",
      type: "number",
      value: row.uses_allowed ?? "",
    },
    {
      key: "expiry_time",
      label: "有效期（留空为不过期）",
      type: "datetime-local",
      value: row.expiry_time
        ? new Date(
            row.expiry_time -
              new Date(row.expiry_time).getTimezoneOffset() * 60000,
          )
            .toISOString()
            .slice(0, 16)
        : "",
    },
  ];
  const body = (v: Data) => {
    if (
      v.uses_allowed !== "" &&
      (!Number.isInteger(v.uses_allowed) || v.uses_allowed < 0)
    )
      throw new Error("使用次数必须是非负整数");
    return {
      uses_allowed: v.uses_allowed === "" ? null : v.uses_allowed,
      expiry_time: v.expiry_time ? new Date(v.expiry_time).getTime() : null,
    };
  };
  return (
    <>
      <PageTitle
        title="注册令牌"
        description="控制新用户注册的次数与有效期；配置文件令牌为只读，无法通过 API 删除。"
      >
        <Refresh
          onClick={() => result.reload()}
          busy={result.refreshing}
        />
        <Button
          kind="primary"
          onClick={() =>
            operate({
              title: "创建注册令牌",
              fields: [
                { key: "token", label: "自定义令牌（留空自动生成）" },
                ...fields(),
              ],
              run: (v) =>
                admin(
                  "createToken",
                  {},
                  {},
                  {
                    ...body(v),
                    ...(v.token ? { token: v.token } : { length: 24 }),
                  },
                  true,
                ),
              showResult: true,
              onDone: () => result.reload(),
            })
          }
        >
          <Plus size={15} />
          创建令牌
        </Button>
      </PageTitle>
      <Panel>
        <ErrorBox error={result.error} />
        {result.loading && !result.data ? (
          <Loading />
        ) : !result.data?.registration_tokens?.length ? (
          <Empty text="暂无注册令牌" />
        ) : (
          <div className="table-scroll">
            <table className="data-table tokens-table">
              <colgroup>
                <col className="col-primary" />
                <col className="col-source" />
                <col className="col-uses" />
                <col className="col-pending" />
                <col className="col-time" />
                <col className="col-actions-wide" />
              </colgroup>
              <thead>
                <tr>
                  <th>令牌</th>
                  <th>来源</th>
                  <th>已用 / 上限</th>
                  <th>待完成</th>
                  <th>有效期</th>
                  <th className="col-right">操作</th>
                </tr>
              </thead>
              <tbody>
                {result.data.registration_tokens.map((t: Data) => (
                  <tr key={t.token}>
                    <td>
                      <code className="cell-code" title={t.token}>
                        {t.token}
                      </code>
                    </td>
                    <td>
                      <Badge tone={t.read_only ? "amber" : ""}>
                        {t.read_only
                          ? "配置只读"
                          : t.source === "database"
                            ? "数据库"
                            : "未标明"}
                      </Badge>
                    </td>
                    <td className="num nowrap">
                      {t.completed} / {t.uses_allowed ?? "不限"}
                    </td>
                    <td className="num nowrap">{t.pending}</td>
                    <td className="num nowrap muted">
                      {t.expiry_time ? fmtDate(t.expiry_time) : "不过期"}
                    </td>
                    <td className="col-right">
                      <div className="actions end">
                        <Button
                          kind="text"
                          onClick={() => {
                            navigator.clipboard?.writeText(t.token);
                            setCopied(t.token);
                            setTimeout(() => setCopied(""), 1800);
                          }}
                        >
                          <Copy size={13} />
                          {copied === t.token ? "已复制" : "复制"}
                        </Button>
                        <Button
                          kind="text"
                          disabled={t.read_only}
                          title={
                            t.read_only
                              ? "请在 Tuwunel 配置文件中修改"
                              : "编辑令牌"
                          }
                          onClick={() =>
                            operate({
                              title: "编辑注册令牌",
                              fields: fields(t),
                              run: async (v) => {
                                try {
                                  return await admin(
                                    "saveToken",
                                    { token: t.token },
                                    {},
                                    body(v),
                                    true,
                                  );
                                } catch (e) {
                                  result.reload();
                                  throw e;
                                }
                              },
                              onDone: () => result.reload(),
                            })
                          }
                        >
                          编辑
                        </Button>
                        <Button
                          kind="danger-soft"
                          disabled={t.read_only}
                          title={
                            t.read_only
                              ? "请从 Tuwunel 配置文件移除此令牌并重启"
                              : "删除令牌"
                          }
                          onClick={() =>
                            operate({
                              title: "删除注册令牌",
                              description:
                                "使用此令牌的新注册将被拒绝，已注册账号不受影响。",
                              danger: true,
                              run: async () => {
                                try {
                                  return await admin(
                                    "deleteToken",
                                    { token: t.token },
                                    {},
                                    {},
                                    true,
                                  );
                                } catch (e) {
                                  result.reload();
                                  throw e;
                                }
                              },
                              onDone: () => result.reload(),
                            })
                          }
                        >
                          <Trash2 size={13} />
                        </Button>
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Panel>
      <p className="footnote">
        配置文件令牌由 Tuwunel 的 registration_token / registration_token_file
        管理，需修改配置文件后生效；需要次数或有效期限制时请直接创建数据库令牌。
      </p>
    </>
  );
}

export function FederationPage({ operate }: { operate: Operate }) {
  const [from, setFrom] = useState(0),
    [search, setSearch] = useState(""),
    [query, setQuery] = useState("");
  const result = useLoad(
    () => admin("destinations", {}, { from, limit: 20, destination: query }),
    [from, query],
  );
  return (
    <>
      <PageTitle
        title="联邦连接"
        description="查看目标联邦服务器的连接退避状态，并按需触发重试。"
      >
        <Refresh
          onClick={() => result.reload()}
          busy={result.refreshing}
        />
      </PageTitle>
      <Panel>
        <div className="toolbar">
          <form
            className="search"
            onSubmit={(e) => {
              e.preventDefault();
              setQuery(search);
              setFrom(0);
            }}
          >
            <Search size={15} />
            <input
              aria-label="搜索联邦目标"
              placeholder="搜索服务器域名…"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
            />
            {search && (
              <button
                type="button"
                className="search-clear"
                aria-label="清空搜索"
                onClick={() => {
                  setSearch("");
                  setQuery("");
                  setFrom(0);
                }}
              >
                <X size={14} />
              </button>
            )}
            <button type="submit">搜索</button>
          </form>
        </div>
        <ErrorBox error={result.error} />
        {result.loading && !result.data ? (
          <Loading />
        ) : !result.data?.destinations?.length ? (
          <Empty text="暂无联邦目标" />
        ) : (
          <div className="table-scroll">
            <table className="data-table federation-table">
              <colgroup>
                <col className="col-primary" />
                <col className="col-status" />
                <col className="col-time" />
                <col className="col-time" />
                <col className="col-actions-wide" />
              </colgroup>
              <thead>
                <tr>
                  <th>目标服务器</th>
                  <th>重试退避</th>
                  <th>最后重试</th>
                  <th>失败开始</th>
                  <th className="col-right">操作</th>
                </tr>
              </thead>
              <tbody>
                {result.data.destinations.map((d: Data) => (
                  <tr key={d.destination}>
                    <td>
                      <div className="inline nowrap">
                        <Globe2 size={15} className="muted" />
                        <strong className="truncate" title={d.destination}>
                          {d.destination}
                        </strong>
                      </div>
                    </td>
                    <td>
                      <Badge tone={d.retry_interval ? "amber" : "green"}>
                        {d.retry_interval ? `${d.retry_interval} ms` : "正常"}
                      </Badge>
                    </td>
                    <td className="num nowrap muted">
                      {fmtDate(d.retry_last_ts)}
                    </td>
                    <td className="num nowrap muted">
                      {fmtDate(d.failure_ts)}
                    </td>
                    <td className="col-right">
                      <div className="actions end">
                        <Button
                          kind="text"
                          onClick={() =>
                            operate({
                              title: "目标详情",
                              run: () =>
                                admin("destination", {
                                  destination: d.destination,
                                }),
                              showResult: true,
                            })
                          }
                        >
                          详情
                        </Button>
                        <Button
                          kind="text"
                          onClick={() =>
                            operate({
                              title: "共享房间",
                              run: () =>
                                admin(
                                  "destinationRooms",
                                  { destination: d.destination },
                                  { from: 0, limit: 100 },
                                ),
                              showResult: true,
                              description:
                                "显示前 100 项；更多结果可在高级 API 中分页查询。",
                            })
                          }
                        >
                          房间
                        </Button>
                        <Button
                          onClick={() =>
                            operate({
                              title: "重试联邦连接",
                              description: d.destination,
                              run: () =>
                                admin(
                                  "resetConnection",
                                  { destination: d.destination },
                                  {},
                                  {},
                                  true,
                                ),
                              onDone: () => result.reload(),
                            })
                          }
                        >
                          重试
                        </Button>
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
        <Pagination
          from={from}
          next={result.data?.next_token}
          total={result.data?.total}
          onChange={setFrom}
        />
      </Panel>
    </>
  );
}

export function TasksPage({
  overview,
  overviewError,
  onReloadOverview,
  navigate,
  operate,
}: {
  overview: TasksOverview | null;
  overviewError: string;
  onReloadOverview: () => void;
  navigate: (page: string, subtab?: string) => void;
  operate: Operate;
}) {
  const upstream = useLoad(() => admin("tasks"));
  const [actionError, setActionError] = useState("");
  const [nowMs, setNowMs] = useState(() => Date.now());

  useEffect(() => {
    const running = upstream.data?.scheduled_tasks?.some(
      (t: Data) => t.status !== "complete" && t.status !== "failed",
    );
    if (!running) return;
    const timer = setTimeout(() => upstream.reload(true), 3000);
    return () => clearTimeout(timer);
  }, [upstream.data]);

  useEffect(() => {
    if (
      !overview?.policy?.running &&
      !overview?.historyPolicy?.running &&
      !overview?.mediaSweep?.running
    )
      return;
    const timer = setInterval(() => setNowMs(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [
    overview?.policy?.running,
    overview?.historyPolicy?.running,
    overview?.mediaSweep?.running,
  ]);

  const policy = overview?.policy;
  const historyPolicy = overview?.historyPolicy;
  const mediaSweep = overview?.mediaSweep;
  const mediaJobs = overview?.mediaJobs || [];
  const bridgeJobs = overview?.bridgeJobs || [];
  const scheduled = upstream.data?.scheduled_tasks || [];
  const elapsedSec =
    policy?.running && policy?.runningSince
      ? Math.max(0, Math.floor((nowMs - policy.runningSince) / 1000))
      : 0;
  const historyElapsedSec =
    historyPolicy?.running && historyPolicy?.runningSince
      ? Math.max(0, Math.floor((nowMs - historyPolicy.runningSince) / 1000))
      : 0;
  const sweepElapsedSec =
    mediaSweep?.running && mediaSweep?.runningSince
      ? Math.max(0, Math.floor((nowMs - mediaSweep.runningSince) / 1000))
      : 0;

  return (
    <>
      <PageTitle
        title="任务中心"
        description="统一管理媒体生命周期、用户媒体清理、桥接清理与 Tuwunel 原生后台任务。"
      >
        <Refresh
          onClick={() => {
            onReloadOverview();
            upstream.reload();
          }}
          busy={upstream.refreshing}
        />
      </PageTitle>

      <div className="summary-strip">
        <div className="summary-pill">
          <span>运行中任务</span>
          <strong className="num">{overview?.activeCount ?? 0}</strong>
        </div>
        <div className="summary-pill">
          <span>媒体生命周期</span>
          <strong>
            {policy?.running
              ? `清理中 (${elapsedSec}s)`
              : policy?.enabled
                ? policy?.lastResult?.ok === false
                  ? "上次失败"
                  : "已启用"
                : "未启用"}
          </strong>
        </div>
        <div className="summary-pill">
          <span>消息历史保留</span>
          <strong>
            {historyPolicy?.running
              ? `清理中 (${historyElapsedSec}s)`
              : historyPolicy?.enabled
                ? historyPolicy?.lastResult?.ok === false
                  ? "上次异常"
                  : `保留 ${historyPolicy.retentionDays} 天`
                : "未启用"}
          </strong>
        </div>
        <div className="summary-pill">
          <span>用户媒体任务</span>
          <strong className="num">{mediaJobs.length}</strong>
        </div>
        <div className="summary-pill">
          <span>桥接清理任务</span>
          <strong className="num">{bridgeJobs.length}</strong>
        </div>
        <div className="summary-pill">
          <span>Tuwunel 任务</span>
          <strong className="num">{scheduled.length}</strong>
        </div>
      </div>

      <ErrorBox error={overviewError || actionError} />

      <Panel
        title="媒体生命周期调度"
        subtitle="由本管理系统后台异步执行，支持 OIDC 自动续期与独立停止"
        action={
          <div className="actions">
            {policy?.running && (
              <Button
                kind="danger-soft"
                onClick={async () => {
                  setActionError("");
                  try {
                    await request("/policy/cancel", "POST", {});
                    toast("已发出停止媒体清理信号", "info");
                    notifyTasks();
                    notifyAudit();
                    onReloadOverview();
                  } catch (e) {
                    setActionError((e as Error).message);
                  }
                }}
              >
                <StopCircle size={14} />
                停止清理
              </Button>
            )}
            {policy?.enabled && !policy?.running && (
              <Button
                onClick={() =>
                  operate({
                    title: "后台执行媒体生命周期清理",
                    description:
                      "立即在后台异步运行已保存的媒体清理策略，不阻塞当前界面操作。",
                    danger: true,
                    submitLabel: "挂起至后台执行",
                    run: async () => {
                      const res = await request("/policy/run", "POST", {
                        confirm: true,
                        background: true,
                      });
                      notifyTasks();
                      notifyAudit();
                      onReloadOverview();
                      toast("媒体清理任务已挂起至后台执行", "success");
                      return res;
                    },
                  })
                }
              >
                <Play size={14} />
                立即后台执行
              </Button>
            )}
            <Button
              kind="text"
              onClick={() => navigate("media", "lifecycle")}
            >
              策略配置
              <ArrowRight size={14} />
            </Button>
          </div>
        }
      >
        <div className="panel-body">
          {!policy ? (
            <Loading />
          ) : (
            <div className="task-policy-row">
              <span
                className={`job-state-icon ${policy.running ? "running" : policy.lastResult?.ok === false ? "partial" : policy.enabled ? "complete" : ""}`}
              >
                {policy.running ? (
                  <LoaderCircle size={18} className="spin" />
                ) : policy.lastResult?.ok === false ? (
                  <AlertCircle size={18} />
                ) : (
                  <Clock3 size={18} />
                )}
              </span>
              <div className="task-policy-copy">
                <div className="inline">
                  <strong>
                    {policy.running
                      ? "正在后台执行媒体生命周期清理"
                      : policy.enabled
                        ? `自动清理已启用（每 ${policy.intervalHours} 小时）`
                        : "媒体生命周期自动清理未启用"}
                  </strong>
                  <Badge
                    tone={
                      policy.running
                        ? "amber"
                        : policy.lastResult?.ok === false
                          ? "red"
                          : policy.enabled
                            ? "green"
                            : ""
                    }
                  >
                    {policy.running
                      ? `已运行 ${elapsedSec}s`
                      : policy.lastResult?.ok === false
                        ? "最近执行失败"
                        : policy.enabled
                          ? "正常"
                          : "未启用"}
                  </Badge>
                </div>
                <small>
                  {policy.running
                    ? `${policy.stage || "执行中…"}${typeof policy.liveCounts?.totalDeleted === "number" ? ` · 累计已清理 ${policy.liveCounts.totalDeleted.toLocaleString()} 个文件` : ""}`
                    : `上次执行：${fmtDate(policy.lastRun)} · 下次计划：${policy.enabled ? fmtDate(policy.nextRun) : "未启用"}`}
                </small>
                {policy.running && (() => {
                  const lc = policy.liveCounts;
                  const totalSteps = Number(lc?.totalSteps || 0);
                  const completedSteps = Number(lc?.completedSteps || 0);
                  const pct =
                    typeof lc?.percent === "number"
                      ? lc.percent
                      : totalSteps > 0
                        ? Math.min(100, Math.round((completedSteps * 100) / totalSteps))
                        : 0;
                  const indet = totalSteps <= 1 && completedSteps === 0;
                  return (
                    <div className="progress-bar-row" style={{ marginTop: 8 }}>
                      <div className="progress-track">
                        <div
                          className={`progress-fill ${indet ? "indeterminate" : "running"}`}
                          style={{ width: `${indet ? 38 : Math.max(pct, 8)}%` }}
                        />
                      </div>
                      <span className="progress-pct num">
                        {indet ? "扫描中" : `${pct}%`}
                      </span>
                    </div>
                  );
                })()}
                {!policy.running && policy.lastResult?.ok && (
                  <small className="num">
                    上次最终清理：共{" "}
                    {(
                      policy.lastResult.totalDeleted ??
                      Number(policy.lastResult.counts?.deleteOldMedia || 0) +
                        Number(policy.lastResult.counts?.purgeRemote || 0)
                    ).toLocaleString()}{" "}
                    个（本地 {policy.lastResult.counts?.deleteOldMedia ?? 0}{" "}
                    · 远程缓存 {policy.lastResult.counts?.purgeRemote ?? 0}）·
                    耗时 {fmtDuration(policy.lastResult.durationMs)}
                  </small>
                )}
                {!policy.running && policy.lastResult?.error && (
                  <ErrorBox error={policy.lastResult.error} />
                )}
              </div>
            </div>
          )}
        </div>
      </Panel>

      <Panel
        title="消息历史保留调度"
        subtitle="按全服 / 指定房间 / 排除房间范围清理过期历史消息，始终保留房间状态事件"
        action={
          <div className="actions">
            {historyPolicy?.running && (
              <Button
                kind="danger-soft"
                onClick={async () => {
                  setActionError("");
                  try {
                    await request("/history-policy/cancel", "POST", {});
                    toast("已发出停止消息历史清理信号", "info");
                    notifyTasks();
                    notifyAudit();
                    onReloadOverview();
                  } catch (e) {
                    setActionError((e as Error).message);
                  }
                }}
              >
                <StopCircle size={14} />
                停止清理
              </Button>
            )}
            {historyPolicy?.homeserver && !historyPolicy?.running && (
              <Button
                onClick={() =>
                  operate({
                    title: "后台执行消息历史清理",
                    description:
                      "立即在后台异步按已保存的消息保留策略清理过期聊天消息，不阻塞当前界面操作。",
                    danger: true,
                    submitLabel: "挂起至后台执行",
                    run: async () => {
                      const res = await request("/history-policy/run", "POST", {
                        confirm: true,
                        background: true,
                      });
                      notifyTasks();
                      notifyAudit();
                      onReloadOverview();
                      toast("消息历史清理已挂起至后台执行", "success");
                      return res;
                    },
                  })
                }
              >
                <Play size={14} />
                立即后台执行
              </Button>
            )}
            <Button
              kind="text"
              onClick={() => navigate("rooms", "retention")}
            >
              策略配置
              <ArrowRight size={14} />
            </Button>
          </div>
        }
      >
        <div className="panel-body">
          {!historyPolicy ? (
            <Loading />
          ) : (
            <div className="task-policy-row">
              <span
                className={`job-state-icon ${historyPolicy.running ? "running" : historyPolicy.lastResult?.ok === false ? "partial" : historyPolicy.enabled ? "complete" : ""}`}
              >
                {historyPolicy.running ? (
                  <LoaderCircle size={18} className="spin" />
                ) : historyPolicy.lastResult?.ok === false ? (
                  <AlertCircle size={18} />
                ) : (
                  <MessageSquareOff size={18} />
                )}
              </span>
              <div className="task-policy-copy">
                <div className="inline">
                  <strong>
                    {historyPolicy.running
                      ? "正在后台执行消息历史保留清理"
                      : historyPolicy.enabled
                        ? `定时保留 ${historyPolicy.retentionDays} 天（每 ${historyPolicy.intervalHours} 小时）`
                        : "消息历史定时保留未启用"}
                  </strong>
                  <Badge
                    tone={
                      historyPolicy.running
                        ? "amber"
                        : historyPolicy.lastResult?.ok === false
                          ? "red"
                          : historyPolicy.enabled
                            ? "green"
                            : ""
                    }
                  >
                    {historyPolicy.running
                      ? `已运行 ${historyElapsedSec}s`
                      : historyPolicy.lastResult?.ok === false
                        ? "最近执行有异常"
                        : historyPolicy.enabled
                          ? "正常"
                          : "未启用"}
                  </Badge>
                </div>
                <small>
                  {historyPolicy.running
                    ? `${historyPolicy.stage || "执行中…"}${historyPolicy.liveCounts?.totalRooms ? ` · 已处理 ${historyPolicy.liveCounts.processed ?? 0}/${historyPolicy.liveCounts.totalRooms} 房间 · 撤回 ${historyPolicy.liveCounts.redactedEvents ?? 0} · 本机清理 ${(historyPolicy.liveCounts.purgedEvents ?? 0).toLocaleString()} 条消息` : ""}`
                    : `上次执行：${fmtDate(historyPolicy.lastRun)} · 下次计划：${historyPolicy.enabled ? fmtDate(historyPolicy.nextRun) : "未启用"}`}
                </small>
                {historyPolicy.running && (() => {
                  const lc = historyPolicy.liveCounts;
                  const total = Number(lc?.totalRooms || 0);
                  const processed = Number(lc?.processed || 0);
                  const pct =
                    typeof lc?.percent === "number"
                      ? lc.percent
                      : total > 0
                        ? Math.min(100, Math.round((processed * 100) / total))
                        : 0;
                  return (
                    <div className="progress-bar-row" style={{ marginTop: 8 }}>
                      <div className="progress-track">
                        <div
                          className={`progress-fill ${total > 0 ? "running" : "indeterminate"}`}
                          style={{ width: `${total > 0 ? pct : 38}%` }}
                        />
                      </div>
                      <span className="progress-pct num">
                        {total > 0 ? `${pct}%` : "扫描中"}
                      </span>
                    </div>
                  );
                })()}
                {!historyPolicy.running && historyPolicy.lastResult?.ok && (
                  <small className="num">
                    上次执行 · {" "}
                    {historyPolicy.lastResult.outcome==="no_match"?"未命中过期消息，未发出撤回":historyPolicy.lastResult.counts?.eventsCountKnown
                      ? `撤回 ${historyPolicy.lastResult.counts?.redactedEvents ?? 0} · 本机清理 ${(historyPolicy.lastResult.counts?.purgedEvents ?? 0).toLocaleString()} 条消息（${historyPolicy.lastResult.counts?.purgedRooms ?? 0} 个房间）`
                      : `${historyPolicy.lastResult.counts?.purgedRooms ?? 0} 个房间`}
                    {" · "}跳过{" "}
                    {historyPolicy.lastResult.counts?.skippedRooms ?? 0} 个 · 耗时{" "}
                    {fmtDuration(historyPolicy.lastResult.durationMs)}
                  </small>
                )}
                {!historyPolicy.running && historyPolicy.lastResult?.error && (
                  <ErrorBox error={historyPolicy.lastResult.error} />
                )}
              </div>
            </div>
          )}
        </div>
      </Panel>

      {(mediaSweep?.running || mediaSweep?.lastResult) && (
        <Panel
          title="手动媒体清理（后台）"
          subtitle="来自「媒体与存储 → 媒体工具」触发的异步本地/远程清理任务"
          action={
            <div className="actions">
              {mediaSweep.running && (
                <Button
                  kind="danger-soft"
                  onClick={async () => {
                    setActionError("");
                    try {
                      await request("/media/sweep/cancel", "POST", {});
                      toast("已发出停止手动媒体清理信号", "info");
                      notifyTasks();
                      notifyAudit();
                      onReloadOverview();
                    } catch (e) {
                      setActionError((e as Error).message);
                    }
                  }}
                >
                  <StopCircle size={14} />
                  停止清理
                </Button>
              )}
              <Button kind="text" onClick={() => navigate("media", "tools")}>
                媒体工具
                <ArrowRight size={14} />
              </Button>
            </div>
          }
        >
          <div className="panel-body">
            <div className="task-policy-row">
              <span
                className={`job-state-icon ${mediaSweep.running ? "running" : mediaSweep.lastResult?.ok === false ? "partial" : "complete"}`}
              >
                {mediaSweep.running ? (
                  <LoaderCircle size={18} className="spin" />
                ) : mediaSweep.lastResult?.ok === false ? (
                  <AlertCircle size={18} />
                ) : (
                  <HardDrive size={18} />
                )}
              </span>
              <div className="task-policy-copy">
                <div className="inline">
                  <strong>
                    {mediaSweep.running
                      ? `正在后台清理${mediaSweep.kind === "local" ? "本地媒体" : "远程媒体缓存"}`
                      : `最近一次手动${mediaSweep.lastResult?.kind === "local" ? "本地媒体" : "远程缓存"}清理`}
                  </strong>
                  <Badge
                    tone={
                      mediaSweep.running
                        ? "amber"
                        : mediaSweep.lastResult?.ok
                          ? "green"
                          : "red"
                    }
                  >
                    {mediaSweep.running
                      ? `已运行 ${sweepElapsedSec}s`
                      : mediaSweep.lastResult?.ok
                        ? `删除 ${(mediaSweep.lastResult.deleted ?? 0).toLocaleString()} 个文件`
                        : mediaSweep.lastResult?.canceled
                          ? "已取消"
                          : "失败"}
                  </Badge>
                </div>
                <small>
                  {mediaSweep.running
                    ? mediaSweep.stage || "后台异步扫描清理中…"
                    : `执行于 ${fmtDate(mediaSweep.lastResult?.at)} · 耗时 ${fmtDuration(mediaSweep.lastResult?.durationMs)}`}
                </small>
                {mediaSweep.running && (
                  <div className="progress-bar-row" style={{ marginTop: 8 }}>
                    <div className="progress-track">
                      <div className="progress-fill indeterminate" />
                    </div>
                    <span className="progress-pct num">扫描中</span>
                  </div>
                )}
                {!mediaSweep.running && mediaSweep.lastResult?.error && (
                  <ErrorBox error={mediaSweep.lastResult.error} />
                )}
              </div>
            </div>
          </div>
        </Panel>
      )}

      <div className="tasks-two-col">
        <Panel
          title="用户媒体批量清理"
          subtitle="后台并发逐人清理，默认保留用户头像"
          action={
            <Button kind="text" onClick={() => navigate("media", "stats")}>
              媒体页
              <ArrowRight size={14} />
            </Button>
          }
        >
          {!mediaJobs.length ? (
            <Empty text="暂无批量媒体清理任务" />
          ) : (
            <div className="job-list">
              {mediaJobs.map((j) => {
                const running = j.status === "running";
                const done = (j.users || []).filter(
                  (u: Data) => u.status === "complete",
                ).length;
                const deleted = (j.users || []).reduce(
                  (n: number, u: Data) => n + (u.deleted || 0),
                  0,
                );
                return (
                  <details
                    className="job-card"
                    key={j.id}
                    open={running || undefined}
                  >
                    <summary>
                      <span className={`job-state-icon ${j.status}`}>
                        {running ? (
                          <LoaderCircle size={16} className="spin" />
                        ) : j.status === "complete" ? (
                          <CheckCircle2 size={16} />
                        ) : (
                          <HardDrive size={16} />
                        )}
                      </span>
                      <div>
                        <strong>
                          已删除 {deleted.toLocaleString()} 个文件（{done}/
                          {j.users?.length || 0} 人）
                        </strong>
                        <small>{fmtDate(j.created)}</small>
                      </div>
                      <Badge
                        tone={
                          running
                            ? "amber"
                            : j.status === "complete"
                              ? "green"
                              : "red"
                        }
                      >
                        {
                          ({
                            running: "运行中",
                            complete: "完成",
                            partial: "部分失败",
                            canceled: "已取消",
                            interrupted: "已中断",
                          } as Data)[j.status] || j.status
                        }
                      </Badge>
                    </summary>
                    <div className="job-progress-wrap">
                      <div className="progress-track">
                        <div
                          className={`progress-fill ${running ? "running" : j.status === "complete" ? "ok" : "err"}`}
                          style={{
                            width: `${running ? Math.max(8, j.users?.length ? Math.round((done * 100) / j.users.length) : 8) : j.users?.length ? Math.round((done * 100) / j.users.length) : 100}%`,
                          }}
                        />
                      </div>
                      <span className="progress-pct num">
                        {j.users?.length
                          ? Math.round((done * 100) / j.users.length)
                          : 100}
                        %
                      </span>
                    </div>
                    <div className="job-results">
                      {(j.users || []).map((u: Data) => (
                        <div className={`job-row ${u.status || ""}`} key={u.userId}>
                          <code>{u.userId}</code>
                          <span className="job-row-meta">
                            已删 {(u.deleted ?? 0).toLocaleString()}
                            {u.preserved > 0 ? ` · 保留头像 ${u.preserved}` : ""}
                          </span>
                          {u.error && <ErrorBox error={u.error} />}
                        </div>
                      ))}
                    </div>
                    {running && (
                      <div className="job-actions">
                        <Button
                          kind="danger-soft"
                          disabled={j.cancelRequested}
                          onClick={async () => {
                            setActionError("");
                            try {
                              await request("/media/jobs/cancel", "POST", {
                                id: j.id,
                              });
                              notifyTasks();
                              notifyAudit();
                            } catch (e) {
                              setActionError((e as Error).message);
                            }
                          }}
                        >
                          <StopCircle size={14} />
                          {j.cancelRequested ? "正在停止…" : "停止后续清理"}
                        </Button>
                      </div>
                    )}
                  </details>
                );
              })}
            </div>
          )}
        </Panel>

        <Panel
          title="桥接用户清理任务"
          subtitle="逐个停用、擦除资料并核验设备与房间退出"
          action={
            <Button kind="text" onClick={() => navigate("users")}>
              用户页
              <ArrowRight size={14} />
            </Button>
          }
        >
          {!bridgeJobs.length ? (
            <Empty text="暂无桥接用户清理任务" />
          ) : (
            <div className="job-list">
              {bridgeJobs.map((j) => {
                const running = j.status === "running";
                const completed = (j.results || []).filter(
                  (r: Data) => r.status === "complete",
                ).length;
                return (
                  <details
                    className="job-card"
                    key={j.id}
                    open={running || undefined}
                  >
                    <summary>
                      <span className={`job-state-icon ${j.status}`}>
                        {running ? (
                          <LoaderCircle size={16} className="spin" />
                        ) : j.status === "complete" ? (
                          <CheckCircle2 size={16} />
                        ) : (
                          <Users size={16} />
                        )}
                      </span>
                      <div>
                        <strong>
                          已处理 {j.processed} / {j.total}（擦除 {completed}）
                        </strong>
                        <small>{fmtDate(j.created)}</small>
                      </div>
                      <Badge
                        tone={
                          running
                            ? "amber"
                            : j.status === "complete"
                              ? "green"
                              : "red"
                        }
                      >
                        {
                          ({
                            running: "清理中",
                            complete: "完成",
                            partial: "部分失败",
                            canceled: "已取消",
                            interrupted: "已中断",
                          } as Data)[j.status] || j.status
                        }
                      </Badge>
                    </summary>
                    <div className="job-progress-wrap">
                      <div className="progress-track">
                        <div
                          className={`progress-fill ${running ? "running" : j.status === "complete" ? "ok" : "err"}`}
                          style={{
                            width: `${running ? Math.max(8, j.total ? Math.round((j.processed * 100) / j.total) : 8) : j.total ? Math.round((j.processed * 100) / j.total) : 100}%`,
                          }}
                        />
                      </div>
                      <span className="progress-pct num">
                        {j.total ? Math.round((j.processed * 100) / j.total) : 100}
                        %
                      </span>
                    </div>
                    <div className="job-results">
                      {(j.results || []).map((r: Data) => (
                        <div className="job-row" key={r.user_id}>
                          <code>{r.user_id}</code>
                          <span className="job-row-meta">
                            {r.status === "complete" ? "已擦除" : "未完成"} · 删{" "}
                            {r.mediaDeleted} 媒体
                          </span>
                          {r.error && <ErrorBox error={r.error} />}
                        </div>
                      ))}
                    </div>
                    {running && (
                      <div className="job-actions">
                        <Button
                          kind="danger-soft"
                          disabled={j.cancelRequested}
                          onClick={async () => {
                            setActionError("");
                            try {
                              await request("/bridges/jobs/cancel", "POST", {
                                id: j.id,
                              });
                              notifyTasks();
                              notifyAudit();
                            } catch (e) {
                              setActionError((e as Error).message);
                            }
                          }}
                        >
                          <StopCircle size={14} />
                          {j.cancelRequested ? "正在停止…" : "停止后续清理"}
                        </Button>
                      </div>
                    )}
                  </details>
                );
              })}
            </div>
          )}
        </Panel>
      </div>

      <Panel
        title="Tuwunel 原生后台任务"
        subtitle="跟踪上游房间删除、历史清理与用户事件撤回结果"
      >
        <ErrorBox error={upstream.error} />
        {upstream.loading && !upstream.data ? (
          <Loading />
        ) : !scheduled.length ? (
          <Empty text="当前服务器暂无原生后台管理任务" />
        ) : (
          <div className="task-list">
            {scheduled.map((task: Data) => (
              <details key={task.id} className="task">
                <summary>
                  <div>
                    <Terminal size={16} />
                    <strong>{task.action}</strong>
                    <code>{task.id}</code>
                  </div>
                  <div>
                    <span className="muted num">
                      {fmtDate(task.timestamp_ms)}
                    </span>
                    <Badge
                      tone={
                        task.status === "complete"
                          ? "green"
                          : task.status === "failed"
                            ? "red"
                            : "purple"
                      }
                    >
                      {task.status}
                    </Badge>
                  </div>
                </summary>
                <JsonView value={task} />
              </details>
            ))}
          </div>
        )}
      </Panel>
    </>
  );
}

export function AuditPage() {
  const [search, setSearch] = useState(""),
    [statusFilter, setStatusFilter] = useState<"all" | "success" | "failed">(
      "all",
    ),
    [from, setFrom] = useState(0);
  const result = useLoad(() => request("/audit"));
  useEffect(() => {
    const sync = () => result.reload(true);
    window.addEventListener("audit-updated", sync);
    return () => window.removeEventListener("audit-updated", sync);
  }, []);
  const entries: Data[] = result.data?.entries || [];
  const successCount = entries.filter((e) => e.status === "success").length;
  const failedCount = entries.filter((e) => e.status === "failed").length;

  const filtered = entries.filter((e: Data) => {
    if (statusFilter !== "all" && e.status !== statusFilter) return false;
    if (!search.trim()) return true;
    return `${e.actor} ${e.action} ${e.target || ""} ${e.detail || ""}`
      .toLowerCase()
      .includes(search.trim().toLowerCase());
  });
  const pageSize = 25;
  const clampedFrom = from >= filtered.length ? 0 : from;
  const rows = filtered.slice(clampedFrom, clampedFrom + pageSize);

  const exportJson = () => {
    const blob = new Blob([JSON.stringify(filtered, null, 2)], {
      type: "application/json;charset=utf-8",
    });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `tuwunel-audit-${new Date().toISOString().slice(0, 10)}.json`;
    a.click();
    URL.revokeObjectURL(url);
    toast(`已导出 ${filtered.length} 条操作记录`, "success");
  };

  return (
    <>
      <PageTitle
        title="操作记录"
        description="追踪本管理系统发起的所有管理操作与执行详情，最多保留最近 2,000 条。"
      >
        <Button disabled={!filtered.length} onClick={exportJson}>
          <Download size={14} />
          导出 JSON
        </Button>
        <Refresh
          onClick={() => result.reload()}
          busy={result.refreshing}
        />
      </PageTitle>

      <div className="summary-strip">
        <div className="summary-pill">
          <span>全部记录</span>
          <strong className="num">{entries.length.toLocaleString()}</strong>
        </div>
        <div className="summary-pill">
          <span>成功</span>
          <strong className="num ok-text">
            {successCount.toLocaleString()}
          </strong>
        </div>
        <div className="summary-pill">
          <span>失败</span>
          <strong className="num err-text">
            {failedCount.toLocaleString()}
          </strong>
        </div>
      </div>

      <Panel>
        <div className="toolbar">
          <div className="search">
            <Search size={15} />
            <input
              aria-label="搜索审计"
              placeholder="搜索操作、账号、目标或失败原因…"
              value={search}
              onChange={(e) => {
                setSearch(e.target.value);
                setFrom(0);
              }}
            />
            {search && (
              <button
                type="button"
                className="search-clear"
                aria-label="清空搜索"
                onClick={() => {
                  setSearch("");
                  setFrom(0);
                }}
              >
                <X size={14} />
              </button>
            )}
          </div>
          <div className="directory-tabs compact" role="group" aria-label="结果筛选">
            {(
              [
                ["all", "全部"],
                ["success", "仅成功"],
                ["failed", "仅失败"],
              ] as const
            ).map(([key, label]) => (
              <button
                key={key}
                className={statusFilter === key ? "active" : ""}
                onClick={() => {
                  setStatusFilter(key);
                  setFrom(0);
                }}
              >
                {label}
              </button>
            ))}
          </div>
        </div>
        <ErrorBox error={result.error} />
        {result.loading && !result.data ? (
          <Loading />
        ) : !rows.length ? (
          <Empty text="暂无匹配的操作记录" />
        ) : (
          <div className="table-scroll">
            <table className="data-table audit-table">
              <colgroup>
                <col className="col-time" />
                <col className="col-op" />
                <col className="col-actor" />
                <col className="col-primary" />
                <col className="col-status-right" />
              </colgroup>
              <thead>
                <tr>
                  <th>时间</th>
                  <th>操作</th>
                  <th>执行者</th>
                  <th>目标与执行详情</th>
                  <th className="col-right">结果</th>
                </tr>
              </thead>
              <tbody>
                {rows.map((e: Data) => (
                  <tr key={e.id}>
                    <td className="nowrap num muted">{fmtDate(e.at)}</td>
                    <td>
                      <strong className="truncate-cell" title={e.action}>
                        {e.action}
                      </strong>
                    </td>
                    <td>
                      <code className="cell-code" title={e.actor}>
                        {e.actor}
                      </code>
                    </td>
                    <td>
                      <div className="audit-target-cell">
                        <span className="break">{e.target || "—"}</span>
                        {e.detail && (
                          <small
                            className={`audit-detail-line ${e.status === "failed" ? "failed" : ""}`}
                            title={e.detail}
                          >
                            {e.detail}
                          </small>
                        )}
                      </div>
                    </td>
                    <td className="col-right">
                      <Badge tone={e.status === "success" ? "green" : "red"}>
                        {e.status === "success" ? "成功" : "失败"}
                      </Badge>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
        <Pagination
          from={clampedFrom}
          next={
            clampedFrom + pageSize < filtered.length
              ? clampedFrom + pageSize
              : null
          }
          total={filtered.length}
          pageSize={pageSize}
          onChange={setFrom}
        />
      </Panel>
      <p className="footnote">
        不记录密码、访问令牌或请求正文，也不包含其他 Matrix 客户端或控制台发起的操作。
      </p>
    </>
  );
}

export function ExplorerPage({ operate }: { operate: Operate }) {
  const result = useLoad<Endpoint[]>(() => request("/catalog"));
  const [selected, setSelected] = useState(""),
    [filter, setFilter] = useState("");
  const endpoint = result.data?.find((e) => e.id === selected);
  return (
    <>
      <PageTitle
        title="高级 API"
        description="覆盖 Tuwunel 已实现的管理端点，所有写操作均需明确确认。"
      >
        <a
          className="btn"
          href="https://matrix-construct.github.io/tuwunel/development/compliance/synapse-admin.html"
          target="_blank"
          rel="noreferrer"
        >
          官方文档
          <ArrowUpRight size={14} />
        </a>
      </PageTitle>
      <ErrorBox error={result.error} />
      {result.loading && !result.data ? (
        <Loading />
      ) : (
        <div className="explorer">
          <Panel>
            <div className="catalog-search">
              <Search size={15} />
              <input
                aria-label="筛选 API"
                placeholder="搜索操作或路径…"
                value={filter}
                onChange={(e) => setFilter(e.target.value)}
              />
            </div>
            <div className="catalog-list">
              {result.data
                ?.filter((e) =>
                  `${e.label} ${e.path} ${e.group}`
                    .toLowerCase()
                    .includes(filter.toLowerCase()),
                )
                .map((e) => (
                  <button
                    key={e.id}
                    className={`catalog-item ${selected === e.id ? "active" : ""}`}
                    onClick={() => setSelected(e.id)}
                  >
                    <span
                      className={`method ${e.method === "GET" ? "get" : "write"}`}
                    >
                      {e.method}
                    </span>
                    <span>
                      <strong>{e.label}</strong>
                      <small>{e.group}</small>
                    </span>
                  </button>
                ))}
            </div>
          </Panel>
          {endpoint ? (
            <EndpointForm
              key={endpoint.id}
              endpoint={endpoint}
              operate={operate}
            />
          ) : (
            <Panel>
              <div className="explorer-welcome">
                <Code2 size={38} />
                <h2>选择一个管理操作</h2>
                <p>
                  从左侧选择端点，填写路径参数、查询参数与 JSON
                  请求体。所有写操作都需要确认。
                </p>
                <Badge tone="purple">{result.data?.length} 个操作</Badge>
                <p>
                  未实现的隔离媒体、举报管理等 API
                  不会被列为可用；旧版服务器可能不具备新版接口。
                </p>
              </div>
            </Panel>
          )}
        </div>
      )}
    </>
  );
}

function EndpointForm({
  endpoint,
  operate,
}: {
  endpoint: Endpoint;
  operate: Operate;
}) {
  const [params, setParams] = useState<Data>({}),
    [query, setQuery] = useState(JSON.stringify(endpoint.query, null, 2)),
    [body, setBody] = useState(JSON.stringify(endpoint.body ?? {}, null, 2)),
    [result, setResult] = useState<any>(),
    [error, setError] = useState(""),
    [busy, setBusy] = useState(false);
  const parse = (value: string) => {
    const p = JSON.parse(value);
    if (!p || Array.isArray(p) || typeof p !== "object")
      throw new Error("请输入 JSON 对象");
    return p;
  };
  const execute = async () => {
    setBusy(true);
    setError("");
    setResult(undefined);
    try {
      setResult(
        await admin(endpoint.id, params, parse(query), parse(body), true),
      );
    } catch (e) {
      setError((e as Error).message);
      throw e;
    } finally {
      setBusy(false);
    }
  };
  return (
    <Panel title={endpoint.label} subtitle={endpoint.group}>
      <form
        className="panel-body"
        onSubmit={(e) => {
          e.preventDefault();
          if (endpoint.method === "GET") void execute().catch(() => {});
          else
            operate({
              title: endpoint.label,
              description:
                "将向真实服务器执行此管理 API，请核对路径、参数与正文。操作可能无法撤销。",
              danger: true,
              run: execute,
            });
        }}
      >
        <div className="endpoint-path">
          <Badge tone={endpoint.method === "GET" ? "green" : "amber"}>
            {endpoint.method}
          </Badge>
          <code>{endpoint.path}</code>
        </div>
        {endpoint.note && <p className="notice">{endpoint.note}</p>}
        {[...endpoint.path.matchAll(/\{(\w+)\}/g)].map(([, key]) => (
          <label className="field" key={key}>
            <span>{key}</span>
            <input
              required
              value={params[key] || ""}
              onChange={(e) => setParams({ ...params, [key]: e.target.value })}
            />
          </label>
        ))}
        <label className="field">
          <span>查询参数（JSON）</span>
          <textarea
            className="code-input"
            spellCheck={false}
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            rows={5}
          />
        </label>
        {endpoint.method !== "GET" && (
          <label className="field">
            <span>请求正文（JSON）</span>
            <textarea
              className="code-input"
              spellCheck={false}
              value={body}
              onChange={(e) => setBody(e.target.value)}
              rows={8}
            />
          </label>
        )}
        <Button kind="primary" type="submit" disabled={busy}>
          <Send size={15} />
          {busy ? "请求中…" : "执行请求"}
        </Button>
        <ErrorBox error={error} />
        {result !== undefined && (
          <div className="api-result">
            <h3>
              <CheckCircle2 size={16} />
              服务器响应
            </h3>
            <JsonView value={result} />
          </div>
        )}
      </form>
    </Panel>
  );
}
