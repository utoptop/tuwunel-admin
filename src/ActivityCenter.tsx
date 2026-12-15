import { useCallback, useEffect, useState } from "react";
import {
  AlertCircle,
  ArrowRight,
  CheckCircle2,
  Clock3,
  HardDrive,
  History,
  ListTodo,
  LoaderCircle,
  MessageSquareOff,
  RefreshCw,
  ShieldCheck,
  StopCircle,
  Users,
  X,
} from "lucide-react";
import {
  fmtDate,
  fmtDuration,
  notifyAudit,
  notifyTasks,
  request,
  toast,
  type Data,
} from "./api";
import { Badge, Button, Empty, ErrorBox, Loading } from "./ui";

export type TasksOverview = {
  s3Alerts?: string[];
  activeCount: number;
  policy: Data;
  historyPolicy?: Data;
  roomCleanup?: Data;
  orphanRooms?: Data;
  mediaSweep?: Data;
  mediaJobs: Data[];
  bridgeJobs: Data[];
};

export function useTasksOverview(enabled: boolean) {
  const [overview, setOverview] = useState<TasksOverview | null>(null);
  const [error, setError] = useState("");
  const load = useCallback(async () => {
    if (!enabled) return;
    try {
      const data = await request("/tasks/overview");
      setOverview(data as TasksOverview);
      setError("");
    } catch (e) {
      setError((e as Error).message);
    }
  }, [enabled]);

  useEffect(() => {
    if (!enabled) {
      setOverview(null);
      return;
    }
    let active = true;
    let timer: ReturnType<typeof setTimeout>;
    const tick = async () => {
      clearTimeout(timer);
      try {
        const data = (await request("/tasks/overview")) as TasksOverview;
        if (!active) return;
        setOverview(data);
        setError("");
        timer = setTimeout(tick, data.activeCount > 0 ? 1500 : 25000);
      } catch (e) {
        if (!active) return;
        setError((e as Error).message);
        timer = setTimeout(tick, 15000);
      }
    };
    void tick();
    const sync = () => {
      void tick();
    };
    window.addEventListener("tasks-updated", sync);
    window.addEventListener("media-jobs-updated", sync);
    window.addEventListener("bridge-jobs-updated", sync);
    return () => {
      active = false;
      clearTimeout(timer);
      window.removeEventListener("tasks-updated", sync);
      window.removeEventListener("media-jobs-updated", sync);
      window.removeEventListener("bridge-jobs-updated", sync);
    };
  }, [enabled]);

  return { overview, error, reload: load };
}

export function ActivityDrawer({
  open,
  tab,
  onTabChange,
  onClose,
  overview,
  overviewError,
  onReloadOverview,
  navigate,
}: {
  open: boolean;
  tab: "tasks" | "audit";
  onTabChange: (t: "tasks" | "audit") => void;
  onClose: () => void;
  overview: TasksOverview | null;
  overviewError: string;
  onReloadOverview: () => void;
  navigate: (page: string, subtab?: string) => void;
}) {
  const [auditEntries, setAuditEntries] = useState<Data[]>([]);
  const [auditLoading, setAuditLoading] = useState(false);
  const [auditError, setAuditError] = useState("");
  const [auditFilter, setAuditFilter] = useState<"all" | "success" | "failed">(
    "all",
  );
  const [nowMs, setNowMs] = useState(() => Date.now());
  const [actionError, setActionError] = useState("");

  const loadAudit = useCallback(async () => {
    setAuditLoading(true);
    setAuditError("");
    try {
      const res = await request("/audit");
      setAuditEntries(res.entries || []);
    } catch (e) {
      setAuditError((e as Error).message);
    } finally {
      setAuditLoading(false);
    }
  }, []);

  useEffect(() => {
    if (!open) return;
    if (tab === "audit") {
      void loadAudit();
    } else {
      onReloadOverview();
    }
  }, [open, tab, loadAudit, onReloadOverview]);

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    const onAudit = () => {
      if (tab === "audit") void loadAudit();
    };
    document.addEventListener("keydown", onKey);
    window.addEventListener("audit-updated", onAudit);
    return () => {
      document.removeEventListener("keydown", onKey);
      window.removeEventListener("audit-updated", onAudit);
    };
  }, [open, onClose, tab, loadAudit]);

  useEffect(() => {
    if (
      !open ||
      (!overview?.policy?.running &&
        !overview?.historyPolicy?.running &&
        !overview?.mediaSweep?.running)
    )
      return;
    const timer = setInterval(() => setNowMs(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [
    open,
    overview?.policy?.running,
    overview?.historyPolicy?.running,
    overview?.mediaSweep?.running,
  ]);

  if (!open) return null;

  const policy = overview?.policy;
  const historyPolicy = overview?.historyPolicy;
  const cleanup = overview?.roomCleanup;
  const orphan = overview?.orphanRooms;
  const mediaSweep = overview?.mediaSweep;
  const mediaJobs = overview?.mediaJobs || [];
  const bridgeJobs = overview?.bridgeJobs || [];
  const policyElapsed =
    policy?.running && policy?.runningSince
      ? Math.max(0, Math.floor((nowMs - policy.runningSince) / 1000))
      : 0;
  const historyElapsed =
    historyPolicy?.running && historyPolicy?.runningSince
      ? Math.max(0, Math.floor((nowMs - historyPolicy.runningSince) / 1000))
      : 0;
  const sweepElapsed =
    mediaSweep?.running && mediaSweep?.runningSince
      ? Math.max(0, Math.floor((nowMs - mediaSweep.runningSince) / 1000))
      : 0;

  const filteredAudit = auditEntries
    .filter((e) => auditFilter === "all" || e.status === auditFilter)
    .slice(0, 40);

  return (
    <div
      className="drawer-overlay"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <aside
        className="activity-drawer"
        role="dialog"
        aria-modal="true"
        aria-label="任务中心与操作记录"
      >
        <div className="drawer-head">
          <div className="drawer-title">
            <h2>{tab === "tasks" ? "后台任务中心" : "最近操作记录"}</h2>
            {overview && overview.activeCount > 0 && (
              <Badge tone="amber">{overview.activeCount} 项运行中</Badge>
            )}
          </div>
          <div className="actions">
            <Button
              kind="icon"
              title="刷新"
              onClick={() =>
                tab === "tasks" ? onReloadOverview() : void loadAudit()
              }
            >
              <RefreshCw
                size={15}
                className={auditLoading ? "spin" : undefined}
              />
            </Button>
            <Button kind="icon" title="关闭" onClick={onClose}>
              <X size={18} />
            </Button>
          </div>
        </div>

        <div className="drawer-tabs-wrap">
          <div className="drawer-tabs" role="tablist">
            <button
              role="tab"
              aria-selected={tab === "tasks"}
              className={tab === "tasks" ? "active" : ""}
              onClick={() => onTabChange("tasks")}
            >
              <ListTodo size={14} />
              后台任务
              {overview && overview.activeCount > 0 && (
                <span className="drawer-count">{overview.activeCount}</span>
              )}
            </button>
            <button
              role="tab"
              aria-selected={tab === "audit"}
              className={tab === "audit" ? "active" : ""}
              onClick={() => onTabChange("audit")}
            >
              <History size={14} />
              操作记录
            </button>
          </div>
        </div>

        <div className="drawer-body">
          {tab === "tasks" ? (
            <>
              <ErrorBox error={overviewError || actionError} />
              <div className="drawer-section">
                <div className="drawer-section-head">
                  <span>
                    <Clock3 size={14} />
                    Tuwunel 媒体生命周期
                  </span>
                  <button
                    className="drawer-link"
                    onClick={() => {
                      onClose();
                      navigate("media", "lifecycle");
                    }}
                  >
                    管理策略
                    <ArrowRight size={12} />
                  </button>
                </div>
                {policy ? (
                  <div
                    className={`drawer-task-card ${policy.running ? "running" : policy.lastResult?.ok === false ? "failed" : ""}`}
                  >
                    <div className="drawer-task-top">
                      <span
                        className={`job-state-icon ${policy.running ? "running" : policy.blocked || policy.lastResult?.ok === false ? "partial" : policy.enabled ? "complete" : ""}`}
                      >
                        {policy.running ? (
                          <LoaderCircle size={16} className="spin" />
                        ) : policy.blocked || policy.lastResult?.ok === false ? (
                          <AlertCircle size={16} />
                        ) : (
                          <CheckCircle2 size={16} />
                        )}
                      </span>
                      <div className="drawer-task-info">
                        <strong>
                          {policy.running
                            ? "媒体生命周期清理运行中"
                            : policy.enabled
                              ? "媒体自动保留策略"
                              : "媒体生命周期未启用"}
                        </strong>
                        <small>
                          {policy.blocked ? "头像保护 · 请核对并重新保存策略" : policy.running
                            ? policy.stage || "正在执行后台清理…"
                            : policy.lastRun
                              ? `上次执行：${fmtDate(policy.lastRun)}`
                              : "尚未执行过清理任务"}
                        </small>
                      </div>
                      <Badge
                        tone={
                          policy.blocked || policy.running
                            ? "amber"
                            : policy.lastResult?.ok === false
                              ? "red"
                              : policy.enabled
                                ? "green"
                                : ""
                        }
                      >
                        {policy.blocked ? "已暂停" : policy.running
                          ? `${policyElapsed}s`
                          : policy.lastResult?.ok === false
                            ? "上次失败"
                            : policy.enabled
                              ? "已启用"
                              : "未启用"}
                      </Badge>
                    </div>
                    {policy.running && (() => {
                      const lc = policy.liveCounts;
                      const steps: Data[] = Array.isArray(lc?.steps)
                        ? lc.steps
                        : [];
                      const totalSteps = Number(lc?.totalSteps ?? steps.length);
                      const completedSteps = Number(lc?.completedSteps ?? 0);
                      const pct =
                        typeof lc?.percent === "number"
                          ? lc.percent
                          : totalSteps > 0
                            ? Math.min(100, Math.round((completedSteps * 100) / totalSteps))
                            : 0;
                      const totalDel = Number(
                        lc?.totalDeleted ??
                          (Number(lc?.deleteOldMedia || 0) +
                            Number(lc?.purgeRemote || 0)),
                      );
                      const indet = totalSteps <= 1 && completedSteps === 0;
                      return (
                        <>
                          <div className="progress-track slim">
                            <div
                              className={`progress-fill ${indet ? "indeterminate" : "running"}`}
                              style={{
                                width: `${indet ? 38 : Math.max(pct, 8)}%`,
                              }}
                            />
                          </div>
                          <div className="drawer-task-meta drawer-task-actions">
                            <span className="num">
                              {totalSteps > 0
                                ? `步骤 ${completedSteps}/${totalSteps} · 累计清理 ${totalDel.toLocaleString()} 个`
                                : "任务在后台执行中"}
                            </span>
                            <Button
                              kind="danger-soft"
                              onClick={async () => {
                                setActionError("");
                                try {
                                  await request("/policy/cancel", "POST", {});
                                  toast("已发出停止媒体清理信号", "info");
                                  notifyTasks();
                                  notifyAudit();
                                } catch (e) {
                                  setActionError((e as Error).message);
                                }
                              }}
                            >
                              <StopCircle size={13} />
                              停止
                            </Button>
                          </div>
                        </>
                      );
                    })()}
                    {!policy.running && policy.lastResult && (
                      <div className="drawer-task-meta">
                        {policy.lastResult.ok ? (
                          <span className="num">
                            {policy.lastResult.storageScope && policy.lastResult.storageScope+" · "}共清理{" "}
                            {(
                              policy.lastResult.totalDeleted ??
                              Number(policy.lastResult.counts?.deleteOldMedia || 0) +
                                Number(policy.lastResult.counts?.purgeRemote || 0)
                            ).toLocaleString()}{" "}
                            个（本服上传{" "}
                            {policy.lastResult.counts?.deleteOldMedia ?? 0} ·
                            联邦缓存{" "}
                            {policy.lastResult.counts?.purgeRemote ?? 0}）·{" "}
                            {fmtDuration(policy.lastResult.durationMs)}
                          </span>
                        ) : (
                          <span className="drawer-task-err">
                            {policy.lastResult.error || "执行失败"}
                          </span>
                        )}
                      </div>
                    )}
                  </div>
                ) : (
                  <Loading />
                )}
              </div>

              <div className="drawer-section">
                <div className="drawer-section-head">
                  <span>
                    <MessageSquareOff size={14} />
                    消息历史保留调度
                  </span>
                  <button
                    className="drawer-link"
                    onClick={() => {
                      onClose();
                      navigate("rooms", "retention");
                    }}
                  >
                    管理策略
                    <ArrowRight size={12} />
                  </button>
                </div>
                {orphan && (
                  <div className={`drawer-task-card ${orphan.running ? "running" : orphan.ok ? "" : "failed"}`}>
                    <div className="drawer-task-top">
                      <div className="drawer-task-info">
                        <strong>{orphan.indexOnly?"空索引":"悬空房间"} · {orphan.stage}</strong>
                        <small>已处理 {orphan.processed} / {orphan.total} · 已删除 {orphan.deleted} 个{orphan.indexOnly?"空索引":"房间"}</small>
                      </div>
                      <Button kind="text" onClick={() => { onClose(); navigate("rooms", "orphans"); }}>查看结果</Button>
                    </div>
                  </div>
                )}
                {cleanup && (
                  <div className={`drawer-task-card ${cleanup.running ? "running" : cleanup.ok ? "" : "failed"}`}>
                    <div className="drawer-task-top">
                      <span className="job-state-icon">
                        {cleanup.running ? <LoaderCircle className="spin" size={16}/> : cleanup.ok ? <CheckCircle2 size={16}/> : <AlertCircle size={16}/>}
                      </span>
                      <div className="drawer-task-info">
                        <strong>{cleanup.kind === "replay" ? "补发撤回" : cleanup.kind === "media" ? "房间媒体消息" : "单房间历史"} · {cleanup.stage}</strong>
                        <small title={cleanup.roomId}>{cleanup.roomId}</small>
                        <small>提交撤回 {cleanup.redactedEvents} / {cleanup.matched} · {fmtDate(cleanup.startedAt)}</small>
                      </div>
                      {cleanup.running && <Button kind="danger-soft" onClick={async () => {
                        try {
                          await request("/room-cleanup/cancel","POST",{jobId:cleanup.jobId});
                          notifyTasks();
                        } catch(e) {toast((e as Error).message,"error");}
                      }}>停止</Button>}
                    </div>
                    <ErrorBox error={cleanup.error}/>
                  </div>
                )}
                {historyPolicy ? (
                  <div
                    className={`drawer-task-card ${historyPolicy.running ? "running" : historyPolicy.lastResult?.ok === false ? "failed" : ""}`}
                  >
                    <div className="drawer-task-top">
                      <span
                        className={`job-state-icon ${historyPolicy.running ? "running" : historyPolicy.lastResult?.ok === false ? "partial" : historyPolicy.enabled ? "complete" : ""}`}
                      >
                        {historyPolicy.running ? (
                          <LoaderCircle size={16} className="spin" />
                        ) : historyPolicy.lastResult?.ok === false ? (
                          <AlertCircle size={16} />
                        ) : (
                          <CheckCircle2 size={16} />
                        )}
                      </span>
                      <div className="drawer-task-info">
                        <strong>
                          {historyPolicy.running
                            ? "消息历史保留清理运行中"
                            : historyPolicy.enabled
                              ? `保留 ${historyPolicy.retentionDays} 天自动清理`
                              : "消息历史定时保留未启用"}
                        </strong>
                        <small>
                          {historyPolicy.running
                            ? historyPolicy.stage || "正在扫描房间历史…"
                            : historyPolicy.lastRun
                              ? `上次执行：${fmtDate(historyPolicy.lastRun)}`
                              : "尚未执行过历史清理任务"}
                        </small>
                      </div>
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
                          ? `${historyElapsed}s`
                          : historyPolicy.lastResult?.ok === false
                            ? "上次异常"
                            : historyPolicy.enabled
                              ? "已启用"
                              : "未启用"}
                      </Badge>
                    </div>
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
                        <>
                          <div className="progress-track slim">
                            <div
                              className={`progress-fill ${total > 0 ? "running" : "indeterminate"}`}
                              style={{ width: `${total > 0 ? pct : 38}%` }}
                            />
                          </div>
                          <div className="drawer-task-meta drawer-task-actions">
                            <span className="num">
                              {total > 0
                                ? `${pct}% · ${processed}/${total} 房间 · 撤回 ${lc?.redactedEvents ?? 0} · 本机清理 ${(lc?.purgedEvents ?? 0).toLocaleString()} 条`
                                : "正在获取目标房间…"}
                            </span>
                            <Button
                              kind="danger-soft"
                              onClick={async () => {
                                setActionError("");
                                try {
                                  await request("/history-policy/cancel", "POST", {});
                                  toast("已发出停止消息历史清理信号", "info");
                                  notifyTasks();
                                  notifyAudit();
                                } catch (e) {
                                  setActionError((e as Error).message);
                                }
                              }}
                            >
                              <StopCircle size={13} />
                              停止
                            </Button>
                          </div>
                        </>
                      );
                    })()}
                    {!historyPolicy.running && historyPolicy.lastResult && (
                      <div className="drawer-task-meta">
                        {historyPolicy.lastResult.ok ? (
                          <span>
                            {historyPolicy.lastResult.outcome === "no_match" ? "未命中过期消息 · 未发送撤回" : historyPolicy.lastResult.counts?.eventsCountKnown
                              ? `撤回 ${historyPolicy.lastResult.counts?.redactedEvents ?? 0} · 本机清理 ${historyPolicy.lastResult.counts?.purgedEvents ?? 0} 条消息（${historyPolicy.lastResult.counts?.purgedRooms ?? 0} 房间）`
                              : `清理 ${historyPolicy.lastResult.counts?.purgedRooms ?? 0} 房间`}{" "}
                            · 跳过{" "}
                            {historyPolicy.lastResult.counts?.skippedRooms ?? 0} ·
                            耗时 {fmtDuration(historyPolicy.lastResult.durationMs)}
                          </span>
                        ) : (
                          <span className="drawer-task-err">
                            {historyPolicy.lastResult.error || "执行未完成"}
                          </span>
                        )}
                      </div>
                    )}
                  </div>
                ) : (
                  <Loading />
                )}
              </div>

              {(mediaSweep?.running || mediaSweep?.lastResult) && (
                <div className="drawer-section">
                  <div className="drawer-section-head">
                    <span>
                      <HardDrive size={14} />
                      手动媒体清理（后台）
                    </span>
                    <button
                      className="drawer-link"
                      onClick={() => {
                        onClose();
                        navigate("media", "tools");
                      }}
                    >
                      媒体工具
                      <ArrowRight size={12} />
                    </button>
                  </div>
                  <div
                    className={`drawer-task-card ${mediaSweep.running ? "running" : mediaSweep.lastResult?.ok === false ? "failed" : ""}`}
                  >
                    <div className="drawer-task-top">
                      <span
                        className={`job-state-icon ${mediaSweep.running ? "running" : mediaSweep.lastResult?.ok === false ? "partial" : "complete"}`}
                      >
                        {mediaSweep.running ? (
                          <LoaderCircle size={16} className="spin" />
                        ) : mediaSweep.lastResult?.ok === false ? (
                          <AlertCircle size={16} />
                        ) : (
                          <CheckCircle2 size={16} />
                        )}
                      </span>
                      <div className="drawer-task-info">
                        <strong>
                          {mediaSweep.running
                            ? `手动${mediaSweep.kind === "local" ? "本服上传" : "联邦缓存"}清理运行中`
                            : `手动${mediaSweep.lastResult?.storageScope || (mediaSweep.lastResult?.kind === "local" ? "本服上传" : "联邦缓存")}清理`}
                        </strong>
                        <small>
                          {mediaSweep.running
                            ? mediaSweep.stage || "正在后台扫描清理…"
                            : `完成于 ${fmtDate(mediaSweep.lastResult?.at)}`}
                        </small>
                      </div>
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
                          ? `${sweepElapsed}s`
                          : mediaSweep.lastResult?.ok
                            ? `删除 ${mediaSweep.lastResult.deleted ?? 0}`
                            : "未完成"}
                      </Badge>
                    </div>
                    {mediaSweep.running && (
                      <>
                        <div className="progress-track slim">
                          <div className="progress-fill indeterminate" />
                        </div>
                        <div className="drawer-task-meta drawer-task-actions">
                          <span>后台异步扫描清理中…</span>
                          <Button
                            kind="danger-soft"
                            onClick={async () => {
                              setActionError("");
                              try {
                                await request("/media/sweep/cancel", "POST", {});
                                toast("已发出停止手动媒体清理信号", "info");
                                notifyTasks();
                                notifyAudit();
                              } catch (e) {
                                setActionError((e as Error).message);
                              }
                            }}
                          >
                            <StopCircle size={13} />
                            停止
                          </Button>
                        </div>
                      </>
                    )}
                    {!mediaSweep.running && mediaSweep.lastResult && (
                      <div className="drawer-task-meta">
                        {mediaSweep.lastResult.ok ? (
                          <span>
                            删除 {mediaSweep.lastResult.deleted ?? 0} 个文件 ·
                            耗时 {fmtDuration(mediaSweep.lastResult.durationMs)}
                          </span>
                        ) : (
                          <span className="drawer-task-err">
                            {mediaSweep.lastResult.error || "执行未完成"}
                          </span>
                        )}
                      </div>
                    )}
                  </div>
                </div>
              )}

              <div className="drawer-section">
                <div className="drawer-section-head">
                  <span>
                    <HardDrive size={14} />
                    用户媒体批量清理（{mediaJobs.length}）
                  </span>
                  <button
                    className="drawer-link"
                    onClick={() => {
                      onClose();
                      navigate("media", "stats");
                    }}
                  >
                    媒体管理
                    <ArrowRight size={12} />
                  </button>
                </div>
                {mediaJobs.length === 0 ? (
                  <p className="drawer-empty">暂无用户媒体批量清理记录</p>
                ) : (
                  mediaJobs.slice(0, 5).map((j) => {
                    const running = j.status === "running";
                    const done = (j.users || []).filter(
                      (u: Data) => u.status === "complete",
                    ).length;
                    const deleted = (j.users || []).reduce(
                      (n: number, u: Data) => n + (u.deleted || 0),
                      0,
                    );
                    return (
                      <div
                        className={`drawer-task-card ${running ? "running" : ""}`}
                        key={j.id}
                      >
                        <div className="drawer-task-top">
                          <span className={`job-state-icon ${j.status}`}>
                            {running ? (
                              <LoaderCircle size={15} className="spin" />
                            ) : j.status === "complete" ? (
                              <CheckCircle2 size={15} />
                            ) : (
                              <AlertCircle size={15} />
                            )}
                          </span>
                          <div className="drawer-task-info">
                            <strong>
                              删除 {deleted.toLocaleString()} 个文件（{done}/
                              {j.users?.length || 0} 人）
                            </strong>
                            <small>{fmtDate(j.created)}</small>
                          </div>
                          {running ? (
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
                                } catch (e) {
                                  setActionError((e as Error).message);
                                }
                              }}
                            >
                              <StopCircle size={13} />
                              {j.cancelRequested ? "停止中" : "停止"}
                            </Button>
                          ) : (
                            <Badge
                              tone={j.status === "complete" ? "green" : "red"}
                            >
                              {
                                ({
                                  complete: "完成",
                                  partial: "部分失败",
                                  canceled: "已取消",
                                  interrupted: "已中断",
                                } as Data)[j.status] || j.status
                              }
                            </Badge>
                          )}
                        </div>
                        {running && (
                          <div className="progress-track slim">
                            <div
                              className="progress-fill running"
                              style={{
                                width: `${Math.max(8, j.users?.length ? Math.round((done * 100) / j.users.length) : 8)}%`,
                              }}
                            />
                          </div>
                        )}
                      </div>
                    );
                  })
                )}
              </div>

              <div className="drawer-section">
                <div className="drawer-section-head">
                  <span>
                    <Users size={14} />
                    桥接用户批量清理（{bridgeJobs.length}）
                  </span>
                  <button
                    className="drawer-link"
                    onClick={() => {
                      onClose();
                      navigate("users");
                    }}
                  >
                    用户管理
                    <ArrowRight size={12} />
                  </button>
                </div>
                {bridgeJobs.length === 0 ? (
                  <p className="drawer-empty">暂无桥接用户清理记录</p>
                ) : (
                  bridgeJobs.slice(0, 5).map((j) => {
                    const running = j.status === "running";
                    const completed = (j.results || []).filter(
                      (r: Data) => r.status === "complete",
                    ).length;
                    return (
                      <div
                        className={`drawer-task-card ${running ? "running" : ""}`}
                        key={j.id}
                      >
                        <div className="drawer-task-top">
                          <span className={`job-state-icon ${j.status}`}>
                            {running ? (
                              <LoaderCircle size={15} className="spin" />
                            ) : j.status === "complete" ? (
                              <CheckCircle2 size={15} />
                            ) : (
                              <AlertCircle size={15} />
                            )}
                          </span>
                          <div className="drawer-task-info">
                            <strong>
                              已处理 {j.processed} / {j.total}（擦除 {completed}
                              ）
                            </strong>
                            <small>{fmtDate(j.created)}</small>
                          </div>
                          {running ? (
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
                                } catch (e) {
                                  setActionError((e as Error).message);
                                }
                              }}
                            >
                              <StopCircle size={13} />
                              {j.cancelRequested ? "停止中" : "停止"}
                            </Button>
                          ) : (
                            <Badge
                              tone={j.status === "complete" ? "green" : "red"}
                            >
                              {
                                ({
                                  complete: "完成",
                                  partial: "部分失败",
                                  canceled: "已取消",
                                  interrupted: "已中断",
                                } as Data)[j.status] || j.status
                              }
                            </Badge>
                          )}
                        </div>
                        {running && (
                          <div className="progress-track slim">
                            <div
                              className="progress-fill running"
                              style={{
                                width: `${Math.max(8, j.total ? Math.round((j.processed * 100) / j.total) : 8)}%`,
                              }}
                            />
                          </div>
                        )}
                      </div>
                    );
                  })
                )}
              </div>
            </>
          ) : (
            <>
              <div className="drawer-filter-row">
                {(
                  [
                    ["all", "全部"],
                    ["success", "成功"],
                    ["failed", "失败"],
                  ] as const
                ).map(([k, label]) => (
                  <button
                    key={k}
                    className={auditFilter === k ? "active" : ""}
                    onClick={() => setAuditFilter(k)}
                  >
                    {label}
                  </button>
                ))}
                <span className="drawer-filter-count num">
                  显示最近 {filteredAudit.length} 条
                </span>
              </div>
              <ErrorBox error={auditError} />
              {auditLoading && !auditEntries.length ? (
                <Loading />
              ) : !filteredAudit.length ? (
                <Empty text="暂无匹配的操作记录" />
              ) : (
                <div className="drawer-audit-list">
                  {filteredAudit.map((e) => (
                    <div className="drawer-audit-item" key={e.id}>
                      <span
                        className={`activity-icon ${e.status === "failed" ? "failed" : ""}`}
                      >
                        {e.status === "failed" ? (
                          <AlertCircle size={15} />
                        ) : (
                          <ShieldCheck size={15} />
                        )}
                      </span>
                      <div className="drawer-audit-content">
                        <div className="drawer-audit-head">
                          <strong>{e.action}</strong>
                          <Badge tone={e.status === "success" ? "green" : "red"}>
                            {e.status === "success" ? "成功" : "失败"}
                          </Badge>
                        </div>
                        <div className="drawer-audit-meta">
                          <code>{e.actor}</code>
                          {e.target && (
                            <span className="drawer-audit-target" title={e.target}>
                              {e.target}
                            </span>
                          )}
                        </div>
                        {e.detail && (
                          <p
                            className={`drawer-audit-detail ${e.status === "failed" ? "failed" : ""}`}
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
            </>
          )}
        </div>

        <div className="drawer-foot">
          <Button
            kind="text"
            onClick={() => {
              onClose();
              navigate(tab === "tasks" ? "tasks" : "audit");
            }}
          >
            {tab === "tasks" ? "打开完整后台任务中心" : "查看完整操作审计记录"}
            <ArrowRight size={14} />
          </Button>
        </div>
      </aside>
    </div>
  );
}

export function FloatingTaskPill({
  overview,
  drawerOpen,
  onOpen,
}: {
  overview: TasksOverview | null;
  drawerOpen: boolean;
  onOpen: () => void;
}) {
  const [nowMs, setNowMs] = useState(() => Date.now());
  const active = Boolean(overview && overview.activeCount > 0);
  useEffect(() => {
    if (!active || drawerOpen) return;
    const timer = setInterval(() => setNowMs(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [active, drawerOpen]);

  if (!active || drawerOpen || !overview) return null;

  const elapsed =
    overview.policy?.running && overview.policy?.runningSince
      ? Math.max(0, Math.floor((nowMs - overview.policy.runningSince) / 1000))
      : overview.historyPolicy?.running && overview.historyPolicy?.runningSince
        ? Math.max(
            0,
            Math.floor((nowMs - overview.historyPolicy.runningSince) / 1000),
          )
        : overview.mediaSweep?.running && overview.mediaSweep?.runningSince
          ? Math.max(
              0,
              Math.floor((nowMs - overview.mediaSweep.runningSince) / 1000),
            )
          : null;

  const summary = overview.orphanRooms?.running
    ? `悬空房间 · ${overview.orphanRooms.stage} · ${overview.orphanRooms.processed}/${overview.orphanRooms.total}`
    : overview.roomCleanup?.running
    ? `房间消息清理 · ${overview.roomCleanup.stage} · ${overview.roomCleanup.redactedEvents}/${overview.roomCleanup.matched}`
    : overview.policy?.running
    ? `媒体清理${typeof overview.policy.liveCounts?.totalSteps === "number" && overview.policy.liveCounts.totalSteps > 1 ? ` ${overview.policy.liveCounts.completedSteps ?? 0}/${overview.policy.liveCounts.totalSteps} 步` : ""}${typeof overview.policy.liveCounts?.totalDeleted === "number" && overview.policy.liveCounts.totalDeleted > 0 ? ` · 已删 ${overview.policy.liveCounts.totalDeleted} 个` : ""}${elapsed !== null ? ` · ${elapsed}s` : ""}`
    : overview.historyPolicy?.running
      ? `消息历史清理${overview.historyPolicy.liveCounts?.totalRooms > 0 ? ` ${overview.historyPolicy.liveCounts.percent ?? 0}%（${overview.historyPolicy.liveCounts.processed ?? 0}/${overview.historyPolicy.liveCounts.totalRooms}）· 撤回 ${overview.historyPolicy.liveCounts.redactedEvents ?? 0} · 本机清理 ${overview.historyPolicy.liveCounts.purgedEvents ?? 0} 条` : ""}${elapsed !== null ? ` · ${elapsed}s` : ""}`
      : overview.mediaSweep?.running
        ? `${overview.mediaSweep.stage || "手动媒体后台清理中"}${elapsed !== null ? ` · ${elapsed}s` : ""}`
        : `${overview.activeCount} 项后台任务运行中`;

  return (
    <button
      className="floating-task-pill"
      onClick={onOpen}
      title="点击打开任务窗口查看实时进度"
    >
      <LoaderCircle size={15} className="spin" />
      <span className="floating-task-text">{summary}</span>
      <span className="floating-task-cta">查看任务</span>
    </button>
  );
}
