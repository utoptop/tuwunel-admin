import { useEffect, useMemo, useRef, useState } from "react";
import { Globe2, LoaderCircle, ScanSearch, Trash2 } from "lucide-react";
import {
  admin,
  bytes,
  fmtDate,
  notifyAudit,
  notifyTasks,
  request,
  type Data,
  type Session,
} from "./api";
import { Badge, Button, ErrorBox, Modal } from "./ui";
import Avatar from "./Avatar";

type Candidate = {
  roomId: string;
  name?: string;
  alias?: string;
  remote: number;
  encrypted: boolean;
  indexOnly?: boolean;
};
type Plan = {
  planId: string;
  total: number;
  rooms: Candidate[];
  indexes?: Candidate[];
  unavailable?: number;
  issues?: { roomId: string; message: string }[];
  expiresAt: number;
};

function Icon({ room, homeserver }: { room: Candidate; homeserver: string }) {
  const [url, setUrl] = useState("");
  const ref = useRef<HTMLSpanElement>(null);
  useEffect(() => {
    let live = true;
    const observer = new IntersectionObserver(([entry]) => {
      if (!entry.isIntersecting) return;
      observer.disconnect();
      admin("room", { room_id: room.roomId })
        .then((row) => {
          if (live) setUrl(row.avatar || "");
        })
        .catch(() => {});
    });
    if (ref.current) observer.observe(ref.current);
    return () => {
      live = false;
      observer.disconnect();
    };
  }, [room.roomId]);
  return (
    <span ref={ref}>
      <Avatar
        homeserver={homeserver}
        name={room.name || room.alias || room.roomId}
        mxc={url}
      />
    </span>
  );
}

export function OrphanRooms({ session }: { session: Session }) {
  const [plan, setPlan] = useState<Plan | null>(null),
    [indexOnly, setIndexOnly] = useState(false),
    [job, setJob] = useState<Data>({}),
    [busy, setBusy] = useState("initial"),
    [error, setError] = useState(""),
    [picked, setPicked] = useState(new Set<string>()),
    [query, setQuery] = useState(""),
    [limit, setLimit] = useState(40),
    [confirm, setConfirm] = useState<string | null>(null);
  const list = useRef<HTMLDivElement>(null);
  const more = useRef<HTMLDivElement>(null);
  const single = useRef(false);
  const pending = useRef<{ jobId: string; remaining: Plan } | null>(null);
  const generation = useRef(0);
  const recovery = useRef("");
  const kind = indexOnly ? "空索引" : "房间";
  const entries = (indexOnly ? plan?.indexes : plan?.rooms) ?? [];
  const filtered = useMemo(() => {
    const term = query.trim().toLowerCase();
    return entries.filter((r) =>
      [r.name, r.alias, r.roomId].some((v) => v?.toLowerCase().includes(term)),
    );
  }, [entries, query]);
  const rows = filtered.slice(0, limit);
  useEffect(() => {
    const end = more.current;
    if (!end || limit >= filtered.length) return;
    const watcher = new IntersectionObserver(
      (entries) => {
        if (entries.some((e) => e.isIntersecting)) setLimit((n) => n + 40);
      },
      { root: list.current, rootMargin: "200px" },
    );
    watcher.observe(end);
    return () => watcher.disconnect();
  }, [limit, filtered]);
  const all =
    filtered.length > 0 && filtered.every((r) => picked.has(r.roomId));
  const phrase = "删除 " + picked.size + " 个" + kind;
  const locked = !!busy || !!job.running;
  const selected = entries.filter((r) => picked.has(r.roomId));
  async function scan(reason = "") {
    const epoch = ++generation.current;
    pending.current = null;
    setBusy("scan");
    setError(reason);
    setPicked(new Set());
    setConfirm(null);
    try {
      const next = await request("/orphan-rooms/preview", "POST", {});
      // Keep the TTL relative to server time even on a misconfigured client clock.
      if (epoch === generation.current)
        setPlan({
          ...next,
          expiresAt:
            Date.now() + (next.expiresAt - (next.serverTime ?? Date.now())),
        });
    } catch (e) {
      if (epoch === generation.current) {
        setPlan(null);
        setError((e as Error).message);
      }
    } finally {
      if (epoch === generation.current) setBusy("");
    }
  }

  // Each run consumes its plan. Poll until the job has actually finished
  // before using the server's single-use continuation for untouched rooms.
  const [pollVersion, setPollVersion] = useState(0);
  useEffect(() => {
    let live = true,
      timer: number | undefined;
    const poll = async () => {
      try {
        const result = await request("/orphan-rooms");
        if (!live) return;
        setError("");
        setJob(result);
        if (result.running) {
          setBusy("");
          timer = window.setTimeout(poll, 1500);
          return;
        }
        const next = pending.current;
        pending.current = null;
        if (result.id) {
          notifyAudit();
          notifyTasks();
        }
        if (
          next &&
          next.jobId === result.id &&
          result.ok &&
          result.deleted === result.total &&
          next.remaining.expiresAt > Date.now()
        ) {
          setPlan(next.remaining);
          setBusy("");
        } else {
          const reason = recovery.current;
          recovery.current = "";
          await scan(reason);
        }
      } catch (e) {
        if (!live) return;
        setError((e as Error).message);
        timer = window.setTimeout(poll, 4000);
      }
    };
    timer = window.setTimeout(poll, 0);
    return () => {
      live = false;
      clearTimeout(timer);
      generation.current++;
    };
  }, [pollVersion]);

  useEffect(() => {
    if (!plan || locked) return;
    const refresh = () => {
      if (!document.hidden && Date.now() >= plan.expiresAt)
        void scan(picked.size ? "预检已过期，列表已更新，请重新勾选。" : "");
    };
    const timer = window.setTimeout(
      refresh,
      Math.max(0, plan.expiresAt - Date.now() + 10),
    );
    document.addEventListener("visibilitychange", refresh);
    return () => {
      clearTimeout(timer);
      document.removeEventListener("visibilitychange", refresh);
    };
  }, [plan, locked, picked.size]);

  async function run() {
    if (!plan || confirm !== phrase || locked || !selected.length) return;
    if (Date.now() >= plan.expiresAt) {
      await scan("预检已过期，请核对更新后的列表。");
      return;
    }
    setBusy("run");
    setError("");
    try {
      const next = await request("/orphan-rooms/run", "POST", {
        planId: plan.planId,
        indexOnly,
        ...(selected.length === entries.length
          ? { all: true }
          : { rooms: selected.map((r) => r.roomId) }),
        confirm,
      });
      if (next.nextPlanId) {
        pending.current = {
          jobId: next.id,
          remaining: {
            ...plan,
            planId: next.nextPlanId,
            total: plan.total - selected.length,
            [indexOnly ? "indexes" : "rooms"]: entries.filter(
              (r) => !picked.has(r.roomId),
            ),
          },
        };
      }
      setJob(next);
      setPicked(new Set());
      setBusy("");
      setPollVersion((v) => v + 1);
      notifyTasks();
    } catch (e) {
      // A conflict or transport error may mean the plan was consumed.
      // Check the status and recover a fresh list, never repeat the DELETE.
      recovery.current = (e as Error).message;
      setError(recovery.current);
      setPicked(new Set());
      setBusy("initial");
      setPollVersion((v) => v + 1);
    } finally {
      setConfirm(null);
    }
  }
  function closeConfirmation() {
    if (busy) return;
    if (single.current) setPicked(new Set());
    single.current = false;
    setConfirm(null);
  }
  function toggle(rooms: Candidate[], checked: boolean) {
    setPicked((old) => {
      const next = new Set(old);
      for (const r of rooms)
        if (checked) next.add(r.roomId);
        else next.delete(r.roomId);
      return next;
    });
  }
  return (
    <div className="retention">
      <section className="ret-card">
        <div className="ret-head">
          <h3>
            <Globe2 size={17} />
            悬空房间
          </h3>
          <Button
            kind={plan ? "" : "primary"}
            onClick={() => scan()}
            disabled={locked}
          >
            {busy === "scan" || busy === "initial" ? (
              <LoaderCircle className="spin" size={16} />
            ) : (
              <ScanSearch size={16} />
            )}
            {busy === "scan" || busy === "initial"
              ? "扫描中…"
              : plan
                ? "刷新列表"
                : "重试扫描"}
          </Button>
        </div>
        <small>
          查找没有本服成员加入的房间，包括仍有远端成员的联邦房间。删除仅影响本机。执行前会重新核对成员，发现变化自动跳过。
        </small>
        {job.id && (
          <div className="orphan-status" role="status">
            {job.stage} ·{" "}
            {job.running
              ? "已处理 " + job.processed + " / " + job.total
              : "已删除 " +
                job.deleted +
                (job.indexOnly
                  ? " 个空索引，跳过或未核实 "
                  : " 个房间，跳过或未核实 ") +
                job.failed +
                " 个"}
          </div>
        )}
        <ErrorBox error={error} />
      </section>
      {plan && (
        <section className="ret-card">
          <div className="ret-head">
            <h3>扫描结果</h3>
            <small>
              共 {plan.total} 个房间 · 预检有效至 {fmtDate(plan.expiresAt)}
            </small>
          </div>
          <div className="tabs orphan-tabs" role="group" aria-label="清理对象">
            {[false, true].map((index) => (
              <button
                type="button"
                key={String(index)}
                disabled={locked}
                className={index === indexOnly ? "active" : ""}
                aria-pressed={index === indexOnly}
                onClick={() => {
                  if (index === indexOnly) return;
                  setIndexOnly(index);
                  setPicked(new Set());
                  setConfirm(null);
                  setLimit(40);
                  setQuery("");
                  list.current?.scrollTo(0, 0);
                }}
              >
                {index ? "空索引" : "悬空房间"} ·{" "}
                {index ? (plan.indexes?.length ?? 0) : plan.rooms.length}
              </button>
            ))}
          </div>
          {indexOnly && (
            <small>
              这些目录记录没有房间事件、成员或媒体引用。仅清理已核实的空索引，不执行附件删除。
            </small>
          )}
          {!!plan.unavailable && (
            <details className="ret-disclosure">
              <summary>
                有 {plan.unavailable} 个条目无法核实，已从可选列表排除
              </summary>
              {plan.issues?.map((i) => (
                <p key={i.roomId}>
                  {i.roomId} · {i.message}
                </p>
              ))}
            </details>
          )}
          {entries.length === 0 && (
            <div className="orphan-empty">
              {indexOnly ? "没有可清理的空索引" : "没有可清理的悬空房间"}
            </div>
          )}
          {entries.length > 0 && (
            <>
              <input
                type="search"
                aria-label={indexOnly ? "筛选空索引" : "筛选悬空房间"}
                placeholder={
                  indexOnly ? "搜索房间 ID" : "搜索房间名、别名或 ID"
                }
                value={query}
                onChange={(e) => {
                  setQuery(e.target.value);
                  setLimit(40);
                  list.current?.scrollTo(0, 0);
                }}
              />
              <div className="ret-head">
                <label className="orphan-choice">
                  <input
                    type="checkbox"
                    checked={all}
                    disabled={!filtered.length || locked}
                    onChange={(e) => toggle(filtered, e.target.checked)}
                  />
                  全选搜索结果（{filtered.length}）
                </label>
                <Button
                  kind="danger-soft"
                  disabled={locked || !picked.size}
                  onClick={() => {
                    single.current = false;
                    setConfirm("");
                  }}
                >
                  <Trash2 size={15} />
                  删除已选（{picked.size}）
                </Button>
              </div>
              <div className="orphan-list" ref={list}>
                {!rows.length && (
                  <div className="orphan-empty">没有与搜索条件匹配的房间</div>
                )}
                {rows.map((r) => (
                  <div className="orphan-row" key={r.roomId}>
                    <label className="orphan-choice orphan-item">
                      <input
                        type="checkbox"
                        disabled={locked}
                        checked={picked.has(r.roomId)}
                        onChange={(e) => toggle([r], e.target.checked)}
                      />
                      {indexOnly ? (
                        <span>
                          <Globe2 size={18} />
                        </span>
                      ) : (
                        <Icon room={r} homeserver={session.homeserver} />
                      )}
                      <span>
                        <b>
                          {indexOnly
                            ? "空索引"
                            : r.name || r.alias || "未命名房间"}
                        </b>
                        <small>{r.roomId}</small>
                      </span>
                      <Badge>
                        {indexOnly
                          ? "无事件"
                          : r.remote
                            ? "远端 " + r.remote + " 人"
                            : "无成员"}
                        {r.encrypted ? " · 加密" : ""}
                      </Badge>
                    </label>
                    <Button
                      kind="icon"
                      title={"删除 " + (r.name || r.roomId)}
                      disabled={locked || picked.size > 0}
                      onClick={() => {
                        single.current = true;
                        setPicked(new Set([r.roomId]));
                        setConfirm("");
                      }}
                    >
                      <Trash2 size={16} />
                    </Button>
                  </div>
                ))}
                {limit < filtered.length && (
                  <div className="infinite-end" ref={more}>
                    <Button kind="text" onClick={() => setLimit((n) => n + 40)}>
                      继续加载
                    </Button>
                  </div>
                )}
              </div>
            </>
          )}
        </section>
      )}
      {job.id && (
        <section className="ret-card" aria-live="polite">
          <div className="ret-head">
            <h3>
              {job.running ? <LoaderCircle className="spin" size={16} /> : null}
              {job.stage}
            </h3>
            <small>{fmtDate(job.finishedAt || job.startedAt)}</small>
          </div>
          {job.running && (
            <progress
              className="orphan-progress"
              value={job.processed}
              max={job.total}
            />
          )}
          <div className="ret-metrics">
            {[
              ["已处理", job.processed + "/" + job.total],
              [job.indexOnly ? "已清理索引" : "已删除房间", job.deleted],
              ["跳过或未核实", job.failed],
              ...(job.indexOnly
                ? []
                : [
                    ["删除附件", job.media?.deleted ?? "—"],
                    ["附件原大小", job.media ? bytes(job.media.bytes) : "—"],
                  ]),
            ].map(([k, v]) => (
              <div key={k}>
                <small>{k}</small>
                <b>{v}</b>
              </div>
            ))}
          </div>
          {job.media && !job.indexOnly && (
            <small>
              保留 {job.media.kept} 个本地附件，删除未核实 {job.media.failed}{" "}
              个，远端引用 {job.media.remote} 个，加密房间{" "}
              {job.media.encryptedRooms} 个。实际磁盘回收量以主机为准。
            </small>
          )}
          <ErrorBox error={job.media?.error} />
          {job.issues?.length > 0 && (
            <details className="ret-disclosure">
              <summary>查看异常条目（最多 40 条）</summary>
              {job.issues.map((i: Data) => (
                <p key={i.roomId}>
                  {i.roomId} · {i.message}
                </p>
              ))}
            </details>
          )}
        </section>
      )}
      {confirm !== null && (
        <Modal
          title={indexOnly ? "清理空索引" : "永久删除悬空房间"}
          onClose={closeConfirmation}
        >
          <div className="modal-body retention">
            <p>
              {indexOnly
                ? "将从本机目录清理以下空索引。执行前会复查，发现房间重新出现或存在媒体引用时自动跳过。"
                : "将删除以下房间在本机的历史与状态，并清理可核实的独占上传附件。操作不可撤销。"}
            </p>
            <div className="orphan-confirm">
              {selected.map((r) => (
                <div key={r.roomId}>
                  <b>
                    {indexOnly ? "空索引" : r.name || r.alias || "未命名房间"}
                  </b>
                  <small>{r.roomId}</small>
                </div>
              ))}
            </div>
            <small>
              {indexOnly
                ? "操作不可撤销。清理后将重新核对目录。"
                : "保留其他房间引用的文件、头像和无法确认归属的附件。加密内容、远端缓存及其他服务器或设备的副本无法保证清除。"}
            </small>
            <label className="field">
              <span>输入「{phrase}」确认</span>
              <input
                autoComplete="off"
                value={confirm}
                onChange={(e) => setConfirm(e.target.value)}
                disabled={locked}
              />
            </label>
            <div className="inline">
              <Button disabled={locked} onClick={closeConfirmation}>
                取消
              </Button>
              <Button
                kind="danger"
                disabled={locked || confirm !== phrase}
                onClick={run}
              >
                确认永久删除
              </Button>
            </div>
          </div>
        </Modal>
      )}
    </div>
  );
}
