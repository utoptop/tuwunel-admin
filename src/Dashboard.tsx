import { useEffect } from "react";
import {
  Activity,
  AlertCircle,
  ArrowRight,
  Boxes,
  Clock3,
  HardDrive,
  LayoutGrid,
  ListTodo,
  LoaderCircle,
  ShieldCheck,
  Users,
} from "lucide-react";
import { admin, bytes, fmtDate, request, type Data, type Session } from "./api";
import type { TasksOverview } from "./ActivityCenter";
import {
  Badge,
  Button,
  Empty,
  ErrorBox,
  Loading,
  PageTitle,
  Panel,
  Refresh,
  useLoad,
} from "./ui";

export default function Dashboard({
  session,
  navigate,
  overview,
  onOpenTasks,
}: {
  session: Session;
  navigate: (page: string, subtab?: string) => void;
  overview: TasksOverview | null;
  onOpenTasks: () => void;
}) {
  const result = useLoad(async () => {
    const keys = ["users", "rooms", "media", "version", "audit", "policy"];
    const results = await Promise.allSettled([
      request("/directory", "POST", { from: 0 }),
      admin("rooms", {}, { limit: 1 }),
      admin("mediaStats", {}, { limit: 8, order_by: "media_length", dir: "b" }),
      admin("version"),
      request("/audit"),
      request("/policy"),
    ]);
    return Object.fromEntries(
      results.map((r, i) => [
        keys[i],
        r.status === "fulfilled"
          ? { data: r.value }
          : { error: r.reason.message },
      ]),
    );
  });
  useEffect(() => {
    const sync = () => result.reload(true);
    window.addEventListener("audit-updated", sync);
    return () => window.removeEventListener("audit-updated", sync);
  }, []);
  const d = result.data;
  const policy = overview?.policy || d?.policy?.data;
  const activeCount = overview?.activeCount || 0;

  return (
    <>
      <PageTitle
        title="服务器概览"
        description="实时掌握成员、房间、存储与后台调度状态。"
      >
        <Button onClick={() => navigate("monitor")}>
          <Activity size={14} />
          运行监测
        </Button>
        <Refresh
          onClick={() => result.reload()}
          busy={result.refreshing}
        />
      </PageTitle>

      {!!overview?.s3Alerts?.length && (
        <button className="s3-alert" onClick={() => navigate("media","s3")}>
          <AlertCircle size={18} />
          <span>S3 存储告警 · {overview.s3Alerts.join("、")}</span>
          <ArrowRight size={16} />
        </button>
      )}
      <div className="overview-connection">
        <div className="overview-server-icon">
          <Boxes size={22} />
        </div>
        <div className="overview-server-info">
          <div className="overview-server-title">
            <h2>{new URL(session.homeserver).host}</h2>
            <Badge tone="green">
              <ShieldCheck size={11} />
              管理员已验证
            </Badge>
          </div>
          <div className="overview-server-meta">
            <code>{session.userId}</code>
            <span className="sep">·</span>
            <span>
              {d?.version?.data
                ? `${d.version.data.server_name || "Tuwunel"} ${d.version.data.server_version}`
                : d?.version?.error || "正在读取版本…"}
            </span>
          </div>
        </div>
        <div className="actions">
          <Button onClick={onOpenTasks}>
            {activeCount > 0 ? (
              <LoaderCircle size={14} className="spin" />
            ) : (
              <ListTodo size={14} />
            )}
            {activeCount > 0 ? `${activeCount} 项任务运行中` : "任务窗口"}
          </Button>
          <Button kind="primary" onClick={() => navigate("users")}>
            管理用户
            <ArrowRight size={14} />
          </Button>
        </div>
      </div>

      {activeCount > 0 && (
        <div className="live-banner" role="status">
          <LoaderCircle size={16} className="spin" />
          <div className="live-banner-copy">
            <strong>当前有 {activeCount} 项后台任务正在执行</strong>
            <span>
              {overview?.policy?.running
                ? overview.policy.stage || "媒体生命周期正在后台清理…"
                : "点击右侧打开任务窗口查看实时进度与日志"}
            </span>
          </div>
          <Button kind="text" onClick={onOpenTasks}>
            查看进度
            <ArrowRight size={14} />
          </Button>
        </div>
      )}

      <ErrorBox error={result.error} />

      <div className="stats-grid">
        {[
          {
            name: "本地用户",
            value: d?.users?.data?.counts?.all ?? d?.users?.data?.total,
            icon: Users,
            tone: "blue",
            page: "users",
            subtab: undefined,
            label:
              d?.users?.data?.counts?.bridges !== undefined
                ? `普通 ${d.users.data.counts.regular} · 桥接 ${d.users.data.counts.bridges}`
                : "活跃、停用与桥接账号",
            error: d?.users?.error,
          },
          {
            name: "已知房间",
            value: d?.rooms?.data?.total_rooms,
            icon: LayoutGrid,
            tone: "indigo",
            page: "rooms",
            subtab: undefined,
            label: "服务器已知会话空间",
            error: d?.rooms?.error,
          },
          {
            name: "媒体上传者",
            value: d?.media?.data?.total,
            icon: HardDrive,
            tone: "teal",
            page: "media",
            subtab: "stats",
            label: "有媒体上传的本服用户",
            error: d?.media?.error,
          },
          {
            name: "媒体生命周期",
            value: policy?.blocked ? "已暂停" : policy?.running
              ? "后台清理中"
              : policy?.enabled
                ? policy?.lastResult?.ok === false
                  ? "执行异常"
                  : "已启用"
                : policy
                  ? "未启用"
                  : undefined,
            icon: Clock3,
            tone: policy?.blocked ? "amber" : policy?.running
              ? "blue"
              : policy?.enabled
                ? policy?.lastResult?.ok === false
                  ? "red"
                  : "green"
                : "amber",
            page: "media",
            subtab: "lifecycle",
            label: policy?.blocked ? "头像保护 · 请核对并重新保存策略" : policy?.running
              ? policy.stage || "清理任务正在后台运行"
              : policy?.enabled
                ? policy?.lastResult?.ok === false
                  ? "最近一次清理失败 · 点击排查"
                  : `每 ${policy.intervalHours} 小时自动清理`
                : "配置自动保留规则",
            alert: Boolean(
              !policy?.running &&
                policy?.enabled &&
                policy?.lastResult?.ok === false,
            ),
            error: d?.policy?.error,
          },
        ].map((s) => (
          <button
            className="stat-card"
            key={s.name}
            onClick={() => navigate(s.page, s.subtab)}
          >
            <div className="stat-card-head">
              <span>{s.name}</span>
              <span className={`stat-icon ${s.tone}`}>
                <s.icon size={16} />
              </span>
            </div>
            <strong className="num">
              {s.value === undefined
                ? "—"
                : typeof s.value === "number"
                  ? s.value.toLocaleString()
                  : s.value}
            </strong>
            <small className={s.error || s.alert ? "error-text" : ""}>
              <span className="truncate">
                {s.error ? "暂不可用 · 点击查看" : s.label}
              </span>
              <ArrowRight size={13} />
            </small>
          </button>
        ))}
      </div>

      <div className="dashboard-grid">
        <Panel
          title="媒体用量排行"
          subtitle="存储占用最高的 8 位用户"
          action={
            <Button kind="text" onClick={() => navigate("media", "stats")}>
              查看全部
              <ArrowRight size={14} />
            </Button>
          }
        >
          <ErrorBox error={d?.media?.error} />
          {result.loading && !d ? (
            <Loading />
          ) : !d?.media?.data?.users?.length ? (
            <Empty text="暂无媒体占用记录" />
          ) : (
            <div className="usage-list">
              {d.media.data.users.map((u: Data, i: number) => (
                <div className="usage-row" key={u.user_id}>
                  <span className="rank num">
                    {String(i + 1).padStart(2, "0")}
                  </span>
                  <div>
                    <div className="usage-label">
                      <strong title={u.user_id}>
                        {u.displayname || u.user_id.split(":")[0].slice(1)}
                      </strong>
                      <span className="num">{bytes(u.media_length)}</span>
                    </div>
                    <div className="bar">
                      <span
                        style={{
                          width: `${(u.media_length / Math.max(1, d.media.data?.users?.[0]?.media_length || 1)) * 100}%`,
                        }}
                      />
                    </div>
                  </div>
                </div>
              ))}
            </div>
          )}
        </Panel>

        <Panel
          title="最近操作记录"
          subtitle="最新 6 条管理审计动态"
          action={
            <Button kind="text" onClick={() => navigate("audit")}>
              全部记录
              <ArrowRight size={14} />
            </Button>
          }
        >
          <ErrorBox error={d?.audit?.error} />
          {result.loading && !d ? (
            <Loading />
          ) : !d?.audit?.data?.entries?.length ? (
            <Empty text="操作记录将在这里显示" />
          ) : (
            <div className="activity-list">
              {d.audit.data.entries.slice(0, 6).map((e: Data) => (
                <div className="activity" key={e.id}>
                  <span
                    className={`activity-icon ${e.status === "failed" ? "failed" : ""}`}
                  >
                    {e.status === "failed" ? (
                      <AlertCircle size={15} />
                    ) : (
                      <ShieldCheck size={15} />
                    )}
                  </span>
                  <div className="activity-body">
                    <div className="activity-head">
                      <strong>{e.action}</strong>
                      <Badge tone={e.status === "failed" ? "red" : "green"}>
                        {e.status === "failed" ? "失败" : "成功"}
                      </Badge>
                    </div>
                    <small className="truncate">
                      {e.actor}
                      {e.target ? ` · ${e.target}` : ""}
                    </small>
                    {e.detail && (
                      <p
                        className={`activity-detail ${e.status === "failed" ? "failed" : ""}`}
                        title={e.detail}
                      >
                        {e.detail}
                      </p>
                    )}
                    <time>{fmtDate(e.at)}</time>
                  </div>
                </div>
              ))}
            </div>
          )}
        </Panel>
      </div>
    </>
  );
}
