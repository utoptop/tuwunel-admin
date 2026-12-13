import {
  ArrowRight,
  Boxes,
  Clock3,
  HardDrive,
  LayoutGrid,
  ShieldCheck,
  Users,
} from "lucide-react";
import { admin, bytes, fmtDate, request, type Data, type Session } from "./api";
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
}: {
  session: Session;
  navigate: (page: string) => void;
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
  const d = result.data;
  return (
    <>
      <PageTitle
        eyebrow="WORKSPACE / OVERVIEW"
        title="服务器概览"
        description="掌握用户、房间与存储状态，处理日常管理事务。"
      >
        <Refresh onClick={result.reload} />
      </PageTitle>
      <div className="overview-connection">
        <div className="overview-server-icon">
          <Boxes size={25} />
        </div>
        <div>
          <span>当前连接</span>
          <h2>{new URL(session.homeserver).host}</h2>
          <p>{session.userId}</p>
          <small className="server-version">
            {d?.version?.data
              ? `${d.version.data.server_name || "Tuwunel"} ${d.version.data.server_version}`
              : d?.version?.error || "正在读取服务器版本…"}
          </small>
        </div>
        <Badge tone="green">
          <ShieldCheck size={12} />
          管理员已验证
        </Badge>
        <Button onClick={() => navigate("users")}>
          管理用户
          <ArrowRight size={15} />
        </Button>
      </div>
      <ErrorBox error={result.error} />
      <div className="stats-grid">
        {[
          {
            name: "本地用户",
            value: d?.users?.data?.counts?.all ?? d?.users?.data?.total,
            icon: Users,
            tone: "blue",
            page: "users",
            label: "活跃、已停用与桥接账号",
            error: d?.users?.error,
          },
          {
            name: "已知房间",
            value: d?.rooms?.data?.total_rooms,
            icon: LayoutGrid,
            tone: "indigo",
            page: "rooms",
            label: "服务器已知会话空间",
            error: d?.rooms?.error,
          },
          {
            name: "媒体上传者",
            value: d?.media?.data?.total,
            icon: HardDrive,
            tone: "teal",
            page: "media",
            label: "有本地媒体占用的用户",
            error: d?.media?.error,
          },
          {
            name: "生命周期",
            value: d?.policy?.data?.running
              ? "后台清理中"
              : d?.policy?.data?.enabled
                ? d?.policy?.data?.lastResult?.ok === false
                  ? "执行失败"
                  : "已启用"
                : d?.policy?.data
                  ? "未启用"
                  : undefined,
            icon: Clock3,
            tone: d?.policy?.data?.running
              ? "blue"
              : d?.policy?.data?.enabled
                ? d?.policy?.data?.lastResult?.ok === false
                  ? "red"
                  : "green"
                : "amber",
            page: "media",
            label: d?.policy?.data?.running
              ? d.policy.data.stage || "清理任务正在后台运行"
              : d?.policy?.data?.enabled
                ? d?.policy?.data?.lastResult?.ok === false
                  ? "最近清理异常 · 点击排查或重新授权"
                  : `每 ${d.policy.data.intervalHours} 小时自动清理`
                : "配置自动保留规则",
            alert: Boolean(
              !d?.policy?.data?.running &&
                d?.policy?.data?.enabled &&
                d?.policy?.data?.lastResult?.ok === false,
            ),
            error: d?.policy?.error,
          },
        ].map((s) => (
          <button
            className="stat-card"
            key={s.name}
            onClick={() => {
              if (s.name === "生命周期") {
                sessionStorage.setItem("media_tab", "lifecycle");
              }
              navigate(s.page);
            }}
          >
            <div className="stat-card-head">
              <span>{s.name}</span>
              <span className={`stat-icon ${s.tone}`}>
                <s.icon size={17} />
              </span>
            </div>
            <strong>
              {s.value === undefined
                ? "—"
                : typeof s.value === "number"
                  ? s.value.toLocaleString()
                  : s.value}
            </strong>
            <small className={s.error || s.alert ? "error-text" : ""}>
              {s.error ? "暂不可用 · 进入页面查看" : s.label}
              <ArrowRight size={13} />
            </small>
          </button>
        ))}
      </div>
      <div className="quick-actions">
        {[
          ["rooms", "房间管理", "浏览房间与成员", LayoutGrid],
          ["media", "媒体与存储", "查看占用与保留策略", HardDrive],
          ["monitor", "服务器监测", "运行指标、配置与注册来源", ShieldCheck],
        ].map(([key, title, text, Icon]: any) => (
          <button key={key} onClick={() => navigate(key)}>
            <Icon size={20} />
            <span>
              <strong>{title}</strong>
              <small>{text}</small>
            </span>
            <ArrowRight size={15} />
          </button>
        ))}
      </div>
      <div className="dashboard-grid">
        <Panel
          title="媒体用量排行"
          subtitle="存储用量最高的 8 位用户"
          action={
            <Button kind="text" onClick={() => navigate("media")}>
              查看全部
              <ArrowRight size={14} />
            </Button>
          }
        >
          <ErrorBox error={d?.media?.error} />
          {result.loading ? (
            <Loading />
          ) : !d?.media?.data?.users?.length ? (
            <Empty text="暂无媒体占用记录" />
          ) : (
            <div className="usage-list">
              {d.media.data.users.map((u: Data, i: number) => (
                <div className="usage-row" key={u.user_id}>
                  <span className="rank">{String(i + 1).padStart(2, "0")}</span>
                  <div>
                    <div className="usage-label">
                      <strong>
                        {u.displayname || u.user_id.split(":")[0].slice(1)}
                      </strong>
                      <span>{bytes(u.media_length)}</span>
                    </div>
                    <div className="bar">
                      <span
                        style={{
                          width: `${(u.media_length / Math.max(1, d.media.data.users[0].media_length)) * 100}%`,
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
          title="最近操作"
          subtitle="本管理系统内的操作记录"
          action={
            <Button kind="text" onClick={() => navigate("audit")}>
              全部
              <ArrowRight size={14} />
            </Button>
          }
        >
          <ErrorBox error={d?.audit?.error} />
          {result.loading ? (
            <Loading />
          ) : !d?.audit?.data?.entries?.length ? (
            <Empty text="操作记录将在这里显示" />
          ) : (
            <div className="activity-list">
              {d.audit.data.entries.slice(0, 5).map((e: Data) => (
                <div className="activity" key={e.id}>
                  <span
                    className={`activity-icon ${e.status === "failed" ? "failed" : ""}`}
                  >
                    <ShieldCheck size={16} />
                  </span>
                  <div>
                    <strong>{e.action}</strong>
                    <small>{e.actor}</small>
                    <time>{fmtDate(e.at)}</time>
                  </div>
                  <span
                    className={`dot ${e.status === "failed" ? "red" : ""}`}
                  />
                </div>
              ))}
            </div>
          )}
        </Panel>
      </div>
      <div className="server-strip">
        <span className="server-icon">
          <Boxes size={23} />
        </span>
        <div>
          <strong>{d?.version?.data?.server_name || "Tuwunel"}</strong>
          <small>
            {d?.version?.data?.server_version ||
              d?.version?.error ||
              "正在读取服务器版本"}
          </small>
        </div>
        <div className="strip-right">
          <Badge tone="purple">Matrix Admin API</Badge>
          <span>管理系统 v1.5.0</span>
        </div>
      </div>
    </>
  );
}
