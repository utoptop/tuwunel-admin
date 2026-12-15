import { useEffect, useRef, useState } from "react";
import Avatar from "./Avatar";
import { MediaCleanup } from "./MediaJobs";
import { useInfinite, InfiniteEnd } from "./infinite";
import { BridgeCleanup, BridgeJobs } from "./BridgeCleanup";
import { HistoryPolicyPanel } from "./HistoryPolicy";
import {
  ArrowUpRight,
  ChevronRight,
  Copy,
  KeyRound,
  LockKeyhole,
  Plus,
  Search,
  ShieldCheck,
  Trash2,
  Unlock,
  X,
} from "lucide-react";
import {
  admin,
  bytes,
  copyText,
  fmtDate,
  openActivityDrawer,
  request,
  type Data,
  type Session,
} from "./api";
import {
  Badge,
  Button,
  Empty,
  ErrorBox,
  JsonView,
  Loading,
  Modal,
  PageTitle,
  Pagination,
  Panel,
  Refresh,
  useLoad,
  type Operation,
} from "./ui";
export type Operate = (operation: Operation) => void;
const userId = (value: string, session: Session) =>
  value.startsWith("@")
    ? value
    : `@${value}:${session.userId.slice(session.userId.indexOf(":") + 1)}`;
function Status({ user }: { user: Data }) {
  if (user.erased) {
    return <Badge tone="muted">已擦除</Badge>;
  }
  return (
    <Badge tone={user.deactivated ? "red" : user.locked ? "amber" : "green"}>
      {user.deactivated ? "已停用" : user.locked ? "已锁定" : "正常"}
    </Badge>
  );
}
function localAvatarId(avatarUrl: string | undefined, userId: string): string {
  if (!avatarUrl?.startsWith("mxc://")) return "";
  const rest = avatarUrl.slice(6);
  const slash = rest.indexOf("/");
  if (slash <= 0) return "";
  const server = rest.slice(0, slash);
  const domain = userId.slice(userId.indexOf(":") + 1);
  return server === domain ? rest.slice(slash + 1) : "";
}
export function UsersPage({
  session,
  operate,
}: {
  session: Session;
  operate: Operate;
}) {
  const [search, setSearch] = useState(""),
    [query, setQuery] = useState(""),
    [filter, setFilter] = useState("all"),
    [selected, setSelected] = useState(""),
    [group, setGroup] = useState("regular"),
    [checked, setChecked] = useState<string[]>([]),
    [cleanup, setCleanup] = useState<Data | null>(null);
  const isBridge = !["regular", "all"].includes(group);
  const directoryFilter = { search: query, group, status: filter };
  const result = useInfinite(
    (from, refresh) =>
      request("/directory", "POST", { ...directoryFilter, from, refresh }),
    "users",
    "next_token",
    "name",
    [query, filter, group],
  );
  const reload = () => {
    setChecked([]);
    result.reload();
  };
  const switchGroup = (value: string) => {
    setGroup(value);
    setChecked([]);
  };
  const bridgeGroups = result.data?.groups || {};
  const create = () =>
    operate({
      title: "创建用户",
      description: "创建当前服务器的本地 Matrix 账号。",
      fields: [
        {
          key: "localpart",
          label: "用户名",
          required: true,
          hint: "例如 alice，或完整 @alice:example.com",
        },
        { key: "displayname", label: "显示名称" },
        {
          key: "password",
          label: "初始密码",
          type: "password",
          required: true,
        },
        { key: "admin", label: "授予服务器管理员权限", type: "checkbox" },
      ],
      run: async (v) => {
        const id = userId(v.localpart, session);
        try {
          await admin("user", { user_id: id });
        } catch (e) {
          if (
            (e as { status?: number; code?: string }).status !== 404 ||
            (e as { code?: string }).code === "M_UNRECOGNIZED"
          )
            throw e;
          return admin(
            "saveUser",
            { user_id: id },
            {},
            {
              password: v.password,
              displayname: v.displayname,
              admin: v.admin,
            },
            true,
          );
        }
        throw new Error("用户已存在，请使用编辑功能，避免覆盖账号");
      },
      onDone: reload,
    });
  return (
    <>
      <PageTitle
        title="用户管理"
        description="管理成员资料、访问权限、桥接账号与登录设备（已擦除账号自动隐藏）。"
      >
        <Button kind="primary" onClick={create}>
          <Plus size={16} />
          创建用户
        </Button>
      </PageTitle>
      <Panel>
        <div className="panel-toolbar-head">
          <div className="directory-tabs compact" role="group" aria-label="用户分类">
            {[
              ["regular", "普通用户", result.data?.counts?.regular],
              ["bridges", "桥接用户", result.data?.counts?.bridges],
              ["all", "全部账号", result.data?.counts?.all],
            ].map(([key, label, count]) => (
              <button
                key={key}
                className={
                  group === key || (key === "bridges" && isBridge)
                    ? "active"
                    : ""
                }
                onClick={() => switchGroup(key)}
              >
                {label}
                <span>{count ?? "—"}</span>
              </button>
            ))}
          </div>
          <div className="actions">
            <Badge>
              {result.data?.total === undefined
                ? "正在读取"
                : `共 ${result.data.total.toLocaleString()} 位`}
            </Badge>
            <Refresh onClick={reload} busy={result.loading && Boolean(result.data)} />
          </div>
        </div>
        <div className="toolbar">
          <form
            className="search"
            onSubmit={(e) => {
              e.preventDefault();
              setQuery(search);
              setChecked([]);
            }}
          >
            <Search size={15} />
            <input
              aria-label="搜索用户"
              placeholder="搜索用户名或显示名称…"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
            />
            {search && (
              <button
                type="button"
                className="search-clear"
                aria-label="清空搜索"
                onClick={() => {
                  setSearch("");
                  setQuery("");
                  setChecked([]);
                }}
              >
                <X size={14} />
              </button>
            )}
            <button type="submit">搜索</button>
          </form>
          {!isBridge ? (
            <select
              aria-label="用户筛选"
              value={filter}
              onChange={(e) => {
                setFilter(e.target.value);
                setChecked([]);
              }}
            >
              <option value="all">全部状态（含停用）</option>
              <option value="active">正常活跃用户</option>
              <option value="admin">仅管理员</option>
            </select>
          ) : (
            <>
              <select
                aria-label="桥接类型"
                value={group}
                onChange={(e) => switchGroup(e.target.value)}
              >
                <option value="bridges">全部桥接类型</option>
                {Object.entries(bridgeGroups).map(([name, count]) => (
                  <option key={name} value={name}>
                    {name}（{String(count)}）
                  </option>
                ))}
              </select>
              <div className="toolbar-spacer" />
              <div className="actions">
                <Button
                  disabled={!checked.length}
                  onClick={() => setCleanup({ ids: checked })}
                >
                  预览清理所选（{checked.length}）
                </Button>
                <Button
                  kind="danger-soft"
                  disabled={!result.data?.total}
                  onClick={() =>
                    setCleanup({ all: true, filter: directoryFilter })
                  }
                >
                  <Trash2 size={14} />
                  清理全部桥接
                </Button>
              </div>
            </>
          )}
        </div>
        {isBridge && (
          <div className="panel-subnote">
            自动识别 Signal / Telegram / WhatsApp / Discord / Meta / Google Messages 等桥接账号；批量清理前请先停止对应桥接服务。
          </div>
        )}
        <ErrorBox error={result.error} />
        {result.loading && !result.data ? (
          <Loading />
        ) : !result.data?.users?.length ? (
          <Empty text="暂无匹配的用户" />
        ) : (
          <div className="table-scroll">
            <table className="data-table users-table">
              <colgroup>
                {isBridge && <col className="col-check" />}
                <col className="col-primary" />
                <col className="col-role" />
                <col className="col-status" />
                <col className="col-time" />
                <col className="col-action" />
              </colgroup>
              <thead>
                <tr>
                  {isBridge && (
                    <th className="col-center">
                      <input
                        type="checkbox"
                        aria-label="选择已加载桥接用户"
                        checked={
                          Boolean(
                            result.data?.users?.some((u: Data) => !u.protected),
                          ) &&
                          result.data.users
                            .filter((u: Data) => !u.protected)
                            .every((u: Data) => checked.includes(u.name))
                        }
                        onChange={(e) =>
                          setChecked(
                            e.target.checked
                              ? result
                                  .data!.users.filter((u: Data) => !u.protected)
                                  .map((u: Data) => u.name)
                              : [],
                          )
                        }
                      />
                    </th>
                  )}
                  <th>用户</th>
                  <th>角色</th>
                  <th>状态</th>
                  <th>最近在线</th>
                  <th className="col-right">操作</th>
                </tr>
              </thead>
              <tbody>
                {result.data.users.map((u: Data) => {
                  const display =
                    u.displayname || u.name.split(":")[0].slice(1);
                  return (
                    <tr key={u.name}>
                      {isBridge && (
                        <td className="col-center">
                          <input
                            type="checkbox"
                            aria-label={`选择 ${u.name}`}
                            disabled={u.protected}
                            checked={checked.includes(u.name)}
                            onChange={(e) =>
                              setChecked((v) =>
                                e.target.checked
                                  ? [...v, u.name]
                                  : v.filter((id) => id !== u.name),
                              )
                            }
                          />
                        </td>
                      )}
                      <td>
                        <button
                          className="identity"
                          onClick={() => setSelected(u.name)}
                        >
                          <Avatar
                            name={display}
                            mxc={u.avatar_url}
                            homeserver={session.homeserver}
                          />
                          <span className="identity-text">
                            <strong title={display}>{display}</strong>
                            <small title={u.name}>{u.name}</small>
                          </span>
                        </button>
                      </td>
                      <td>
                        <Badge tone={u.admin ? "purple" : ""}>
                          {u.admin
                            ? "管理员"
                            : u.bridge
                              ? u.bridge.name
                              : "普通用户"}
                        </Badge>
                      </td>
                      <td>
                        <Status user={u} />
                      </td>
                      <td className="muted num nowrap">
                        {fmtDate(u.last_seen_ts)}
                      </td>
                      <td className="col-right">
                        <Button kind="text" onClick={() => setSelected(u.name)}>
                          管理
                          <ChevronRight size={14} />
                        </Button>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
        <InfiniteEnd
          list={result}
          count={result.data?.users?.length || 0}
          total={result.data?.total}
        />
      </Panel>
      <BridgeJobs
        onRetry={(ids) => setCleanup({ ids })}
        onComplete={reload}
      />
      {cleanup && (
        <BridgeCleanup
          selection={cleanup}
          session={session}
          onClose={() => setCleanup(null)}
          onStarted={() => {
            setCleanup(null);
            reload();
            openActivityDrawer("tasks");
          }}
        />
      )}
      <p className="footnote">
        用户 ID 保留在 Matrix 网络中；停用并擦除不会物理删除账号标识或其他服务器上的副本。
      </p>
      {selected && (
        <UserDetail
          id={selected}
          session={session}
          operate={operate}
          onClose={(changed) => {
            setSelected("");
            if (changed) reload();
          }}
        />
      )}
    </>
  );
}

function UserDetail({
  id,
  session,
  operate,
  onClose,
}: {
  id: string;
  session: Session;
  operate: Operate;
  onClose: (changed?: boolean) => void;
}) {
  const [tab, setTab] = useState("profile"),
    [from, setFrom] = useState(0),
    [mediaCleanup, setMediaCleanup] = useState(false);
  const mutated = useRef(false);
  const detail = useLoad(() => admin("user", { user_id: id }), [id]);
  const tabs = [
    ["profile", "基本信息"],
    ["userRooms", "加入房间"],
    ["devices", "设备"],
    ["userMedia", "媒体"],
    ["whois", "连接信息"],
    ["memberships", "成员关系"],
    ["accountData", "账户数据"],
  ];
  const info = useLoad(
    () =>
      tab === "profile"
        ? Promise.resolve(null)
        : tab === "userRooms"
          ? request("/user-rooms", "POST", { user_id: id, from })
          : admin(tab, { user_id: id }, { from, limit: 20 }),
    [id, tab, from],
  );
  const observation = useLoad(() => request("/observability"), [id]);
  const creation = observation.data?.snapshot?.registrations?.accounts?.find(
    (v: Data) => v.user_id === id,
  );
  const u = detail.data || {};
  const avatarMediaId = localAvatarId(u.avatar_url, id);
  const action = (
    title: string,
    endpoint: string,
    body: Data,
    danger = false,
  ) =>
    operate({
      title,
      description: id,
      danger,
      run: () => admin(endpoint, { user_id: id }, {}, body, true),
      onDone: () => {
        mutated.current = true;
        detail.reload();
      },
    });
  return (
    <>
      <Modal title="用户详情" wide onClose={() => onClose(mutated.current)}>
        <div className="modal-body">
          <div className="detail-heading">
            <Avatar
              name={u.displayname || id}
              mxc={u.avatar_url}
              homeserver={session.homeserver}
              large
            />
            <div>
              <h2>{u.displayname || id.split(":")[0].slice(1)}</h2>
              <div className="copy-inline">
                <code>{id}</code>
                <button
                  type="button"
                  className="copy-mini"
                  title="复制用户 ID"
                  onClick={() => copyText(id, "用户 ID")}
                >
                  <Copy size={12} />
                </button>
              </div>
            </div>
            <Status user={u} />
          </div>
          <div className="tabs">
            {tabs.map(([key, name]) => (
              <button
                key={key}
                className={tab === key ? "active" : ""}
                onClick={() => {
                  setTab(key);
                  setFrom(0);
                }}
              >
                {name}
              </button>
            ))}
          </div>
          <ErrorBox error={detail.error || info.error} />
          {tab === "profile" ? (
            detail.loading ? (
              <Loading />
            ) : (
              <>
                <div className="detail-grid">
                  <div>
                    <small>服务器角色</small>
                    <strong>{u.admin ? "管理员" : "普通用户"}</strong>
                  </div>
                  <div>
                    <small>最近在线</small>
                    <strong>{fmtDate(u.last_seen_ts)}</strong>
                  </div>
                  <div>
                    <small>暂停状态</small>
                    <strong>{u.suspended ? "已暂停" : "未暂停"}</strong>
                  </div>
                  <div>
                    <small>资料擦除</small>
                    <strong>{u.erased ? "已擦除（保留 ID 占位）" : "未擦除"}</strong>
                  </div>
                </div>
                {u.erased && (
                  <p className="notice">
                    此账号已完成停用并擦除（个人资料、登录设备、房间成员与账户数据均已清空）。Matrix / Tuwunel 协议会保留已擦除的 Matrix ID 占位以防重用，不会从数据库物理删除 ID。
                  </p>
                )}
                <div className="creation-source">
                  <small>账号创建来源 IP</small>
                  <strong>{creation?.ip || "暂无可核实的注册记录"}</strong>
                  <span>
                    {creation
                      ? fmtDate(creation.at)
                      : "需接入含用户 ID 的成功注册审计日志；最近登录 IP 不能替代创建 IP。"}
                  </span>
                </div>
                <h3>账号与安全</h3>
                <div className="action-grid">
                  <Button
                    onClick={() =>
                      operate({
                        title: "编辑用户资料",
                        fields: [
                          {
                            key: "displayname",
                            label: "显示名称",
                            value: u.displayname || "",
                          },
                          {
                            key: "avatar_url",
                            label: "头像 MXC 地址",
                            value: u.avatar_url || "",
                          },
                          {
                            key: "admin",
                            label: "服务器管理员",
                            type: "checkbox",
                            value: Boolean(u.admin),
                          },
                        ],
                        run: (v) =>
                          admin("saveUser", { user_id: id }, {}, v, true),
                        onDone: () => {
                          mutated.current = true;
                          detail.reload();
                        },
                      })
                    }
                  >
                    <ShieldCheck size={16} />
                    资料与权限
                  </Button>
                  <Button
                    onClick={() =>
                      operate({
                        title: "重置密码",
                        description: "MAS 模式请在外部认证服务中修改密码。",
                        fields: [
                          {
                            key: "new_password",
                            label: "新密码",
                            type: "password",
                            required: true,
                          },
                          {
                            key: "logout_devices",
                            label: "注销用户的所有设备",
                            type: "checkbox",
                            value: true,
                          },
                        ],
                        run: (v) =>
                          admin("password", { user_id: id }, {}, v, true),
                        onDone: detail.reload,
                      })
                    }
                  >
                    <KeyRound size={16} />
                    修改密码
                  </Button>
                  <Button
                    disabled={id === session.userId}
                    onClick={() =>
                      action(
                        u.locked ? "解除锁定" : "锁定账号",
                        "saveUser",
                        { locked: !u.locked },
                        !u.locked,
                      )
                    }
                  >
                    <LockKeyhole size={16} />
                    {u.locked ? "解除锁定" : "锁定账号"}
                  </Button>
                  <Button
                    disabled={id === session.userId}
                    onClick={() =>
                      action(
                        u.suspended ? "恢复发送权限" : "暂停用户",
                        "suspend",
                        { suspend: !u.suspended },
                        !u.suspended,
                      )
                    }
                  >
                    {u.suspended ? "恢复发送权限" : "暂停用户"}
                  </Button>
                  {u.deactivated ? (
                    <Button
                      onClick={() =>
                        operate({
                          title: "重新启用用户",
                          fields: [
                            {
                              key: "password",
                              label: "新密码",
                              type: "password",
                              required: true,
                            },
                          ],
                          run: (v) =>
                            admin(
                              "saveUser",
                              { user_id: id },
                              {},
                              { ...v, deactivated: false },
                              true,
                            ),
                          onDone: () => {
                            mutated.current = true;
                            detail.reload();
                          },
                        })
                      }
                    >
                      重新启用
                    </Button>
                  ) : (
                    <Button
                      kind="danger-soft"
                      disabled={id === session.userId}
                      onClick={() =>
                        action("停用用户", "deactivate", { erase: false }, true)
                      }
                    >
                      停用用户
                    </Button>
                  )}
                  <Button
                    onClick={() =>
                      operate({
                        title: "发送服务器通知",
                        description: `向 ${id} 发送系统管理员通知（需服务器已配置 Server Notices）。`,
                        fields: [
                          {
                            key: "body",
                            label: "通知内容",
                            required: true,
                            hint: "将以系统通知房间的文本消息发送给该用户",
                          },
                        ],
                        run: (v) =>
                          admin(
                            "notice",
                            {},
                            {},
                            {
                              user_id: id,
                              content: { msgtype: "m.text", body: v.body },
                            },
                            true,
                          ),
                        showResult: true,
                      })
                    }
                  >
                    发送通知
                  </Button>
                  <Button
                    kind="danger-soft"
                    disabled={id === session.userId}
                    onClick={() =>
                      operate({
                        title: "批量撤回用户事件",
                        description: `后台批量撤回 ${id} 发送的消息事件（异步任务）。`,
                        danger: true,
                        fields: [
                          {
                            key: "rooms",
                            label:
                              "指定房间 ID（留空表示所有本地房间，多个用逗号分隔）",
                          },
                          {
                            key: "reason",
                            label: "撤回原因（可选）",
                          },
                        ],
                        run: (v) =>
                          admin(
                            "redactUser",
                            { user_id: id },
                            {},
                            {
                              rooms: v.rooms
                                ? String(v.rooms)
                                    .split(",")
                                    .map((s) => s.trim())
                                    .filter(Boolean)
                                : [],
                              ...(v.reason ? { reason: v.reason } : {}),
                            },
                            true,
                          ),
                        showResult: true,
                      })
                    }
                  >
                    批量撤回消息
                  </Button>
                  <Button
                    kind="danger-soft"
                    disabled={id === session.userId || Boolean(u.erased)}
                    onClick={() =>
                      operate({
                        title: "停用并擦除用户资料",
                        description: `将停用 ${id}、注销设备并执行 Tuwunel 的 erase 流程。完成后该账号将不在系统中显示。`,
                        danger: true,
                        run: () =>
                          admin(
                            "deactivate",
                            { user_id: id },
                            {},
                            { erase: true },
                            true,
                          ),
                        onDone: () => {
                          mutated.current = true;
                          detail.reload();
                        },
                      })
                    }
                  >
                    <Trash2 size={15} />
                    {u.erased ? "已完成擦除" : "停用并擦除"}
                  </Button>
                </div>
                <details className="raw">
                  <summary>查看完整账户数据</summary>
                  <JsonView value={u} />
                </details>
              </>
            )
          ) : info.loading ? (
            <Loading />
          ) : tab === "userRooms" ? (
            <>
              {info.data?.rooms?.length ? (
                info.data.rooms.map((room: Data) => (
                  <div className="user-room-row" key={room.room_id}>
                    <Avatar
                      name={room.name || "房间"}
                      mxc={room.avatar}
                      homeserver={session.homeserver}
                    />
                    <div>
                      <strong>
                        {room.name ||
                          (room.error ? "房间资料暂不可用" : "未命名房间")}
                      </strong>
                      <code>{room.room_id}</code>
                      {room.canonical_alias && (
                        <small>{room.canonical_alias}</small>
                      )}
                      {room.error && (
                        <small className="room-error">{room.error}</small>
                      )}
                    </div>
                    {room.joined_members !== undefined && (
                      <Badge>{room.joined_members} 位成员</Badge>
                    )}
                  </div>
                ))
              ) : (
                <Empty text="该用户未加入房间" />
              )}
              <Pagination
                from={from}
                next={info.data?.next_token}
                total={info.data?.total}
                onChange={setFrom}
              />
            </>
          ) : tab === "devices" ? (
            <>
              {info.data?.devices?.length ? (
                <div className="table-scroll">
                  <table>
                    <thead>
                      <tr>
                        <th>设备</th>
                        <th>最后连接</th>
                        <th>IP</th>
                        <th>操作</th>
                      </tr>
                    </thead>
                    <tbody>
                      {info.data.devices.map((d: Data) => (
                        <tr key={d.device_id}>
                          <td>
                            <strong>{d.display_name || "未命名设备"}</strong>
                            <small>{d.device_id}</small>
                          </td>
                          <td>{fmtDate(d.last_seen_ts)}</td>
                          <td>{d.last_seen_ip || "—"}</td>
                          <td>
                            <div className="actions">
                              <Button
                                kind="text"
                                onClick={() =>
                                  operate({
                                    title: "重命名设备",
                                    fields: [
                                      {
                                        key: "display_name",
                                        label: "名称",
                                        value: d.display_name || "",
                                      },
                                    ],
                                    run: (v) =>
                                      admin(
                                        "saveDevice",
                                        { user_id: id, device_id: d.device_id },
                                        {},
                                        v,
                                        true,
                                      ),
                                    onDone: info.reload,
                                  })
                                }
                              >
                                改名
                              </Button>
                              <Button
                                kind="danger-soft"
                                onClick={() =>
                                  operate({
                                    title: "删除设备",
                                    description: `将注销设备 ${d.device_id}。`,
                                    danger: true,
                                    run: () =>
                                      admin(
                                        "deleteDevice",
                                        { user_id: id, device_id: d.device_id },
                                        {},
                                        {},
                                        true,
                                      ),
                                    onDone: info.reload,
                                  })
                                }
                              >
                                删除
                              </Button>
                            </div>
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              ) : (
                <Empty text="暂无设备" />
              )}
            </>
          ) : tab === "userMedia" ? (
            <>
              <div className="section-actions">
                <Button
                  kind="danger-soft"
                  onClick={() => setMediaCleanup(true)}
                >
                  <Trash2 size={15} />
                  清理此用户媒体（默认保留头像）
                </Button>
              </div>
              {info.data?.media?.length ? (
                <div className="table-scroll">
                  <table>
                    <thead>
                      <tr>
                        <th>媒体</th>
                        <th>大小</th>
                        <th>创建时间</th>
                        <th></th>
                      </tr>
                    </thead>
                    <tbody>
                      {info.data.media.map((m: Data) => {
                        const isAvatar =
                          Boolean(avatarMediaId) &&
                          m.media_id === avatarMediaId;
                        const mxcUrl = m.media_type?.startsWith("image/")
                          ? `mxc://${id.slice(id.indexOf(":") + 1)}/${m.media_id}`
                          : "";
                        return (
                          <tr key={m.media_id}>
                            <td>
                              <div className="identity">
                                <Avatar
                                  name={m.upload_name || m.media_id}
                                  mxc={mxcUrl}
                                  homeserver={session.homeserver}
                                />
                                <span>
                                  <span className="inline">
                                    <strong>
                                      {m.upload_name || m.media_id}
                                    </strong>
                                    {isAvatar && (
                                      <Badge tone="indigo">当前头像</Badge>
                                    )}
                                  </span>
                                  <small>{m.media_type}</small>
                                </span>
                              </div>
                            </td>
                            <td className="num">{bytes(m.media_length)}</td>
                            <td className="num">{fmtDate(m.created_ts)}</td>
                            <td>
                              <Button
                                kind="danger-soft"
                                onClick={() =>
                                  operate({
                                    title: isAvatar
                                      ? "删除用户当前头像媒体"
                                      : "删除媒体",
                                    description: isAvatar
                                      ? `注意：${m.media_id} 是该用户当前正在使用的头像，删除后头像将无法加载！`
                                      : m.media_id,
                                    danger: true,
                                    run: () =>
                                      admin(
                                        "deleteMedia",
                                        {
                                          server_name: id.slice(
                                            id.indexOf(":") + 1,
                                          ),
                                          media_id: m.media_id,
                                        },
                                        {},
                                        {},
                                        true,
                                      ),
                                    onDone: info.reload,
                                  })
                                }
                              >
                                删除
                              </Button>
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
              ) : (
                <Empty />
              )}
              <Pagination
                from={from}
                next={info.data?.next_token}
                total={info.data?.total}
                onChange={setFrom}
              />
            </>
          ) : tab === "whois" && info.data ? (
            <>
              {(() => {
                const connections = Object.entries(
                  info.data.devices || {},
                ).flatMap(([dev, d]: any) =>
                  (d?.sessions || []).flatMap((s: any) =>
                    (s?.connections || []).map((c: any) => ({
                      device: dev,
                      ip: c.ip,
                      last_seen: c.last_seen,
                      user_agent: c.user_agent,
                    })),
                  ),
                );
                return connections.length ? (
                  <div className="table-scroll">
                    <table>
                      <thead>
                        <tr>
                          <th>设备 ID</th>
                          <th>连接 IP</th>
                          <th>客户端 User-Agent</th>
                          <th>最后活跃</th>
                        </tr>
                      </thead>
                      <tbody>
                        {connections.map((c, i) => (
                          <tr key={`${c.device}-${i}`}>
                            <td>
                              <code>{c.device}</code>
                            </td>
                            <td>
                              <code>{c.ip || "—"}</code>
                            </td>
                            <td>{c.user_agent || "—"}</td>
                            <td>{fmtDate(c.last_seen)}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                ) : null;
              })()}
              <details className="raw" open>
                <summary>查看原始连接数据</summary>
                <JsonView value={info.data} />
              </details>
            </>
          ) : (
            info.data && (
              <details className="raw" open>
                <summary>查看完整数据</summary>
                <JsonView value={info.data} />
              </details>
            )
          )}
        </div>
        <div className="modal-foot">
          <Button onClick={() => onClose(mutated.current)}>关闭</Button>
        </div>
      </Modal>
      {mediaCleanup && (
        <MediaCleanup
          users={[
            {
              user_id: id,
              displayname: u.displayname,
              media_count: info.data?.total,
            },
          ]}
          onClose={() => setMediaCleanup(false)}
          onStarted={() => {
            setMediaCleanup(false);
            openActivityDrawer("tasks");
          }}
        />
      )}
    </>
  );
}

export function RoomsPage({
  operate,
  session,
  navigate,
}: {
  operate: Operate;
  session: Session;
  navigate: (page: string, subtab?: string) => void;
}) {
  const [tab, setTab] = useState(
    () => sessionStorage.getItem("rooms_tab") || "list",
  );
  const [search, setSearch] = useState(""),
    [query, setQuery] = useState(""),
    [orderBy, setOrderBy] = useState("joined_members"),
    [publicFilter, setPublicFilter] = useState<"all" | "public" | "private">(
      "all",
    ),
    [emptyFilter, setEmptyFilter] = useState<"all" | "active" | "empty">("all"),
    [selected, setSelected] = useState("");
  useEffect(() => {
    sessionStorage.removeItem("rooms_tab");
    const onTab = (e: Event) => {
      const target = (e as CustomEvent<string>).detail;
      if (target && ["list", "retention"].includes(target)) {
        setTab(target);
        sessionStorage.removeItem("rooms_tab");
      }
    };
    window.addEventListener("rooms-tab", onTab);
    return () => window.removeEventListener("rooms-tab", onTab);
  }, []);
  const result = useInfinite(
    (from) =>
      request("/rooms", "POST", {
        from,
        search: query,
        order_by: orderBy,
        dir: orderBy === "name" ? "f" : "b",
        ...(publicFilter === "all"
          ? {}
          : { public_rooms: publicFilter === "public" }),
        ...(emptyFilter === "all"
          ? {}
          : { empty_rooms: emptyFilter === "empty" }),
      }),
    "rooms",
    "next_batch",
    "room_id",
    [query, orderBy, publicFilter, emptyFilter],
  );
  return (
    <>
      <PageTitle
        title="房间管理"
        description="查看房间成员、可见性、加密状态与媒体资源，配置消息历史保留策略。"
      >
        {tab === "list" && (
          <Refresh
            onClick={result.reload}
            busy={result.loading && Boolean(result.data)}
          />
        )}
      </PageTitle>
      <div className="tabs page-tabs">
        {[
          ["list", "房间列表"],
          ["retention", "消息保留"],
        ].map(([key, title]) => (
          <button
            key={key}
            className={tab === key ? "active" : ""}
            onClick={() => setTab(key)}
          >
            {title}
          </button>
        ))}
      </div>
      {tab === "retention" ? (
        <HistoryPolicyPanel
          operate={operate}
          session={session}
          navigate={navigate}
        />
      ) : (
        <>
      <Panel>
        <div className="toolbar">
          <form
            className="search"
            onSubmit={(e) => {
              e.preventDefault();
              setQuery(search);
            }}
          >
            <Search size={15} />
            <input
              aria-label="搜索房间"
              placeholder="搜索房间名称、别名或完整/部分房间 ID（支持 Matrix v12）…"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
            />
            {search && (
              <button
                type="button"
                className="search-clear"
                aria-label="清空搜索"
                onClick={() => {
                  setSearch("");
                  setQuery("");
                }}
              >
                <X size={14} />
              </button>
            )}
            <button type="submit">搜索</button>
          </form>
          <select
            aria-label="房间排序"
            value={orderBy}
            onChange={(e) => setOrderBy(e.target.value)}
          >
            <option value="joined_members">按成员数</option>
            <option value="joined_local_members">按本地成员</option>
            <option value="state_events">按状态事件数</option>
            <option value="version">按房间版本</option>
            <option value="name">按名称排序</option>
          </select>
          <select
            aria-label="可见性筛选"
            value={publicFilter}
            onChange={(e) =>
              setPublicFilter(e.target.value as "all" | "public" | "private")
            }
          >
            <option value="all">全部可见性</option>
            <option value="public">仅公开房间</option>
            <option value="private">仅私密房间</option>
          </select>
          <select
            aria-label="活跃度筛选"
            value={emptyFilter}
            onChange={(e) =>
              setEmptyFilter(e.target.value as "all" | "active" | "empty")
            }
          >
            <option value="all">全部房间</option>
            <option value="active">仅含本地成员</option>
            <option value="empty">仅空房间（0 本地）</option>
          </select>
          <div className="toolbar-spacer" />
          <Badge>
            {result.data?.total_rooms === undefined
              ? "读取中"
              : `共 ${result.data.total_rooms.toLocaleString()} 个房间`}
          </Badge>
        </div>
        <ErrorBox error={result.error} />
        {result.loading && !result.data ? (
          <Loading />
        ) : !result.data?.rooms?.length ? (
          <Empty text="暂无匹配的房间" />
        ) : (
          <div className="table-scroll">
            <table className="data-table rooms-table">
              <colgroup>
                <col className="col-primary" />
                <col className="col-members" />
                <col className="col-vis" />
                <col className="col-enc" />
                <col className="col-action" />
              </colgroup>
              <thead>
                <tr>
                  <th>房间</th>
                  <th>成员 / 本地</th>
                  <th>可见性</th>
                  <th>加密状态</th>
                  <th className="col-right">操作</th>
                </tr>
              </thead>
              <tbody>
                {result.data.rooms.map((r: Data) => {
                  const roomTitle = r.name || "未命名房间";
                  const verTag = r.version ? `v${r.version}` : "";
                  const subtitle = [verTag, r.canonical_alias, r.room_id]
                    .filter(Boolean)
                    .join(" · ");
                  return (
                    <tr key={r.room_id}>
                      <td>
                        <button
                          className="identity"
                          onClick={() => setSelected(r.room_id)}
                        >
                          <Avatar
                            name={roomTitle}
                            mxc={r.avatar}
                            homeserver={session.homeserver}
                          />
                          <span className="identity-text">
                            <strong title={roomTitle}>{roomTitle}</strong>
                            <small title={subtitle}>{subtitle}</small>
                          </span>
                        </button>
                      </td>
                      <td className="num nowrap">
                        <strong>{r.joined_members}</strong>{" "}
                        <span className="muted">/ {r.joined_local_members}</span>
                      </td>
                      <td>
                        <Badge tone={r.public ? "indigo" : ""}>
                          {r.public ? "公开" : "私密"}
                        </Badge>
                      </td>
                      <td>
                        {r.encryption ? (
                          <Badge tone="green">
                            <LockKeyhole size={11} />
                            已加密
                          </Badge>
                        ) : (
                          <Badge tone="muted">
                            <Unlock size={11} />
                            未加密
                          </Badge>
                        )}
                      </td>
                      <td className="col-right">
                        <Button
                          kind="text"
                          onClick={() => setSelected(r.room_id)}
                        >
                          查看
                          <ArrowUpRight size={14} />
                        </Button>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
        <InfiniteEnd
          list={result}
          count={result.data?.rooms?.length || 0}
          total={result.data?.total_rooms}
        />
      </Panel>
      <p className="footnote">
        端到端加密由客户端持有密钥，管理系统不能解密房间消息。
      </p>
      {selected && (
        <RoomDetail
          id={selected}
          session={session}
          operate={operate}
          onClose={(changed) => {
            setSelected("");
            if (changed) result.reload();
          }}
        />
      )}
        </>
      )}
    </>
  );
}
function RoomDetail({
  id,
  session,
  operate,
  onClose,
}: {
  id: string;
  session: Session;
  operate: Operate;
  onClose: (changed?: boolean) => void;
}) {
  const [tab, setTab] = useState("room"),
    [cursor, setCursor] = useState("");
  const mutated = useRef(false);
  const overview = useLoad(() => admin("room", { room_id: id }), [id]);
  const data = useLoad(
    () =>
      tab === "room"
        ? Promise.resolve(null)
        : admin(
            tab,
            { room_id: id },
            tab === "roomMessages" ? { dir: "b", limit: 20, from: cursor } : {},
          ),
    [id, tab, cursor],
  );
  const room = overview.data || {};
  const action = (
    title: string,
    endpoint: string,
    body: Data,
    danger = false,
  ) =>
    operate({
      title,
      description: id,
      danger,
      run: () => admin(endpoint, { room_id: id }, {}, body, true),
      showResult: true,
      onDone: () => {
        mutated.current = true;
        overview.reload();
        if (tab !== "room") data.reload();
      },
    });
  return (
    <Modal title="房间详情" wide onClose={() => onClose(mutated.current)}>
      <div className="modal-body">
        <div className="detail-heading">
          <Avatar
            name={room.name || "房间"}
            mxc={room.avatar}
            homeserver={session.homeserver}
            large
          />
          <div>
            <h2>{room.name || "未命名房间"}</h2>
            <div className="copy-inline">
              <code>{id}</code>
              <button
                type="button"
                className="copy-mini"
                title="复制房间 ID"
                onClick={() => copyText(id, "房间 ID")}
              >
                <Copy size={12} />
              </button>
            </div>
          </div>
          <div className="actions">
            {room.version && <Badge>v{room.version}</Badge>}
            {room.public !== undefined && (
              <Badge tone={room.public ? "indigo" : ""}>
                {room.public ? "公开" : "私密"}
              </Badge>
            )}
            {room.encryption ? (
              <Badge tone="green">
                <LockKeyhole size={11} />
                已加密
              </Badge>
            ) : (
              room.name !== undefined && <Badge tone="muted">未加密</Badge>
            )}
            {room.tombstoned && <Badge tone="amber">已升级迁移</Badge>}
            {room.forgotten && <Badge tone="muted">本地已遗忘</Badge>}
          </div>
        </div>
        <div className="tabs">
          {[
            ["room", "概览与操作"],
            ["roomMembers", "成员"],
            ["roomState", "状态"],
            ["roomMessages", "事件"],
            ["roomMedia", "媒体"],
            ["extremities", "前向极值"],
            ["hierarchy", "空间层级"],
            ["roomBlock", "封禁状态"],
          ].map(([key, name]) => (
            <button
              key={key}
              className={tab === key ? "active" : ""}
              onClick={() => {
                setTab(key);
                setCursor("");
              }}
            >
              {name}
            </button>
          ))}
        </div>
        <ErrorBox error={overview.error || data.error} />
        {tab === "room" ? (
          overview.loading && !overview.data ? (
            <Loading />
          ) : (
            <>
              <div className="detail-grid">
                <div>
                  <small>房间名称</small>
                  <strong>{room.name || "未命名房间"}</strong>
                </div>
                <div>
                  <small>主别名</small>
                  <strong>{room.canonical_alias || "无"}</strong>
                </div>
                <div>
                  <small>创建者</small>
                  <strong>{room.creator || "—"}</strong>
                </div>
                <div>
                  <small>房间版本</small>
                  <strong>{room.version || "—"}</strong>
                </div>
                <div>
                  <small>成员 / 本地成员 / 本地设备</small>
                  <strong className="num">
                    {room.joined_members ?? "—"} /{" "}
                    {room.joined_local_members ?? "—"} /{" "}
                    {room.joined_local_devices ?? "—"}
                  </strong>
                </div>
                <div>
                  <small>端到端加密</small>
                  <strong>{room.encryption || "未加密"}</strong>
                </div>
                <div>
                  <small>可见性与联邦</small>
                  <strong>
                    {room.public ? "公开房间" : "私密房间"} ·{" "}
                    {room.federatable === false ? "禁止联邦" : "允许联邦"}
                  </strong>
                </div>
                <div>
                  <small>历史可见性 / 状态事件</small>
                  <strong className="num">
                    {room.history_visibility || "—"}
                    {room.state_events !== undefined
                      ? ` · ${room.state_events} 条状态`
                      : ""}
                  </strong>
                </div>
                {room.replacement_room && (
                  <div>
                    <small>迁移目标房间</small>
                    <code>{room.replacement_room}</code>
                  </div>
                )}
              </div>
              <h3>房间操作</h3>
              <div className="action-grid">
                <Button
                  onClick={() =>
                    operate({
                      title: "将用户加入房间",
                      fields: [
                        {
                          key: "user_id",
                          label: "本地用户 Matrix ID",
                          required: true,
                        },
                      ],
                      run: (v) =>
                        admin("joinRoom", { room_id_or_alias: id }, {}, v, true),
                      showResult: true,
                      onDone: () => {
                        mutated.current = true;
                        overview.reload();
                      },
                    })
                  }
                >
                  加入成员
                </Button>
                <Button
                  onClick={() =>
                    operate({
                      title: "授予房间管理员权限",
                      fields: [
                        {
                          key: "user_id",
                          label: "用户 Matrix ID",
                          required: true,
                        },
                      ],
                      run: (v) =>
                        admin("makeRoomAdmin", { room_id: id }, {}, v, true),
                      showResult: true,
                    })
                  }
                >
                  设置管理员
                </Button>
                <Button
                  onClick={() =>
                    action("封禁房间", "blockRoom", { block: true }, true)
                  }
                >
                  封禁房间
                </Button>
                <Button
                  onClick={() =>
                    action("解除房间封禁", "blockRoom", { block: false })
                  }
                >
                  解除封禁
                </Button>
                <Button
                  kind="danger-soft"
                  onClick={() =>
                    operate({
                      title: "清理房间历史",
                      description:
                        "删除指定时间之前的历史，结果以后台任务状态为准。",
                      danger: true,
                      fields: [
                        {
                          key: "before",
                          label: "截止时间",
                          type: "datetime-local",
                          required: true,
                        },
                        {
                          key: "delete_local_events",
                          label: "同时删除本地用户发送的事件",
                          type: "checkbox",
                          value: true,
                        },
                      ],
                      run: (v) => {
                        const ts = new Date(v.before).getTime();
                        if (!Number.isFinite(ts))
                          throw new Error("请选择有效的截止时间");
                        return admin(
                          "purgeHistory",
                          { room_id: id },
                          {},
                          {
                            purge_up_to_ts: ts,
                            delete_local_events: Boolean(v.delete_local_events),
                          },
                          true,
                        );
                      },
                      showResult: true,
                    })
                  }
                >
                  按时间清理历史
                </Button>
                <Button
                  kind="danger-soft"
                  onClick={() =>
                    operate({
                      title: "按事件 ID 清理房间历史",
                      description:
                        "以指定事件 ID 为边界异步删除其之前的历史消息，保留房间状态事件。",
                      danger: true,
                      fields: [
                        {
                          key: "event_id",
                          label: "边界事件 ID（$...）",
                          required: true,
                        },
                        {
                          key: "delete_local_events",
                          label: "同时删除本地用户发送的事件",
                          type: "checkbox",
                          value: true,
                        },
                      ],
                      run: (v) =>
                        admin(
                          "purgeHistoryByEvent",
                          { room_id: id, event_id: String(v.event_id).trim() },
                          {},
                          {
                            delete_local_events: Boolean(v.delete_local_events),
                          },
                          true,
                        ),
                      showResult: true,
                    })
                  }
                >
                  按事件清理历史
                </Button>
                <Button
                  onClick={() =>
                    action("清理房间前向极值", "deleteExtremities", {}, true)
                  }
                >
                  清理前向极值
                </Button>
                <Button
                  kind="danger-soft"
                  onClick={() =>
                    action(
                      "删除房间（后台任务）",
                      "deleteRoomAsync",
                      { block: true, purge: true },
                      true,
                    )
                  }
                >
                  <Trash2 size={15} />
                  删除房间
                </Button>
              </div>
              <p className="footnote">
                异步操作返回任务 ID 后，可在「任务中心」查看最终执行结果。
              </p>
              <details className="raw">
                <summary>查看原始房间 JSON</summary>
                <JsonView value={room} />
              </details>
            </>
          )
        ) : data.loading ? (
          <Loading />
        ) : !data.data ? null : tab === "roomMembers" ? (
          <>
            {Array.isArray(data.data.members) && data.data.members.length > 0 ? (
              <div className="cleanup-targets">
                {data.data.members.map((member: string) => (
                  <div className="user-room-row" key={member}>
                    <Avatar name={member} homeserver={session.homeserver} />
                    <div>
                      <strong>{member.split(":")[0].slice(1)}</strong>
                      <code>{member}</code>
                    </div>
                  </div>
                ))}
              </div>
            ) : (
              <Empty text="暂无房间成员" />
            )}
            <details className="raw">
              <summary>查看原始成员 JSON</summary>
              <JsonView value={data.data} />
            </details>
          </>
        ) : tab === "roomMessages" ? (
          <>
            {Array.isArray(data.data.chunk) && data.data.chunk.length > 0 ? (
              <div className="table-scroll">
                <table>
                  <thead>
                    <tr>
                      <th>发送者</th>
                      <th>事件类型</th>
                      <th>时间</th>
                      <th>摘要 / Event ID</th>
                    </tr>
                  </thead>
                  <tbody>
                    {data.data.chunk.map((e: Data, i: number) => (
                      <tr key={e.event_id || i}>
                        <td>
                          <code>{e.sender || "—"}</code>
                        </td>
                        <td>
                          <Badge>{e.type || "event"}</Badge>
                        </td>
                        <td className="nowrap">
                          {fmtDate(e.origin_server_ts)}
                        </td>
                        <td className="break">
                          {e.content?.body ||
                            e.content?.membership ||
                            e.event_id ||
                            "—"}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            ) : (
              <Empty text="暂无房间事件" />
            )}
            <details className="raw">
              <summary>查看原始事件 JSON</summary>
              <JsonView value={data.data} />
            </details>
          </>
        ) : tab === "roomMedia" ? (
          <>
            {[
              ...(data.data.local || []).map((mxc: string) => ({
                mxc,
                local: true,
              })),
              ...(data.data.remote || []).map((mxc: string) => ({
                mxc,
                local: false,
              })),
            ].length > 0 ? (
              <div className="cleanup-targets">
                {[
                  ...(data.data.local || []).map((mxc: string) => ({
                    mxc,
                    local: true,
                  })),
                  ...(data.data.remote || []).map((mxc: string) => ({
                    mxc,
                    local: false,
                  })),
                ].map(({ mxc, local }) => {
                  const match = /^mxc:\/\/([^/]+)\/([^/?#]+)$/.exec(mxc);
                  return (
                    <div className="user-room-row" key={mxc}>
                      <Avatar
                        name={mxc}
                        mxc={mxc}
                        homeserver={session.homeserver}
                      />
                      <div>
                        <strong>{local ? "本地房间媒体" : "远程缓存媒体"}</strong>
                        <code>{mxc}</code>
                      </div>
                      {local && match && (
                        <Button
                          kind="danger-soft"
                          onClick={() =>
                            operate({
                              title: "删除房间本地媒体",
                              description: mxc,
                              danger: true,
                              run: () =>
                                admin(
                                  "deleteMedia",
                                  {
                                    server_name: match[1],
                                    media_id: match[2],
                                  },
                                  {},
                                  {},
                                  true,
                                ),
                              onDone: data.reload,
                            })
                          }
                        >
                          删除
                        </Button>
                      )}
                    </div>
                  );
                })}
              </div>
            ) : (
              <Empty text="房间内暂无媒体记录" />
            )}
            <details className="raw">
              <summary>查看原始媒体 JSON</summary>
              <JsonView value={data.data} />
            </details>
          </>
        ) : tab === "extremities" ? (
          <>
            <div className="detail-grid">
              <div>
                <small>前向极值数量</small>
                <strong className="num">
                  {data.data.count ?? data.data.results?.length ?? 0}
                </strong>
              </div>
              <div>
                <small>操作</small>
                <div>
                  <Button
                    kind="danger-soft"
                    onClick={() =>
                      action("清理房间前向极值", "deleteExtremities", {}, true)
                    }
                  >
                    压缩清理前向极值
                  </Button>
                </div>
              </div>
            </div>
            <details className="raw" open>
              <summary>前向极值明细 JSON</summary>
              <JsonView value={data.data} />
            </details>
          </>
        ) : tab === "roomBlock" ? (
          <>
            <div className="detail-grid">
              <div>
                <small>封禁状态</small>
                <strong>
                  {data.data.block ? "已封禁" : "正常（未封禁）"}
                </strong>
              </div>
              <div>
                <small>操作管理员</small>
                <strong>{data.data.user_id || "—"}</strong>
              </div>
            </div>
            <details className="raw">
              <summary>查看原始状态 JSON</summary>
              <JsonView value={data.data} />
            </details>
          </>
        ) : (
          <JsonView value={data.data} />
        )}
        {tab === "roomMessages" &&
          data.data?.end &&
          data.data?.chunk?.length > 0 && (
            <div className="section-actions" style={{ marginTop: 12 }}>
              <Button onClick={() => setCursor(data.data?.end || "")}>
                加载更早事件
              </Button>
            </div>
          )}
      </div>
      <div className="modal-foot">
        <Button onClick={() => onClose(mutated.current)}>关闭</Button>
      </div>
    </Modal>
  );
}
