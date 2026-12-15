import { useEffect, useState } from "react";
import Brand from "./Brand";
import ThemeToggle from "./ThemeToggle";
import Avatar from "./Avatar";
import Login from "./Login";
import {
  Activity,
  Code2,
  ExternalLink,
  Globe2,
  HardDrive,
  History,
  KeyRound,
  LayoutDashboard,
  LayoutGrid,
  ListTodo,
  LogOut,
  Menu,
  ShieldCheck,
  Terminal,
  Users,
  X,
} from "lucide-react";
import {
  notifyAudit,
  notifyTasks,
  request,
  setSession,
  type Session,
} from "./api";
import {
  ActionDialog,
  Badge,
  Button,
  Loading,
  ToastHost,
  useLoad,
  type Operation,
} from "./ui";
import {
  ActivityDrawer,
  FloatingTaskPill,
  useTasksOverview,
} from "./ActivityCenter";
import Dashboard from "./Dashboard";
import Observability from "./Observability";
import { RoomsPage, UsersPage } from "./UsersRooms";
import { MediaPage } from "./Media";
import {
  AuditPage,
  ExplorerPage,
  FederationPage,
  TasksPage,
  TokensPage,
} from "./System";

const pages = [
  ["overview", "服务器概览", LayoutDashboard, "core"],
  ["users", "用户管理", Users, "core"],
  ["rooms", "房间管理", LayoutGrid, "core"],
  ["media", "媒体与存储", HardDrive, "core"],
  ["monitor", "服务器监测", Activity, "ops"],
  ["tasks", "任务中心", Terminal, "ops"],
  ["audit", "操作记录", ShieldCheck, "ops"],
  ["tokens", "注册令牌", KeyRound, "ops"],
  ["federation", "联邦连接", Globe2, "ops"],
  ["api", "高级 API", Code2, "ops"],
] as const;

const validPage = (value: string) =>
  pages.some(([key]) => key === value) ? value : "overview";

export default function App() {
  const [session, saveSession] = useState<Session | null>(null),
    [initial, setInitial] = useState(true),
    [page, setPage] = useState(() => validPage(location.hash.slice(1))),
    [menu, setMenu] = useState(false),
    [operation, setOperation] = useState<Operation | null>(null),
    [drawerOpen, setDrawerOpen] = useState(false),
    [drawerTab, setDrawerTab] = useState<"tasks" | "audit">("tasks");

  const context = useLoad(
    () => (session ? request("/context") : Promise.resolve(null)),
    [session?.userId, session?.homeserver],
  );
  const publicConfig = useLoad(() => request("/config"), []);
  const {
    overview: tasksOverview,
    error: tasksError,
    reload: reloadTasks,
  } = useTasksOverview(Boolean(session));

  const login = (s: Session | null) => {
    setSession(s);
    saveSession(s);
    setOperation(null);
    if (!s) setDrawerOpen(false);
  };

  useEffect(() => {
    window.scrollTo({ top: 0, behavior: "instant" });
  }, [page, session?.homeserver]);

  useEffect(() => {
    request("/session")
      .then(login)
      .catch(() => {})
      .finally(() => setInitial(false));
    const expired = () => login(null);
    window.addEventListener("session-expired", expired);
    const hash = () => setPage(validPage(location.hash.slice(1)));
    window.addEventListener("hashchange", hash);
    const openDrawer = (e: Event) => {
      const detail = (e as CustomEvent<"tasks" | "audit">).detail;
      setDrawerTab(detail === "audit" ? "audit" : "tasks");
      setDrawerOpen(true);
    };
    window.addEventListener("open-activity-drawer", openDrawer);
    return () => {
      window.removeEventListener("session-expired", expired);
      window.removeEventListener("hashchange", hash);
      window.removeEventListener("open-activity-drawer", openDrawer);
    };
  }, []);

  const navigate = (value: string, subtab?: string) => {
    const target = validPage(value);
    if (target === "media" && subtab) {
      sessionStorage.setItem("media_tab", subtab);
      window.dispatchEvent(new CustomEvent("media-tab", { detail: subtab }));
    }
    if (target === "rooms" && subtab) {
      sessionStorage.setItem("rooms_tab", subtab);
      window.dispatchEvent(new CustomEvent("rooms-tab", { detail: subtab }));
    }
    location.hash = target;
    setPage(target);
    setMenu(false);
  };

  if (initial)
    return (
      <div className="boot">
        <Brand />
        <Loading />
      </div>
    );
  if (!session) return <Login onLogin={login} />;

  const name =
    context.data?.profile?.displayname || session.userId.slice(1).split(":")[0];
  const activeCount = tasksOverview?.activeCount || 0;
  const appVersion = publicConfig.data?.version || "1.7.0";

  return (
    <div className="app-shell">
      {menu && (
        <button
          className="sidebar-backdrop"
          aria-label="关闭导航"
          onClick={() => setMenu(false)}
        />
      )}
      <aside className={`sidebar ${menu ? "open" : ""}`}>
        <Brand />
        <div className="workspace">
          <span className="workspace-icon">
            <Globe2 size={17} />
          </span>
          <div>
            <strong title={session.homeserver}>
              {new URL(session.homeserver).host}
            </strong>
            <small>
              <span className="dot" />
              {context.data?.version?.server_version
                ? `${context.data.version.server_name || "Tuwunel"} ${context.data.version.server_version}`
                : context.data?.versionError
                  ? "版本读取失败"
                  : "正在读取版本…"}
            </small>
          </div>
        </div>
        <nav aria-label="主导航">
          <div className="nav-label">工作区</div>
          {pages
            .filter(([, , , group]) => group === "core")
            .map(([key, label, Icon]) => (
              <button
                key={key}
                className={`nav-item ${page === key ? "active" : ""}`}
                onClick={() => navigate(key)}
              >
                <Icon size={17} />
                <span>{label}</span>
              </button>
            ))}
          <div className="nav-label secondary">运维与工具</div>
          {pages
            .filter(([, , , group]) => group === "ops")
            .map(([key, label, Icon]) => (
              <button
                key={key}
                className={`nav-item ${page === key ? "active" : ""}`}
                onClick={() => navigate(key)}
              >
                <Icon size={17} />
                <span>{label}</span>
                {key === "tasks" && activeCount > 0 && (
                  <span className="nav-badge num">{activeCount}</span>
                )}
              </button>
            ))}
        </nav>
        <div className="sidebar-bottom">
          <a
            href="https://matrix-construct.github.io/tuwunel/"
            target="_blank"
            rel="noreferrer"
          >
            <span>Tuwunel 文档</span>
            <ExternalLink size={13} />
          </a>
          <div className="version">
            <span>tuwunel admin</span>
            <Badge>v{appVersion}</Badge>
          </div>
        </div>
      </aside>
      <div className="main-shell">
        <header className="topbar">
          <div className="breadcrumb">
            <Button
              kind="icon mobile-menu"
              title="打开导航"
              onClick={() => setMenu(!menu)}
            >
              {menu ? <X size={19} /> : <Menu size={19} />}
            </Button>
            <span>控制台</span>
            <span className="slash">/</span>
            <strong>
              {pages.find(([key]) => key === page)?.[1] || "服务器概览"}
            </strong>
          </div>
          <div className="topbar-right">
            <button
              className={`topbar-trigger ${activeCount > 0 ? "busy" : ""}`}
              title="打开后台任务窗口"
              onClick={() => {
                setDrawerTab("tasks");
                setDrawerOpen(true);
              }}
            >
              {activeCount > 0 ? (
                <span className="pulse-dot" />
              ) : (
                <ListTodo size={15} />
              )}
              <span className="topbar-trigger-label">任务窗口</span>
              {activeCount > 0 && (
                <span className="topbar-badge num">{activeCount}</span>
              )}
            </button>
            <button
              className="topbar-trigger"
              title="查看最近操作记录"
              onClick={() => {
                setDrawerTab("audit");
                setDrawerOpen(true);
              }}
            >
              <History size={15} />
              <span className="topbar-trigger-label">操作记录</span>
            </button>
            <ThemeToggle />
            <div className="admin-chip">
              <Avatar
                name={name}
                mxc={context.data?.profile?.avatar_url}
                homeserver={session.homeserver}
              />
              <span className="top-name" title={session.userId}>
                {name}
              </span>
              <Badge tone="green">管理员</Badge>
            </div>
            <Button
              kind="icon logout-btn"
              title="退出登录"
              onClick={() =>
                setOperation({
                  title: "退出管理系统",
                  description:
                    "退出当前网页登录。独立配置的媒体清理计划会继续运行。",
                  submitLabel: "退出登录",
                  run: () => request("/logout", "POST", {}),
                  onDone: () => login(null),
                })
              }
            >
              <LogOut size={16} />
            </Button>
          </div>
        </header>
        <main key={page}>
          {page === "users" ? (
            <UsersPage session={session} operate={setOperation} />
          ) : page === "rooms" ? (
            <RoomsPage
              session={session}
              operate={setOperation}
              navigate={navigate}
            />
          ) : page === "media" ? (
            <MediaPage
              session={session}
              operate={setOperation}
              navigate={navigate}
            />
          ) : page === "monitor" ? (
            <Observability operate={setOperation} />
          ) : page === "tokens" ? (
            <TokensPage operate={setOperation} />
          ) : page === "federation" ? (
            <FederationPage operate={setOperation} />
          ) : page === "tasks" ? (
            <TasksPage
              overview={tasksOverview}
              overviewError={tasksError}
              onReloadOverview={reloadTasks}
              navigate={navigate}
              operate={setOperation}
            />
          ) : page === "audit" ? (
            <AuditPage />
          ) : page === "api" ? (
            <ExplorerPage operate={setOperation} />
          ) : (
            <Dashboard
              session={session}
              navigate={navigate}
              overview={tasksOverview}
              onOpenTasks={() => {
                setDrawerTab("tasks");
                setDrawerOpen(true);
              }}
            />
          )}
          <footer>
            <span>Tuwunel Admin v{appVersion}</span>
            <span>{new URL(session.homeserver).host}</span>
          </footer>
        </main>
      </div>
      <ActivityDrawer
        open={drawerOpen}
        tab={drawerTab}
        onTabChange={setDrawerTab}
        onClose={() => setDrawerOpen(false)}
        overview={tasksOverview}
        overviewError={tasksError}
        onReloadOverview={reloadTasks}
        navigate={navigate}
      />
      <FloatingTaskPill
        overview={tasksOverview}
        drawerOpen={drawerOpen}
        onOpen={() => {
          setDrawerTab("tasks");
          setDrawerOpen(true);
        }}
      />
      <ToastHost />
      {operation && (
        <ActionDialog
          key={operation.title}
          operation={{
            ...operation,
            onDone: () => {
              const isLogout = operation.title === "退出管理系统";
              operation.onDone?.();
              if (!isLogout) {
                context.reload(true);
                notifyTasks();
                notifyAudit();
              }
            },
          }}
          onClose={() => setOperation(null)}
        />
      )}
    </div>
  );
}
