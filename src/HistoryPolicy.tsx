import { useEffect, useState } from "react";
import {
  AlertCircle,
  Check,
  CheckCircle2,
  Eye,
  KeyRound,
  LoaderCircle,
  MessageSquareOff,
  MinusCircle,
  Play,
  Plus,
  Save,
  Search,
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
  openActivityDrawer,
  request,
  toast,
  type Data,
  type Session,
} from "./api";
import { Badge, Button, ErrorBox, JsonView, Loading, Panel, useLoad } from "./ui";
import type { Operate } from "./UsersRooms";

const SCOPE_OPTIONS: {
  value: "all" | "include" | "exclude";
  title: string;
  desc: string;
}[] = [
  {
    value: "all",
    title: "全服务器房间",
    desc: "清理服务器上所有房间的过期消息",
  },
  {
    value: "include",
    title: "仅指定房间",
    desc: "只清理下方列表中的房间历史",
  },
  {
    value: "exclude",
    title: "排除指定房间",
    desc: "清理全服房间，但跳过下方保护列表",
  },
];

const RETENTION_PRESETS = [1, 3, 7, 14, 30, 90, 180, 365];

function isValidRoomId(id: string): boolean {
  if (!id.startsWith("!") || id.length < 2 || id.length > 255) return false;
  if (/[\s/\\?#%]/.test(id)) return false;
  const body = id.slice(1);
  if (body.includes(":")) {
    const idx = body.indexOf(":");
    return idx > 0 && idx < body.length - 1;
  }
  return body.length > 0;
}

function scopeSummary(scope: string, rooms: string[]) {
  if (scope === "include") return `仅 ${rooms.length} 个指定房间`;
  if (scope === "exclude")
    return rooms.length
      ? `全服房间（排除 ${rooms.length} 个）`
      : "全服房间（暂未排除）";
  return "全服务器房间";
}

export function HistoryPolicyPanel({
  operate,
  navigate,
}: {
  operate: Operate;
  session: Session;
  navigate: (page: string, subtab?: string) => void;
}) {
  const result = useLoad(() => request("/history-policy"));
  const [live, setLive] = useState<Data | null>(null);
  const [nowMs, setNowMs] = useState(() => Date.now());
  const [cancelBusy, setCancelBusy] = useState(false);
  const [cancelError, setCancelError] = useState("");

  useEffect(() => {
    if (result.data) setLive(result.data);
  }, [result.data]);

  const current = live || result.data;

  useEffect(() => {
    if (!current?.running) return;
    let active = true;
    const pollTimer = setInterval(async () => {
      try {
        const fresh = await request("/history-policy");
        if (active) {
          setLive(fresh);
          if (!fresh.running) {
            notifyTasks();
            notifyAudit();
            const last = fresh.lastResult;
            toast(
              last?.ok
                ? last.counts?.eventsCountKnown
                  ? `已提交撤回 ${last.counts.redactedEvents ?? 0} 条，本机清理 ${(last.counts.purgedEvents ?? 0).toLocaleString()} 条事件（${last.counts.purgedRooms ?? 0} 个房间）`
                  : `已提交撤回 ${last.counts?.redactedEvents ?? 0} 条，处理 ${last.counts?.processed ?? 0} 个房间`
                : last?.canceled
                  ? "消息历史清理已停止"
                  : "消息历史清理未全部完成，请查看详情",
              last?.ok ? "success" : "error",
            );
          }
        }
      } catch {
        // Ignore transient poll errors while task runs in background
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
  const liveTotal = Number(liveCounts?.totalRooms || 0);
  const liveProcessed = Number(liveCounts?.processed || 0);
  const livePercent =
    typeof liveCounts?.percent === "number"
      ? liveCounts.percent
      : liveTotal > 0
        ? Math.min(100, Math.round((liveProcessed * 100) / liveTotal))
        : 0;
  const liveItems: Data[] = Array.isArray(liveCounts?.items)
    ? liveCounts.items
    : [];

  return (
    <>
      {current?.running && (
        <div className="progress-card" role="status">
          <div className="progress-card-head">
            <div className="progress-card-title">
              <LoaderCircle size={18} className="spin" />
              <div>
                <strong>
                  消息历史保留清理正在后台运行
                  <Badge tone="amber">已运行 {elapsedSeconds} 秒</Badge>
                  {liveTotal > 0 && (
                    <Badge tone="indigo">{livePercent}%</Badge>
                  )}
                </strong>
                <span>{current.stage || "正在扫描并清理过期消息…"}</span>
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
                    await request("/history-policy/cancel", "POST", {});
                    toast("已发出停止消息历史清理信号", "info");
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
                className={`progress-fill ${liveTotal > 0 ? "running" : "indeterminate"}`}
                style={{ width: `${liveTotal > 0 ? livePercent : 38}%` }}
              />
            </div>
            <span className="progress-pct num">
              {liveTotal > 0 ? `${livePercent}%` : "扫描中"}
            </span>
          </div>

          <div className="progress-stats">
            <span className="progress-stat-chip">
              <span>房间进度</span>
              <strong>
                {liveProcessed} / {liveTotal || "…"}
              </strong>
            </span>
            <span className="progress-stat-chip accent">
              <span>提交撤回 / 本机清理</span>
              <strong>
                {(liveCounts?.redactedEvents ?? 0).toLocaleString()} / {(liveCounts?.purgedEvents ?? 0).toLocaleString()} 条
              </strong>
            </span>
            <span className="progress-stat-chip ok">
              <span>已清理房间</span>
              <strong>{liveCounts?.purgedRooms ?? 0}</strong>
            </span>
            <span className="progress-stat-chip">
              <span>无过期跳过</span>
              <strong>{liveCounts?.skippedRooms ?? 0}</strong>
            </span>
            {(liveCounts?.excludedRooms ?? 0) > 0 && (
              <span className="progress-stat-chip">
                <span>已排除</span>
                <strong>{liveCounts.excludedRooms}</strong>
              </span>
            )}
            {(liveCounts?.failedRooms ?? 0) > 0 && (
              <span className="progress-stat-chip err">
                <span>失败</span>
                <strong>{liveCounts.failedRooms}</strong>
              </span>
            )}
          </div>

          {liveItems.length > 0 && (
            <div className="live-items-wrap">
              <div className="live-items-head">
                <strong>实时清理条目</strong>
                <span className="num">最近 {liveItems.length} 个房间</span>
              </div>
              <div className="live-items-list">
                {liveItems.map((item, idx) => (
                  <div
                    className={`live-item-row ${item.status || ""}`}
                    key={`${item.roomId}-${idx}`}
                  >
                    <span className="live-item-icon">
                      {item.status === "running" ? (
                        <LoaderCircle size={14} className="spin" />
                      ) : (item.status === "purged" || item.status === "redacted") ? (
                        <CheckCircle2 size={14} />
                      ) : item.status === "failed" ? (
                        <AlertCircle size={14} />
                      ) : (
                        <MinusCircle size={14} />
                      )}
                    </span>
                    <div className="live-item-main">
                      <strong title={item.roomName || item.roomId}>
                        {item.roomName || "未命名房间"}
                      </strong>
                      <code title={item.roomId}>{item.roomId}</code>
                      {item.reason && (
                        <span className="live-item-note">{item.reason}</span>
                      )}
                      {item.error && (
                        <span className="live-item-err">{item.error}</span>
                      )}
                    </div>
                    <div className="live-item-meta">
                      {item.status === "running" ? (
                        <Badge tone="amber">清理中…</Badge>
                      ) : item.status === "failed" ? (
                        <Badge tone="red">失败</Badge>
                      ) : (item.status === "purged" || item.status === "redacted") ? (
                        <Badge tone="green">
                          {typeof item.purgedEvents === "number"
                            ? `撤回 ${item.redactedEvents ?? 0} · 本机 ${item.purgedEvents.toLocaleString()}`
                            : "已清理"}
                        </Badge>
                      ) : (
                        <Badge>已跳过</Badge>
                      )}
                      {typeof item.durationMs === "number" && (
                        <span>{fmtDuration(item.durationMs)}</span>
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
          <HistoryPolicyForm
            key={JSON.stringify([
              current.enabled,
              current.retentionDays,
              current.intervalHours,
              current.scope,
              current.rooms,
              current.deleteLocalEvents,
              current.syncRedactions,
              current.hasCredential,
              current.credentialType,
            ])}
            value={current}
            onUpdate={(next) => setLive(next)}
            reload={() => result.reload()}
            operate={operate}
            navigate={navigate}
          />
        )
      )}
    </>
  );
}

function HistoryPolicyForm({
  value,
  onUpdate,
  reload,
  operate,
  navigate,
}: {
  value: Data;
  onUpdate: (next: Data) => void;
  reload: () => void;
  operate: Operate;
  navigate: (page: string, subtab?: string) => void;
}) {
  const [enabled, setEnabled] = useState<boolean>(Boolean(value.enabled));
  const [retentionDays, setRetentionDays] = useState<number | "">(
    value.retentionDays ?? 90,
  );
  const [intervalHours, setIntervalHours] = useState<number | "">(
    value.intervalHours ?? 24,
  );
  const [scope, setScope] = useState<"all" | "include" | "exclude">(
    value.scope || "all",
  );
  const [rooms, setRooms] = useState<string[]>(value.rooms || []);
  const [deleteLocalEvents, setDeleteLocalEvents] = useState<boolean>(
    value.deleteLocalEvents !== false,
  );
  const [syncRedactions, setSyncRedactions] = useState(value.syncRedactions !== false);
  const delivery = syncRedactions
    ? "将向客户端和联邦房间发送撤回，核验成功后再清理本机历史。"
    : "仅清理本机历史，客户端可能继续显示原消息。";
  const [manualId, setManualId] = useState("");
  const [manualError, setManualError] = useState("");
  const [roomSearch, setRoomSearch] = useState("");
  const [roomMatches, setRoomMatches] = useState<Data[]>([]);
  const [roomNames, setRoomNames] = useState<Record<string, string>>({});
  const [roomVersions, setRoomVersions] = useState<Record<string, string>>({});
  const [searching, setSearching] = useState(false);
  const [searchedOnce, setSearchedOnce] = useState(false);
  const [preview, setPreview] = useState<Data | null>(null);
  const [previewBusy, setPreviewBusy] = useState(false);
  const [previewError, setPreviewError] = useState("");

  useEffect(() => {
    setPreview(null);
    setPreviewError("");
  }, [retentionDays, scope, rooms, deleteLocalEvents, syncRedactions]);

  const runPreview = async () => {
    setPreviewBusy(true);
    setPreviewError("");
    try {
      const res = await request("/history-policy/preview", "POST", {
        enabled: false,
        retentionDays: Number(retentionDays),
        intervalHours: Number(intervalHours || 24),
        scope,
        rooms,
        deleteLocalEvents,
        syncRedactions,
      });
      setPreview(res);
    } catch (e) {
      setPreviewError((e as Error).message);
    } finally {
      setPreviewBusy(false);
    }
  };

  const searchRooms = async (term: string) => {
    setSearching(true);
    try {
      const res = await request("/rooms", "POST", {
        from: 0,
        search: term,
        order_by: "joined_members",
        dir: "b",
      });
      const list = res.rooms || [];
      setRoomMatches(list);
      setSearchedOnce(true);
      setRoomNames((prev) => {
        const next = { ...prev };
        for (const r of list) {
          if (r.room_id && r.name) next[r.room_id] = r.name;
        }
        return next;
      });
      setRoomVersions((prev) => {
        const next = { ...prev };
        for (const r of list) {
          if (r.room_id && r.version) next[r.room_id] = String(r.version);
        }
        return next;
      });
    } catch {
      setRoomMatches([]);
      setSearchedOnce(true);
    } finally {
      setSearching(false);
    }
  };

  useEffect(() => {
    if (scope !== "all" && !searchedOnce) {
      void searchRooms("");
    }
  }, [scope]);

  const toggleRoom = (roomId: string, name?: string, version?: string) => {
    if (name) setRoomNames((prev) => ({ ...prev, [roomId]: name }));
    if (version) setRoomVersions((prev) => ({ ...prev, [roomId]: version }));
    setRooms((prev) =>
      prev.includes(roomId)
        ? prev.filter((id) => id !== roomId)
        : [...prev, roomId],
    );
  };

  const addManualRoom = async () => {
    setManualError("");
    const id = manualId.trim();
    if (!id) return;
    if (!isValidRoomId(id)) {
      setManualError(
        "请输入有效的房间 ID（支持 Matrix v12 新版格式 !yB1w4A... 与传统格式 !abcdef:example.com）",
      );
      return;
    }
    if (!rooms.includes(id)) {
      setRooms((prev) => [...prev, id]);
    }
    setManualId("");
    try {
      const details = await admin("room", { room_id: id });
      if (details?.name) {
        setRoomNames((prev) => ({ ...prev, [id]: details.name }));
      }
      if (details?.version) {
        setRoomVersions((prev) => ({ ...prev, [id]: String(details.version) }));
      }
    } catch {
      // Room may be unknown or transient error; keep added ID so admin can still exclude/configure it.
    }
  };

  const credentialType =
    value.credentialType || (value.hasCredential ? "token" : "none");
  const hasSavedPolicy = Boolean(value.homeserver);
  const missingIncludeRooms = scope === "include" && rooms.length === 0;
  const needsCredential = enabled && !value.hasCredential;
  const isDirty =
    !hasSavedPolicy ||
    enabled !== Boolean(value.enabled) ||
    Number(retentionDays) !== Number(value.retentionDays ?? 90) ||
    Number(intervalHours) !== Number(value.intervalHours ?? 24) ||
    scope !== (value.scope || "all") ||
    syncRedactions !== (value.syncRedactions !== false) ||
    deleteLocalEvents !== (value.deleteLocalEvents !== false) ||
    JSON.stringify(rooms) !== JSON.stringify(value.rooms || []);
  const previewCutoffTs =
    typeof retentionDays === "number" && retentionDays >= 1
      ? Date.now() - retentionDays * 86_400_000
      : null;

  return (
    <div className="policy-grid">
      <Panel
        title="消息历史保留策略"
        subtitle="定期清理超过保留天数的历史聊天消息，始终保留房间状态事件"
        action={
          <Badge
            tone={
              value.running
                ? "amber"
                : value.enabled
                  ? value.lastResult?.ok === false
                    ? "red"
                    : "green"
                  : ""
            }
          >
            {value.running
              ? "后台清理中"
              : value.enabled
                ? value.lastResult?.ok === false
                  ? "最近执行有异常"
                  : "已启用"
                : "未启用"}
          </Badge>
        }
      >
        <form
          onSubmit={(e) => {
            e.preventDefault();
            operate({
              title: "保存消息历史保留策略",
              description: enabled
                ? `启用定时清理：保留最近 ${retentionDays} 天消息，作用范围「${scopeSummary(scope, rooms)}」，${deleteLocalEvents ? "包含本地与远端用户消息" : "仅清理远端联邦消息"}，每 ${intervalHours} 小时执行一次。${delivery}清理不可逆，请确认。`
                : `保存配置（暂停自动定时清理）：保留 ${retentionDays} 天，范围「${scopeSummary(scope, rooms)}」。${delivery}保存后仍可手动点击「立即执行（后台）」。`,
              danger: enabled,
              run: async () => {
                const saved = await request("/history-policy", "PUT", {
                  enabled,
                  retentionDays: Number(retentionDays),
                  intervalHours: Number(intervalHours),
                  scope,
                  rooms,
                  deleteLocalEvents,
                  syncRedactions,
                  confirm: true,
                });
                onUpdate(saved);
                toast("消息历史保留策略已保存", "success");
                return saved;
              },
              onDone: reload,
            });
          }}
        >
          <div className="panel-body">
            <label className="switch-row">
              <span>
                <strong>启用定时自动清理</strong>
                <small>按周期自动清理超过保留期限的房间历史消息</small>
              </span>
              <input
                type="checkbox"
                role="switch"
                checked={enabled}
                onChange={(e) => setEnabled(e.target.checked)}
              />
            </label>

            <div className="form-grid">
              <label className="field">
                <span>消息保留周期（天）</span>
                <input
                  type="number"
                  min={1}
                  step="1"
                  required
                  value={retentionDays}
                  onChange={(e) =>
                    setRetentionDays(
                      e.target.value === "" ? "" : Number(e.target.value),
                    )
                  }
                />
                <div className="preset-chips">
                  {RETENTION_PRESETS.map((d) => (
                    <button
                      type="button"
                      key={d}
                      className={Number(retentionDays) === d ? "active" : ""}
                      onClick={() => setRetentionDays(d)}
                    >
                      {d} 天
                    </button>
                  ))}
                </div>
                {previewCutoffTs && (
                  <small className="num">
                    按当前设置，将清理早于{" "}
                    <strong>{fmtDate(previewCutoffTs)}</strong> 的历史消息，保留近{" "}
                    {retentionDays} 天内的消息。
                  </small>
                )}
              </label>

              <label className="field">
                <span>定时执行间隔（小时）</span>
                <input
                  type="number"
                  min={1}
                  max={8760}
                  step="1"
                  required
                  value={intervalHours}
                  onChange={(e) =>
                    setIntervalHours(
                      e.target.value === "" ? "" : Number(e.target.value),
                    )
                  }
                />
                <small>定时调度周期（1–8760 小时），默认每 24 小时执行一次</small>
              </label>
            </div>

            <div className="field">
              <span>生效房间范围</span>
              <div className="scope-selector" role="radiogroup">
                {SCOPE_OPTIONS.map((opt) => (
                  <button
                    type="button"
                    key={opt.value}
                    role="radio"
                    aria-checked={scope === opt.value}
                    className={`scope-option ${scope === opt.value ? "active" : ""}`}
                    onClick={() => setScope(opt.value)}
                  >
                    <strong>{opt.title}</strong>
                    <small>{opt.desc}</small>
                  </button>
                ))}
              </div>
            </div>

            {scope !== "all" && (
              <div className="room-picker">
                <div className="room-picker-head">
                  <strong>
                    {scope === "include"
                      ? `目标房间列表（仅清理以下 ${rooms.length} 个房间）`
                      : `排除保护列表（跳过以下 ${rooms.length} 个房间）`}
                  </strong>
                  {rooms.length > 0 && (
                    <Button kind="text" onClick={() => setRooms([])}>
                      清空列表
                    </Button>
                  )}
                </div>

                {rooms.length > 0 ? (
                  <div className="room-chip-list">
                    {rooms.map((id) => (
                      <span className="room-chip" key={id}>
                        <span className="room-chip-text">
                          {roomNames[id] && <strong>{roomNames[id]}</strong>}
                          {roomVersions[id] && (
                            <Badge>v{roomVersions[id]}</Badge>
                          )}
                          <code title={id}>{id}</code>
                        </span>
                        <button
                          type="button"
                          aria-label={`移除房间 ${id}`}
                          onClick={() => toggleRoom(id)}
                        >
                          <X size={13} />
                        </button>
                      </span>
                    ))}
                  </div>
                ) : (
                  <p className="muted room-picker-empty">
                    {scope === "include"
                      ? "请从下方搜索选择房间，或手动粘贴房间 ID（支持 Matrix v12 新版 !id 与传统 !id:server）。"
                      : "暂未添加排除房间；添加后这些房间的历史消息将不会被定时清理。"}
                  </p>
                )}

                <div className="room-picker-inputs">
                  <div className="room-manual-row">
                    <input
                      aria-label="手动添加房间 ID"
                      placeholder="手动输入房间 ID，支持新版 v12（!yB1w4A...）或传统格式（!id:server）"
                      value={manualId}
                      onChange={(e) => {
                        setManualId(e.target.value);
                        setManualError("");
                      }}
                      onKeyDown={(e) => {
                        if (e.key === "Enter") {
                          e.preventDefault();
                          void addManualRoom();
                        }
                      }}
                    />
                    <Button onClick={() => void addManualRoom()}>
                      <Plus size={14} />
                      添加 ID
                    </Button>
                  </div>
                  {manualError && <small className="room-error">{manualError}</small>}

                  <div className="room-manual-row">
                    <div className="search room-picker-search">
                      <Search size={14} />
                      <input
                        aria-label="搜索服务器房间"
                        placeholder="按房间名称、别名或完整/部分房间 ID（支持 v12）查找…"
                        value={roomSearch}
                        onChange={(e) => setRoomSearch(e.target.value)}
                        onKeyDown={(e) => {
                          if (e.key === "Enter") {
                            e.preventDefault();
                            void searchRooms(roomSearch);
                          }
                        }}
                      />
                    </div>
                    <Button
                      disabled={searching}
                      onClick={() => void searchRooms(roomSearch)}
                    >
                      {searching ? (
                        <LoaderCircle size={14} className="spin" />
                      ) : (
                        <Search size={14} />
                      )}
                      查找房间
                    </Button>
                  </div>
                </div>

                {roomMatches.length > 0 ? (
                  <div className="room-search-results">
                    {roomMatches.slice(0, 12).map((r: Data) => {
                      const picked = rooms.includes(r.room_id);
                      return (
                        <button
                          type="button"
                          key={r.room_id}
                          className={`room-pick-row ${picked ? "picked" : ""}`}
                          onClick={() =>
                            toggleRoom(
                              r.room_id,
                              r.name,
                              r.version ? String(r.version) : undefined,
                            )
                          }
                        >
                          <span className="room-pick-copy">
                            <strong>{r.name || "未命名房间"}</strong>
                            <code>{r.room_id}</code>
                          </span>
                          <span className="room-pick-meta">
                            {r.version && <Badge>v{r.version}</Badge>}
                            {typeof r.joined_members === "number" && (
                              <small>{r.joined_members} 成员</small>
                            )}
                            <Badge tone={picked ? "green" : ""}>
                              {picked ? (
                                <>
                                  <Check size={12} />
                                  已选
                                </>
                              ) : (
                                "添加"
                              )}
                            </Badge>
                          </span>
                        </button>
                      );
                    })}
                  </div>
                ) : (
                  searchedOnce &&
                  !searching &&
                  roomSearch.trim() && (
                    <p className="muted room-picker-empty">
                      未找到匹配「{roomSearch.trim()}」的房间；如为完整房间 ID（区分大小写），也可直接使用上方「添加 ID」加入列表。
                    </p>
                  )
                )}
              </div>
            )}

            <label className="switch-row">
              <span>
                <strong>同步撤回客户端消息</strong>
                <small>{delivery}执行账号需要加入目标房间并拥有撤回他人消息的权限。</small>
              </span>
              <input type="checkbox" role="switch" checked={syncRedactions}
                onChange={e => setSyncRedactions(e.target.checked)} />
            </label>
            {!syncRedactions && <div className="notice warning">
              当前仅清理本机历史。要向客户端同步撤回，请开启上方选项并保存。已从服务器删除的消息无法补发撤回。
            </div>}

            <label className="switch-row">
              <span>
                <strong>包含本地用户发送的消息</strong>
                <small>
                  开启后同时清理本服务器用户与远端联邦用户的历史消息；关闭时仅清理远端用户消息。房间状态事件（成员、权限、加密配置）始终保留。
                </small>
              </span>
              <input
                type="checkbox"
                role="switch"
                checked={deleteLocalEvents}
                onChange={(e) => setDeleteLocalEvents(e.target.checked)}
              />
            </label>

            {missingIncludeRooms && (
              <ErrorBox error="选择「仅指定房间」时，请至少添加一个目标房间。" />
            )}

            <div className="credential-box">
              <div className="credential-box-head">
                <strong>后台调度凭据（与媒体生命周期共用）</strong>
                {credentialType === "oauth" ? (
                  <Badge tone="green">已复用 OIDC 自动续期凭据</Badge>
                ) : credentialType === "token" ? (
                  <Badge tone="amber">已复用静态调度令牌</Badge>
                ) : (
                  <Badge>未配置</Badge>
                )}
              </div>
              <p>
                {value.hasCredential
                  ? "定时自动清理自动复用已授权的后台调度凭据，无需重复授权；执行中自动续期。"
                  : "启用定时自动清理前需先配置后台调度凭据；如仅需手动立即执行一次，可直接保存策略后点击「立即执行（后台）」，临时使用当前管理员会话。"}
              </p>
              {!value.hasCredential && (
                <div className="actions">
                  <Button
                    kind="primary"
                    onClick={() => navigate("media", "lifecycle")}
                  >
                    <KeyRound size={14} />
                    前往授权后台凭据
                  </Button>
                </div>
              )}
            </div>

            {needsCredential && (
              <ErrorBox error="启用定时自动清理需要先配置后台调度凭据（可先关闭定时开关保存，再手动执行，或先前往授权 OIDC 后台凭据）。" />
            )}

            <ErrorBox error={previewError} />
            {preview && (
              <div className="preview-box">
                <div className="preview-box-head">
                  <div>
                    <strong>
                      {preview.syncRedactions ? "预计提交撤回 " : "匹配未撤回消息 "}
                      {(preview.totalEligibleMessages ?? 0).toLocaleString()}
                      条 · 预计本机清理 {(preview.totalPurgeableEvents ?? 0).toLocaleString()} 条事件
                      {preview.anyEligibleTruncated && "（部分房间无法读取，未纳入统计）"}
                    </strong>
                    <small className="num">
                      截止时间：{fmtDate(preview.cutoffTs)}（保留近{" "}
                      {preview.retentionDays} 天）· 已检 {preview.inspectedRooms}
                      /{preview.totalTargetRooms} 个目标房间
                      {preview.truncatedRooms ? "（仅展示前 20 个房间）" : ""}
                    </small>
                  </div>
                  <Button kind="icon" title="关闭预检" onClick={() => setPreview(null)}>
                    <X size={14} />
                  </Button>
                </div>
                {Array.isArray(preview.rooms) && preview.rooms.length > 0 && (
                  <div className="live-items-list preview-rooms-list">
                    {preview.rooms.map((r: Data) => {
                      const oldestSample: Data[] = Array.isArray(r.oldestMessages)
                        ? r.oldestMessages
                        : [];
                      const serverPurges: Data[] = Array.isArray(
                        r.recentServerPurges,
                      )
                        ? r.recentServerPurges
                        : [];
                      const preds: Data[] = Array.isArray(r.predecessors)
                        ? r.predecessors
                        : [];
                      return (
                        <div className="preview-room-card" key={r.roomId}>
                          <div
                            className={`live-item-row ${r.eligibleMessages > 0 ? "purged" : ""}`}
                          >
                            <span className="live-item-icon">
                              {r.eligibleMessages > 0 ? (
                                <CheckCircle2 size={14} />
                              ) : (
                                <MinusCircle size={14} />
                              )}
                            </span>
                            <div className="live-item-main">
                              <strong title={r.roomName || r.roomId}>
                                {r.roomName || "未命名房间"}
                                {r.roomVersion ? ` (v${r.roomVersion})` : ""}
                              </strong>
                              <code title={r.roomId}>{r.roomId}</code>
                              <span className="live-item-note">
                                {r.reason}
                              </span>
                              <span className="live-item-note num">
                                {r.createTs
                                  ? `建房 ${fmtDate(r.createTs)} · `
                                  : ""}
                                服务端现存最早消息{" "}
                                {r.oldestMessageTs
                                  ? fmtDate(r.oldestMessageTs)
                                  : "无"}{" "}
                                ～ 最新事件{" "}
                                {r.newestEventTs
                                  ? fmtDate(r.newestEventTs)
                                  : "无"}
                                {r.inspected && ` · 可清理 ${r.purgeableEvents ?? 0} 条本机事件`}
                                {r.stateEventsBeforeCutoff > 0
                                  ? ` · 截止前状态事件 ${r.stateEventsBeforeCutoff} 条`
                                  : ""}
                              </span>
                            </div>
                            <div className="live-item-meta">
                              <Badge tone={r.eligibleMessages > 0 ? "green" : ""}>
                                {r.eligibleMessages > 0
                                  ? `匹配 ${r.eligibleMessages.toLocaleString()}${r.eligibleTruncated ? "+" : ""} 条`
                                  : r.inspected ? "无待撤回消息" : "读取失败"}
                              </Badge>
                            </div>
                          </div>

                          {oldestSample.length > 0 && (
                            <div className="preview-subblock">
                              <strong>服务端现存最早的聊天消息样本（不含内容）：</strong>
                              <div className="preview-sample-list">
                                {oldestSample.map((m: Data, i: number) => (
                                  <span className="preview-sample-pill num" key={i}>
                                    {fmtDate(m.ts)} · <code>{m.type}</code> ·{" "}
                                    {m.expired ? "早于截止时间" : "保留期内"}
                                  </span>
                                ))}
                              </div>
                            </div>
                          )}

                          {serverPurges.length > 0 && (
                            <div className="preview-subblock info">
                              <strong>
                                Tuwunel 服务端历史清理任务记录（累计已删{" "}
                                {(r.totalPreviouslyPurged ?? 0).toLocaleString()}{" "}
                                条）：
                              </strong>
                              <div className="preview-sample-list">
                                {serverPurges.slice(0, 5).map((p: Data, i: number) => (
                                  <span className="preview-sample-pill num" key={p.id || i}>
                                    {fmtDate(p.at)} ·{" "}
                                    {typeof p.purged === "number"
                                      ? `删除 ${p.purged.toLocaleString()} 条`
                                      : p.status}
                                  </span>
                                ))}
                              </div>
                              {(r.totalPreviouslyPurged ?? 0) > 0 &&
                                (r.eligibleMessages ?? 0) === 0 && (
                                  <small>
                                    早先已从本机删除的事件无法补发撤回。可检查升级前房间的历史消息。
                                  </small>
                                )}
                            </div>
                          )}

                          {preds.length > 0 && (
                            <div className="preview-subblock warn">
                              <strong>
                                检测到房间升级前身（客户端向上翻看历史时会自动拼接显示旧房间消息）：
                              </strong>
                              {preds.map((p: Data) => {
                                const alreadyAdded = rooms.includes(p.roomId);
                                return (
                                  <div className="preview-pred-row" key={p.roomId}>
                                    <div className="live-item-main">
                                      <strong>
                                        {p.roomName || "前身旧房间"}
                                        {p.roomVersion ? ` (v${p.roomVersion})` : ""}
                                      </strong>
                                      <code>{p.roomId}</code>
                                      <span className="live-item-note num">
                                        {p.reason || "已检出"}
                                        {p.oldestMessageTs
                                          ? `（最早消息 ${fmtDate(p.oldestMessageTs)} ～ 最新 ${fmtDate(p.newestEventTs)}）`
                                          : ""}
                                      </span>
                                    </div>
                                    <div className="live-item-meta">
                                      <Badge
                                        tone={
                                          p.eligibleMessages > 0 ? "amber" : ""
                                        }
                                      >
                                        {p.eligibleMessages > 0
                                          ? `旧房间可删 ${p.eligibleMessages.toLocaleString()}${p.eligibleTruncated ? "+" : ""} 条`
                                          : "旧房间 0 条可删"}
                                      </Badge>
                                      {scope === "include" && (
                                        <Button
                                          kind={alreadyAdded ? "text" : "primary"}
                                          disabled={alreadyAdded}
                                          onClick={() =>
                                            toggleRoom(
                                              p.roomId,
                                              p.roomName || "前身旧房间",
                                              p.roomVersion,
                                            )
                                          }
                                        >
                                          {alreadyAdded ? "已在列表" : "加入清理列表"}
                                        </Button>
                                      )}
                                    </div>
                                  </div>
                                );
                              })}
                            </div>
                          )}
                        </div>
                      );
                    })}
                  </div>
                )}
              </div>
            )}
          </div>

          <div className="panel-foot">
            <Button
              type="submit"
              kind="primary"
              disabled={value.running || missingIncludeRooms || needsCredential}
            >
              <Save size={15} />
              保存策略
            </Button>
            <Button
              disabled={
                previewBusy ||
                value.running ||
                missingIncludeRooms ||
                !retentionDays ||
                Number(retentionDays) < 1
              }
              title="只读扫描目标房间真实时间线，查看当前设置下有哪些可清理消息（不会删除任何数据）"
              onClick={() => void runPreview()}
            >
              {previewBusy ? (
                <LoaderCircle size={15} className="spin" />
              ) : (
                <Eye size={15} />
              )}
              {previewBusy ? "正在预检…" : "预检待清理消息"}
            </Button>
            <Button
              disabled={
                value.running ||
                missingIncludeRooms ||
                needsCredential ||
                !retentionDays ||
                Number(retentionDays) < 1
              }
              title={
                isDirty
                  ? "将先保存当前修改后的策略，再立即在后台执行清理"
                  : "按当前策略立即在后台执行一次消息清理"
              }
              onClick={() =>
                operate({
                  title: isDirty
                    ? "保存并后台执行消息历史清理"
                    : "后台执行消息历史清理",
                  description: `${isDirty ? "检测到未保存修改，将先保存当前配置，再" : "将"}按策略（保留 ${retentionDays} 天，清理早于 ${previewCutoffTs ? fmtDate(previewCutoffTs) : "截止时间"} 的消息 · ${scopeSummary(scope, rooms)} · ${deleteLocalEvents ? "含本地消息" : "仅远端消息"}）在后台逐房间清理。${delivery}清理不可逆，请确认。`,
                  danger: true,
                  submitLabel: isDirty ? "保存并挂起执行" : "挂起至后台执行",
                  run: async () => {
                    if (isDirty) {
                      const saved = await request("/history-policy", "PUT", {
                        enabled,
                        retentionDays: Number(retentionDays),
                        intervalHours: Number(intervalHours || 24),
                        scope,
                        rooms,
                        deleteLocalEvents,
                        syncRedactions,
                        confirm: true,
                      });
                      onUpdate(saved);
                    }
                    const started = await request("/history-policy/run", "POST", {
                      confirm: true,
                      background: true,
                    });
                    onUpdate(started);
                    notifyTasks();
                    notifyAudit();
                    toast("消息历史清理已挂起至后台执行", "success");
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
              {value.running
                ? "后台清理中…"
                : isDirty
                  ? "保存并立即执行（后台）"
                  : "立即执行（后台）"}
            </Button>
          </div>
        </form>
      </Panel>

      <div className="stack">
        <div className="info-card">
          <MessageSquareOff size={24} />
          <h3>消息历史保留说明</h3>
          <p>同步撤回会逐条发送 Matrix 撤回事件，覆盖过期的普通消息和加密消息。客户端在后续同步中处理撤回，可能保留占位提示。</p>
          <p>系统核验撤回结果后才清理本机记录。权限不足或读取失败时，该房间会停止清理。已发出的撤回无法撤销。</p>
          <p className="muted">房间状态和共享媒体文件会保留。已下载的副本和此前仅在本机删除的消息无法远程擦除。</p>
          <Button
            kind="text"
            onClick={() => navigate("media", "lifecycle")}
          >
            <ShieldCheck size={14} />
            配置媒体大小分级生命周期 →
          </Button>
        </div>

        <Panel title="运行状态">
          <div className="panel-body metadata">
            <span>生效范围</span>
            <strong>{scopeSummary(value.scope || "all", value.rooms || [])}</strong>
            <span>保留周期</span>
            <strong className="num">{value.retentionDays ?? 90} 天</strong>
            <span>客户端撤回</span>
            <strong>{value.syncRedactions !== false ? "已启用" : "未启用 · 仅本机"}</strong>
            <span>本地消息</span>
            <strong>
              {value.deleteLocalEvents !== false ? "包含本地消息" : "仅清理远端消息"}
            </strong>
            <span>上次执行</span>
            <strong>{fmtDate(value.lastRun)}</strong>
            <span>下次定时</span>
            <strong>
              {value.enabled ? fmtDate(value.nextRun) : "定时未启用"}
            </strong>
            {value.lastResult && (
              <>
                <div
                  className={`final-summary-card ${value.lastResult.ok ? "ok" : "err"}`}
                >
                  <div className="final-summary-top">
                    <div className="final-summary-hero">
                      <strong>
                        {value.lastResult.counts?.eventsCountKnown
                          ? `${(value.lastResult.counts.purgedEvents ?? 0).toLocaleString()} 条`
                          : `${(value.lastResult.counts?.purgedRooms ?? 0).toLocaleString()} 房间`}
                      </strong>
                      <span>
                        {value.lastResult.counts?.eventsCountKnown
                          ? "本机清理事件数"
                          : "本机清理房间数"}
                      </span>
                    </div>
                    <div className="inline">
                      <Badge
                        tone={
                          value.lastResult.ok
                            ? "green"
                            : value.lastResult.canceled
                              ? "amber"
                              : "red"
                        }
                      >
                        {value.lastResult.ok
                          ? "执行成功"
                          : value.lastResult.canceled
                            ? "已取消"
                            : "部分失败 / 异常"}
                      </Badge>
                      {typeof value.lastResult.durationMs === "number" && (
                        <small className="muted num">
                          耗时 {fmtDuration(value.lastResult.durationMs)}
                        </small>
                      )}
                    </div>
                  </div>

                  {value.lastResult.counts && (
                    <div className="progress-stats">
                      {typeof value.lastResult.cutoffTs === "number" && (
                        <span className="progress-stat-chip">
                          <span>清理截止时间</span>
                          <strong>{fmtDate(value.lastResult.cutoffTs)}</strong>
                        </span>
                      )}
                      <span className="progress-stat-chip">
                        <span>扫描房间</span>
                        <strong>
                          {value.lastResult.counts.processed ?? 0} /{" "}
                          {value.lastResult.counts.totalRooms ?? 0}
                        </strong>
                      </span>
                      <span className="progress-stat-chip ok">
                        <span>实际清理房间</span>
                        <strong>
                          {value.lastResult.counts.purgedRooms ?? 0}
                        </strong>
                      </span>
                      <span className="progress-stat-chip">
                        <span>无过期跳过</span>
                        <strong>
                          {value.lastResult.counts.skippedRooms ?? 0}
                        </strong>
                      </span>
                      {(value.lastResult.counts.excludedRooms ?? 0) > 0 && (
                        <span className="progress-stat-chip">
                          <span>已排除</span>
                          <strong>
                            {value.lastResult.counts.excludedRooms}
                          </strong>
                        </span>
                      )}
                      {(value.lastResult.counts.failedRooms ?? 0) > 0 && (
                        <span className="progress-stat-chip err">
                          <span>失败</span>
                          <strong>{value.lastResult.counts.failedRooms}</strong>
                        </span>
                      )}
                    </div>
                  )}

                  <p className="final-summary-note">
                    {value.lastResult.syncRedactions
                      ? `已提交 ${value.lastResult.counts?.redactedEvents ?? 0} 条撤回。客户端实际显示取决于后续同步。`
                      : "本次仅清理本机历史，未向客户端发送撤回。"}
                  </p>
                  {value.lastResult.error && (
                    <ErrorBox error={value.lastResult.error} />
                  )}

                  {Array.isArray(value.lastResult.roomDetails) &&
                    value.lastResult.roomDetails.length > 0 && (
                      <div className="live-items-wrap">
                        <div className="live-items-head">
                          <strong>本次清理房间明细</strong>
                          <span className="num">
                            共 {value.lastResult.roomDetails.length} 个房间
                          </span>
                        </div>
                        <div className="live-items-list">
                          {value.lastResult.roomDetails.map(
                            (item: Data, idx: number) => (
                              <div
                                className={`live-item-row ${item.status || ""}`}
                                key={`${item.roomId}-${idx}`}
                              >
                                <span className="live-item-icon">
                                  {(item.status === "purged" || item.status === "redacted") ? (
                                    <CheckCircle2 size={14} />
                                  ) : item.status === "failed" ? (
                                    <AlertCircle size={14} />
                                  ) : (
                                    <MinusCircle size={14} />
                                  )}
                                </span>
                                <div className="live-item-main">
                                  <strong title={item.roomName || item.roomId}>
                                    {item.roomName || "未命名房间"}
                                  </strong>
                                  <code title={item.roomId}>{item.roomId}</code>
                                  {item.reason && (
                                    <span className="live-item-note">
                                      {item.reason}
                                      {item.oldestMessageTs
                                        ? `（最早消息 ${fmtDate(item.oldestMessageTs)}）`
                                        : ""}
                                    </span>
                                  )}
                                  {item.error && (
                                    <span className="live-item-err">
                                      {item.error}
                                    </span>
                                  )}
                                </div>
                                <div className="live-item-meta">
                                  {item.status === "failed" ? (
                                    <Badge tone="red">失败</Badge>
                                  ) : (item.status === "purged" || item.status === "redacted") ? (
                                    <Badge tone="green">
                                      {typeof item.purgedEvents === "number"
                                        ? `撤回 ${item.redactedEvents ?? 0} · 本机 ${item.purgedEvents.toLocaleString()}`
                                        : "已清理"}
                                    </Badge>
                                  ) : (
                                    <Badge>已跳过</Badge>
                                  )}
                                  {typeof item.durationMs === "number" && (
                                    <span>{fmtDuration(item.durationMs)}</span>
                                  )}
                                </div>
                              </div>
                            ),
                          )}
                        </div>
                      </div>
                    )}
                </div>

                <details className="raw">
                  <summary>查看原始执行结果</summary>
                  <JsonView value={value.lastResult} />
                </details>
              </>
            )}
          </div>
        </Panel>

        {Array.isArray(value.history) && value.history.length > 0 && (
          <Panel title="最近执行历史" subtitle="保留最近 10 次消息历史清理记录">
            <div className="history-list">
              {value.history.map((h: Data, idx: number) => (
                <div className="history-row" key={`${h.at || idx}-${idx}`}>
                  <div className="history-head">
                    <Badge
                      tone={h.ok ? "green" : h.canceled ? "amber" : "red"}
                    >
                      {h.ok ? "成功" : h.canceled ? "已取消" : "异常"}
                    </Badge>
                    <span className="num muted">{fmtDate(h.at)}</span>
                    <small className="num muted">
                      {fmtDuration(h.durationMs)}
                    </small>
                  </div>
                  <div className="history-meta">
                    {h.ok ? (
                      <span className="num">
                        {h.counts?.eventsCountKnown
                          ? `撤回 ${h.counts?.redactedEvents ?? 0} · 本机清理 ${h.counts?.purgedEvents ?? 0} 条事件（${h.counts?.purgedRooms ?? 0} 房间）`
                          : `清理 ${h.counts?.purgedRooms ?? 0} 房间`}
                        {" · "}跳过 {h.counts?.skippedRooms ?? 0}
                        {(h.counts?.excludedRooms ?? 0) > 0
                          ? ` · 排除 ${h.counts.excludedRooms}`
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
    </div>
  );
}
