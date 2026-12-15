import { useEffect, useState } from "react";
import {
  AlertCircle,
  Cloud,
  ShieldCheck,
  RefreshCw,
  Clock3,
} from "lucide-react";
import { request, fmtDate, toast, notifyTasks, notifyAudit } from "./api";
import { Badge, Button, ErrorBox, Loading, Modal, useLoad } from "./ui";
import "./s3.css";

type Rules = {
  enabled: boolean;
  transitionDays: number | null;
  abortDays: number | null;
};
type Bucket = {
  id: string;
  target: string;
  bucket: string;
  prefix: string;
  canEdit: boolean;
  running: boolean;
  interval: number;
  usage?: { bytes: number; count: number; at: number };
  usageError?: string;
  lifecycleError?: string;
  lifecycle?: {
    revision: string;
    rules?: Rules;
    others: number;
    risks: number;
    conflict: boolean;
  };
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
  kind,
  close,
  done,
}: {
  b: Bucket;
  kind: "budget" | "lifecycle";
  close: () => void;
  done: () => void;
}) {
  const old = b.lifecycle?.rules;
  const [limit, setLimit] = useState(String(b.limitGiB || ""));
  const [warn, setWarn] = useState(String(b.warnPercent));
  const [enabled, setEnabled] = useState(old?.enabled ?? true);
  const [transition, setTransition] = useState(
    String(old?.transitionDays || ""),
  );
  const [abort, setAbort] = useState(String(old?.abortDays || ""));
  const [busy, setBusy] = useState(false),
    [error, setError] = useState("");
  const life = kind === "lifecycle";
  async function save() {
    if (busy) return;
    setBusy(true);
    setError("");
    try {
      await request(
        "/s3/" + kind,
        "POST",
        life
          ? {
              id: b.id,
              confirm: b.target,
              revision: b.lifecycle?.revision,
              rules: {
                enabled,
                transitionDays: Number(transition) || null,
                abortDays: Number(abort) || null,
              },
            }
          : { id: b.id, limitGiB: Number(limit), warnPercent: Number(warn) },
      );
      toast(life ? "已回读并核对存储桶规则" : "容量告警已保存", "success");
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
    <Modal title={life ? "存储桶生命周期" : "容量告警"} onClose={close}>
      <form
        className="s3-form"
        onSubmit={(e) => {
          e.preventDefault();
          void save();
        }}
      >
        <code>{b.target}</code>
        {life ? (
          <>
            <div className="s3-note">
              <ShieldCheck size={18} />
              只调整存储级别和未完成的上传，保留全部已上传文件，包括用户和房间头像。
            </div>
            {old && (
              <label className="s3-switch">
                <input
                  type="checkbox"
                  checked={enabled}
                  onChange={(e) => setEnabled(e.target.checked)}
                />
                启用面板规则
              </label>
            )}
            {enabled ? (
              <>
                <label>
                  转入低频存储（天）
                  <input
                    type="number"
                    min={30}
                    max={36500}
                    placeholder="留空表示不转换"
                    value={transition}
                    onChange={(e) => setTransition(e.target.value)}
                  />
                  <small>
                    至少 30
                    天。低频对象仍可读取，可能产生转换费、取回费和最低存储时长费用。
                  </small>
                </label>
                <label>
                  终止未完成的分片上传（天）
                  <input
                    type="number"
                    min={1}
                    max={365}
                    placeholder="留空表示不终止"
                    value={abort}
                    onChange={(e) => setAbort(e.target.value)}
                  />
                  <small>
                    只清理尚未合并为文件的分片。超时的上传需要重新开始。
                  </small>
                </label>
                <p>
                  将更新此范围的面板规则，保留其他 {b.lifecycle?.others}{" "}
                  条规则。请勿同时在服务商控制台修改。
                </p>
              </>
            ) : (
              <p>
                停用后将停止后续转换和分片清理，已经转入低频存储的文件保持原存储级别。
              </p>
            )}
          </>
        ) : (
          <>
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
          </>
        )}
        <ErrorBox error={error} />
        <div className="s3-actions">
          <Button disabled={busy} onClick={close}>
            取消
          </Button>
          <Button
            kind="primary"
            type="submit"
            disabled={busy || (life && enabled && !transition && !abort)}
          >
            {busy ? "正在保存…" : life ? "确认更新桶规则" : "保存告警"}
          </Button>
        </div>
      </form>
    </Modal>
  );
}

function Card({ b, reload }: { b: Bucket; reload: () => void }) {
  const [edit, setEdit] = useState<{
    b: Bucket;
    kind: "budget" | "lifecycle";
  }>();
  const [busy, setBusy] = useState(false),
    [err, setErr] = useState("");
  const { usage: u, lifecycle: l, level } = b;
  const alerts = level === "warning" || level === "over";
  const ratio = u && b.limitGiB ? (100 * u.bytes) / (b.limitGiB * gib) : null;
  const rule = l?.rules;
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
          {running ? "正在统计…" : "扫描"}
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
        <Button onClick={() => setEdit({ b, kind: "budget" })}>容量告警</Button>
      </div>
      <ErrorBox
        error={
          b.usageError && b.usageError + (u ? "。上方保留上次成功的结果" : "")
        }
      />
      <div className="s3-rules">
        <div className="s3-between">
          <h4>
            <Clock3 size={15} />
            生命周期
          </h4>
          <Badge tone={rule?.enabled ? "green" : ""}>
            {!l
              ? "未核实"
              : rule?.enabled
                ? "面板规则已启用"
                : rule
                  ? "已停用"
                  : "无面板规则"}
          </Badge>
        </div>
        <ErrorBox error={b.lifecycleError} />
        {l && l.risks > 0 && (
          <div role="alert" className="s3-warn">
            <AlertCircle size={16} />
            {l.risks}{" "}
            条外部到期规则可能删除头像。请在存储服务控制台核查，面板已锁定写入。
          </div>
        )}
        {l?.conflict && (
          <ErrorBox error="同名规则含有面板不支持的设置，已锁定写入。" />
        )}
        {rule?.enabled && (
          <div className="s3-lines">
            {rule.transitionDays && (
              <span>{rule.transitionDays} 天后转入低频存储</span>
            )}
            {rule.abortDays && (
              <span>{rule.abortDays} 天后终止未完成的分片上传</span>
            )}
          </div>
        )}
        <div className="s3-between">
          <span>
            {l ? "其他规则 " + l.others + " 条" : "请扫描或检查读取权限"}
          </span>
          {b.canEdit ? (
            <Button
              disabled={running || !l || !!l.risks || l.conflict}
              onClick={() => setEdit({ b, kind: "lifecycle" })}
            >
              设置生命周期
            </Button>
          ) : (
            <span>配置为只读</span>
          )}
        </div>
      </div>
      <footer>
        {u ? "统计于 " + fmtDate(u.at) : "尚无统计"} ·{" "}
        {b.interval ? "每 " + b.interval + " 分钟扫描" : "手动扫描"}
      </footer>
      {edit && (
        <Edit
          {...edit}
          close={() => {
            setEdit(undefined);
            reload();
          }}
          done={() => {
            setEdit(undefined);
            reload();
          }}
        />
      )}
    </article>
  );
}

export default function S3Storage() {
  const result = useLoad<{ buckets: Bucket[] }>(() => request("/s3"));
  const buckets = result.data?.buckets ?? [];
  const running = buckets.some((b) => b.running);
  useEffect(() => {
    if (!buckets.length) return;
    const sync = () => {
      if (!document.hidden) result.reload(true);
    };
    const timer = window.setInterval(sync, running ? 2000 : 60000);
    document.addEventListener("visibilitychange", sync);
    return () => {
      clearInterval(timer);
      document.removeEventListener("visibilitychange", sync);
    };
  }, [running, buckets.length]);
  return (
    <section className="s3-page">
      <div className="s3-note">
        <ShieldCheck size={19} />
        <span>
          头像保护 ·
          桶规则不会删除已上传的对象。容量只统计当前文件，不含历史版本和未完成分片，实际账单以服务商为准。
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
            <Card key={b.id} b={b} reload={() => result.reload(true)} />
          ))}
        </div>
      )}
    </section>
  );
}
