import { useState } from "react";
import { Badge, Button, ErrorBox, Loading, Modal, useLoad } from "./ui";
import { request, notifyAudit, toast } from "./api";
import { ShieldCheck, ExternalLink } from "lucide-react";

type Props = {
  roomId: string;
  changed: () => void;
  close: () => void;
  inline?: boolean;
  beforeRedirect?: () => void;
};
export function RoomModerator({
  roomId,
  changed,
  close,
  inline,
  beforeRedirect,
}: Props) {
  const result = useLoad(
    () => request("/room-moderator?roomId=" + encodeURIComponent(roomId)),
    [roomId],
  );
  const [token, setToken] = useState("");
  const [consent, setConsent] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const data = result.data;
  const roles = data?.roles;
  const owner = data?.owner;
  const oauth = data?.oauth;
  const blocked =
    !consent ||
    busy ||
    (!owner &&
      (!roles?.moderators?.length ||
        oauth == null ||
        (!oauth && !token.trim())));
  async function submit() {
    if (blocked) return;
    setBusy(true);
    setError("");
    try {
      const body = { roomId, confirmRoom: roomId };
      if (!owner && oauth) {
        const response = await request(
          "/room-moderator/auth/start",
          "POST",
          body,
        );
        beforeRedirect?.();
        sessionStorage.setItem("rooms_tab", "retention");
        location.assign(response.url);
        return;
      }
      if (owner) await request("/room-moderator/revoke", "POST", body);
      else
        await request("/room-moderator", "POST", {
          ...body,
          token: token.trim(),
        });
      setToken("");
      notifyAudit();
      changed();
      close();
      toast(owner ? "已解除房间授权" : "房间授权成功，请重新预检", "success");
    } catch (e) {
      setError((e as Error).message);
      setToken("");
    } finally {
      setBusy(false);
    }
  }
  const panel = (
    <div className="stack ret-grant">
      <code>{roomId}</code>
      <ErrorBox error={result.error || error} />
      {result.loading ? (
        <Loading />
      ) : (
        data && (
          <>
            {roles ? (
              <div className="ret-roles">
                <div>
                  <span>创建者</span>
                  <b>{roles.creator}</b>
                  <Badge tone={roles.localCreator ? "green" : ""}>
                    {roles.localCreator ? "本服" : "联邦"}
                  </Badge>
                </div>
                <div>
                  <span>撤回门槛</span>
                  <b>权力等级 ≥ {roles.requiredLevel}</b>
                  <Badge>房间 v{roles.roomVersion}</Badge>
                </div>
                <div>
                  <span>本服可授权账号</span>
                  <b>{roles.moderators.join("、") || "暂无"}</b>
                </div>
              </div>
            ) : (
              <ErrorBox error="暂时无法读取房间权限。仍可解除现有授权。" />
            )}
            {owner ? (
              <div className="ret-help">
                <div>
                  <b>已授权 · {owner}</b>
                  <p>
                    解除后将恢复此房间原来的撤回方式。手动提供的令牌仍由其持有人管理。
                  </p>
                </div>
              </div>
            ) : !roles?.moderators?.length ? (
              <small>
                需要已在房间内且具备撤回权限的本服成员。面板不会自动入房或提升权限。
              </small>
            ) : oauth == null ? (
              <ErrorBox error="未能确认服务器登录方式，请稍后重试。" />
            ) : (
              <>
                <p>
                  {oauth
                    ? "请由上方账号本人在 Matrix 认证页确认授权。"
                    : "仅使用上方账号本人提供的专用 Matrix 令牌。"}
                  Matrix
                  凭据本身可能有更广的账号权限。面板加密保存凭据，将其用于本房间的手动和定时撤回，包括其他成员与联邦用户的消息。
                </p>
                {!oauth && (
                  <label className="field">
                    <span>房管专用访问令牌</span>
                    <input
                      type="password"
                      autoComplete="off"
                      disabled={busy}
                      value={token}
                      onChange={(e) => setToken(e.target.value)}
                    />
                  </label>
                )}
              </>
            )}
            {(owner || (roles?.moderators?.length > 0 && oauth != null)) && (
              <label className="ret-consent">
                <input
                  type="checkbox"
                  disabled={busy}
                  checked={consent}
                  onChange={(e) => setConsent(e.target.checked)}
                />
                {owner
                  ? "确认解除此房间的撤回授权"
                  : "允许以授权账号身份撤回此房间的目标消息"}
              </label>
            )}
          </>
        )
      )}
      <div className="inline">
        <Button disabled={busy} onClick={close}>
          取消
        </Button>
        <Button
          disabled={blocked}
          kind={owner ? "danger" : "primary"}
          onClick={submit}
        >
          {oauth && !owner ? (
            <ExternalLink size={15} />
          ) : (
            <ShieldCheck size={15} />
          )}
          {busy
            ? "处理中…"
            : owner
              ? "解除授权"
              : oauth
                ? "前往 Matrix 授权"
                : "验证并授权"}
        </Button>
      </div>
    </div>
  );
  return inline ? (
    panel
  ) : (
    <Modal
      title="房间撤回授权"
      onClose={() => {
        if (!busy) close();
      }}
    >
      <div className="modal-body">{panel}</div>
    </Modal>
  );
}
