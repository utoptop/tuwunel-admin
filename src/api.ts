export type Session = {
  s3Protected?: boolean;
  userId: string;
  csrf: string;
  homeserver: string;
  expires: number;
};
export type Endpoint = {
  id: string;
  group: string;
  label: string;
  method: string;
  path: string;
  query: Record<string, unknown>;
  body?: unknown;
  note: string;
};
export type Data = Record<string, any>;
let csrf = "";
export function setSession(value: Session | null) {
  csrf = value?.csrf || "";
}
export function notifyTasks() {
  window.dispatchEvent(new Event("tasks-updated"));
}
export function notifyAudit() {
  window.dispatchEvent(new Event("audit-updated"));
}
export function openActivityDrawer(tab: "tasks" | "audit" = "tasks") {
  window.dispatchEvent(
    new CustomEvent("open-activity-drawer", { detail: tab }),
  );
}
export function toast(
  message: string,
  tone: "info" | "success" | "error" = "info",
) {
  window.dispatchEvent(
    new CustomEvent("app-toast", { detail: { message, tone } }),
  );
}
export function copyText(text: string, label = "内容") {
  navigator.clipboard
    ?.writeText(text)
    .then(() => toast(`已复制${label}`, "success"))
    .catch(() => toast("复制失败，请手动选择复制", "error"));
}
export async function request<T = any>(
  path: string,
  method = "GET",
  body?: unknown,
  signal?: AbortSignal,
): Promise<T> {
  const response = await fetch("/api" + path, {
    method,
    signal,
    credentials: "same-origin",
    headers: {
      ...(body === undefined ? {} : { "Content-Type": "application/json" }),
      ...(csrf ? { "X-CSRF-Token": csrf } : {}),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await response.text();
  let data: any = {};
  if (text) {
    try {
      data = JSON.parse(text);
    } catch {
      if (!response.ok) {
        throw Object.assign(
          new Error(`服务器返回异常响应（HTTP ${response.status}），请检查反向代理或服务状态`),
          { status: response.status },
        );
      }
      throw new Error("服务器返回了非 JSON 响应");
    }
  }
  if (!response.ok) {
    if (
      response.status === 401 &&
      path !== "/login" &&
      path !== "/session" &&
      !path.startsWith("/auth/")
    )
      window.dispatchEvent(new Event("session-expired"));
    throw Object.assign(
      new Error(data.error || `请求失败（HTTP ${response.status}）`),
      { status: response.status, code: data.errcode },
    );
  }
  return data;
}
export const admin = (
  id: string,
  params: Data = {},
  query: Data = {},
  body?: unknown,
  confirm = false,
) => request("/admin", "POST", { id, params, query, body, confirm });
export const fmtDate = (value: any) =>
  value ? new Date(value).toLocaleString("zh-CN", { hour12: false }) : "—";
export const fmtDuration = (ms?: number) => {
  if (ms === undefined || ms === null || !Number.isFinite(ms)) return "—";
  if (ms < 1000) return `${Math.max(0, Math.round(ms))} ms`;
  const sec = ms / 1000;
  if (sec < 60) return `${sec.toFixed(1)}s`;
  const m = Math.floor(sec / 60);
  const rem = Math.round(sec % 60);
  return `${m}m ${rem}s`;
};
export const bytes = (value: number) =>
  !value
    ? "0 B"
    : value < 1024
      ? `${value} B`
      : value < 1048576
        ? `${(value / 1024).toFixed(1)} KB`
        : value < 1073741824
          ? `${(value / 1048576).toFixed(1)} MB`
          : `${(value / 1073741824).toFixed(2)} GB`;
