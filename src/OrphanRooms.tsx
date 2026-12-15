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
import { InfiniteEnd, useInfinite } from "./infinite";

type Candidate = {
  roomId: string;
  name?: string;
  alias?: string;
  remote: number;
  encrypted: boolean;
};
type Plan = {
  planId: string;
  total: number;
  rooms: Candidate[];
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

export function OrphanRooms({
  session,
  onChange,
}: {
  session: Session;
  onChange: () => void;
}) {
  const [plan, setPlan] = useState<Plan | null>(null),
    [job, setJob] = useState<Data>({}),
    [busy, setBusy] = useState(""),
    [error, setError] = useState("");
  const [picked, setPicked] = useState(new Set<string>()),
    [query, setQuery] = useState(""),
    [confirm, setConfirm] = useState<string | null>(null);
  const changed = useRef(onChange);
  changed.current = onChange;
  const filtered = useMemo(() => {
    const term = query.trim().toLowerCase();
    return (plan?.rooms || []).filter((r) =>
      [r.name, r.alias, r.roomId].some((v) => v?.toLowerCase().includes(term)),
    );
  }, [plan, query]);
  const rows = useInfinite(
    async (from) => ({
      rooms: filtered.slice(from, from + 40),
      next: from + 40 < filtered.length ? from + 40 : null,
    }),
    "rooms",
    "next",
    "roomId",
    [filtered],
  );
  const all =
    filtered.length > 0 && filtered.every((r) => picked.has(r.roomId));
  const phrase = "删除 " + picked.size + " 个房间";
  const locked = !!busy || !!job.running;
  const selected = plan?.rooms.filter((r) => picked.has(r.roomId)) || [];
  useEffect(() => {
    let live = true,
      timer: number | undefined;
    async function poll() {
      try {
        const result = await request("/orphan-rooms");
        if (!live) return;
        setJob(result);
        if (!result.running) {
          if (job.running) {
            changed.current();
            notifyAudit();
            notifyTasks();
          }
          return;
        }
      } catch (e) {
        if (!live) return;
        setError((e as Error).message);
        if (!job.running) return;
      }
      timer = window.setTimeout(poll, 1500);
    }
    void poll();
    return () => {
      live = false;
      clearTimeout(timer);
    };
  }, [job.id, job.running]);
  async function scan() {
    setBusy("scan");
    setPlan(null);
    setError("");
    setPicked(new Set());
    setQuery("");
    try {
      setPlan(await request("/orphan-rooms/preview", "POST", {}));
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy("");
    }
  }
  async function run() {
    if (!plan || confirm !== phrase || locked || !selected.length) return;
    setBusy("run");
    setError("");
    try {
      const next = await request("/orphan-rooms/run", "POST", {
        planId: plan.planId,
        ...(selected.length === plan.rooms.length
          ? { all: true }
          : { rooms: selected.map((r) => r.roomId) }),
        confirm,
      });
      setJob(next);
      setPlan(null);
      setPicked(new Set());
      notifyTasks();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setConfirm(null);
      setBusy("");
    }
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
          <Button kind={plan ? "" : "primary"} onClick={scan} disabled={locked}>
            {busy === "scan" ? (
              <LoaderCircle className="spin" size={16} />
            ) : (
              <ScanSearch size={16} />
            )}
            {busy === "scan" ? "扫描中…" : plan ? "重新扫描" : "扫描房间"}
          </Button>
        </div>
        <small>
          查找没有本服成员加入的房间，包括仍有远端成员的联邦房间。删除仅影响本机。执行前会重新核对成员，发现变化自动跳过。
        </small>
        <ErrorBox error={error} />
      </section>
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
              ["已删除房间", job.deleted],
              ["跳过或未核实", job.failed],
              ["删除附件", job.media?.deleted ?? "—"],
              ["附件原大小", job.media ? bytes(job.media.bytes) : "—"],
            ].map(([k, v]) => (
              <div key={k}>
                <small>{k}</small>
                <b>{v}</b>
              </div>
            ))}
          </div>
          {job.media && (
            <small>
              保留 {job.media.kept} 个本地附件，删除未核实 {job.media.failed}{" "}
              个，远端引用 {job.media.remote} 个，加密房间{" "}
              {job.media.encryptedRooms} 个。实际磁盘回收量以主机为准。
            </small>
          )}
          <ErrorBox error={job.media?.error} />
          {job.issues?.length > 0 && (
            <details className="ret-disclosure">
              <summary>查看异常房间（最多 40 条）</summary>
              {job.issues.map((i: Data) => (
                <p key={i.roomId}>
                  {i.roomId} · {i.message}
                </p>
              ))}
            </details>
          )}
        </section>
      )}
      {plan && (
        <section className="ret-card">
          <div className="ret-head">
            <h3>发现 {plan.rooms.length} 个悬空房间</h3>
            <small>
              已扫描 {plan.total} 个房间 · 到 {fmtDate(plan.expiresAt)} 有效
            </small>
          </div>
          {plan.rooms.length > 0 && (
            <>
              <input
                type="search"
                aria-label="筛选悬空房间"
                placeholder="搜索房间名、别名或 ID"
                value={query}
                onChange={(e) => setQuery(e.target.value)}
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
                  onClick={() => setConfirm("")}
                >
                  <Trash2 size={15} />
                  删除已选（{picked.size}）
                </Button>
              </div>
              <div>
                {(rows.data?.rooms || []).map((r: Candidate) => (
                  <label className="orphan-choice orphan-item" key={r.roomId}>
                    <input
                      type="checkbox"
                      disabled={locked}
                      checked={picked.has(r.roomId)}
                      onChange={(e) => toggle([r], e.target.checked)}
                    />
                    <Icon room={r} homeserver={session.homeserver} />
                    <span>
                      <b>{r.name || r.alias || "未命名房间"}</b>
                      <small>{r.roomId}</small>
                    </span>
                    <Badge>
                      {r.remote ? "远端 " + r.remote + " 人" : "无成员"}
                      {r.encrypted ? " · 加密" : ""}
                    </Badge>
                  </label>
                ))}
              </div>
              <InfiniteEnd
                list={rows}
                count={rows.data?.rooms.length || 0}
                total={filtered.length}
              />
            </>
          )}
        </section>
      )}
      {confirm !== null && (
        <Modal
          title="永久删除悬空房间"
          onClose={() => {
            if (!busy) setConfirm(null);
          }}
        >
          <div className="modal-body retention">
            <p>
              将删除以下房间在本机的历史与状态，并清理可核实的独占本地附件。操作不可撤销。
            </p>
            <div className="orphan-confirm">
              {selected.map((r) => (
                <div key={r.roomId}>
                  <b>{r.name || r.alias || "未命名房间"}</b>
                  <small>{r.roomId}</small>
                </div>
              ))}
            </div>
            <small>
              保留其他房间引用的文件、头像和无法确认归属的附件。加密内容、远端缓存及其他服务器或设备的副本无法保证清除。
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
              <Button disabled={locked} onClick={() => setConfirm(null)}>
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
