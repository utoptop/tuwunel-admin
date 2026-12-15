import { RoomModerator } from "./RoomModerator";
import { replayIds, extractExport } from "./replay";
import { useEffect, useState, useMemo } from "react";
import {
  CalendarClock,
  FileImage,
  MapPin,
  Eraser,
  ListEnd,
  LoaderCircle,
  ScanSearch,
  Undo2,
  Send,
} from "lucide-react";
import {
  fmtDate,
  request,
  notifyAudit,
  notifyTasks,
  type Session,
  type Data,
} from "./api";
import { Badge, Button, ErrorBox } from "./ui";

const modes = [
  ["media", "媒体消息", FileImage],
  ["location", "位置共享", MapPin],
  ["time", "按时间", CalendarClock],
  ["event", "按事件 ID", ListEnd],
  ["redacted", "已撤回记录", Eraser],
  ["replay", "补发撤回", Send],
] as const;
export type CleanupKind = (typeof modes)[number][0];

export function RoomCleanup({
  roomId,
  session,
  initialKind,
  onStart,
}: {
  roomId: string;
  session: Session;
  initialKind: CleanupKind;
  onStart: () => void;
}) {
  const [authorize, setAuthorize] = useState(false);
  const [kind, setKind] = useState<CleanupKind>(initialKind);
  const [before, setBefore] = useState("");
  const [eventId, setEventId] = useState("");
  const [includeLocal, setLocal] = useState(true);
  const [confirmation, setConfirmation] = useState("");
  const [preview, setPreview] = useState<Data | null>(null);
  const [job, setJob] = useState<Data | null>(null);
  const [busy, setBusy] = useState("");
  const [error, setError] = useState("");
  const [refresh, setRefresh] = useState(0);
  const [profiles, setProfiles] = useState(false);
  const redacted = kind === "redacted";
  const locations = kind === "location";
  const media = kind === "media";
  const replay = kind === "replay";
  const [source, setSource] = useState("");
  const [skipped, setSkipped] = useState(0);
  const parsed = useMemo(() => {
    try {
      return { ids: replayIds(source, roomId), error: "" };
    } catch (e) {
      return { ids: [], error: (e as Error).message };
    }
  }, [source, roomId]);
  const running = Boolean(job?.running);
  const blocked = running || !!busy;

  useEffect(() => {
    let closed = false;
    let timer: number;
    const poll = async () => {
      try {
        const latest = await request("/room-cleanup");
        if (closed) return;
        setJob(latest?.roomId === roomId ? latest : null);
        if (latest?.running && latest.roomId === roomId)
          timer = window.setTimeout(poll, 1100);
      } catch (e) {
        if (closed) return;
        setError((e as Error).message);
        timer = window.setTimeout(poll, 5000);
      }
    };
    void poll();
    return () => {
      closed = true;
      window.clearTimeout(timer);
    };
  }, [roomId, refresh]);

  function invalidate() {
    setPreview(null);
    setError("");
    setConfirmation("");
  }
  const input = {
    roomId,
    kind,
    deleteLocalEvents: replay || includeLocal,
    ...(kind === "time" ? { redactProfileHistory: profiles } : {}),
    ...(replay ? { eventIds: parsed.ids } : {}),
    ...(kind === "event"
      ? { eventId: eventId.trim() }
      : before
        ? { beforeTs: new Date(before).getTime() }
        : {}),
  };
  async function submit(action: "preview" | "run" | "cancel") {
    setBusy(action);
    setError("");
    try {
      if (action === "preview") {
        invalidate();
        const result = await request("/room-cleanup/preview", "POST", input);
        setPreview(result);
      } else if (action === "run" && preview) {
        const next = await request("/room-cleanup/run", "POST", {
          ...input,
          previewAt: preview.previewAt,
          planId: preview.planId,
          confirmRoom: confirmation.trim(),
        });
        invalidate();
        setJob(next);
        setRefresh((n) => n + 1);
        notifyTasks();
        notifyAudit();
        onStart();
      } else if (action === "cancel") {
        await request("/room-cleanup/cancel", "POST", { jobId: job?.jobId });
        setRefresh((n) => n + 1);
      }
    } catch (e) {
      if (action === "run") invalidate();
      setError((e as Error).message);
    } finally {
      setBusy("");
    }
  }
  if (authorize)
    return (
      <RoomModerator
        inline
        roomId={roomId}
        changed={invalidate}
        beforeRedirect={() => {
          sessionStorage.removeItem("retention-return");
          sessionStorage.setItem(
            "cleanup-return",
            JSON.stringify({
              roomId,
              kind,
              user: session.userId,
              origin: session.homeserver,
              at: Date.now(),
            }),
          );
        }}
        close={() => setAuthorize(false)}
      />
    );
  return (
    <div className="stack room-cleanup">
      <div className="ret-head">
        <small>服务器管理员可直接清理本机历史</small>
        <Button
          kind="text"
          disabled={blocked}
          onClick={() => setAuthorize(true)}
        >
          房间权限与授权
        </Button>
      </div>
      {job && (
        <div
          className={
            "notice " + (running ? "" : job.ok ? "success" : "warning")
          }
          role="status"
        >
          <div className="inline">
            {running && <LoaderCircle size={15} className="spin" />}
            <strong>
              {modes.find((m) => m[0] === job.kind)?.[1]} · {job.stage}
            </strong>
            <span>{fmtDate(job.startedAt)}</span>
            {running && (
              <Button disabled={!!busy} onClick={() => submit("cancel")}>
                停止后续操作
              </Button>
            )}
          </div>
          <div>
            {job.kind === "redacted"
              ? "原生清理"
              : `已提交撤回 ${job.redactedEvents} / ${job.matched} 条`}
            {job.verifiedRedactions > 0 &&
              ` · 已核验 ${job.verifiedRedactions} 条`}
            {job.kind !== "media" &&
              job.kind !== "location" &&
              job.kind !== "replay" &&
              !running &&
              ` · 本机清理 ${job.purgedEvents ?? "未知"} 条事件`}
            {job.verifiedPurgedEvents > 0 &&
              ` · 时间线确认移除 ${job.verifiedPurgedEvents} 条`}
            {job.encryptedSkipped > 0 &&
              ` · 跳过 ${job.encryptedSkipped} 条密文`}
          </div>
          {running && job.matched > 0 && (
            <progress max={job.matched} value={job.redactedEvents} />
          )}
          {job.error && <div>{job.error}</div>}
        </div>
      )}
      {initialKind !== "replay" && (
        <div className="cleanup-mode" role="group" aria-label="选择清理范围">
          {modes.map(([key, title, Icon]) => (
            <button
              type="button"
              key={key}
              disabled={blocked}
              aria-pressed={kind === key}
              onClick={() => {
                invalidate();
                setKind(key);
                setProfiles(false);
                setBefore("");
                setEventId("");
              }}
            >
              <Icon size={17} />
              {title}
            </button>
          ))}
        </div>
      )}
      <div className="cleanup-explainer">
        <strong>
          {redacted
            ? "从本机时间线清除已撤回记录"
            : replay
              ? "给已从本机删除的消息补发撤回"
              : locations
                ? "只撤回位置消息与已结束的共享卡片"
                : media
                  ? "只撤回此房间内的媒体消息"
                  : "先向客户端发送撤回，再清理本机历史"}
        </strong>
        <p>
          {redacted
            ? "只处理截止时间前已确认撤回的原记录和过期撤回通知。遇到首条普通消息即停止，不会跨过它删除后续记录。保留房间状态，不发送新撤回。"
            : replay
              ? "仅处理时间线中已找不到原消息、也没有撤回记录的 ID。服务器无法核实缺失消息的来源，请确认它们属于当前房间。不会清理任何本机记录。"
              : locations
                ? "识别普通位置、定位编辑、坐标更新和已结束的共享卡片。保留仍在共享的卡片，跳过无法识别类型的密文。不会清理其他消息。"
                : media
                  ? "识别图片、视频、音频、语音、文件和贴纸。保留文字、房间状态和共享媒体文件。无法识别类型的加密消息会跳过。"
                  : "清理指定边界之前的消息，包括加密消息。保留边界事件及当前资料。按时间清理也会撤回已结束的共享卡片。撤回失败时停止此房间的本机清理。"}
        </p>
      </div>
      {replay ? (
        <>
          <label className="field">
            <span>消息链接、事件 ID 或 Matrix 事件 JSON</span>
            <textarea
              rows={5}
              spellCheck={false}
              disabled={blocked}
              value={source}
              placeholder="https://matrix.to/#/!房间ID/$事件ID"
              onChange={(e) => {
                invalidate();
                setSource(e.target.value);
                setSkipped(0);
              }}
            />
          </label>
          <div className="inline">
            <label className="btn">
              导入 JSON / TXT
              <input
                type="file"
                hidden
                accept=".json,.txt"
                disabled={blocked}
                onChange={async (e) => {
                  const file = e.target.files?.[0];
                  e.target.value = "";
                  if (!file) return;
                  invalidate();
                  setBusy("import");
                  try {
                    if (file.size > 25 * 1024 * 1024)
                      throw Error("请使用 25 MB 以内的导出文件。");
                    const raw = await file.text();
                    const loaded = file.name.toLowerCase().endsWith(".json")
                      ? extractExport(raw, roomId)
                      : { text: raw, skipped: 0 };
                    setSource(loaded.text);
                    setSkipped(loaded.skipped);
                  } catch (e) {
                    setSource("");
                    setSkipped(0);
                    setError((e as Error).message);
                  } finally {
                    setBusy("");
                  }
                }}
              />
            </label>
            <span className="muted">
              已识别 {parsed.ids.length} 个 ID{" "}
              {skipped > 0 && ` · 忽略 ${skipped} 条无关记录`}
            </span>
          </div>
          <small className="muted">
            JSON 在浏览器内解析。只提交事件 ID，每批最多 400
            条。编辑事件只提取编辑本身的 ID，原消息需单独核对。
          </small>
          <ErrorBox error={parsed.error} />
        </>
      ) : kind === "event" ? (
        <label className="field">
          <span>保留此事件及之后的消息</span>
          <input
            disabled={blocked}
            value={eventId}
            placeholder="$…  填写本房间的事件 ID"
            onChange={(e) => {
              invalidate();
              setEventId(e.target.value);
            }}
          />
        </label>
      ) : (
        <label className="field">
          <span>
            截止时间（本地时间
            {media
              ? "，留空选择全部媒体消息"
              : locations
                ? "，留空选择全部已结束的共享和定位"
                : ""}
            ）
          </span>
          <input
            type="datetime-local"
            disabled={blocked}
            value={before}
            onChange={(e) => {
              invalidate();
              setBefore(e.target.value);
            }}
          />
        </label>
      )}
      {kind === "time" && (
        <label className="switch-row">
          <span>
            <strong>撤回过期的历史资料</strong>
            <small>
              仅清除被替换的成员与房间资料，保留入房时间和当前状态。
            </small>
          </span>
          <input
            type="checkbox"
            role="switch"
            disabled={blocked}
            checked={profiles}
            onChange={(e) => {
              invalidate();
              setProfiles(e.target.checked);
            }}
          />
        </label>
      )}
      {!replay && (
        <label className="switch-row">
          <span>
            <strong>包含本服务器用户的消息</strong>
            <small>关闭后只处理远端联邦用户发送的消息</small>
          </span>
          <input
            type="checkbox"
            role="switch"
            disabled={blocked}
            checked={includeLocal}
            onChange={(e) => {
              invalidate();
              setLocal(e.target.checked);
            }}
          />
        </label>
      )}
      <div className="inline">
        <Button
          kind={preview ? "" : "primary"}
          disabled={
            blocked ||
            (replay && !parsed.ids.length) ||
            ((kind === "time" || redacted) && !before) ||
            (kind === "event" && !eventId.trim().startsWith("$"))
          }
          onClick={() => submit("preview")}
        >
          {busy === "preview" ? (
            <LoaderCircle className="spin" size={15} />
          ) : (
            <ScanSearch size={15} />
          )}
          {busy === "preview" ? "正在扫描时间线…" : "预览清理范围"}
        </Button>
        <span className="muted">预览不会修改房间</span>
      </div>
      <ErrorBox error={error} />
      {preview && (
        <section className="cleanup-review">
          <div className="inline">
            <strong>本次预览</strong>
            <Badge>10 分钟内有效</Badge>
          </div>
          <div className="cleanup-stats">
            <div>
              <small>{redacted ? "过期撤回通知" : "待撤回"}</small>
              <strong>
                {(redacted
                  ? preview.redactionNotices
                  : preview.matched
                ).toLocaleString()}
              </strong>
            </div>
            <div>
              <small>
                {replay
                  ? "原消息仍在"
                  : media || locations
                    ? "跳过密文"
                    : "本机可清理事件"}
              </small>
              <strong>
                {(replay
                  ? preview.presentEvents
                  : media || locations
                    ? preview.encryptedSkipped
                    : preview.purgeableEvents
                ).toLocaleString()}
              </strong>
            </div>
            <div>
              <small>已撤回记录</small>
              <strong>{preview.alreadyRedacted.toLocaleString()}</strong>
            </div>
            <div>
              <small>{replay ? "输入总数" : "排除本地消息"}</small>
              <strong>
                {replay
                  ? parsed.ids.length
                  : preview.skippedLocal.toLocaleString()}
              </strong>
            </div>
          </div>
          {redacted && preview.deferredRedactions > 0 && (
            <div className="notice warning">
              {preview.deferredRedactions}{" "}
              条记录位于保留边界或之后。为保护正常消息，本次会保留这些记录。
            </div>
          )}
          {preview.locationHistory &&
            (locations || preview.locationHistory.matched > 0) && (
              <small className="muted">
                定位 {preview.locationHistory.pins} · 坐标更新{" "}
                {preview.locationHistory.updates} · 已结束卡片{" "}
                {preview.locationHistory.sessions} · 受保护卡片{" "}
                {preview.locationHistory.protected}
              </small>
            )}
          {kind === "time" && profiles && preview.profileHistory && (
            <small className="muted">
              旧成员资料 {preview.profileHistory.member} · 旧房间资料{" "}
              {preview.profileHistory.room} · 保护当前资料{" "}
              {preview.profileHistory.current}
            </small>
          )}
          {preview.outOfOrderTs && (
            <div className="notice warning">
              检测到时间戳乱序。只清理首条未过期消息之前的本机记录，后续过期消息仍会撤回。
            </div>
          )}
          <div className="muted">
            服务器清理 · {preview.executor}
            {preview.moderator && <div>房间撤回 · {preview.moderator}</div>}
          </div>
          {!preview.moderator &&
            !preview.adminRedaction &&
            preview.matched > 0 &&
            preview.executorJoined == null && (
              <div className="notice warning">
                未能核实房间权限。可查看上方房间权限，为本服房管授权。
              </div>
            )}
          {!preview.moderator &&
          preview.matched > 0 &&
          replay &&
          preview.executorJoined === false ? (
            <ErrorBox error="补发目标已不在服务器上，无法按原发送者执行管理员撤回。补发需要有房间撤回权限的成员账号。" />
          ) : preview.adminRedaction?.unsynced > 0 ? (
            <ErrorBox
              error={`${preview.adminRedaction.unsynced} 条消息无法按原发送者撤回。请在上方授权有撤回权限的本服房管后重新预览。`}
            />
          ) : !preview.matched && !preview.purgeableEvents ? (
            <span className="muted">没有可操作的消息。</span>
          ) : (
            <>
              {redacted ? (
                <p>
                  将由服务器管理员直接清理，无法恢复。客户端已缓存的占位可能仍会显示。
                </p>
              ) : (
                <p>
                  {preview.moderator
                    ? "以已授权房管身份撤回目标事件。"
                    : preview.adminRedaction
                      ? "使用服务器管理员接口，无需入房。服务器将以原本地发送者身份撤回对应消息。"
                      : "将使用当前管理员账号的房间权限执行。"}
                  客户端和联邦服务器同步后可收到撤回通知。此操作无法撤销。
                </p>
              )}
              <label className="field">
                <span>输入完整房间 ID 确认</span>
                <code>{roomId}</code>
                <input
                  autoComplete="off"
                  disabled={blocked}
                  value={confirmation}
                  onChange={(e) => setConfirmation(e.target.value)}
                />
              </label>
              <Button
                kind="danger"
                disabled={blocked || confirmation.trim() !== roomId}
                onClick={() => submit("run")}
              >
                <Undo2 size={15} />
                {busy === "run"
                  ? "正在核对范围…"
                  : redacted
                    ? `原生删除 ${preview.purgeableEvents} 条记录`
                    : replay
                      ? `补发 ${preview.matched} 条撤回`
                      : locations
                        ? `撤回 ${preview.matched} 条位置事件`
                        : media
                          ? `撤回 ${preview.matched} 条媒体消息`
                          : "撤回并清理历史"}
              </Button>
            </>
          )}
        </section>
      )}
    </div>
  );
}
