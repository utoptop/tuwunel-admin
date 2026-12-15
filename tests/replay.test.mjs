import { test } from "node:test";
import assert from "node:assert/strict";
import { replayIds, extractExport } from "../src/replay.ts";
const room = "!room:example.org";
test("single Matrix edit JSON selects only the edit ID in the chosen room", () => {
  const edit = {
    room_id: room, type: "m.room.message", event_id: "$edit",
    content: {
      body: "ignored $unrelated", "m.new_content": { body: "private" },
      "m.relates_to": { rel_type: "m.replace", event_id: "$original" },
    },
  };
  const raw = JSON.stringify(edit, null, 2);
  assert.deepEqual(replayIds(raw, room), ["$edit"]);
  assert.deepEqual(extractExport(raw, room), { text: "$edit", skipped: 0 });
  assert.throws(() => replayIds(raw, "!other:example.org"));
  assert.throws(() => replayIds(JSON.stringify({ ...edit, event_id: "$a\n$b" }), room));
});
test("parse Matrix and Element links offline, reject other rooms and deduplicate", () => {
  assert.deepEqual(
    replayIds(
      "https://matrix.to/#/%21room%3Aexample.org/%24first?via=example.org\n$first\nhttps://app.element.io/#/room/!room:example.org/$second",
      room,
    ),
    ["$first", "$second"],
  );
  assert.throws(() =>
    replayIds("https://matrix.to/#/!wrong:example.org/$first", room),
  );
  assert.throws(() => replayIds("text", room));
});
test("exports provide IDs only for the chosen room, omit state, redacted events and bodies", () => {
  const event = {
    room_id: room,
    event_id: "$one",
    type: "m.room.message",
    content: { body: "private" },
  };
  const data = {
    messages: [
      event,
      { ...event, event_id: "$two", state_key: "" },
      { ...event, room_id: "!other" },
      { ...event, unsigned: { redacted_because: {} } },
    ],
  };
  assert.deepEqual(extractExport(JSON.stringify(data), room), {
    text: "$one",
    skipped: 3,
  });
});
