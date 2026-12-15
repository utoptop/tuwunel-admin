// Parse message links and local exports without sending message bodies to the panel.
function validId(id: unknown): id is string {
  return typeof id === "string" && /^\$[A-Za-z0-9+/_=:.\[\]-]{1,254}$/.test(id);
}

export function replayIds(source: string, room: string): string[] {
  if (/^\s*[\[{]/.test(source)) source = extractExport(source, room).text;
  const ids = new Set<string>();
  const add = (id: unknown) => {
    if (!validId(id))
      throw Error("存在无效的事件 ID，请使用以 $ 开头的完整 ID。");
    ids.add(id);
    if (ids.size > 400) throw Error("每批最多补发 400 条，请分批导入。");
  };
  for (const raw of source.trim().split(/\s+/).filter(Boolean)) {
    if (raw.startsWith("$")) {
      add(raw);
      continue;
    }
    let link;
    try {
      link = new URL(raw);
    } catch {
      throw Error("请输入事件 ID、matrix.to 或 Element 消息链接。");
    }
    if (!["https:", "http:"].includes(link.protocol))
      throw Error("只支持 HTTP 或 HTTPS 消息链接。");
    const parts = link.hash
      .split("?")[0]
      .replace(/^#\/(?:room\/)?/, "")
      .split("/");
    if (parts.length < 2) throw Error("消息链接缺少房间或事件 ID。");
    const target = decodeURIComponent(parts.shift()!);
    if (target !== room)
      throw Error(
        "链接中的房间 ID 与当前房间不符，请检查是否选错房间或使用了房间别名。",
      );
    add(decodeURIComponent(parts.join("/")));
  }
  return [...ids];
}

export function extractExport(raw: string, room: string) {
  let obj;
  try {
    obj = JSON.parse(raw);
  } catch {
    throw Error("无法解析 JSON，请检查事件是否完整。");
  }
  const source = Array.isArray(obj)
    ? obj
    : obj?.event_id
      ? [obj]
      : (obj?.messages ?? obj?.events ?? obj?.chunk);
  if (!Array.isArray(source))
    throw Error("请输入 Matrix 事件或包含消息数组的 JSON 导出。");
  const ids = new Set<string>();
  let skipped = 0;
  for (const e of source) {
    if (
      !e ||
      typeof e !== "object" ||
      (e.room_id ?? obj.room_id) !== room ||
      !validId(e.event_id) ||
      "state_key" in e ||
      !["m.room.message", "m.sticker", "m.room.encrypted"].includes(e.type) ||
      e.unsigned?.redacted_because
    ) {
      skipped++;
      continue;
    }
    ids.add(e.event_id);
  }
  if (!ids.size)
    throw Error(
      "找不到带本房间 ID 和事件 ID 的消息。可改用客户端的“复制消息链接”。",
    );
  return { text: [...ids].join("\n"), skipped };
}
