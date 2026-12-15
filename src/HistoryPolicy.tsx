import { useState, useEffect, useRef } from "react";
import {
  ArrowRight,
  CalendarClock,
  Check,
  ChevronRight,
  Clock3,
  History,
  Layers3,
  LoaderCircle,
  Play,
  Plus,
  RefreshCw,
  RotateCcw,
  Save,
  ScanSearch,
  Search,
  Send,
  ShieldCheck,
  StopCircle,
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
  type Session,
} from "./api";
import {
  Badge,
  Button,
  ErrorBox,
  JsonView,
  Loading,
  Modal,
  useLoad,
} from "./ui";
import Avatar from "./Avatar";
import { RoomModerator } from "./RoomModerator";
import { RoomCleanup, type CleanupKind } from "./RoomCleanup";
import { InfiniteEnd, useInfinite } from "./infinite";
import type { Operate } from "./UsersRooms";
import "./retention.css";

type Props = {
  operate: Operate;
  session: Session;
  navigate: (page: string, subtab?: string) => void;
};
type Scope = "all" | "include" | "exclude";
type Settings = {
  enabled: boolean;
  retentionDays: number;
  intervalHours: number;
  scope: Scope;
  rooms: string[];
  syncRedactions: boolean;
  allowUnsyncedPurge: boolean;
  redactProfileHistory: boolean;
  redactExpiredShares: boolean;
  deleteLocalEvents: boolean;
};
type Room = {
  room_id: string;
  name?: string;
  avatar?: string;
  avatar_url?: string;
  version?: string;
};
const DAY = 86400000;
const fmt = (n: unknown) => (typeof n === "number" ? n.toLocaleString() : "—");
const options: Record<Scope, string> = {
  all: "全部房间",
  include: "仅指定房间",
  exclude: "排除房间",
};
const settings = (v: Data): Settings => ({
  enabled: !!v.enabled,
  retentionDays: v.retentionDays ?? 90,
  intervalHours: v.intervalHours ?? 24,
  scope: v.scope || "all",
  rooms: v.rooms || [],
  syncRedactions: v.syncRedactions !== false,
  allowUnsyncedPurge: !!v.allowUnsyncedPurge,
  redactProfileHistory: !!v.redactProfileHistory,
  redactExpiredShares: !!v.redactExpiredShares,
  deleteLocalEvents: v.deleteLocalEvents !== false,
});
const range = (s: Settings) =>
  s.scope === "all"
    ? "全部房间"
    : s.scope === "include"
      ? `仅 ${s.rooms.length} 个房间`
      : `排除 ${s.rooms.length} 个房间`;
const idle = (h: Data) =>
  h.outcome === "no_match" ||
  (h.ok &&
    h.counts?.processed === h.counts?.skippedRooms &&
    !h.counts?.redactedEvents &&
    !h.counts?.purgedRooms);
function label(h: Data) {
  if (h.canceled) return "已停止";
  if (!h.ok) return "未全部完成";
  if (idle(h)) return "没有匹配的消息";
  if (h.outcome === "limited_sync") return "已执行清理，部分消息无法同步";
  if (!h.counts?.redactedEvents) return "仅清理本机记录";
  return h.counts?.verifiedRedactions ? "已核验撤回" : "已提交撤回";
}

function RoomPicker({
  initial,
  session,
  done,
  close,
}: {
  initial: string[];
  session: Session;
  done: (ids: string[], rooms: Room[]) => void;
  close: () => void;
}) {
  const [selected, setSelected] = useState(initial);
  const [raw, setRaw] = useState("");
  const [term, setTerm] = useState("");
  const [known, setKnown] = useState<Record<string, Room>>({});
  useEffect(() => {
    const t = setTimeout(() => setTerm(raw.trim()), 250);
    return () => clearTimeout(t);
  }, [raw]);
  const result = useInfinite(
    (from) =>
      request("/rooms", "POST", {
        from,
        search: term,
        order_by: "joined_members",
        dir: "b",
      }),
    "rooms",
    "next_batch",
    "room_id",
    [term],
  );
  const list: Room[] = result.data?.rooms ?? [];
  const id = raw.trim();
  const direct =
    /^![^\s\/\\?#%:]+(?::[^\s\/\\?#%]+)?$/.test(id) && id.length <= 255;
  function toggle(room: Room) {
    const key = room.room_id;
    setKnown((v) => ({ ...v, [key]: room }));
    setSelected((old) =>
      old.includes(key) ? old.filter((n) => n !== key) : [...old, key],
    );
  }
  return (
    <Modal title="选择房间" onClose={close}>
      <div className="modal-body retention-picker">
        <label className="ret-search">
          <Search size={16} />
          <input
            placeholder="搜索房间名称，或粘贴完整房间 ID"
            value={raw}
            onChange={(e) => setRaw(e.target.value)}
          />
        </label>
        {direct && !list.some((r) => r.room_id === id) && (
          <Button onClick={() => toggle({ room_id: id })}>
            {selected.includes(id) ? "移除" : "添加"}该房间 ID
          </Button>
        )}
        <ErrorBox error={result.error} />
        {list.map((r) => (
          <button
            type="button"
            key={r.room_id}
            aria-pressed={selected.includes(r.room_id)}
            onClick={() => toggle(r)}
          >
            <Avatar
              homeserver={session.homeserver}
              name={r.name || r.room_id}
              mxc={r.avatar_url || r.avatar}
            />
            <span>
              <b>{r.name || "未命名房间"}</b>
              <small>{r.room_id}</small>
            </span>
            {selected.includes(r.room_id) ? (
              <Check size={18} />
            ) : (
              <Plus size={16} />
            )}
          </button>
        ))}
        {!result.loading && !list.length && !direct && (
          <span className="muted">未找到符合条件的房间</span>
        )}
        <InfiniteEnd
          list={result}
          count={list.length}
          total={result.data?.total_rooms}
        />
      </div>
      <div className="modal-foot">
        <span>已选 {selected.length} / 500</span>
        <Button onClick={() => setSelected([])}>清空</Button>
        <Button
          kind="primary"
          disabled={selected.length > 500}
          onClick={() => done(selected, Object.values(known))}
        >
          完成选择
        </Button>
      </div>
    </Modal>
  );
}

function RoomRows({
  rows,
  prior,
  cutoff,
  onReplay,
  onAuthorize,
  onAdd,
  preview = false,
}: {
  rows: Data[];
  prior: Data;
  cutoff: number;
  onReplay: (id: string) => void;
  onAuthorize: (id: string) => void;
  onAdd?: (id: string) => void;
  preview?: boolean;
}) {
  return (
    <div className="ret-rows">
      {rows.map((r, i) => {
        const old = prior[r.roomId];
        const none =
          r.status === "no_events" ||
          (preview && r.inspected && !r.eligibleMessages && !r.purgeableEvents);
        const adminPlan = r.adminRedaction;
        const err = r.error || r.inspected === false;
        return (
          <details
            key={r.roomId || i}
            open={rows.length === 1 || !!err || !!adminPlan?.unsynced}
          >
            <summary>
              <ChevronRight size={15} />
              <span title={r.roomId}>{r.roomName || r.roomId}</span>
              <Badge
                tone={
                  err
                    ? "red"
                    : none || adminPlan?.unsynced
                      ? "amber"
                      : r.status === "running"
                        ? ""
                        : "green"
                }
              >
                {err
                  ? "读取或执行失败"
                  : none
                    ? "未命中"
                    : r.status === "running"
                      ? "执行中"
                      : preview
                        ? `匹配 ${fmt(r.eligibleMessages)} 条`
                        : `撤回 ${fmt(r.redactedEvents ?? 0)} · 清理 ${fmt(r.purgedEvents)}`}
              </Badge>
            </summary>
            <div className="ret-detail">
              <code>{r.roomId}</code>
              <div>
                最早消息 {fmtDate(r.oldestMessageTs)}　·　最新事件{" "}
                {fmtDate(r.newestEventTs)}
              </div>
              {r.moderator && <div>房管撤回 · {r.moderator}</div>}
              {preview && (
                <div className="inline">
                  <Button kind="text" onClick={() => onAuthorize(r.roomId)}>
                    <ShieldCheck size={14} />
                    {r.moderator ? "管理授权" : "房间权限与授权"}
                  </Button>
                </div>
              )}
              {adminPlan && (
                <div>
                  管理员接口 · 无需入房
                  {adminPlan.unsynced > 0 && (
                    <small>
                      无法同步撤回 {fmt(adminPlan.unsynced)} 条 ·{" "}
                      {[
                        ["联邦消息", adminPlan.remote],
                        ["发送者已离房", adminPlan.departed],
                        ["时间冲突", adminPlan.ambiguous],
                        [
                          "其他类型",
                          adminPlan.unsynced -
                            adminPlan.remote -
                            adminPlan.departed -
                            adminPlan.ambiguous,
                        ],
                      ]
                        .filter(([, n]) => n > 0)
                        .map(([name, n]) => name + " " + fmt(n) + " 条")
                        .join("、")}
                    </small>
                  )}
                </div>
              )}
              {(r.alreadyRedacted > 0 ||
                r.redactionNotices > 0 ||
                r.verifiedPurgedEvents > 0) && (
                <div>
                  已撤回原记录 {fmt(r.alreadyRedacted)} · 过期通知{" "}
                  {fmt(r.redactionNotices)}
                  {preview
                    ? ""
                    : " · 已核实本机移除 " +
                      fmt(r.verifiedPurgedEvents) +
                      " 条事件"}
                </div>
              )}
              {r.profileHistory &&
                (r.profileHistory.matched > 0 ||
                  r.profileHistory.current > 0 ||
                  r.profileHistory.changes > 0 ||
                  r.profileHistory.joins > 0) && (
                  <div className="ret-explain">
                    <b>历史资料 · 匹配 {fmt(r.profileHistory.matched)} 条</b>
                    <small>
                      旧成员资料 {fmt(r.profileHistory.member)} · 旧房间资料{" "}
                      {fmt(r.profileHistory.room)} · 当前资料保护{" "}
                      {fmt(r.profileHistory.current)}
                    </small>
                    {r.profileHistory.unsynced > 0 && (
                      <small>
                        其中 {fmt(r.profileHistory.unsynced)}{" "}
                        条需要房管授权，服务器清理会保留状态事件。
                      </small>
                    )}
                  </div>
                )}
              {r.locationHistory &&
                (r.locationHistory.matched > 0 ||
                  r.locationHistory.protected > 0) && (
                  <div className="ret-explain">
                    <b>位置共享 · 匹配 {fmt(r.locationHistory.matched)} 条</b>
                    <small>
                      定位 {fmt(r.locationHistory.pins)} · 坐标更新{" "}
                      {fmt(r.locationHistory.updates)} · 结束的共享卡片{" "}
                      {fmt(r.locationHistory.sessions)} · 保护中{" "}
                      {fmt(r.locationHistory.protected)}
                    </small>
                    {r.locationHistory.unsynced > 0 && (
                      <small>
                        其中 {fmt(r.locationHistory.unsynced)}{" "}
                        条需房管授权后撤回。
                      </small>
                    )}
                  </div>
                )}
              {r.error ? (
                <ErrorBox error={r.error} />
              ) : (
                <div>
                  {none && r.oldestMessageTs >= cutoff
                    ? `保留截止为 ${fmtDate(cutoff)}。本机最早的消息仍在保留期内，本次没有可撤回的过期消息。`
                    : r.reason}
                </div>
              )}
              {old > 0 && (
                <div className="ret-help">
                  最近的执行记录中有 {fmt(old)}{" "}
                  条事件仅从本机删除。旧记录没有保存事件 ID。
                  <Button kind="text" onClick={() => onReplay(r.roomId)}>
                    补发撤回 <ArrowRight size={13} />
                  </Button>
                </div>
              )}
              {preview && (
                <>
                  <span>
                    可清理 {fmt(r.purgeableEvents)} 条本机事件 · 已撤回{" "}
                    {fmt(r.alreadyRedacted)} · 排除本地{" "}
                    {fmt(r.skippedLocalMessages)} · 过期状态事件{" "}
                    {fmt(r.stateEventsBeforeCutoff)}
                  </span>
                  {r.predecessors?.map((p: Data) => (
                    <div key={p.roomId}>
                      升级前房间 {p.roomName || p.roomId} · 匹配{" "}
                      {fmt(p.eligibleMessages)} 条{" "}
                      {onAdd && (
                        <Button kind="text" onClick={() => onAdd(p.roomId)}>
                          加入预检
                        </Button>
                      )}
                    </div>
                  ))}
                </>
              )}
              <details>
                <summary>技术详情</summary>
                <JsonView value={r} />
              </details>
            </div>
          </details>
        );
      })}
    </div>
  );
}

export function HistoryPolicyPanel(props: Props) {
  const result = useLoad(() => request("/history-policy"));
  const [value, setValue] = useState<Data>();
  const [err, setErr] = useState("");
  useEffect(() => {
    if (result.data) setValue(result.data);
  }, [result.data]);
  useEffect(() => {
    if (!value?.running) return;
    let closed = false,
      timer: number;
    const poll = async () => {
      try {
        const fresh = await request("/history-policy");
        if (closed) return;
        setErr("");
        setValue(fresh);
        if (!fresh.running) {
          notifyTasks();
          notifyAudit();
          const h = fresh.lastResult;
          if (h)
            toast(
              `${label(h)} · 提交撤回 ${fmt(h.counts?.redactedEvents ?? 0)} 条`,
              !h.ok ? "error" : idle(h) ? "info" : "success",
            );
          return;
        }
      } catch (e) {
        if (!closed) setErr((e as Error).message);
      }
      if (!closed) timer = window.setTimeout(poll, 1500);
    };
    timer = window.setTimeout(poll, 500);
    return () => {
      closed = true;
      window.clearTimeout(timer);
    };
  }, [value?.running]);
  return (
    <>
      <ErrorBox error={result.error || err} />
      {result.loading ? (
        <Loading />
      ) : (
        value && (
          <Editor
            {...props}
            saved={value}
            update={setValue}
            refresh={() => result.reload(true)}
          />
        )
      )}
    </>
  );
}

function Editor({
  saved,
  update,
  refresh,
  session,
  navigate,
  operate,
}: Props & { saved: Data; update: (v: Data) => void; refresh: () => void }) {
  const [draft, setDraft] = useState<Settings>(() => {
    if (new URLSearchParams(location.search).has("room_auth")) {
      try {
        const entry = JSON.parse(
          sessionStorage.getItem("retention-return") || "null",
        );
        if (
          entry?.user === session.userId &&
          entry.origin === session.homeserver &&
          Date.now() - entry.at < 600000
        )
          return settings(entry.draft);
      } catch {
        /* discard invalid drafts */
      }
    }
    return settings(saved);
  });
  const [view, setView] = useState<"settings" | "preview" | "history">(
    saved.running ? "history" : "settings",
  );
  const [grantRoom, setGrantRoom] = useState("");
  const editRevision = useRef(0);
  const headerRef = useRef<HTMLDivElement>(null);
  function show(page: "settings" | "preview" | "history") {
    setView(page);
    requestAnimationFrame(() =>
      headerRef.current?.scrollIntoView({ block: "nearest" }),
    );
  }
  useEffect(() => {
    const url = new URL(location.href);
    const result = url.searchParams.get("room_auth");
    if (!result) return;
    try {
      const returning = JSON.parse(
        sessionStorage.getItem("cleanup-return") || "null",
      );
      if (
        returning?.user === session.userId &&
        returning.origin === session.homeserver &&
        Date.now() - returning.at < 600000 &&
        typeof returning.roomId === "string" &&
        ["media", "location", "redacted", "time", "event", "replay"].includes(
          returning.kind,
        )
      ) {
        setCleanupKind(returning.kind);
        setReplay(returning.roomId);
      }
    } catch {
      /* Only restore room and mode. Never restore a confirmation. */
    }
    sessionStorage.removeItem("cleanup-return");
    sessionStorage.removeItem("retention-return");
    url.searchParams.delete("room_auth");
    history.replaceState(null, "", url);
    toast(
      result === "ok"
        ? "房间授权成功，请重新预检"
        : result === "permission"
          ? "此账号未加入房间或不具备撤回权限"
          : result === "busy"
            ? "房间正在清理或已有授权"
            : "房间授权未完成，请重试",
      result === "ok" ? "success" : "error",
    );
  }, []);
  const [picker, setPicker] = useState(false);
  const [cleanupKind, setCleanupKind] = useState<CleanupKind>("replay");
  const [replay, setReplay] = useState("");
  const [known, setKnown] = useState<Record<string, Room>>({});
  const [preview, setPreview] = useState<Data | null>(null);
  const [busy, setBusy] = useState("");
  const [error, setError] = useState("");

  const dirty =
    !saved.homeserver ||
    JSON.stringify(settings(saved)) !== JSON.stringify(draft);
  const invalid =
    !Number.isInteger(draft.retentionDays) ||
    draft.retentionDays < 1 ||
    draft.retentionDays >= Math.floor(Date.now() / DAY) ||
    (draft.enabled &&
      (!Number.isInteger(draft.intervalHours) ||
        draft.intervalHours < 1 ||
        draft.intervalHours > 8760)) ||
    (draft.scope === "include" && !draft.rooms.length) ||
    draft.rooms.length > 500;
  const needCred = draft.enabled && !saved.hasCredential;
  const locked = !!busy || saved.running;
  const last = saved.lastResult;
  const counters = saved.running ? saved.liveCounts : last?.counts;
  const prior = saved.previousLocalPurges ?? {};
  const sync = draft.syncRedactions;
  const mode = !sync ? "server" : draft.allowUnsyncedPurge ? "admin" : "strict";
  const modeName = {
    server: "仅清理服务器",
    admin: "管理员清理",
    strict: "全部撤回后清理",
  }[mode];
  const actionText = {
    server: "只删除服务器历史，不发送撤回。客户端可能保留旧消息。",
    admin:
      "管理员无需入房。先同步撤回可处理的消息，其他消息只清理服务器副本，客户端可能继续显示。",
    strict:
      "使用管理员接口或现有房间权限撤回消息。无法全部撤回时保留该房间的服务器历史。",
  }[mode];
  useEffect(() => {
    if (draft.scope === "all") return;
    let live = true;
    for (const id of draft.rooms.slice(0, 6)) {
      if (known[id]?.name) continue;
      admin("room", { room_id: id })
        .then((room) => {
          if (live) setKnown((k) => ({ ...k, [id]: { ...room, room_id: id } }));
        })
        .catch(() => {});
    }
    return () => {
      live = false;
    };
  }, [draft.rooms, draft.scope]);
  function edit(patch: Partial<Settings>) {
    editRevision.current++;
    if (view !== "settings") show("settings");
    setDraft((old) => ({ ...old, ...patch }));
    setPreview(null);
    setError("");
  }
  async function inspect(nextDraft = draft) {
    const revision = editRevision.current;
    setPreview(null);
    setError("");
    setBusy("preview");
    setView("settings");
    try {
      const next = await request("/history-policy/preview", "POST", nextDraft);
      if (revision !== editRevision.current) return;
      setPreview(next);
      show("preview");
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy("");
    }
  }
  const unsynced = preview?.totalUnsynced ?? 0;
  const needsMode = mode === "strict" && unsynced > 0;
  const actionable =
    preview &&
    (preview.truncatedRooms ||
      preview.rooms.some(
        (r: Data) =>
          !(mode === "strict" && r.adminRedaction?.unsynced) &&
          (r.purgeableEvents > 0 ||
            (sync && r.eligibleMessages > (r.adminRedaction?.unsynced ?? 0))),
      ));
  const confirm = (run: boolean) => {
    const full = preview?.truncatedRooms;
    const delegated =
      run && sync ? preview?.rooms.filter((r: Data) => r.moderator).length : 0;
    const extra = [
      draft.redactProfileHistory &&
        "将撤回被替换的昵称、头像和房间资料，保留成员关系与当前状态。",
      draft.redactExpiredShares && "包含已结束的位置共享卡片。",
    ]
      .filter(Boolean)
      .join("");
    const summary = `${modeName} · ${range(draft)}，保留最近 ${draft.retentionDays} 天。${actionText}${extra}${run && unsynced ? "本次预检有 " + unsynced + " 条消息无法同步撤回。" : ""}${draft.enabled ? "定时任务每 " + draft.intervalHours + " 小时执行。" : "定时任务关闭。"}`;
    operate({
      title: run ? (dirty ? "保存并执行清理" : "执行清理") : "保存保留策略",
      danger: run || draft.enabled,
      description: run
        ? `${summary}${delegated ? "预检中有 " + delegated + " 个房间使用已授权的本服房管撤回。" : ""}截止时间为 ${fmtDate(preview?.cutoffTs)}。${full ? "仅预检前 20 个房间，本次将执行全部 " + preview?.totalTargetRooms + " 个目标房间。" : ""}执行时将重新扫描，已发出的撤回无法取消。`
        : summary,
      submitLabel: run ? "确认执行" : "保存策略",
      run: async () => {
        if (dirty) {
          const next = await request("/history-policy", "PUT", {
            ...draft,
            confirm: true,
          });
          update(next);
          setDraft(settings(next));
          notifyAudit();
        }
        if (run) {
          const next = await request("/history-policy/run", "POST", {
            confirm: true,
            background: true,
            review: {
              settings: draft,
              previewAt: preview?.nowTs,
              grantsRevision: preview?.grantsRevision,
            },
          });
          update(next);
          setPreview(null);
          show("history");
          notifyTasks();
        }
      },
    });
  };
  const openReplay = (id: string) => {
    setCleanupKind("replay");
    setReplay(id);
  };
  const roomRows = (rows: Data[], cutoff: number, preview = false) => (
    <RoomRows
      rows={rows}
      cutoff={cutoff}
      prior={prior}
      preview={preview}
      onReplay={openReplay}
      onAuthorize={setGrantRoom}
      onAdd={
        draft.scope === "include"
          ? (id) => {
              if (!draft.rooms.includes(id))
                edit({ rooms: [...draft.rooms, id] });
            }
          : undefined
      }
    />
  );
  const empty = last && idle(last);
  const latest = last?.roomDetails?.length === 1 ? last.roomDetails[0] : null;
  const current = preview?.nowTs ?? Date.now();
  const recent = latest && empty && latest.oldestMessageTs >= last.cutoffTs;
  const dateLabel = (ts: number) =>
    ts
      ? new Date(ts).toLocaleDateString("zh-CN", {
          year: "numeric",
          month: "long",
          day: "numeric",
        })
      : "—";
  return (
    <div className="retention">
      <div className="ret-nav" ref={headerRef}>
        <div role="group" aria-label="消息保留步骤">
          <button
            aria-pressed={view === "settings"}
            onClick={() => show("settings")}
          >
            <span>1</span> 设置策略
          </button>
          <ChevronRight size={14} />
          <button
            disabled={!preview}
            aria-pressed={view === "preview"}
            onClick={() => show("preview")}
          >
            <span>2</span> 核对范围
          </button>
        </div>
        <button
          aria-pressed={view === "history"}
          onClick={() => show("history")}
        >
          <History size={15} />
          {saved.running ? "执行中" : "执行记录"}
        </button>
      </div>
      {view === "history" && (
        <>
          <section className="ret-card ret-summary" aria-live="polite">
            <div className="ret-head">
              <div className="ret-heading">
                <span className="ret-icon">
                  {saved.running ? (
                    <LoaderCircle className="spin" />
                  ) : (
                    <History />
                  )}
                </span>
                <div>
                  <h3>
                    {saved.running
                      ? "正在执行保留策略"
                      : last
                        ? label(last)
                        : "尚未执行消息清理"}
                  </h3>
                  <small>
                    {saved.running
                      ? saved.stage
                      : last
                        ? `${fmtDate(saved.lastRun)} · 耗时 ${fmtDuration(last.durationMs)}`
                        : "先设置保留时间与目标房间，再预检影响范围。"}
                  </small>
                </div>
              </div>
              {saved.running ? (
                <Button
                  kind="danger-soft"
                  onClick={async () => {
                    try {
                      await request("/history-policy/cancel", "POST", {});
                    } catch (e) {
                      setError((e as Error).message);
                    }
                  }}
                >
                  <StopCircle size={15} />
                  停止后续操作
                </Button>
              ) : (
                <Button kind="icon" title="刷新执行状态" onClick={refresh}>
                  <RefreshCw size={15} />
                </Button>
              )}
            </div>
            {saved.running && (
              <progress max={100} value={counters?.percent ?? 0} />
            )}
            {counters && (
              <div className="ret-metrics">
                {[
                  ["已检查房间", counters.processed],
                  ["提交撤回", counters.redactedEvents ?? 0],
                  ["核验撤回", counters.verifiedRedactions],
                  ["无法同步", counters.unsyncedEvents],
                  [
                    "本机清理",
                    counters.eventsCountKnown
                      ? counters.purgedEvents
                      : undefined,
                  ],
                  ["失败房间", counters.failedRooms],
                ].map(([title, value]) => (
                  <div key={title}>
                    <small>{title}</small>
                    <b>{fmt(value)}</b>
                  </div>
                ))}
              </div>
            )}
            {!saved.running && counters?.verifiedPurgedEvents > 0 && (
              <small>
                已回读服务器时间线，确认清理范围内{" "}
                {fmt(counters.verifiedPurgedEvents)} 条本机记录已移除。
              </small>
            )}
            {!saved.running && recent && (
              <div className="ret-help">
                <div>
                  <b>{latest.roomName || "目标房间"} · 未发送撤回</b>
                  <p>
                    清理截止为 {dateLabel(last.cutoffTs)}，本机最早消息是{" "}
                    {dateLabel(latest.oldestMessageTs)}。
                    {prior[latest.roomId] > 0
                      ? `最近记录中有 ${fmt(prior[latest.roomId])} 条事件仅从本机删除。再次运行无法自动找回原事件 ID。`
                      : "当前时间线没有更早的消息。"}
                  </p>
                </div>
                <Button onClick={() => openReplay(latest.roomId)}>
                  <Send size={14} />
                  补发撤回
                </Button>
              </div>
            )}
            {!saved.running && last?.error && <ErrorBox error={last.error} />}
            {saved.running && roomRows(counters?.items ?? [], 0)}
            {!saved.running && last?.roomDetails?.length > 0 && (
              <details className="ret-disclosure">
                <summary>
                  查看上次执行明细 · {last.roomDetails.length} 个房间
                </summary>
                {roomRows(last.roomDetails, last.cutoffTs)}
              </details>
            )}
          </section>
          {saved.history?.length > (last ? 1 : 0) && (
            <section className="ret-card">
              <h3>
                <Clock3 size={17} />
                最近执行
              </h3>
              {saved.history.slice(last ? 1 : 0).map((h: Data, i: number) => (
                <details key={h.at || i} className="ret-disclosure">
                  <summary>
                    <span>{fmtDate(h.at)}</span>
                    <span>{label(h)}</span>
                    <small>
                      提交 {fmt(h.counts?.redactedEvents ?? 0)} · 本机{" "}
                      {fmt(h.counts?.purgedEvents)} · 失败{" "}
                      {fmt(h.counts?.failedRooms)}
                    </small>
                  </summary>
                  <small>
                    截止 {fmtDate(h.cutoffTs)} · {fmtDuration(h.durationMs)} ·{" "}
                    {h.credentialType}
                  </small>
                  {roomRows(h.roomDetails || [], h.cutoffTs)}
                  <ErrorBox error={h.error} />
                  <details>
                    <summary>原始报告</summary>
                    <JsonView value={h} />
                  </details>
                </details>
              ))}
            </section>
          )}
        </>
      )}
      {view === "settings" && (
        <>
          <div className="ret-grid">
            <section className="ret-card ret-options">
              <div className="ret-head">
                <h3>
                  <CalendarClock size={17} />
                  时间与房间
                </h3>
                <Badge tone={dirty ? "amber" : ""}>
                  {dirty ? "尚未保存" : "已保存"}
                </Badge>
              </div>
              <fieldset disabled={locked}>
                <div className="ret-pair">
                  <label htmlFor="days">
                    <b>保留时间</b>
                    <small>
                      仅处理{" "}
                      {draft.retentionDays > 0
                        ? dateLabel(current - draft.retentionDays * DAY)
                        : "—"}{" "}
                      之前的消息
                    </small>
                  </label>
                  <div className="ret-unit">
                    <input
                      id="days"
                      type="number"
                      min={1}
                      value={draft.retentionDays || ""}
                      onChange={(e) =>
                        edit({ retentionDays: Number(e.target.value) })
                      }
                    />
                    天
                  </div>
                </div>
                <div className="ret-preset">
                  {[7, 14, 30, 60, 90, 180].map((n) => (
                    <button
                      type="button"
                      key={n}
                      aria-pressed={n === draft.retentionDays}
                      onClick={() => edit({ retentionDays: n })}
                    >
                      {n} 天
                    </button>
                  ))}
                </div>
                <b className="ret-border">应用范围</b>
                <div className="ret-segments">
                  {(Object.keys(options) as Scope[]).map((key) => (
                    <button
                      type="button"
                      key={key}
                      aria-pressed={draft.scope === key}
                      onClick={() => {
                        if (draft.scope !== key)
                          edit({ scope: key, rooms: [] });
                      }}
                    >
                      {options[key]}
                    </button>
                  ))}
                </div>
                {draft.scope !== "all" && (
                  <div className="ret-selected">
                    <div className="ret-head">
                      <small>{range(draft)}</small>
                      <Button kind="text" onClick={() => setPicker(true)}>
                        <Plus size={15} />
                        选择房间
                      </Button>
                    </div>
                    {draft.rooms.map((id) => (
                      <div className="ret-room" key={id}>
                        <Avatar
                          homeserver={session.homeserver}
                          name={known[id]?.name || id}
                          mxc={known[id]?.avatar_url || known[id]?.avatar}
                        />
                        <div>
                          <b>{known[id]?.name || "房间"}</b>
                          <small title={id}>{id}</small>
                        </div>
                        {draft.scope === "include" && (
                          <Button
                            kind="text"
                            onClick={() => setGrantRoom(id)}
                            title="查看房间权限和房管授权"
                          >
                            <ShieldCheck size={15} />
                            授权
                          </Button>
                        )}
                        <Button
                          title="补发历史撤回"
                          kind="icon"
                          onClick={() => openReplay(id)}
                        >
                          <Send size={15} />
                        </Button>
                        <Button
                          title="移除房间"
                          kind="icon"
                          onClick={() =>
                            edit({ rooms: draft.rooms.filter((v) => v !== id) })
                          }
                        >
                          <X size={15} />
                        </Button>
                      </div>
                    ))}
                  </div>
                )}
                {draft.scope === "exclude" && !draft.rooms.length && (
                  <div className="notice warning">
                    尚未排除任何房间，将处理全部房间。
                  </div>
                )}
                <label className="ret-pair ret-border">
                  <span>
                    <b>包含本地用户的消息</b>
                    <small>关闭时只处理联邦用户发送的消息。</small>
                  </span>
                  <input
                    type="checkbox"
                    role="switch"
                    checked={draft.deleteLocalEvents}
                    onChange={(e) =>
                      edit({ deleteLocalEvents: e.target.checked })
                    }
                  />
                </label>
                {sync && (
                  <>
                    <label className="ret-pair ret-border">
                      <span>
                        <b>撤回过期的历史资料</b>
                        <small>
                          清除被替换的成员昵称、头像、房间名称与主题。保留当前资料、成员关系和时间。
                        </small>
                      </span>
                      <input
                        type="checkbox"
                        role="switch"
                        checked={draft.redactProfileHistory}
                        onChange={(e) =>
                          edit({ redactProfileHistory: e.target.checked })
                        }
                      />
                    </label>
                    <label className="ret-pair">
                      <span>
                        <b>撤回已结束的位置共享卡片</b>
                        <small>
                          定位和坐标更新随消息处理。保留仍在共享或无法判定是否结束的卡片。
                        </small>
                      </span>
                      <input
                        type="checkbox"
                        role="switch"
                        checked={draft.redactExpiredShares}
                        onChange={(e) =>
                          edit({ redactExpiredShares: e.target.checked })
                        }
                      />
                    </label>
                  </>
                )}
                {sync && (
                  <small className="ret-explain">
                    服务器管理员无需入房。需要撤回联邦或已离房成员的消息时，可由本服房管为对应房间授权。
                  </small>
                )}
              </fieldset>
            </section>
            <div className="ret-side">
              <section className="ret-card ret-method">
                <h3>
                  <Layers3 size={17} />
                  清理方式
                </h3>
                <div role="group" aria-label="清理方式">
                  {(
                    [
                      [
                        "admin",
                        "管理员清理",
                        "能撤回的先撤回，其余只清理服务器副本。",
                      ],
                      [
                        "strict",
                        "全部撤回后清理",
                        "无法全部撤回时保留该房间的历史。",
                      ],
                      [
                        "server",
                        "仅清理服务器",
                        "不发撤回通知。已同步的设备可能保留原文。",
                      ],
                    ] as const
                  ).map(([key, title, hint]) => (
                    <button
                      type="button"
                      key={key}
                      disabled={locked}
                      aria-pressed={mode === key}
                      onClick={() =>
                        edit({
                          syncRedactions: key !== "server",
                          allowUnsyncedPurge: key === "admin",
                          ...(key === "server"
                            ? {
                                redactProfileHistory: false,
                                redactExpiredShares: false,
                              }
                            : {}),
                        })
                      }
                    >
                      <i />
                      <span>
                        <b>{title}</b>
                        <small>{hint}</small>
                      </span>
                    </button>
                  ))}
                </div>
              </section>
              <section className="ret-card">
                <b>已撤回记录 · 服务器原生清理</b>
                <small>
                  随保留周期清理已撤回的原消息和过期撤回通知。执行后回读时间线核验。新撤回通知会保留供设备同步，客户端缓存可能仍显示占位。
                </small>
              </section>
              <section className="ret-card">
                <div className="ret-head">
                  <h3>
                    <CalendarClock size={17} />
                    自动执行
                  </h3>
                  <input
                    type="checkbox"
                    role="switch"
                    aria-label="启用定时自动清理"
                    disabled={locked}
                    checked={draft.enabled}
                    onChange={(e) =>
                      edit({
                        enabled: e.target.checked,
                        intervalHours: draft.intervalHours || 24,
                      })
                    }
                  />
                </div>
                {draft.enabled ? (
                  <label className="ret-pair">
                    每隔
                    <div className="ret-unit">
                      <input
                        type="number"
                        min={1}
                        max={8760}
                        value={draft.intervalHours || ""}
                        disabled={locked}
                        onChange={(e) =>
                          edit({ intervalHours: Number(e.target.value) })
                        }
                      />
                      小时
                    </div>
                  </label>
                ) : (
                  <small>仅手动执行，保存策略不会立即清理。</small>
                )}
                {draft.enabled && !dirty && (
                  <small>下次执行 {fmtDate(saved.nextRun)}</small>
                )}
                <div className="ret-heading ret-border">
                  <ShieldCheck size={18} />
                  <div>
                    <b>
                      {saved.hasCredential
                        ? saved.credentialType === "oauth"
                          ? "OIDC 后台凭据"
                          : "独立后台令牌"
                        : "使用当前管理员会话"}
                    </b>
                    <small>
                      {saved.hasCredential
                        ? saved.owner || "已授权"
                        : session.userId}
                    </small>
                  </div>
                </div>
                {needCred && (
                  <ErrorBox error="自动执行需要后台凭据，请先授权。" />
                )}
                <Button
                  kind="text"
                  onClick={() => navigate("media", "lifecycle")}
                >
                  {saved.hasCredential ? "管理后台凭据" : "配置后台凭据"}
                  <ArrowRight size={14} />
                </Button>
              </section>
            </div>
          </div>
          <ErrorBox error={error} />
          {invalid && (
            <ErrorBox error="请填写有效的保留天数、间隔和房间范围。指定房间时至少选择一个房间。" />
          )}
          <div className="ret-card ret-actions">
            <span>
              {range(draft)} · {draft.retentionDays || "—"} 天 · {modeName}
            </span>
            {dirty && saved.homeserver && (
              <Button
                disabled={locked}
                kind="text"
                onClick={() => edit(settings(saved))}
              >
                <RotateCcw size={14} />
                还原
              </Button>
            )}
            <Button
              disabled={!dirty || invalid || needCred || locked}
              onClick={() => confirm(false)}
            >
              <Save size={15} />
              保存策略
            </Button>
            <Button
              kind={preview ? "" : "primary"}
              disabled={locked || invalid}
              onClick={() => inspect()}
            >
              {busy ? (
                <LoaderCircle className="spin" size={15} />
              ) : (
                <ScanSearch size={16} />
              )}
              {busy ? "扫描中…" : preview ? "重新预检" : "预检清理范围"}
            </Button>
          </div>
        </>
      )}
      {view === "preview" && preview && (
        <section className="ret-card ret-review">
          <div className="ret-head">
            <h3>
              <ScanSearch size={17} />
              预检结果 · {modeName}
            </h3>
            <Badge>只读预览</Badge>
          </div>
          <div className="ret-metrics">
            {[
              ["已检查房间", preview.inspectedRooms],
              ["目标房间", preview.totalTargetRooms],
              [
                "可发起撤回",
                sync
                  ? preview.rooms.reduce(
                      (sum: number, r: Data) =>
                        sum +
                        (mode === "strict" && r.adminRedaction?.unsynced
                          ? 0
                          : r.eligibleMessages -
                            (r.adminRedaction?.unsynced ?? 0)),
                      0,
                    )
                  : 0,
              ],
              ["无法同步", sync ? unsynced : 0],
              ["预计本机清理", preview.totalPurgeableEvents],
            ].map(([name, n]) => (
              <div key={name}>
                <small>{name}</small>
                <b>{fmt(n)}</b>
              </div>
            ))}
          </div>
          <small>
            截止 {fmtDate(preview.cutoffTs)} · 10 分钟内有效 ·
            执行时按该截止时间重新扫描
          </small>
          <div className="muted">
            {preview.credentialType === "session"
              ? "当前登录账号"
              : "后台授权账号"}{" "}
            · {preview.executor || "身份待核实"}
          </div>
          {sync &&
            preview.rooms.some(
              (r: Data) =>
                !r.moderator && !r.adminRedaction && r.executorJoined == null,
            ) && (
              <div className="notice warning">
                无法核实执行账号的房间状态，撤回将由服务器判定权限。仅清理服务器无需房间权限。
              </div>
            )}
          {(draft.redactProfileHistory || draft.redactExpiredShares) && (
            <small className="ret-explain">
              匹配范围包含 {fmt(preview.totalProfileEvents ?? 0)} 条旧资料和{" "}
              {fmt(
                preview.rooms.reduce(
                  (n: number, r: Data) => n + (r.locationHistory?.matched || 0),
                  0,
                ),
              )}{" "}
              条位置事件。撤回后部分客户端仍会显示占位。
            </small>
          )}
          {unsynced > 0 && (
            <div className="ret-help">
              <div>
                <b>{fmt(unsynced)} 条消息无法通过管理员接口同步撤回</b>
                <p>
                  {needsMode
                    ? "可在下方房间明细授权本服房管后重新预检，或选择管理员清理，仅清理可删除的本机记录。房间状态事件会保留。"
                    : "仅清理安全边界之前的服务器副本，相关客户端可能继续显示原消息。"}
                </p>
              </div>
              {needsMode && (
                <Button
                  disabled={locked}
                  onClick={() => {
                    const next = { ...draft, allowUnsyncedPurge: true };
                    setDraft(next);
                    void inspect(next);
                  }}
                >
                  改用管理员清理并重新预检
                </Button>
              )}
            </div>
          )}
          {preview.truncatedRooms && (
            <div className="notice warning">
              以上数量只统计前 20 个房间。执行将覆盖全部{" "}
              {preview.totalTargetRooms} 个目标房间。
            </div>
          )}
          {preview.anyEligibleTruncated && (
            <ErrorBox error="部分房间未能读取，预检数量不完整。" />
          )}
          {roomRows(preview.rooms, preview.cutoffTs, true)}
          <div className="ret-actions ret-border">
            <Button disabled={locked} onClick={() => show("settings")}>
              修改策略
            </Button>
            <Button kind="text" disabled={locked} onClick={() => inspect()}>
              重新预检
            </Button>
            <span>
              {!actionable
                ? "当前没有可执行的清理操作。"
                : "已发出的撤回和服务器清理无法取消。"}
            </span>
            <Button
              kind="danger"
              disabled={locked || invalid || needCred || !actionable}
              onClick={() => confirm(true)}
            >
              <Play size={14} />
              {dirty ? "保存并执行" : "确认执行"}
            </Button>
          </div>
        </section>
      )}
      {grantRoom && (
        <RoomModerator
          roomId={grantRoom}
          close={() => setGrantRoom("")}
          changed={() => {
            editRevision.current++;
            setPreview(null);
            show("settings");
          }}
          beforeRedirect={() => {
            sessionStorage.removeItem("cleanup-return");
            sessionStorage.setItem(
              "retention-return",
              JSON.stringify({
                draft,
                user: session.userId,
                origin: session.homeserver,
                at: Date.now(),
              }),
            );
          }}
        />
      )}
      {picker && (
        <RoomPicker
          initial={draft.rooms}
          session={session}
          close={() => setPicker(false)}
          done={(rooms, list) => {
            setKnown((k) => ({
              ...k,
              ...Object.fromEntries(list.map((r) => [r.room_id, r])),
            }));
            edit({ rooms });
            setPicker(false);
          }}
        />
      )}
      {replay && (
        <Modal
          title={cleanupKind === "replay" ? "补发历史撤回" : "房间消息清理"}
          onClose={() => setReplay("")}
        >
          <div className="modal-body">
            <code>{replay}</code>
            <RoomCleanup
              key={replay}
              roomId={replay}
              session={session}
              initialKind={cleanupKind}
              onStart={refresh}
            />
          </div>
        </Modal>
      )}
    </div>
  );
}
