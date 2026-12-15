import { useEffect, useState } from "react";
import {
  CalendarClock,
  FileImage,
  ListEnd,
  LoaderCircle,
  ScanSearch,
  Undo2,
} from "lucide-react";
import { fmtDate, request, notifyAudit, notifyTasks, type Data } from "./api";
import { Badge, Button, ErrorBox } from "./ui";

const modes = [
  ["media", "媒体消息", FileImage],
  ["time", "按时间", CalendarClock],
  ["event", "按事件 ID", ListEnd],
] as const;
export type CleanupKind = (typeof modes)[number][0];

export function RoomCleanup({
  roomId,
  initialKind,
  onStart,
}: {
  roomId: string;
  initialKind: CleanupKind;
  onStart: () => void;
}) {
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
  const media = kind === "media";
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
    deleteLocalEvents: includeLocal,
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
  return (
    <div className="stack room-cleanup">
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
            已提交撤回 {job.redactedEvents} / {job.matched} 条
            {job.kind !== "media" &&
              !running &&
              ` · 本机清理 ${job.purgedEvents ?? "未知"} 条事件`}
            {job.encryptedSkipped > 0 &&
              ` · 跳过 ${job.encryptedSkipped} 条密文`}
          </div>
          {running && job.matched > 0 && (
            <progress max={job.matched} value={job.redactedEvents} />
          )}
          {job.error && <div>{job.error}</div>}
        </div>
      )}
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
              setBefore("");
              setEventId("");
            }}
          >
            <Icon size={17} />
            {title}
          </button>
        ))}
      </div>
      <div className="cleanup-explainer">
        <strong>
          {media
            ? "只撤回此房间内的媒体消息"
            : "先向客户端发送撤回，再清理本机历史"}
        </strong>
        <p>
          {media
            ? "识别图片、视频、音频、语音、文件和贴纸。保留文字、房间状态和共享媒体文件。无法识别类型的加密消息会跳过。"
            : "清理指定边界之前的消息，包括加密消息。保留边界事件和房间状态。撤回失败时停止此房间的本机清理。"}
        </p>
      </div>
      {kind === "event" ? (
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
            截止时间（本地时间{media ? "，留空选择全部媒体消息" : ""}）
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
      <div className="inline">
        <Button
          kind={preview ? "" : "primary"}
          disabled={
            blocked ||
            (kind === "time" && !before) ||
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
              <small>待撤回</small>
              <strong>{preview.matched.toLocaleString()}</strong>
            </div>
            <div>
              <small>{media ? "跳过密文" : "本机可清理事件"}</small>
              <strong>
                {(media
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
              <small>排除本地消息</small>
              <strong>{preview.skippedLocal.toLocaleString()}</strong>
            </div>
          </div>
          {preview.outOfOrderTs && (
            <div className="notice warning">
              检测到时间戳乱序。只清理首条未过期消息之前的本机记录，后续过期消息仍会撤回。
            </div>
          )}
          {!preview.matched && !preview.purgeableEvents ? (
            <span className="muted">没有可操作的消息。</span>
          ) : (
            <>
              <p>
                将使用当前管理员账号执行。撤回会同步到客户端及联邦房间，无法撤销。该账号需要房间内的撤回权限。
              </p>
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
