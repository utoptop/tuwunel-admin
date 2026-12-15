import { useEffect, useState, useRef } from "react";
import {
  AlertCircle,
  Cloud,
  ShieldCheck,
  RefreshCw,
  HardDrive,
} from "lucide-react";
import { request, fmtDate, toast, notifyTasks, notifyAudit } from "./api";
import { Button, ErrorBox, Loading, Modal } from "./ui";
import "./s3.css";

type Usage = { bytes: number; count: number; at: number };
type Bucket = {
  id: string;
  target: string;
  bucket: string;
  prefix: string;
  running: boolean;
  interval: number;
  usage?: Usage;
  disk?: Usage;
  diskError?: string;
  diskConfigured: boolean;
  usageError?: string;
  limitGiB: number;
  warnPercent: number;
  level: "ok" | "over" | "warning" | "unknown";
};
const gib = 2 ** 30;
function size(value: number) {
  const index = Math.min(
    5,
    Math.max(0, Math.floor(Math.log2(Math.max(1, value)) / 10)),
  );
  return (
    (value / 1024 ** index).toLocaleString("zh-CN", {
      maximumFractionDigits: 2,
    }) +
    " " +
    ["B", "KiB", "MiB", "GiB", "TiB", "PiB"][index]
  );
}
function Edit({
  b,
  close,
  done,
}: {
  b: Bucket;
  close: () => void;
  done: () => void;
}) {
  const [limit, setLimit] = useState(String(b.limitGiB || ""));
  const [warn, setWarn] = useState(String(b.warnPercent));
  const [busy, setBusy] = useState(false),
    [error, setError] = useState("");
  async function save() {
    if (busy) return;
    setBusy(true);
    setError("");
    try {
      await request("/s3/budget", "POST", {
        id: b.id,
        limitGiB: Number(limit),
        warnPercent: Number(warn),
      });
      toast("容量告警已保存", "success");
      notifyTasks();
      notifyAudit();
      done();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }
  return (
    <Modal title="S3 容量告警" onClose={close}>
      <form
        className="s3-form"
        onSubmit={(e) => {
          e.preventDefault();
          void save();
        }}
      >
        <code>{b.target}</code>
        <label>
          容量预算（GiB）
          <input
            type="number"
            min={0}
            max={8388607}
            placeholder="留空关闭容量告警"
            value={limit}
            onChange={(e) => setLimit(e.target.value)}
          />
        </label>
        <label>
          预警阈值（%）
          <input
            type="number"
            required
            min={1}
            max={100}
            value={warn}
            onChange={(e) => setWarn(e.target.value)}
          />
        </label>
        <p>
          达到阈值后在服务器概览和此页面提醒。超过预算仍可上传，面板不会自动删除文件。
        </p>
        <ErrorBox error={error} />
        <div className="s3-actions">
          <Button disabled={busy} onClick={close}>
            取消
          </Button>
          <Button kind="primary" type="submit" disabled={busy}>
            {busy ? "正在保存…" : "保存告警"}
          </Button>
        </div>
      </form>
    </Modal>
  );
}

function Card({ b, reload }: { b: Bucket; reload: () => void }) {
  const [edit, setEdit] = useState(false);
  const [busy, setBusy] = useState(false),
    [err, setErr] = useState("");
  const { usage: u, level } = b;
  const alerts = level === "warning" || level === "over";
  const ratio = u && b.limitGiB ? (100 * u.bytes) / (b.limitGiB * gib) : null;
  async function refresh() {
    setBusy(true);
    setErr("");
    try {
      await request("/s3/refresh", "POST", { id: b.id });
      reload();
    } catch (e) {
      setErr((e as Error).message);
    } finally {
      setBusy(false);
    }
  }
  const running = b.running || busy;
  return (
    <article className={"s3-card " + level}>
      <header>
        <div className="s3-name">
          <Cloud size={21} />
          <div>
            <h3>{b.id}</h3>
            <code>{b.target}</code>
          </div>
        </div>
        <Button disabled={running} onClick={refresh}>
          <RefreshCw size={14} className={running ? "spin" : ""} />
          {running ? "正在统计…" : "立即刷新"}
        </Button>
      </header>
      <ErrorBox error={err} />
      {alerts && (
        <div role="alert" className="s3-warn">
          <AlertCircle size={17} />
          {level === "over"
            ? "已达到容量预算"
            : "已达到预警阈值 " + b.warnPercent + "%"}
          ，上传仍可继续。
        </div>
      )}
      <div className="s3-stats">
        <div>
          <span>当前对象用量</span>
          <strong>{u ? size(u.bytes) : "—"}</strong>
        </div>
        <div>
          <span>对象数量</span>
          <strong>{u ? u.count.toLocaleString("zh-CN") : "—"}</strong>
        </div>
        <div>
          <span>容量预算</span>
          <strong>
            {b.limitGiB ? b.limitGiB.toLocaleString() + " GiB" : "未设置"}
          </strong>
        </div>
      </div>
      {ratio !== null && (
        <div className="s3-track">
          <span style={{ width: Math.min(100, ratio) + "%" }} />
          <i style={{ left: b.warnPercent + "%" }} />
        </div>
      )}
      <div className="s3-between">
        <span>
          {ratio !== null
            ? "已用 " + ratio.toFixed(1) + "% · " + b.warnPercent + "% 预警"
            : b.limitGiB
              ? "等待完整统计"
              : "仅统计用量"}
        </span>
        <Button onClick={() => setEdit(true)}>容量告警</Button>
      </div>
      <ErrorBox
        error={
          b.usageError && b.usageError + (u ? "。上方保留上次成功的结果" : "")
        }
      />
      {b.diskConfigured && (
        <div className="s3-disk">
          <div className="s3-between">
            <h4>
              <HardDrive size={16} />
              本地媒体目录
            </h4>
            <strong>
              {b.disk
                ? size(b.disk.bytes) +
                  " · " +
                  b.disk.count.toLocaleString() +
                  " 个文件"
                : "—"}
            </strong>
          </div>
          <ErrorBox
            error={
              b.diskError && b.diskError + (b.disk ? "，显示上次成功结果" : "")
            }
          />
        </div>
      )}
      <footer>
        上次成功统计 {u ? fmtDate(u.at) : "—"} · 页面打开时每分钟自动刷新
        {b.interval > 0 ? " · 后台每 " + b.interval + " 分钟更新" : ""}
      </footer>
      {edit && (
        <Edit
          b={b}
          close={() => setEdit(false)}
          done={() => {
            setEdit(false);
            reload();
          }}
        />
      )}
    </article>
  );
}

// Visible pages trigger actual inventories. Only poll cached reports during
// a scan. Serialize requests and cancel the next tick when the tab is hidden.
export function useInventory(active: boolean, watch: boolean) {
  const [data, setData] = useState<Bucket[]>();
  const [error, setError] = useState("");
  const [revision, setRevision] = useState(0);
  useEffect(() => {
    if (!active) {
      setData(undefined);
      setError("");
      return;
    }
    let disposed = false,
      pending = false,
      timer: number;
    async function refresh(trigger: boolean) {
      if (disposed || pending || document.hidden) return;
      window.clearTimeout(timer);
      pending = true;
      let running = false;
      try {
        const list = () => request<{ buckets: Bucket[] }>("/s3");
        let { buckets } = await list();
        if (trigger && !disposed) {
          const started = await Promise.all(
            buckets.map((b) =>
              b.running
                ? true
                : request<{ running: boolean }>("/s3/refresh", "POST", {
                    id: b.id,
                    automatic: true,
                  }).then((v) => v.running),
            ),
          );
          if (started.some(Boolean) && !disposed) ({ buckets } = await list());
        }
        if (disposed) return;
        running = buckets.some((b) => b.running);
        setData(buckets);
        setError("");
      } catch (e) {
        if (!disposed) setError((e as Error).message);
      } finally {
        pending = false;
        if (!disposed && (watch || running))
          timer = window.setTimeout(
            () => void refresh(!running),
            running ? 2000 : 60000,
          );
      }
    }
    const resume = () => {
      if (!document.hidden) void refresh(true);
    };
    resume();
    document.addEventListener("visibilitychange", resume);
    return () => {
      disposed = true;
      clearTimeout(timer);
      document.removeEventListener("visibilitychange", resume);
    };
  }, [active, watch, revision]);
  return {
    buckets: data || [],
    loading: !data && !error,
    error,
    reload: () => setRevision((v) => v + 1),
  };
}

type Copies = {
  disk: number | null;
  s3: number | null;
  count: number;
  at: number;
  unmatched: number;
  error?: string;
};
export function useCopies(active: boolean, rows?: { user_id: string }[]) {
  const { buckets, loading, error } = useInventory(active, false);
  const [results, setResults] = useState<Record<string, Copies>>({});
  const done = useRef(new Set<string>());
  const ready =
    active && buckets.length > 0 && !buckets.some((b) => b.running) && !error;
  useEffect(() => {
    if (!rows || !active) {
      done.current.clear();
      setResults({});
      return;
    }
    if (!ready) return;
    let disposed = false;
    const queue = rows
      .map((r) => r.user_id)
      .filter((id) => !done.current.has(id));
    async function worker() {
      while (!disposed && queue.length) {
        const id = queue.shift()!;
        try {
          const value = await request<Copies>("/s3/users", "POST", {
            user_id: id,
          });
          if (!disposed) {
            done.current.add(id);
            setResults((old) => ({ ...old, [id]: value }));
          }
        } catch (e) {
          if (!disposed)
            setResults((old) => ({
              ...old,
              [id]: {
                disk: null,
                s3: null,
                unmatched: 0,
                at: 0,
                count: 0,
                error: (e as Error).message,
              },
            }));
        }
      }
    }
    void worker();
    void worker();
    return () => {
      disposed = true;
    };
  }, [rows, active, ready]);
  return {
    results,
    error:
      error ||
      (!loading && active && !buckets.length ? "当前服务器未配置存储统计" : ""),
  };
}

export function CopySize({
  row,
  count,
  kind,
  error,
}: {
  row?: Copies;
  count: number;
  kind: "disk" | "s3";
  error: string;
}) {
  if (error || row?.error)
    return <span title={error || row?.error}>不可用</span>;
  if (!row) return <span className="copy-pending">核对中…</span>;
  const value = row[kind];
  if (value === null)
    return <span title="未挂载、清单不可用或超出索引上限">—</span>;
  const partial = row.unmatched > 0 || count !== row.count;
  const note =
    count !== row.count
      ? "上传清单已变化，请刷新"
      : row.unmatched
        ? row.unmatched + " 个原件未定位"
        : "已核对";
  return (
    <span title={note + " · " + fmtDate(row.at)}>
      {partial ? (value ? "≥ " + size(value) : "未确定") : size(value)}
    </span>
  );
}

export default function S3Storage() {
  const result = useInventory(true, true);
  const { buckets } = result;
  return (
    <section className="s3-page">
      <div className="s3-note">
        <ShieldCheck size={19} />
        <span>
          只读统计 ·
          只列出当前对象，不含历史版本和未完成分片。面板不读写桶生命周期规则。Tuwunel
          清理本服上传时会尝试删除磁盘和 S3 上的匹配副本。
        </span>
      </div>
      <ErrorBox error={result.error} />
      {result.loading ? (
        <Loading />
      ) : !result.error && !buckets.length ? (
        <article className="s3-card s3-empty">
          <Cloud size={32} />
          <h3>尚未接入对象存储</h3>
          <p>
            在面板的 config.toml
            中添加存储桶，并以只读方式挂载独立的凭据文件。支持 Cloudflare R2
            和兼容 S3 的服务。
          </p>
          <details>
            <summary>查看 R2 配置示例</summary>
            <pre>{`[[s3.buckets]]
id = "matrix-media"
homeserver = "https://matrix.example.org"
server_name = "example.org"
endpoint = "https://ACCOUNT_ID.r2.cloudflarestorage.com"
bucket = "matrix-media"
prefix = "media/"
credentials_file = "/run/secrets/s3.toml"
budget = { limit_gib = 100, warn_percent = 80 }`}</pre>
            <p>
              目录应与 Tuwunel 的 base_path 相同。凭据文件包含 key 和
              secret。配置生效需要重启管理面板。
            </p>
          </details>
        </article>
      ) : (
        <div className="s3-grid">
          {buckets.map((b) => (
            <Card key={b.id} b={b} reload={result.reload} />
          ))}
        </div>
      )}
    </section>
  );
}
