import { useEffect, useState } from "react";
import {
  AlertCircle,
  CheckCircle2,
  CircleDashed,
  Clock3,
  HardDrive,
  KeyRound,
  LoaderCircle,
  MessageSquareOff,
  Play,
  Plus,
  Save,
  Search,
  ShieldCheck,
  Sparkles,
  StopCircle,
  Trash2,
} from "lucide-react";
import {
  admin,
  bytes,
  fmtDate,
  fmtDuration,
  notifyAudit,
  notifyTasks,
  openActivityDrawer,
  request,
  toast,
  type Data,
  type Session,
} from "./api";
import Avatar from "./Avatar";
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
import { MediaCleanup, MediaJobs } from "./MediaJobs";
import S3Storage, { CopySize, useCopies } from "./S3Storage";
import { useInfinite, InfiniteEnd } from "./infinite";

export function MediaPage({
  operate,
  session,
  navigate,
}: {
  operate: Operate;
  session?: Session;
  navigate?: (page: string, subtab?: string) => void;
}) {
  const initialPolicyAuth =
    new URLSearchParams(location.search).get("policy_auth") || "";
  const initialTab = initialPolicyAuth
    ? "lifecycle"
    : sessionStorage.getItem("media_tab") || "stats";
  const [tab, setTab] = useState(initialTab),
    [policyAuth, setPolicyAuth] = useState(initialPolicyAuth),
    [selected, setSelected] = useState<Data[]>([]),
    [cleanup, setCleanup] = useState<Data[] | null>(null),
    [mxc, setMxc] = useState(""),
    [metadata, setMetadata] = useState<Data>(),
    [error, setError] = useState(""),
    [busy, setBusy] = useState(false);
  useEffect(() => {
    sessionStorage.removeItem("media_tab");
    if (initialPolicyAuth) {
      history.replaceState(null, "", "/#media");
    }
  }, [initialPolicyAuth]);
  useEffect(() => {
    const onTab = (e: Event) => {
      const target = (e as CustomEvent<string>).detail;
      if (target && ["stats", "lifecycle", "tools", "s3"].includes(target)) {
        setTab(target);
        sessionStorage.removeItem("media_tab");
      }
    };
    window.addEventListener("media-tab", onTab);
    return () => window.removeEventListener("media-tab", onTab);
  }, []);
  const stats = useInfinite(
    (from) =>
      admin(
        "mediaStats",
        {},
        { from, limit: 20, order_by: "media_length", dir: "b" },
      ),
    "users",
    "next_token",
    "user_id",
  );
  const split = !!session?.s3Protected;
  const copies = useCopies(split && tab === "stats", stats.data?.users);
  const params = () => {
    const match = /^mxc:\/\/([^/]+)\/([^/?#]+)$/.exec(mxc.trim());
    if (!match) throw new Error("请输入完整 mxc://server/media_id 地址");
    return { server_name: match[1], media_id: match[2] };
  };
  return (
    <>
      <PageTitle
        title="媒体与存储"
        description="查看上传原件与存储副本，按来源管理 Tuwunel 的媒体保留时间。"
      >
        {tab === "stats" && (
          <>
            <Button
              kind="danger-soft"
              disabled={!selected.length}
              onClick={() => setCleanup(selected)}
            >
              <Trash2 size={14} />
              清理所选（{selected.length}）
            </Button>
            <Refresh
              onClick={() => {
                setSelected([]);
                stats.reload();
              }}
              busy={stats.loading && Boolean(stats.data)}
            />
          </>
        )}
      </PageTitle>
      <div className="tabs page-tabs media-tabs">
        {[
          ["stats", "存储用量"],
          ["s3", "S3 存储桶"],
          ["lifecycle", "Tuwunel 生命周期"],
          ["tools", "媒体工具"],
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
      {cleanup && (
        <MediaCleanup
          protectedStorage={split}
          users={cleanup}
          onClose={() => setCleanup(null)}
          onStarted={() => {
            setCleanup(null);
            setSelected([]);
            openActivityDrawer("tasks");
          }}
        />
      )}
      {tab === "stats" ? (
        <>
          <div className="storage-overview">
            <div>
              <span className="storage-overview-icon">
                <HardDrive size={22} />
              </span>
              <div>
                <span>已加载用户的上传合计</span>
                <strong className="num">
                  {bytes(
                    (stats.data?.users || []).reduce(
                      (n: number, u: Data) => n + u.media_length,
                      0,
                    ),
                  )}
                </strong>
              </div>
            </div>
            <p>
              {split
                ? "磁盘和 S3 分别统计已核实的原件。双份副本各计一次，上传合计只计一次。缩略图和联邦缓存不计入用户用量。"
                : "可选择多位用户，在后台批量清理上传的媒体。"}
            </p>
          </div>
          <MediaJobs
            onRetry={setCleanup}
            onComplete={() => {
              setSelected([]);
              stats.reload();
            }}
          />
          <Panel
            title="用户媒体用量"
            subtitle={
              split
                ? "≥ 表示仅核实部分用量，破折号表示清单不可用。悬停查看核对时间和未定位数量。"
                : "按上传原件大小降序排列"
            }
          >
            <ErrorBox error={stats.error || copies.error} />
            {stats.loading && !stats.data ? (
              <Loading />
            ) : !stats.data?.users?.length ? (
              <Empty text="暂无媒体上传记录" />
            ) : (
              <div className="table-scroll">
                <table
                  className={
                    "data-table media-table" + (split ? " media-replicas" : "")
                  }
                >
                  <colgroup>
                    <col className="col-check" />
                    <col className="col-primary" />
                    <col className="col-files" />
                    <col className="col-size" />
                    {split && (
                      <>
                        <col className="col-size" />
                        <col className="col-size" />
                      </>
                    )}
                    <col className="col-action" />
                  </colgroup>
                  <thead>
                    <tr>
                      <th className="col-center">
                        <input
                          type="checkbox"
                          aria-label="选择已加载媒体用户"
                          checked={
                            Boolean(stats.data?.users.length) &&
                            stats.data!.users.every((u: Data) =>
                              selected.some((s) => s.user_id === u.user_id),
                            )
                          }
                          onChange={(e) =>
                            setSelected(
                              e.target.checked ? stats.data!.users : [],
                            )
                          }
                        />
                      </th>
                      <th>用户</th>
                      <th>文件数</th>
                      <th>上传合计</th>
                      {split && (
                        <>
                          <th>本地磁盘</th>
                          <th>S3 存储桶</th>
                        </>
                      )}
                      <th className="col-right">操作</th>
                    </tr>
                  </thead>
                  <tbody>
                    {stats.data.users.map((u: Data) => {
                      const display =
                        u.displayname || u.user_id.split(":")[0].slice(1);
                      return (
                        <tr key={u.user_id}>
                          <td className="col-center">
                            <input
                              type="checkbox"
                              aria-label={`选择媒体用户 ${u.user_id}`}
                              checked={selected.some(
                                (s) => s.user_id === u.user_id,
                              )}
                              onChange={(e) =>
                                setSelected((v) =>
                                  e.target.checked
                                    ? [...v, u]
                                    : v.filter((x) => x.user_id !== u.user_id),
                                )
                              }
                            />
                          </td>
                          <td>
                            <div className="identity static">
                              <span className="identity-text">
                                <strong title={display}>{display}</strong>
                                <small title={u.user_id}>{u.user_id}</small>
                              </span>
                            </div>
                          </td>
                          <td className="num nowrap" data-label="文件数">
                            {u.media_count.toLocaleString()}
                          </td>
                          <td className="num nowrap" data-label="上传合计">
                            <strong>{bytes(u.media_length)}</strong>
                          </td>
                          {split &&
                            (["disk", "s3"] as const).map((kind) => (
                              <td
                                className="num nowrap"
                                key={kind}
                                data-label={
                                  kind === "disk" ? "本地磁盘" : "S3 存储桶"
                                }
                              >
                                <CopySize
                                  row={copies.results[u.user_id]}
                                  error={copies.error}
                                  count={u.media_count}
                                  kind={kind}
                                />
                              </td>
                            ))}
                          <td className="col-right">
                            <Button
                              kind="danger-soft"
                              onClick={() => setCleanup([u])}
                            >
                              <Trash2 size={13} />
                              清理
                            </Button>
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            )}
            <InfiniteEnd
              list={stats}
              count={stats.data?.users?.length || 0}
              total={stats.data?.total}
            />
          </Panel>
        </>
      ) : tab === "s3" ? (
        <S3Storage />
      ) : tab === "lifecycle" ? (
        <Lifecycle
          operate={operate}
          session={session}
          navigate={navigate}
          policyAuth={policyAuth}
          clearPolicyAuth={() => setPolicyAuth("")}
        />
      ) : (
        <MediaTools
          operate={operate}
          session={session}
          mxc={mxc}
          setMxc={setMxc}
          metadata={metadata}
          setMetadata={setMetadata}
          error={error}
          setError={setError}
          busy={busy}
          setBusy={setBusy}
          params={params}
          onReloadStats={stats.reload}
        />
      )}
    </>
  );
}

function MediaTools({
  operate,
  session,
  mxc,
  setMxc,
  metadata,
  setMetadata,
  error,
  setError,
  busy,
  setBusy,
  params,
  onReloadStats,
}: {
  operate: Operate;
  session?: Session;
  mxc: string;
  setMxc: (v: string) => void;
  metadata?: Data;
  setMetadata: (v?: Data) => void;
  error: string;
  setError: (v: string) => void;
  busy: boolean;
  setBusy: (v: boolean) => void;
  params: () => { server_name: string; media_id: string };
  onReloadStats: () => void;
}) {
  const sweepLoad = useLoad(() => request("/media/sweep"));
  const [sweep, setSweep] = useState<Data | null>(null);
  const [nowMs, setNowMs] = useState(() => Date.now());
  const [cancelBusy, setCancelBusy] = useState(false);
  const [cancelError, setCancelError] = useState("");

  useEffect(() => {
    if (sweepLoad.data) setSweep(sweepLoad.data);
  }, [sweepLoad.data]);

  const currentSweep = sweep || sweepLoad.data;

  useEffect(() => {
    if (!currentSweep?.running) return;
    let active = true;
    const poll = setInterval(async () => {
      try {
        const fresh = await request("/media/sweep");
        if (active) {
          setSweep(fresh);
          if (!fresh.running) {
            notifyTasks();
            notifyAudit();
            onReloadStats();
            const last = fresh.lastResult;
            toast(
              last?.ok
                ? `手动后台清理完成：共删除 ${last.deleted ?? 0} 个文件`
                : last?.canceled
                  ? "手动媒体清理已停止"
                  : "手动媒体清理失败，请查看详情",
              last?.ok ? "success" : "error",
            );
          }
        }
      } catch {
        // Ignore transient poll errors
      }
    }, 1500);
    const clock = setInterval(() => {
      if (active) setNowMs(Date.now());
    }, 1000);
    return () => {
      active = false;
      clearInterval(poll);
      clearInterval(clock);
    };
  }, [currentSweep?.running, onReloadStats]);

  const elapsedSec =
    currentSweep?.running && currentSweep?.runningSince
      ? Math.max(0, Math.floor((nowMs - currentSweep.runningSince) / 1000))
      : 0;
  const lastSweep = currentSweep?.lastResult;
  const sweepHistory: Data[] = Array.isArray(currentSweep?.history)
    ? currentSweep.history
    : [];

  return (
    <div className="stack">
      {currentSweep?.running && (
        <div className="progress-card" role="status">
          <div className="progress-card-head">
            <div className="progress-card-title">
              <LoaderCircle size={18} className="spin" />
              <div>
                <strong>
                  手动{currentSweep.kind === "local" ? "本服上传" : "联邦缓存"}
                  清理正在后台运行
                  <Badge tone="amber">已运行 {elapsedSec} 秒</Badge>
                </strong>
                <span>
                  {currentSweep.stage || "正在后台扫描并清理到期媒体…"}
                </span>
              </div>
            </div>
            <div className="actions">
              <Button
                kind="danger-soft"
                disabled={cancelBusy}
                onClick={async () => {
                  setCancelBusy(true);
                  setCancelError("");
                  try {
                    await request("/media/sweep/cancel", "POST", {});
                    toast("已发出停止手动媒体清理信号", "info");
                    notifyTasks();
                    notifyAudit();
                  } catch (e) {
                    setCancelError((e as Error).message);
                  } finally {
                    setCancelBusy(false);
                  }
                }}
              >
                <StopCircle size={14} />
                {cancelBusy ? "正在停止…" : "停止清理"}
              </Button>
              <Button kind="text" onClick={() => openActivityDrawer("tasks")}>
                任务窗口
              </Button>
            </div>
          </div>

          <div className="progress-bar-row">
            <div className="progress-track">
              <div className="progress-fill indeterminate" />
            </div>
            <span className="progress-pct num">扫描中</span>
          </div>

          <div className="progress-stats">
            <span className="progress-stat-chip accent">
              <span>任务类型</span>
              <strong>
                {currentSweep.kind === "local"
                  ? "本服上传清理"
                  : "联邦缓存清理"}
              </strong>
            </span>
            {currentSweep.beforeTs && (
              <span className="progress-stat-chip">
                <span>截止时间</span>
                <strong>{fmtDate(currentSweep.beforeTs)}</strong>
              </span>
            )}
            {currentSweep.kind === "local" && (
              <>
                <span className="progress-stat-chip">
                  <span>大小阈值</span>
                  <strong>
                    {fmtTierSize(Number(currentSweep.sizeGt || 0))}
                  </strong>
                </span>
                <span className="progress-stat-chip">
                  <span>头像保护</span>
                  <strong>
                    {currentSweep.keepProfiles !== false
                      ? "保留头像"
                      : "含头像"}
                  </strong>
                </span>
              </>
            )}
            {currentSweep.sweepTimeoutSeconds && (
              <span className="progress-stat-chip">
                <span>超时上限</span>
                <strong>
                  {Math.round(currentSweep.sweepTimeoutSeconds / 60)} 分钟
                </strong>
              </span>
            )}
          </div>
        </div>
      )}
      <ErrorBox error={cancelError} />
      <Panel title="查找媒体" subtitle="通过 MXC 地址查询元数据或删除本服上传">
        <div className="panel-body">
          <form
            className="inline-form"
            onSubmit={async (e) => {
              e.preventDefault();
              setError("");
              setMetadata(undefined);
              setBusy(true);
              try {
                setMetadata(await admin("media", params()));
              } catch (e) {
                setError((e as Error).message);
              } finally {
                setBusy(false);
              }
            }}
          >
            <input
              aria-label="MXC 地址"
              placeholder="mxc://example.com/media_id"
              value={mxc}
              onChange={(e) => {
                setMxc(e.target.value);
                setMetadata(undefined);
              }}
              required
            />
            <Button type="submit" disabled={busy}>
              <Search size={16} />
              查询
            </Button>
            <Button
              kind="danger-soft"
              disabled={!metadata}
              onClick={() =>
                operate({
                  title: "删除本服上传",
                  description:
                    mxc +
                    " · 由 Tuwunel 删除各存储上的匹配副本，包括已配置的 S3。",
                  danger: true,
                  run: () => admin("deleteMedia", params(), {}, {}, true),
                  onDone: () => setMetadata(undefined),
                })
              }
            >
              <Trash2 size={16} />
              删除
            </Button>
          </form>
          <ErrorBox error={error} />
          {metadata && (
            <>
              {metadata.media_type?.startsWith("image/") &&
                session?.homeserver && (
                  <div className="user-room-row">
                    <Avatar
                      name={metadata.upload_name || mxc}
                      mxc={mxc.trim()}
                      homeserver={session.homeserver}
                      large
                    />
                    <div>
                      <strong>
                        {metadata.upload_name || "图片媒体缩略预览"}
                      </strong>
                      <code>{mxc.trim()}</code>
                      <small>
                        {metadata.media_type} · {bytes(metadata.media_length)}
                      </small>
                    </div>
                  </div>
                )}
              <JsonView value={metadata} />
            </>
          )}
        </div>
      </Panel>
      <Panel
        title="Tuwunel 手动清理"
        subtitle="按来源清理。联邦缓存来自其他服务器，与存储位置无关。"
      >
        <div className="tool-cards">
          <div>
            <HardDrive size={24} />
            <h3>本服上传 · 各存储副本</h3>
            <p>
              按修改时间和大小清理本服上传。Tuwunel 会尝试删除磁盘及 S3
              上的匹配副本，默认保留用户和房间头像。
            </p>
            <Button
              disabled={Boolean(currentSweep?.running)}
              onClick={() =>
                operate({
                  title: "后台清理本服上传",
                  description:
                    "范围包括本服上传在磁盘及已配置 S3 上的匹配副本。按文件修改时间清理，执行后无法撤销。",
                  danger: true,
                  submitLabel: "在后台执行",
                  fields: [
                    {
                      key: "before",
                      label: "截止时间（清理此时间之前的对象）",
                      type: "datetime-local",
                      required: true,
                    },
                    {
                      key: "size",
                      label: "仅清理大于此大小的文件（MB，0 表示不限）",
                      type: "number",
                      value: 0,
                    },
                    ...(session?.s3Protected
                      ? []
                      : [
                          {
                            key: "keep_profiles",
                            label: "保留用户与房间头像等资料媒体",
                            type: "checkbox" as const,
                            value: true,
                          },
                        ]),
                  ],
                  run: async (v) => {
                    const ts = new Date(v.before).getTime();
                    if (!Number.isFinite(ts))
                      throw new Error("请选择有效的截止时间");
                    if (Number(v.size) < 0)
                      throw new Error("文件大小不能为负数");
                    const started = await request("/media/sweep", "POST", {
                      kind: "local",
                      beforeTs: ts,
                      sizeGt: Math.round(Number(v.size || 0) * 1048576),
                      keepProfiles:
                        session?.s3Protected || Boolean(v.keep_profiles),
                      confirm: true,
                    });
                    setSweep(started);
                    notifyTasks();
                    notifyAudit();
                    toast("已开始清理本服上传", "success");
                    return started;
                  },
                })
              }
            >
              {currentSweep?.running && currentSweep?.kind === "local" ? (
                <LoaderCircle size={15} className="spin" />
              ) : null}
              {currentSweep?.running ? "后台清理中…" : "设置清理条件（后台）"}
            </Button>
          </div>
          <div>
            <Clock3 size={24} />
            <h3>联邦缓存</h3>
            <p>
              {session?.s3Protected
                ? "联邦缓存清理无法排除头像，已为接入 S3 的服务器停用。"
                : "后台扫描并清理指定时间之前的联邦缓存。"}
            </p>
            <Button
              disabled={Boolean(currentSweep?.running || session?.s3Protected)}
              onClick={() =>
                operate({
                  title: "后台清理联邦缓存",
                  description:
                    "任务将立即在后台执行（支持最长 60 分钟对象存储扫描），不阻塞前台操作。删除后再次访问时可能从远端重新下载。",
                  danger: true,
                  submitLabel: "在后台执行",
                  fields: [
                    {
                      key: "before",
                      label: "截止时间（清理此时间之前的联邦缓存）",
                      type: "datetime-local",
                      required: true,
                    },
                  ],
                  run: async (v) => {
                    const ts = new Date(v.before).getTime();
                    if (!Number.isFinite(ts))
                      throw new Error("请选择有效的截止时间");
                    const started = await request("/media/sweep", "POST", {
                      kind: "remote",
                      beforeTs: ts,
                      confirm: true,
                    });
                    setSweep(started);
                    notifyTasks();
                    notifyAudit();
                    toast("联邦缓存清理已在后台执行", "success");
                    return started;
                  },
                })
              }
            >
              {currentSweep?.running && currentSweep?.kind === "remote" ? (
                <LoaderCircle size={15} className="spin" />
              ) : null}
              {currentSweep?.running ? "后台清理中…" : "清理联邦缓存（后台）"}
            </Button>
          </div>
        </div>
        {lastSweep && (
          <div className="panel-body">
            <div
              className={`final-summary-card ${lastSweep.ok ? "ok" : "err"}`}
            >
              <div className="final-summary-top">
                <div className="final-summary-hero">
                  <strong>
                    {(lastSweep.deleted ?? 0).toLocaleString()} 个
                  </strong>
                  <span>
                    最近一次手动
                    {lastSweep.storageScope ||
                      (lastSweep.kind === "local" ? "本服上传" : "联邦缓存")}
                    最终清理文件数
                  </span>
                </div>
                <div className="inline">
                  <Badge
                    tone={
                      lastSweep.ok
                        ? "green"
                        : lastSweep.canceled
                          ? "amber"
                          : "red"
                    }
                  >
                    {lastSweep.ok
                      ? "已完成"
                      : lastSweep.canceled
                        ? "已取消"
                        : "失败"}
                  </Badge>
                  <small className="num muted">
                    {fmtDate(lastSweep.at)} ·{" "}
                    {fmtDuration(lastSweep.durationMs)}
                  </small>
                </div>
              </div>

              <div className="progress-stats">
                {lastSweep.beforeTs && (
                  <span className="progress-stat-chip">
                    <span>截止时间</span>
                    <strong>{fmtDate(lastSweep.beforeTs)}</strong>
                  </span>
                )}
                {lastSweep.kind === "local" && (
                  <>
                    <span className="progress-stat-chip">
                      <span>大小阈值</span>
                      <strong>
                        {fmtTierSize(Number(lastSweep.sizeGt || 0))}
                      </strong>
                    </span>
                    <span className="progress-stat-chip">
                      <span>头像保护</span>
                      <strong>
                        {lastSweep.keepProfiles !== false
                          ? "保留头像"
                          : "含头像"}
                      </strong>
                    </span>
                  </>
                )}
              </div>

              {lastSweep.ok && (lastSweep.deleted ?? 0) === 0 && (
                <p className="final-summary-note">
                  本次匹配到 0 个符合条件的文件。提示：Tuwunel
                  按存储对象修改时间（LastModified）过滤；若媒体托管在 R2/S3
                  且在截止时间之后上传或迁移，对象的修改时间会晚于截止时间，且默认跳过用户/房间头像。
                </p>
              )}
              {!lastSweep.ok && lastSweep.error && (
                <ErrorBox error={lastSweep.error} />
              )}
              {Array.isArray(lastSweep.deletedMedia) &&
                lastSweep.deletedMedia.length > 0 && (
                  <details className="media-id-box">
                    <summary>
                      查看已删除媒体条目（展示前 {lastSweep.deletedMedia.length}{" "}
                      个，共{" "}
                      {(
                        lastSweep.deleted ?? lastSweep.deletedMedia.length
                      ).toLocaleString()}{" "}
                      个）
                    </summary>
                    <div className="media-id-pills">
                      {lastSweep.deletedMedia.map((id: string) => (
                        <code key={id}>{id}</code>
                      ))}
                    </div>
                  </details>
                )}
            </div>
          </div>
        )}
      </Panel>
      {sweepHistory.length > 1 && (
        <Panel
          title="最近手动清理记录"
          subtitle="保留最近 10 次后台手动清理记录"
        >
          <div className="history-list">
            {sweepHistory.map((h: Data, idx: number) => (
              <div className="history-row" key={`${h.at || idx}-${idx}`}>
                <div className="history-head">
                  <Badge tone={h.ok ? "green" : h.canceled ? "amber" : "red"}>
                    {h.ok ? "成功" : h.canceled ? "已取消" : "失败"}
                  </Badge>
                  <span>
                    {h.storageScope ||
                      (h.kind === "local" ? "本服上传" : "联邦缓存")}
                  </span>
                  <span className="num muted">{fmtDate(h.at)}</span>
                  <small className="num muted">
                    {fmtDuration(h.durationMs)}
                  </small>
                </div>
                <div className="history-meta">
                  {h.ok ? (
                    <span className="num">
                      共清理 {(h.deleted ?? 0).toLocaleString()} 个文件
                      {h.kind === "local"
                        ? ` · ${fmtTierSize(Number(h.sizeGt || 0))}`
                        : ""}
                    </span>
                  ) : (
                    <span className="history-err">
                      {h.error || "执行未完成"}
                    </span>
                  )}
                </div>
              </div>
            ))}
          </div>
        </Panel>
      )}
    </div>
  );
}
const POLICY_AUTH_MESSAGES: Record<string, string> = {
  ok: "OIDC 后台自动续期凭据已授权并加密保存，后续清理任务将自动续期访问令牌。",
  not_admin: "授权账号不是服务器管理员，已自动拒绝并撤销本次后台授权。",
  no_refresh:
    "认证服务器未返回 refresh_token，无法用于长期后台自动续期，请改用永不过期的静态设备令牌。",
  busy: "媒体清理正在运行，请等待当前任务结束后再重新授权凭据。",
  expired: "OIDC 后台凭据授权已取消或超时，请重新发起授权。",
  failed: "OIDC 后台凭据授权失败，请检查服务器 OIDC 配置后重试。",
};
type SizeUnit = "B" | "MB" | "GB";
type RuleDraft = {
  key: string;
  sizeNum: number | "";
  unit: SizeUnit;
  days: number | "";
  label: string;
};

const UNIT_FACTOR: Record<SizeUnit, number> = {
  B: 1,
  MB: 1024 * 1024,
  GB: 1024 * 1024 * 1024,
};

const SIZE_PRESETS: [number, SizeUnit, string][] = [
  [0, "MB", "不限"],
  [10, "MB", "10 MB"],
  [50, "MB", "50 MB"],
  [100, "MB", "100 MB"],
  [300, "MB", "300 MB"],
  [500, "MB", "500 MB"],
  [1, "GB", "1 GB"],
];

let ruleSeq = 1;
const nextRuleKey = () => `tier-${ruleSeq++}`;

function splitSize(rawBytes: number): { sizeNum: number; unit: SizeUnit } {
  if (!rawBytes || rawBytes <= 0) return { sizeNum: 0, unit: "MB" };
  if (rawBytes % UNIT_FACTOR.GB === 0) {
    return { sizeNum: rawBytes / UNIT_FACTOR.GB, unit: "GB" };
  }
  if (rawBytes % UNIT_FACTOR.MB === 0) {
    return { sizeNum: rawBytes / UNIT_FACTOR.MB, unit: "MB" };
  }
  return { sizeNum: rawBytes, unit: "B" };
}

function toRuleDrafts(value: Data): RuleDraft[] {
  const raw: Data[] =
    Array.isArray(value.localRules) && value.localRules.length > 0
      ? value.localRules
      : [
          {
            sizeGt: Number(value.sizeGt || 0),
            days: Number(value.localDays || 90),
            label: "",
          },
        ];
  return raw.map((r) => {
    const { sizeNum, unit } = splitSize(Number(r.sizeGt || 0));
    return {
      key: nextRuleKey(),
      sizeNum,
      unit,
      days: Number(r.days || 90),
      label: String(r.label || ""),
    };
  });
}

function draftToBytes(r: RuleDraft): number {
  const n = Number(r.sizeNum);
  if (!Number.isFinite(n) || n <= 0) return 0;
  return Math.round(n * UNIT_FACTOR[r.unit]);
}

function fmtTierSize(sizeGt: number): string {
  if (!sizeGt || sizeGt <= 0) return "全部文件";
  return `> ${bytes(sizeGt)}`;
}

function validateRuleDrafts(drafts: RuleDraft[]): {
  normalized: { sizeGt: number; days: number; label: string }[];
  error: string;
} {
  if (!drafts.length) {
    return { normalized: [], error: "请至少保留一条本服上传大小档位规则。" };
  }
  const parsed: { sizeGt: number; days: number; label: string }[] = [];
  const seen = new Set<number>();
  for (const d of drafts) {
    const days = Number(d.days);
    const sizeNum = d.sizeNum === "" ? 0 : Number(d.sizeNum);
    if (!Number.isFinite(sizeNum) || sizeNum < 0) {
      return {
        normalized: [],
        error: "文件大小阈值必须为大于等于 0 的有效数字。",
      };
    }
    if (!Number.isInteger(days) || days < 1) {
      return { normalized: [], error: "每档保留天数必须为大于等于 1 的整数。" };
    }
    const sizeGt = draftToBytes(d);
    if (seen.has(sizeGt)) {
      return {
        normalized: [],
        error: `存在重复的文件大小档位（${fmtTierSize(sizeGt)}），请修改或合并。`,
      };
    }
    seen.add(sizeGt);
    parsed.push({ sizeGt, days, label: d.label.trim() });
  }
  parsed.sort((a, b) => b.sizeGt - a.sizeGt);
  for (let i = 0; i + 1 < parsed.length; i++) {
    const larger = parsed[i];
    const smaller = parsed[i + 1];
    if (larger.days >= smaller.days) {
      return {
        normalized: parsed,
        error: `规则冲突：${fmtTierSize(larger.sizeGt)}（${larger.days} 天）的保留天数必须小于 ${fmtTierSize(smaller.sizeGt)}（${smaller.days} 天），否则大文件会被较小档位提前覆盖清理。`,
      };
    }
  }
  return { normalized: parsed, error: "" };
}

function Lifecycle({
  operate,
  session,
  navigate,
  policyAuth,
  clearPolicyAuth,
}: {
  operate: Operate;
  session?: Session;
  navigate?: (page: string, subtab?: string) => void;
  policyAuth: string;
  clearPolicyAuth: () => void;
}) {
  const result = useLoad(() => request("/policy"));
  const [live, setLive] = useState<Data | null>(null);
  const [nowMs, setNowMs] = useState(() => Date.now());
  const [cancelBusy, setCancelBusy] = useState(false);
  const [cancelError, setCancelError] = useState("");
  const discovery = useLoad(
    () =>
      session?.homeserver
        ? request("/auth/discover", "POST", { homeserver: session.homeserver })
        : Promise.resolve(null),
    [session?.homeserver],
  );
  useEffect(() => {
    if (result.data) setLive(result.data);
  }, [result.data]);
  const current = live || result.data;
  useEffect(() => {
    if (!current?.running) return;
    let active = true;
    const pollTimer = setInterval(async () => {
      try {
        const fresh = await request("/policy");
        if (active) {
          setLive(fresh);
          if (!fresh.running) {
            notifyTasks();
            notifyAudit();
            const last = fresh.lastResult;
            const totalDel =
              last?.totalDeleted ??
              Number(last?.counts?.deleteOldMedia || 0) +
                Number(last?.counts?.purgeRemote || 0);
            toast(
              last?.ok
                ? `媒体生命周期清理完成：共清理 ${totalDel.toLocaleString()} 个文件`
                : last?.canceled
                  ? "媒体生命周期清理已停止"
                  : "媒体生命周期后台清理失败，请查看详情",
              last?.ok ? "success" : "error",
            );
          }
        }
      } catch {
        // Ignore transient poll errors while task continues in background
      }
    }, 1500);
    const clockTimer = setInterval(() => {
      if (active) setNowMs(Date.now());
    }, 1000);
    return () => {
      active = false;
      clearInterval(pollTimer);
      clearInterval(clockTimer);
    };
  }, [current?.running]);
  const elapsedSeconds =
    current?.running && current?.runningSince
      ? Math.max(0, Math.floor((nowMs - current.runningSince) / 1000))
      : 0;
  const liveCounts = current?.liveCounts;
  const liveSteps: Data[] = Array.isArray(liveCounts?.steps)
    ? liveCounts.steps
    : [];
  const totalSteps = Number(liveCounts?.totalSteps ?? liveSteps.length);
  const completedSteps = Number(liveCounts?.completedSteps ?? 0);
  const livePercent =
    typeof liveCounts?.percent === "number"
      ? liveCounts.percent
      : totalSteps > 0
        ? Math.min(100, Math.round((completedSteps * 100) / totalSteps))
        : 0;
  const liveTotalDeleted = Number(
    liveCounts?.totalDeleted ??
      Number(liveCounts?.deleteOldMedia || 0) +
        Number(liveCounts?.purgeRemote || 0),
  );
  const useIndeterminateBar = totalSteps <= 1 && completedSteps === 0;
  return (
    <>
      {policyAuth && POLICY_AUTH_MESSAGES[policyAuth] && (
        <div
          className={policyAuth === "ok" ? "notice success" : "notice warning"}
        >
          {POLICY_AUTH_MESSAGES[policyAuth]}
        </div>
      )}
      {current?.running && (
        <div className="progress-card" role="status">
          <div className="progress-card-head">
            <div className="progress-card-title">
              <LoaderCircle size={18} className="spin" />
              <div>
                <strong>
                  媒体生命周期清理正在后台运行
                  <Badge tone="amber">已运行 {elapsedSeconds} 秒</Badge>
                  {totalSteps > 1 && (
                    <Badge tone="indigo">{livePercent}%</Badge>
                  )}
                </strong>
                <span>{current.stage || "正在执行后台媒体清理…"}</span>
              </div>
            </div>
            <div className="actions">
              <Button
                kind="danger-soft"
                disabled={cancelBusy}
                onClick={async () => {
                  setCancelBusy(true);
                  setCancelError("");
                  try {
                    await request("/policy/cancel", "POST", {});
                    toast("已发出停止媒体清理信号", "info");
                    notifyTasks();
                    notifyAudit();
                  } catch (e) {
                    setCancelError((e as Error).message);
                  } finally {
                    setCancelBusy(false);
                  }
                }}
              >
                <StopCircle size={14} />
                {cancelBusy ? "正在停止…" : "停止清理"}
              </Button>
              <Button kind="text" onClick={() => openActivityDrawer("tasks")}>
                任务窗口
              </Button>
            </div>
          </div>

          <div className="progress-bar-row">
            <div className="progress-track">
              <div
                className={`progress-fill ${useIndeterminateBar ? "indeterminate" : "running"}`}
                style={{
                  width: `${useIndeterminateBar ? 38 : Math.max(livePercent, completedSteps === 0 ? 8 : livePercent)}%`,
                }}
              />
            </div>
            <span className="progress-pct num">
              {useIndeterminateBar ? "扫描中" : `${livePercent}%`}
            </span>
          </div>

          <div className="progress-stats">
            <span className="progress-stat-chip">
              <span>步骤进度</span>
              <strong>
                {completedSteps} / {totalSteps || "…"}
              </strong>
            </span>
            <span className="progress-stat-chip accent">
              <span>累计已清理</span>
              <strong>{liveTotalDeleted.toLocaleString()} 个文件</strong>
            </span>
            {typeof liveCounts?.deleteOldMedia === "number" && (
              <span className="progress-stat-chip ok">
                <span>本服上传</span>
                <strong>{liveCounts.deleteOldMedia.toLocaleString()} 个</strong>
              </span>
            )}
            {typeof liveCounts?.purgeRemote === "number" && (
              <span className="progress-stat-chip ok">
                <span>联邦缓存</span>
                <strong>{liveCounts.purgeRemote.toLocaleString()} 个</strong>
              </span>
            )}
          </div>

          {liveSteps.length > 0 && (
            <div className="live-items-wrap">
              <div className="live-items-head">
                <strong>实时清理条目（分档与缓存步骤）</strong>
                <span className="num">
                  已完成 {completedSteps}/{liveSteps.length} 步
                </span>
              </div>
              <div className="live-items-list">
                {liveSteps.map((step: Data, idx: number) => (
                  <div
                    className={`live-item-row ${step.status || ""}`}
                    key={step.id || idx}
                  >
                    <span className="live-item-icon">
                      {step.status === "running" ? (
                        <LoaderCircle size={14} className="spin" />
                      ) : step.status === "done" ? (
                        <CheckCircle2 size={14} />
                      ) : step.status === "failed" ? (
                        <AlertCircle size={14} />
                      ) : (
                        <CircleDashed size={14} />
                      )}
                    </span>
                    <div className="live-item-main">
                      <strong title={step.title}>{step.title}</strong>
                      {step.error && (
                        <span className="live-item-err">{step.error}</span>
                      )}
                    </div>
                    <div className="live-item-meta">
                      {step.status === "running" ? (
                        <Badge tone="amber">清理中…</Badge>
                      ) : step.status === "done" ? (
                        <Badge tone="green">
                          清理 {(step.deleted ?? 0).toLocaleString()} 个
                        </Badge>
                      ) : step.status === "failed" ? (
                        <Badge tone="red">失败</Badge>
                      ) : (
                        <Badge>等待中</Badge>
                      )}
                      {typeof step.durationMs === "number" && (
                        <span>{fmtDuration(step.durationMs)}</span>
                      )}
                    </div>
                  </div>
                ))}
              </div>
            </div>
          )}
        </div>
      )}
      <ErrorBox error={result.error || cancelError} />
      {result.loading && !current ? (
        <Loading />
      ) : (
        current && (
          <PolicyForm
            key={JSON.stringify([
              current.enabled,
              current.localDays,
              current.remoteDays,
              current.intervalHours,
              current.sizeGt,
              current.localRules,
              current.keepProfiles,
              current.cleanLocal,
              current.cleanRemote,
              current.credentialType,
              current.owner,
            ])}
            value={{ ...current, s3Protected: session?.s3Protected }}
            oauthSupported={Boolean(discovery.data?.oauth)}
            onUpdate={(next) => {
              clearPolicyAuth();
              setLive(next);
            }}
            reload={() => {
              clearPolicyAuth();
              result.reload();
            }}
            operate={operate}
            navigate={navigate}
          />
        )
      )}
    </>
  );
}
function PolicyForm({
  value,
  oauthSupported,
  onUpdate,
  reload,
  operate,
  navigate,
}: {
  value: Data;
  oauthSupported: boolean;
  onUpdate: (next: Data) => void;
  reload: () => void;
  operate: Operate;
  navigate?: (page: string, subtab?: string) => void;
}) {
  const [form, setForm] = useState<Data>({
      ...value,
      cleanLocal: value.cleanLocal !== false,
      cleanRemote: !value.s3Protected && value.cleanRemote !== false,
      keepProfiles: value.s3Protected || value.keepProfiles,
    }),
    [rules, setRules] = useState<RuleDraft[]>(() => toRuleDrafts(value)),
    [token, setToken] = useState(""),
    [authBusy, setAuthBusy] = useState(false),
    [authError, setAuthError] = useState("");
  const set = (key: string, value: any) =>
    setForm((f) => ({ ...f, [key]: value }));
  const updateRule = (key: string, patch: Partial<RuleDraft>) =>
    setRules((prev) =>
      prev.map((r) => (r.key === key ? { ...r, ...patch } : r)),
    );
  const removeRule = (key: string) =>
    setRules((prev) =>
      prev.length > 1 ? prev.filter((r) => r.key !== key) : prev,
    );
  const addRule = () => {
    if (rules.length >= 8) return;
    const currentBytes = rules.map(draftToBytes);
    const maxBytes = Math.max(0, ...currentBytes);
    const minDays = Math.min(...rules.map((r) => Number(r.days) || 90));
    const suggestedSize =
      maxBytes === 0
        ? { sizeNum: 300, unit: "MB" as SizeUnit }
        : maxBytes < 300 * UNIT_FACTOR.MB
          ? { sizeNum: 300, unit: "MB" as SizeUnit }
          : {
              sizeNum: Math.min(
                10,
                Math.max(1, Math.ceil((maxBytes / UNIT_FACTOR.GB) * 2)),
              ),
              unit: "GB" as SizeUnit,
            };
    const suggestedDays = Math.max(1, Math.min(7, minDays - 1));
    setRules((prev) => [
      {
        key: nextRuleKey(),
        sizeNum: suggestedSize.sizeNum,
        unit: suggestedSize.unit,
        days: suggestedDays,
        label: "",
      },
      ...prev,
    ]);
  };
  const applyRecommendedTiers = () => {
    setRules([
      {
        key: nextRuleKey(),
        sizeNum: 300,
        unit: "MB",
        days: 7,
        label: "大视频/大文件",
      },
      {
        key: nextRuleKey(),
        sizeNum: 50,
        unit: "MB",
        days: 30,
        label: "中大文件",
      },
      {
        key: nextRuleKey(),
        sizeNum: 0,
        unit: "MB",
        days: 90,
        label: "常规小文件",
      },
    ]);
  };
  const tierCheck = form.cleanLocal
    ? validateRuleDrafts(rules)
    : {
        normalized: rules.map((r) => ({
          sizeGt: draftToBytes(r),
          days: Math.max(1, Number(r.days) || 90),
          label: r.label.trim(),
        })),
        error: "",
      };
  const credentialType =
    value.credentialType || (value.hasCredential ? "token" : "none");
  const tokenExpired = Boolean(
    value.lastResult &&
      !value.lastResult.ok &&
      /M_UNKNOWN_TOKEN|Expired|过期|401|续期失败|未授权/i.test(
        String(value.lastResult.error || ""),
      ),
  );
  const startOAuth = async () => {
    setAuthBusy(true);
    setAuthError("");
    try {
      const res = await request("/policy/auth/start", "POST", {});
      location.assign(res.url);
    } catch (e) {
      setAuthError((e as Error).message);
      setAuthBusy(false);
    }
  };
  const blocked =
    value.s3Protected &&
    value.enabled &&
    (!value.keepProfiles || value.cleanRemote);
  const scope = value.s3Protected
    ? "本服上传 · 磁盘和 S3 的匹配副本"
    : "本服上传 · 所有已配置存储";
  const localSummary = tierCheck.normalized
    .map((r) => `${fmtTierSize(r.sizeGt)} 保留 ${r.days} 天`)
    .join("；");
  return (
    <div className="policy-grid">
      <Panel
        title="Tuwunel 媒体保留策略"
        subtitle={scope + " · 按文件修改时间到期"}
        action={
          <Badge
            tone={
              blocked
                ? "amber"
                : value.running
                  ? "amber"
                  : value.enabled
                    ? value.lastResult?.ok === false
                      ? "red"
                      : "green"
                    : ""
            }
          >
            {blocked
              ? "已暂停，需重新保存"
              : value.running
                ? "后台清理中"
                : value.enabled
                  ? value.lastResult?.ok === false
                    ? "最近执行失败"
                    : "已启用"
                  : "未启用"}
          </Badge>
        }
      >
        <form
          onSubmit={(e) => {
            e.preventDefault();
            const checked = validateRuleDrafts(rules);
            if (form.cleanLocal && checked.error) return;
            const localRules = checked.normalized.length
              ? checked.normalized
              : [{ sizeGt: 0, days: 90, label: "" }];
            const base = localRules[localRules.length - 1];
            operate({
              title: "保存媒体生命周期策略",
              description: form.enabled
                ? `启用自动删除 · ${form.cleanLocal ? `${scope}（${localSummary}）` : "不清理本服上传"}，${form.cleanRemote ? `联邦缓存保留 ${form.remoteDays} 天` : "不清理联邦缓存"}，每 ${form.intervalHours} 小时执行。首次执行在一个间隔后。`
                : "暂停自动媒体清理（已编辑的分级配置仍会保存）。",
              danger: form.enabled,
              run: async () => {
                const saved = await request("/policy", "PUT", {
                  enabled: form.enabled,
                  localDays: base.days,
                  remoteDays: form.remoteDays,
                  intervalHours: form.intervalHours,
                  sizeGt: base.sizeGt,
                  localRules,
                  keepProfiles: form.keepProfiles,
                  cleanLocal: form.cleanLocal,
                  cleanRemote: form.cleanRemote,
                  schedulerToken: token,
                  confirm: true,
                });
                onUpdate(saved);
                toast(
                  form.enabled
                    ? "媒体生命周期策略已保存；如需马上运行请点击「立即执行（后台）」"
                    : "媒体生命周期策略已保存",
                  "success",
                );
                return saved;
              },
              onDone: () => {
                setToken("");
                reload();
              },
            });
          }}
        >
          <div className="panel-body">
            {tokenExpired && (
              <ErrorBox
                error={
                  oauthSupported
                    ? "当前后台调度凭据已过期或失效（M_UNKNOWN_TOKEN），定时清理无法继续。请点击下方「授权 OIDC 后台自动续期凭据」升级为自动续期凭据。"
                    : "当前后台调度凭据已过期或失效（M_UNKNOWN_TOKEN），请更换一个永不过期的独立管理员 Access Token 并保存。"
                }
              />
            )}
            <label className="switch-row">
              <span>
                <strong>启用自动清理</strong>
                <small>自动删除到期媒体，请先备份必要数据</small>
              </span>
              <input
                type="checkbox"
                role="switch"
                checked={form.enabled}
                onChange={(e) => set("enabled", e.target.checked)}
              />
            </label>

            <div className="form-grid">
              {!value.s3Protected && (
                <label className="field">
                  <span>联邦缓存保留（天）</span>
                  <input
                    type="number"
                    min={1}
                    step="1"
                    required
                    value={form.remoteDays}
                    onChange={(e) =>
                      set(
                        "remoteDays",
                        e.target.value === "" ? "" : Number(e.target.value),
                      )
                    }
                  />
                  <small>联邦缓存仅支持按天数统一清理</small>
                </label>
              )}
              <label className="field">
                <span>执行间隔（小时）</span>
                <input
                  type="number"
                  min={1}
                  max={8760}
                  step="1"
                  required
                  value={form.intervalHours}
                  onChange={(e) =>
                    set(
                      "intervalHours",
                      e.target.value === "" ? "" : Number(e.target.value),
                    )
                  }
                />
                <small>定时调度周期（1–8760 小时）</small>
              </label>
            </div>

            <div className="tier-section">
              <div className="tier-section-head">
                <div>
                  <strong>本服上传分级规则（{rules.length}/8 档）</strong>
                  <small>
                    可按文件大小自由增删多档；较大文件设置更短保留天数，调度器自动按大小降序执行。
                  </small>
                </div>
                <div className="actions">
                  <Button
                    kind="text"
                    disabled={value.running}
                    title="填入示例：>300 MB 7天 / >50 MB 30天 / 小文件 90天"
                    onClick={applyRecommendedTiers}
                  >
                    <Sparkles size={13} />
                    推荐分级
                  </Button>
                  <Button
                    disabled={rules.length >= 8 || value.running}
                    onClick={addRule}
                  >
                    <Plus size={14} />
                    添加档位
                  </Button>
                </div>
              </div>

              <div className="tier-list">
                {rules.map((rule, idx) => {
                  const computedBytes = draftToBytes(rule);
                  return (
                    <div className="tier-card" key={rule.key}>
                      <div className="tier-card-head">
                        <span className="tier-index num">档位 {idx + 1}</span>
                        <Badge tone={computedBytes > 0 ? "indigo" : ""}>
                          {fmtTierSize(computedBytes)} · 保留 {rule.days || "—"}{" "}
                          天
                        </Badge>
                        <div className="toolbar-spacer" />
                        <Button
                          kind="icon"
                          title={
                            rules.length <= 1
                              ? "至少保留 1 个档位"
                              : "删除此档位"
                          }
                          disabled={rules.length <= 1 || value.running}
                          onClick={() => removeRule(rule.key)}
                        >
                          <Trash2 size={14} />
                        </Button>
                      </div>
                      <div className="tier-inputs">
                        <label className="field">
                          <span>文件大于（0 表示不限）</span>
                          <div className="size-input-group">
                            <input
                              type="number"
                              min={0}
                              step={rule.unit === "B" ? "1" : "any"}
                              value={rule.sizeNum}
                              onChange={(e) =>
                                updateRule(rule.key, {
                                  sizeNum:
                                    e.target.value === ""
                                      ? ""
                                      : Number(e.target.value),
                                })
                              }
                            />
                            <select
                              aria-label="文件大小单位"
                              value={rule.unit}
                              onChange={(e) =>
                                updateRule(rule.key, {
                                  unit: e.target.value as SizeUnit,
                                })
                              }
                            >
                              <option value="MB">MB</option>
                              <option value="GB">GB</option>
                              <option value="B">字节 (B)</option>
                            </select>
                          </div>
                        </label>
                        <label className="field">
                          <span>保留天数</span>
                          <input
                            type="number"
                            min={1}
                            step="1"
                            required
                            value={rule.days}
                            onChange={(e) =>
                              updateRule(rule.key, {
                                days:
                                  e.target.value === ""
                                    ? ""
                                    : Number(e.target.value),
                              })
                            }
                          />
                        </label>
                        <label className="field">
                          <span>备注（可选）</span>
                          <input
                            type="text"
                            maxLength={64}
                            placeholder={
                              computedBytes === 0
                                ? "如：常规小文件"
                                : "如：大视频"
                            }
                            value={rule.label}
                            onChange={(e) =>
                              updateRule(rule.key, { label: e.target.value })
                            }
                          />
                        </label>
                      </div>
                      <div className="preset-row">
                        <small className="num">
                          {computedBytes > 0
                            ? `精确阈值：${computedBytes.toLocaleString()} B`
                            : "兜底档位：匹配全部到期上传"}
                        </small>
                        <div className="preset-chips">
                          {SIZE_PRESETS.map(([num, unit, text]) => {
                            const presetBytes = Math.round(
                              num * UNIT_FACTOR[unit],
                            );
                            return (
                              <button
                                type="button"
                                key={text}
                                className={
                                  computedBytes === presetBytes ? "active" : ""
                                }
                                onClick={() =>
                                  updateRule(rule.key, {
                                    sizeNum: num,
                                    unit,
                                  })
                                }
                              >
                                {text}
                              </button>
                            );
                          })}
                        </div>
                      </div>
                    </div>
                  );
                })}
              </div>

              {tierCheck.error ? (
                <ErrorBox error={tierCheck.error} />
              ) : (
                form.cleanLocal &&
                tierCheck.normalized.length > 1 && (
                  <p className="tier-order-note">
                    实际执行顺序：
                    {tierCheck.normalized
                      .map(
                        (r, i) =>
                          `${i + 1}. ${fmtTierSize(r.sizeGt)}（保留 ${r.days} 天）`,
                      )
                      .join(" → ")}
                  </p>
                )
              )}
            </div>

            {form.enabled && !form.cleanLocal && !form.cleanRemote && (
              <ErrorBox error="启用自动清理时，请至少勾选「清理到期的本服上传」或「清理联邦缓存」之一。" />
            )}
            <label className="field check-field">
              <input
                type="checkbox"
                checked={form.cleanLocal}
                onChange={(e) => set("cleanLocal", e.target.checked)}
              />
              <span>
                清理到期的本服上传（按上方多档大小规则从大到小依次执行）
              </span>
            </label>
            <label className="field check-field">
              <input
                type="checkbox"
                checked={form.cleanRemote}
                disabled={value.s3Protected}
                onChange={(e) => set("cleanRemote", e.target.checked)}
              />
              <span>
                {value.s3Protected
                  ? "联邦缓存清理无法排除头像，已停用"
                  : "清理联邦缓存（对象存储逐条扫描可能耗时数分钟）"}
              </span>
            </label>
            <label className="field check-field">
              <input
                type="checkbox"
                checked={form.keepProfiles}
                disabled={value.s3Protected}
                onChange={(e) => set("keepProfiles", e.target.checked)}
              />
              <span>保留用户与房间资料媒体（头像）</span>
            </label>
            {blocked && (
              <ErrorBox error="已阻止旧策略执行。联邦缓存清理无法保护头像，请核对本服上传规则后重新保存。" />
            )}
            <div className="credential-box">
              <div className="credential-box-head">
                <strong>后台调度凭据</strong>
                {credentialType === "oauth" ? (
                  <Badge tone={tokenExpired ? "red" : "green"}>
                    {tokenExpired
                      ? "OIDC 凭据需重新授权"
                      : "OIDC 自动续期已配置"}
                  </Badge>
                ) : credentialType === "token" ? (
                  <Badge tone={tokenExpired ? "red" : "amber"}>
                    {tokenExpired ? "静态令牌已过期" : "静态访问令牌"}
                  </Badge>
                ) : (
                  <Badge>未配置</Badge>
                )}
              </div>
              <p>
                {oauthSupported
                  ? "推荐通过 OIDC 授权独立的后台自动续期凭据（含 refresh_token），与当前网页登录会话隔离，退出网页不影响定时清理，每次执行前自动续期永不过期。"
                  : "用于后台定时清理的独立管理员凭据，与网页登录会话分开，使用 AES-256-GCM 加密保存在数据卷中。"}
              </p>
              <ErrorBox error={authError} />
              <div className="actions">
                {oauthSupported && (
                  <Button
                    kind={
                      credentialType !== "oauth" || tokenExpired
                        ? "primary"
                        : ""
                    }
                    disabled={authBusy || value.running}
                    onClick={startOAuth}
                  >
                    {authBusy ? (
                      <LoaderCircle size={15} className="spin" />
                    ) : (
                      <KeyRound size={15} />
                    )}
                    {credentialType === "oauth"
                      ? "重新授权 OIDC 后台凭据"
                      : "授权 OIDC 后台自动续期凭据"}
                  </Button>
                )}
                {value.hasCredential && (
                  <Button
                    kind="danger-soft"
                    disabled={authBusy || value.running}
                    onClick={() =>
                      operate({
                        title: "撤销后台调度凭据",
                        description:
                          "将清除已保存的后台调度凭据（若为 OIDC 将同步吊销上游令牌）并暂停自动清理计划。",
                        danger: true,
                        run: () =>
                          request("/policy/credential/revoke", "POST", {
                            confirm: true,
                          }),
                        onDone: reload,
                      })
                    }
                  >
                    <Trash2 size={14} />
                    撤销凭据
                  </Button>
                )}
              </div>
              {oauthSupported ? (
                <details
                  className="credential-fallback"
                  open={
                    credentialType === "token" && !tokenExpired
                      ? undefined
                      : undefined
                  }
                >
                  <summary>
                    高级：手动填写静态管理员 Access Token（备选）
                  </summary>
                  <label className="field">
                    <span>独立管理员 Access Token</span>
                    <input
                      type="password"
                      autoComplete="new-password"
                      value={token}
                      onChange={(e) => setToken(e.target.value)}
                      placeholder={
                        value.hasCredential
                          ? "留空保留已有凭据；填入将覆盖现有凭据"
                          : "仅在无法使用 OIDC 授权时填写"
                      }
                    />
                    <small>
                      注意：切勿直接复制 OIDC 客户端的短效 Access
                      Token（会在数天后过期），静态令牌必须使用不含
                      refresh_token 的永久设备令牌。
                    </small>
                  </label>
                </details>
              ) : (
                <label className="field">
                  <span>独立管理员 Access Token</span>
                  <input
                    type="password"
                    autoComplete="new-password"
                    value={token}
                    onChange={(e) => setToken(e.target.value)}
                    placeholder={
                      value.hasCredential
                        ? "留空保留已有凭据"
                        : "启用计划时必填"
                    }
                  />
                  <small>
                    用于后台执行，与网页登录会话分开；令牌加密保存在数据卷中。
                  </small>
                </label>
              )}
            </div>
          </div>
          <div className="panel-foot">
            <Button
              type="submit"
              kind="primary"
              disabled={
                value.running ||
                Boolean(form.cleanLocal && tierCheck.error) ||
                (form.enabled && !form.cleanLocal && !form.cleanRemote)
              }
            >
              <Save size={15} />
              保存策略
            </Button>
            <Button
              disabled={!value.enabled || value.running || blocked}
              onClick={() =>
                operate({
                  title: "后台执行已保存策略",
                  description:
                    [value.cleanLocal && scope, value.cleanRemote && "联邦缓存"]
                      .filter(Boolean)
                      .join("、") +
                    "。立即按已保存策略清理，附件可能失效，操作不可撤销。",
                  danger: true,
                  submitLabel: "在后台执行",
                  run: async () => {
                    const started = await request("/policy/run", "POST", {
                      confirm: true,
                      background: true,
                    });
                    onUpdate(started);
                    notifyTasks();
                    notifyAudit();
                    toast("媒体清理任务已在后台执行", "success");
                    return started;
                  },
                })
              }
            >
              {value.running ? (
                <LoaderCircle size={15} className="spin" />
              ) : (
                <Play size={15} />
              )}
              {value.running ? "后台清理中…" : "立即执行（后台）"}
            </Button>
          </div>
        </form>
      </Panel>
      <div className="stack">
        <div className="info-card">
          <ShieldCheck size={24} />
          <h3>实际删除范围</h3>
          <p>
            这里设置的是 Tuwunel 生命周期。不会改动 S3
            服务商的桶规则，也不会清空整个桶。
          </p>
          <p>
            保留时间基于存储文件修改时间，不代表最后访问时间。恢复备份可能改变时间。
          </p>
          <p>
            Tuwunel
            会尝试删除各存储上的匹配副本，已有消息的附件可能失效。无法只清磁盘或只清
            S3。清理数量按媒体 ID 计算。
          </p>
          <a
            href="https://matrix-construct.github.io/tuwunel/development/compliance/synapse-admin.html"
            target="_blank"
            rel="noreferrer"
          >
            查看官方 API 文档 ↗
          </a>
          {navigate && (
            <div className="info-card-cta">
              <Button
                kind="text"
                onClick={() => navigate("rooms", "retention")}
              >
                <MessageSquareOff size={14} />
                需要清理过期聊天消息？前往消息保留策略 →
              </Button>
            </div>
          )}
        </div>
        <Panel title="运行状态">
          <div className="panel-body metadata">
            <span>凭据模式</span>
            <strong>
              {credentialType === "oauth"
                ? "OIDC 自动续期"
                : credentialType === "token"
                  ? "静态访问令牌"
                  : "尚未配置"}
            </strong>
            <span>执行者</span>
            <code>{value.owner || "尚未配置"}</code>
            {typeof value.sweepTimeoutSeconds === "number" && (
              <>
                <span>单步超时上限</span>
                <strong className="num">
                  {Math.round(value.sweepTimeoutSeconds / 60)} 分钟（
                  {value.sweepTimeoutSeconds}s）
                </strong>
              </>
            )}
            <span>上次执行</span>
            <strong>{fmtDate(value.lastRun)}</strong>
            <span>下次执行</span>
            <strong>
              {value.enabled ? fmtDate(value.nextRun) : "策略未启用"}
            </strong>
            {value.lastResult &&
              (() => {
                const lr = value.lastResult;
                const localCount = lr.counts?.deleteOldMedia;
                const remoteCount = lr.counts?.purgeRemote;
                const totalDeleted =
                  typeof lr.totalDeleted === "number"
                    ? lr.totalDeleted
                    : Number(localCount || 0) + Number(remoteCount || 0);
                const resultSteps: Data[] = Array.isArray(lr.steps)
                  ? lr.steps
                  : [];
                const deletedSamples: string[] = Array.isArray(lr.deletedMedia)
                  ? lr.deletedMedia
                  : [];
                return (
                  <>
                    <div
                      className={`final-summary-card ${lr.ok ? "ok" : "err"}`}
                    >
                      <div className="final-summary-top">
                        <div className="final-summary-hero">
                          <strong>{totalDeleted.toLocaleString()} 个</strong>
                          <span>最终清理媒体文件总数</span>
                        </div>
                        <div className="inline">
                          <Badge
                            tone={
                              lr.ok ? "green" : lr.canceled ? "amber" : "red"
                            }
                          >
                            {lr.ok
                              ? "执行成功"
                              : lr.canceled
                                ? "已取消"
                                : "失败 / 部分完成"}
                          </Badge>
                          {typeof lr.durationMs === "number" && (
                            <small className="muted num">
                              耗时 {fmtDuration(lr.durationMs)}
                            </small>
                          )}
                        </div>
                      </div>

                      {(localCount !== undefined ||
                        remoteCount !== undefined) && (
                        <div className="progress-stats">
                          {localCount !== undefined && (
                            <span className="progress-stat-chip ok">
                              <span>本服上传</span>
                              <strong>
                                {Number(localCount).toLocaleString()} 个
                              </strong>
                            </span>
                          )}
                          {remoteCount !== undefined && (
                            <span className="progress-stat-chip ok">
                              <span>联邦缓存</span>
                              <strong>
                                {Number(remoteCount).toLocaleString()} 个
                              </strong>
                            </span>
                          )}
                        </div>
                      )}

                      {lr.ok && localCount === 0 && (
                        <p className="final-summary-note">
                          本服上传匹配 0
                          个：按对象修改时间（LastModified）过滤，若对象近期迁移/上传至
                          R2/S3 或均小于最小阈值则会跳过。
                        </p>
                      )}

                      {lr.error && <ErrorBox error={lr.error} />}

                      {resultSteps.length > 0 ? (
                        <div className="live-items-wrap">
                          <div className="live-items-head">
                            <strong>本次清理条目明细</strong>
                            <span className="num">
                              共 {resultSteps.length} 步
                            </span>
                          </div>
                          <div className="live-items-list">
                            {resultSteps.map((step: Data, i: number) => (
                              <div
                                className={`live-item-row ${step.status || ""}`}
                                key={step.id || i}
                              >
                                <span className="live-item-icon">
                                  {step.status === "done" ? (
                                    <CheckCircle2 size={14} />
                                  ) : step.status === "failed" ? (
                                    <AlertCircle size={14} />
                                  ) : (
                                    <CircleDashed size={14} />
                                  )}
                                </span>
                                <div className="live-item-main">
                                  <strong title={step.title}>
                                    {step.title}
                                  </strong>
                                  {step.error && (
                                    <span className="live-item-err">
                                      {step.error}
                                    </span>
                                  )}
                                </div>
                                <div className="live-item-meta">
                                  {step.status === "done" ? (
                                    <Badge tone="green">
                                      清理{" "}
                                      {(step.deleted ?? 0).toLocaleString()} 个
                                    </Badge>
                                  ) : step.status === "failed" ? (
                                    <Badge tone="red">失败</Badge>
                                  ) : (
                                    <Badge>未执行</Badge>
                                  )}
                                  {typeof step.durationMs === "number" && (
                                    <span>{fmtDuration(step.durationMs)}</span>
                                  )}
                                </div>
                              </div>
                            ))}
                          </div>
                        </div>
                      ) : (
                        Array.isArray(lr.counts?.localTiers) &&
                        lr.counts.localTiers.length > 1 && (
                          <div className="tier-breakdown">
                            {lr.counts.localTiers.map((t: Data, i: number) => (
                              <small className="num" key={i}>
                                {t.label ? `${t.label} · ` : ""}
                                {fmtTierSize(t.sizeGt)}（{t.days}天）：
                                {t.deleted ?? 0} 个
                              </small>
                            ))}
                          </div>
                        )
                      )}

                      {deletedSamples.length > 0 && (
                        <details className="media-id-box">
                          <summary>
                            查看已删除媒体条目样本（展示前{" "}
                            {deletedSamples.length} 个）
                          </summary>
                          <div className="media-id-pills">
                            {deletedSamples.map((id) => (
                              <code key={id}>{id}</code>
                            ))}
                          </div>
                        </details>
                      )}
                    </div>

                    <details className="raw">
                      <summary>查看原始执行结果</summary>
                      <JsonView value={lr} />
                    </details>
                  </>
                );
              })()}
          </div>
        </Panel>
        {Array.isArray(value.history) && value.history.length > 0 && (
          <Panel title="最近执行历史" subtitle="保留最近 10 次生命周期执行记录">
            <div className="history-list">
              {value.history.map((h: Data, idx: number) => (
                <div className="history-row" key={`${h.at || idx}-${idx}`}>
                  <div className="history-head">
                    <Badge tone={h.ok ? "green" : h.canceled ? "amber" : "red"}>
                      {h.ok ? "成功" : h.canceled ? "已取消" : "失败"}
                    </Badge>
                    <span className="num muted">{fmtDate(h.at)}</span>
                    {h.storageScope && <small>{h.storageScope}</small>}
                    <small className="num muted">
                      {fmtDuration(h.durationMs)}
                    </small>
                  </div>
                  <div className="history-meta">
                    {h.ok ? (
                      <span className="num">
                        共清理{" "}
                        {(
                          h.totalDeleted ??
                          Number(h.counts?.deleteOldMedia || 0) +
                            Number(h.counts?.purgeRemote || 0)
                        ).toLocaleString()}{" "}
                        个（本服上传 {h.counts?.deleteOldMedia ?? 0} · 联邦缓存{" "}
                        {h.counts?.purgeRemote ?? 0}）
                      </span>
                    ) : (
                      <span className="history-err">
                        {h.error || "执行未完成"}
                      </span>
                    )}
                  </div>
                </div>
              ))}
            </div>
          </Panel>
        )}
      </div>
    </div>
  );
}
