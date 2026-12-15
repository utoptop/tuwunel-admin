// Only use the disposable matrix.test fixture documented in docs/TESTING.md.
import assert from "node:assert/strict";
import { startRust } from "./helpers.mjs";
const upstream = "http://127.0.0.1:18008",
  password = "Disposable-Fixture-Only-2026!";
async function matrix(path, method = "GET", body, token = "") {
  const r = await fetch(upstream + path, {
    method,
    headers: {
      "Content-Type": "application/json",
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  return { status: r.status, data: await r.json() };
}
async function register(username) {
  let registration = await matrix("/_matrix/client/v3/register", "POST", {
    username,
    password,
  });
  if (registration.status === 401) {
    const session = registration.data.session;
    registration = await matrix("/_matrix/client/v3/register", "POST", {
      username,
      password,
      auth: {
        type: "m.login.registration_token",
        token: "local-integration-only",
        session,
      },
    });
    if (registration.status === 401)
      registration = await matrix("/_matrix/client/v3/register", "POST", {
        username,
        password,
        auth: { type: "m.login.dummy", session },
      });
  }
  if (registration.data.errcode === "M_USER_IN_USE")
    registration = await matrix("/_matrix/client/v3/login", "POST", {
      type: "m.login.password",
      identifier: { type: "m.id.user", user: username },
      password,
    });
  assert.equal(registration.status, 200, registration.data.error);
  return registration;
}
const registration = await register("admin");
assert.equal(registration.data.user_id, "@admin:matrix.test");
const token = registration.data.access_token,
  app = await startRust({ homeserver: upstream });
let cookie = "",
  csrf = "";
async function api(path, method = "GET", body, expected = 200) {
  const r = await fetch(app.base + "/api" + path, {
    method,
    headers: {
      Origin: "http://admin.test",
      Cookie: cookie,
      "X-CSRF-Token": csrf,
      "Content-Type": "application/json",
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const data = await r.json();
  assert.equal(r.status, expected, JSON.stringify(data));
  if (path === "/login" && r.ok) {
    cookie = r.headers.get("set-cookie").split(";")[0];
    csrf = data.csrf;
  }
  return data;
}
async function upload(token) {
  const r = await fetch(
    upstream + "/_matrix/media/v3/upload?filename=workspace.png",
    {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "image/png",
      },
      body: Buffer.from(
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Y9Zl1sAAAAASUVORK5CYII=",
        "base64",
      ),
    },
  );
  assert.equal(r.status, 200);
  return (await r.json()).content_uri;
}
async function client(path, method = "GET", body, as = token) {
  const reply = await matrix("/_matrix/client/v3/" + path, method, body, as);
  assert.equal(reply.status, 200, reply.data.error);
  return reply.data;
}
try {
  await api("/login", "POST", { accessToken: token });
  const { room_id: roomId } = await client("createRoom", "POST", {
    name: "Retention test",
    preset: "private_chat",
  });
  const room = "rooms/" + encodeURIComponent(roomId) + "/";
  const send = async (msgtype, body, extra = {}) =>
    (
      await client(room + "send/m.room.message/" + crypto.randomUUID(), "PUT", {
        msgtype,
        body,
        ...extra,
      })
    ).event_id;
  const peer = await register("observer");
  const observer = peer.data.access_token;
  await client(room + "invite", "POST", { user_id: peer.data.user_id });
  await client(room + "join", "POST", {}, observer);
  const sync = (since = "") =>
    client(
      "sync?timeout=500" + (since ? "&since=" + encodeURIComponent(since) : ""),
      "GET",
      undefined,
      observer,
    );
  const mxc = await upload(token);
  const media = (
    await client(
      room + "send/m.room.message/" + crypto.randomUUID(),
      "PUT",
      { msgtype: "m.image", body: "image", url: mxc },
      observer,
    )
  ).event_id;
  const text = await send("m.text", "keep this message");
  const opaque = (
    await client(room + "send/m.room.encrypted/" + crypto.randomUUID(), "PUT", {
      algorithm: "m.megolm.v1.aes-sha2",
      ciphertext: "opaque",
    })
  ).event_id;
  const timeline = async () =>
    (
      await matrix(
        "/_synapse/admin/v1/" + room + "messages?dir=f&limit=500",
        "GET",
        undefined,
        token,
      )
    ).data.chunk;
  const before = await sync();
  const preview = async (extra) => {
    const input = { roomId, deleteLocalEvents: true, ...extra };
    const plan = await api("/room-cleanup/preview", "POST", input);
    return { plan, input };
  };
  const execute = async ({ plan, input }) => {
    const start = await api("/room-cleanup/run", "POST", {
      ...input,
      confirmRoom: roomId,
      planId: plan.planId,
      previewAt: plan.previewAt,
    });
    for (let i = 0; i < 100; i++) {
      const job = await api("/room-cleanup");
      assert.equal(job.jobId, start.jobId);
      if (!job.running) {
        assert.equal(job.ok, true, JSON.stringify(job));
        return job;
      }
      await new Promise((r) => setTimeout(r, 100));
    }
    throw new Error("cleanup timed out");
  };
  const checkSync = async (prior, expected) => {
    const next = await sync(prior.next_batch);
    const events = next.rooms?.join?.[roomId]?.timeline?.events || [];
    const ids = events
      .filter((e) => e.type === "m.room.redaction")
      .map((e) => e.redacts || e.content.redacts);
    assert.deepEqual(
      ids.sort(),
      expected.sort(),
      JSON.stringify(events.map((e) => e.type)),
    );
    return next;
  };
  const first = await preview({ kind: "media" });
  assert.equal(first.plan.executorJoined, true);
  assert.equal(first.plan.matched, 1);
  assert.equal(first.plan.encryptedSkipped, 1);
  assert.equal((await execute(first)).redactedEvents, 1);
  const middle = await checkSync(before, [media]);
  const remaining = await timeline();
  assert.ok(
    remaining.find((e) => e.event_id === media).unsigned.redacted_because,
  );
  assert.equal(
    remaining.find((e) => e.event_id === text).content.body,
    "keep this message",
  );
  assert.equal(
    remaining.find((e) => e.event_id === opaque).content.ciphertext,
    "opaque",
  );
  assert.equal((await preview({ kind: "media" })).plan.matched, 0);
  const file = await fetch(
    upstream + "/_matrix/client/v1/media/download/" + mxc.slice(6),
    { headers: { Authorization: "Bearer " + token } },
  );
  assert.equal(file.status, 200);
  await file.arrayBuffer();
  console.log(
    "Media-only cleanup verified via second device /sync, ciphertext skipped, shared MXC preserved.",
  );
  const edge = await send("m.text", "boundary");
  const second = await preview({ kind: "event", eventId: edge });
  assert.equal(second.plan.matched, 2);
  const completed = await execute(second);
  assert.equal(completed.redactedEvents, 2);
  await checkSync(middle, [text, opaque]);
  const after = await timeline();
  assert.ok(after.some((e) => e.event_id === edge));
  assert.ok(!after.some((e) => [text, opaque, media].includes(e.event_id)));
  console.log(
    "Event boundary retained, old records purged, two redactions received after purge.",
  );
  await new Promise((r) => setTimeout(r, 100));
  const third = await preview({ kind: "time", beforeTs: Date.now() });
  assert.equal(third.plan.matched, 1);
  assert.equal((await execute(third)).redactedEvents, 1);
  assert.ok(!(await timeline()).some((e) => e.event_id === edge));
  console.log("Time-based cleanup passed with no newer messages.");
  // Reproduce a legacy local-only purge before installing a sync-capable panel.
  const deleted = await send("m.text", "already gone locally");
  const keep = await send("m.text", "keep this newer one");
  const cursor = await sync();
  const endpoint = "/_synapse/admin/v1/purge_history";
  const purge = await matrix(
    endpoint + "/" + encodeURIComponent(roomId),
    "POST",
    { purge_up_to_event_id: keep, delete_local_events: true },
    token,
  );
  assert.equal(purge.status, 200);
  for (let i = 0; i < 50; i++) {
    const st = await matrix(
      endpoint + "_status/" + purge.data.purge_id,
      "GET",
      undefined,
      token,
    );
    if (st.data.status === "complete") break;
    await new Promise((r) => setTimeout(r, 150));
  }
  assert.ok(!(await timeline()).some((e) => e.event_id === deleted));
  const oldInput = { kind: "replay", eventIds: [deleted, keep] };
  const legacy = await preview(oldInput);
  assert.equal(legacy.plan.matched, 1);
  assert.equal(legacy.plan.presentEvents, 1);
  const job = await execute(legacy);
  assert.equal(job.verifiedRedactions, 1);
  assert.equal(job.purgedEvents, 0);
  await checkSync(cursor, [deleted]);
  assert.equal((await preview(oldInput)).plan.matched, 0);
  assert.equal(
    (await timeline()).find((e) => e.event_id === keep).content.body,
    "keep this newer one",
  );
  console.log(
    "Legacy replay after purge verified by another account. Retained messages and existing redactions skipped.",
  );
  const pin = await send("m.location", "Location test", { geo_uri: "geo:0,0" });
  const beaconType = "org.matrix.msc3672.beacon_info";
  const beaconState =
    room +
    "state/" +
    beaconType +
    "/" +
    encodeURIComponent(registration.data.user_id);
  const share = (
    await client(beaconState, "PUT", {
      live: false,
      timeout: 1000,
      "org.matrix.msc3488.ts": Date.now() - 3000,
      description: "expired",
    })
  ).event_id;
  const update = (
    await client(
      room + "send/org.matrix.msc3672.beacon/" + crypto.randomUUID(),
      "PUT",
      {
        "org.matrix.msc3488.location": { uri: "geo:0,0" },
        "m.relates_to": { rel_type: "m.reference", event_id: share },
      },
    )
  ).event_id;
  const trackerState =
    room +
    "state/" +
    encodeURIComponent("m.beacon_info." + registration.data.user_id + ".1") +
    "/" +
    encodeURIComponent(registration.data.user_id);
  const tracker = (
    await client(trackerState, "PUT", {
      "m.beacon_info": { live: true, timeout: 10 },
      "m.ts": Date.now(),
    })
  ).event_id;
  await new Promise((resolve) => setTimeout(resolve, 40));
  const baseline = await sync();
  const locationPlan = await preview({ kind: "location" });
  assert.equal(locationPlan.plan.matched, 4, JSON.stringify(locationPlan.plan));
  assert.equal(locationPlan.plan.locationHistory.sessions, 2);
  assert.equal((await execute(locationPlan)).verifiedRedactions, 4);
  await checkSync(baseline, [pin, share, update, tracker]);
  assert.deepEqual(await client(trackerState), {});
  assert.ok(
    (await timeline()).some(
      (e) => e.event_id === keep && e.content.body === "keep this newer one",
    ),
  );
  assert.deepEqual(await client(beaconState), {});
  const active = (
    await client(beaconState, "PUT", {
      live: true,
      timeout: 3600000,
      "org.matrix.msc3488.ts": Date.now(),
    })
  ).event_id;
  const pending = await preview({ kind: "location" });
  assert.equal(pending.plan.matched, 0);
  assert.equal(pending.plan.locationHistory.protected, 1);
  console.log(
    "Pin, live position and ended state card redacted and received via /sync. Active sharing preserved.",
  );
  const secondTracker = (
    await client(trackerState, "PUT", { "m.beacon_info": { live: false } })
  ).event_id;
  const profile =
    room +
    "state/m.room.member/" +
    encodeURIComponent(registration.data.user_id);
  const former = (
    await client(profile, "PUT", {
      membership: "join",
      displayname: "Former",
      avatar_url: "mxc://matrix.test/former",
    })
  ).event_id;
  const current = (
    await client(profile, "PUT", {
      membership: "join",
      displayname: "Current",
      avatar_url: "mxc://matrix.test/current",
    })
  ).event_id;
  await client(room + "state/m.room.name", "PUT", { name: "Current room" });
  await new Promise((r) => setTimeout(r, 100));
  const cutoff = Date.now();
  const anchor = await send("m.text", "keep anchor");
  const profiles = await preview({
    kind: "time",
    beforeTs: cutoff,
    redactProfileHistory: true,
  });
  assert.equal(profiles.plan.locationHistory.sessions, 1);
  assert.ok(profiles.plan.profileHistory.member >= 1);
  assert.ok(profiles.plan.profileHistory.room >= 1);
  const profiled = await execute(profiles);
  assert.equal(profiled.verifiedRedactions, profiles.plan.matched);
  const left = await timeline();
  assert.deepEqual(left.find((e) => e.event_id === secondTracker).content, {});
  assert.deepEqual(await client(trackerState), {});
  assert.deepEqual(left.find((e) => e.event_id === former).content, {
    membership: "join",
  });
  assert.ok(
    left.some(
      (e) => e.event_id === current && e.content.displayname === "Current",
    ),
  );
  assert.ok(left.some((e) => e.event_id === active && e.content.live === true));
  assert.ok(left.some((e) => e.event_id === anchor));
  assert.equal((await client(profile)).avatar_url, "mxc://matrix.test/current");
  assert.equal((await client(room + "state/m.room.name")).name, "Current room");
  console.log(
    "Old profile fields and old room name stripped. Live share, current membership, avatar and name intact.",
  );
  // Native purge on a room whose first history item has already been
  // redacted. Keep the next live event as the exclusive fence.
  const rid = (await client("createRoom", "POST", { preset: "private_chat" }))
    .room_id;
  const rt = "rooms/" + encodeURIComponent(rid) + "/";
  const sendTo = async (body) =>
    (
      await client(rt + "send/m.room.message/" + crypto.randomUUID(), "PUT", {
        body,
        msgtype: "m.text",
      })
    ).event_id;
  const gone = await sendTo("old");
  const retained = await sendTo("still live");
  const notice = (
    await client(
      rt + "redact/" + encodeURIComponent(gone) + "/" + crypto.randomUUID(),
      "PUT",
      {},
    )
  ).event_id;
  await new Promise((r) => setTimeout(r, 60));
  const native = await preview({
    roomId: rid,
    kind: "redacted",
    beforeTs: Date.now(),
  });
  assert.equal(native.plan.purgeableEvents, 1);
  assert.equal(native.plan.deferredRedactions, 1);
  const startNative = await api("/room-cleanup/run", "POST", {
    ...native.input,
    previewAt: native.plan.previewAt,
    planId: native.plan.planId,
    confirmRoom: rid,
  });
  let nativeJob;
  for (let i = 0; i < 150; i++) {
    nativeJob = await api("/room-cleanup");
    if (!nativeJob.running) break;
    await new Promise((r) => setTimeout(r, 70));
  }
  assert.equal(nativeJob.jobId, startNative.jobId);
  assert.equal(nativeJob.verifiedPurgedEvents, 1, JSON.stringify(nativeJob));
  assert.equal(nativeJob.redactedEvents, 0);
  const cleanChunk = (await client(rt + "messages?dir=b&limit=100")).chunk;
  assert.ok(!cleanChunk.some((e) => e.event_id === gone));
  assert.ok(
    cleanChunk.some(
      (e) => e.event_id === retained && e.content.body === "still live",
    ),
  );
  assert.ok(cleanChunk.some((e) => e.event_id === notice));
  console.log(
    "Native redacted-only purge verified via actual Matrix /messages; retained text and later redaction receipt intact.",
  );
  const privateRoom = (
    await client(
      "createRoom",
      "POST",
      { name: "Permission test", preset: "private_chat" },
      observer,
    )
  ).room_id;
  const prefix = "rooms/" + encodeURIComponent(privateRoom) + "/";
  const expired = (
    await client(
      prefix + "send/m.room.message/" + crypto.randomUUID(),
      "PUT",
      { msgtype: "m.text", body: "expired" },
      observer,
    )
  ).event_id;
  await new Promise((r) => setTimeout(r, 10));
  const boundary = (
    await client(
      prefix + "send/m.room.message/" + crypto.randomUUID(),
      "PUT",
      { msgtype: "m.text", body: "kept" },
      observer,
    )
  ).event_id;
  const scope = {
    roomId: privateRoom,
    kind: "event",
    eventId: boundary,
    deleteLocalEvents: true,
  };
  const guarded = await api("/room-cleanup/preview", "POST", scope);
  assert.equal(guarded.executorJoined, false);
  assert.equal(guarded.adminRedaction.unsynced, 0);
  const cursorBefore = await sync();
  await api("/room-cleanup/run", "POST", {
    ...scope,
    confirmRoom: privateRoom,
    planId: guarded.planId,
    previewAt: guarded.previewAt,
  });
  let outside;
  for (let i = 0; i < 100; i++) {
    outside = await api("/room-cleanup");
    if (!outside.running) break;
    await new Promise((r) => setTimeout(r, 100));
  }
  assert.equal(outside.ok, true, JSON.stringify(outside));
  assert.equal(outside.verifiedRedactions, 1);
  const updated = await sync(cursorBefore.next_batch);
  assert.ok(
    updated.rooms.join[privateRoom].timeline.events.some(
      (e) =>
        e.type === "m.room.redaction" &&
        (e.redacts ?? e.content.redacts) === expired,
    ),
  );
  assert.ok(!(await client("joined_rooms")).joined_rooms.includes(privateRoom));
  assert.equal(
    (
      await client(
        prefix + "event/" + encodeURIComponent(boundary),
        "GET",
        undefined,
        observer,
      )
    ).content.body,
    "kept",
  );
  console.log(
    "Non-member admin redacted via the admin task. Peer received /sync, retained boundary intact, administrator stayed outside.",
  );
  const member = (await register("member")).data;
  await client(
    prefix + "invite",
    "POST",
    { user_id: member.user_id },
    observer,
  );
  await client(prefix + "join", "POST", {}, member.access_token);
  const grant = { roomId: privateRoom, confirmRoom: privateRoom };
  const roleInfo = await api(
    "/room-moderator?roomId=" + encodeURIComponent(privateRoom),
  );
  assert.equal(roleInfo.roles.localCreator, true);
  assert.deepEqual(roleInfo.roles.moderators, [peer.data.user_id]);
  await api(
    "/room-moderator",
    "POST",
    { ...grant, token: member.access_token },
    403,
  );
  const departed = await client(
    prefix + "send/m.room.message/" + crypto.randomUUID(),
    "PUT",
    { msgtype: "m.image", body: "expired", url: "mxc://matrix.test/test" },
    member.access_token,
  );
  await client(prefix + "leave", "POST", {}, member.access_token);
  const clean = { roomId: privateRoom, kind: "media", deleteLocalEvents: true };
  const denied = await api("/room-cleanup/preview", "POST", clean);
  assert.equal(denied.adminRedaction.departed, 1);
  await api("/room-moderator", "POST", { ...grant, token: observer });
  const approved = await api("/room-cleanup/preview", "POST", clean);
  assert.equal(approved.moderator, peer.data.user_id);
  assert.equal(approved.matched, 1);
  await api(
    "/room-cleanup/run",
    "POST",
    {
      ...clean,
      confirmRoom: privateRoom,
      planId: denied.planId,
      previewAt: denied.previewAt,
    },
    409,
  );
  const beforeModeration = await sync();
  await api("/room-cleanup/run", "POST", {
    ...clean,
    confirmRoom: privateRoom,
    planId: approved.planId,
    previewAt: approved.previewAt,
  });
  for (let i = 0; i < 100; i++) {
    outside = await api("/room-cleanup");
    if (!outside.running) break;
    await new Promise((r) => setTimeout(r, 100));
  }
  assert.equal(outside.verifiedRedactions, 1, JSON.stringify(outside));
  const moderation = await sync(beforeModeration.next_batch);
  assert.ok(
    moderation.rooms.join[privateRoom].timeline.events.some(
      (e) =>
        e.type === "m.room.redaction" &&
        e.sender === peer.data.user_id &&
        (e.redacts ?? e.content.redacts) === departed.event_id,
    ),
  );
  assert.ok(!(await client("joined_rooms")).joined_rooms.includes(privateRoom));
  await api("/room-moderator/revoke", "POST", grant);
  assert.equal(
    (await api("/room-moderator?roomId=" + encodeURIComponent(privateRoom)))
      .owner,
    null,
  );
  console.log(
    "Authorized room creator redacted a departed member's media, server admin stayed outside, ordinary member refused, grant revoked.",
  );
  const makeOrphan = async (name) => {
    const { room_id: id } = await client("createRoom", "POST", {
      name,
      preset: "public_chat",
    });
    return id;
  };
  const firstEmpty = await makeOrphan("first empty room");
  const orphan = await makeOrphan("disposable");
  const rejoined = await makeOrphan("rejoined");
  const pathFor = (id) => "rooms/" + encodeURIComponent(id) + "/";
  const unique = await upload(token),
    shared = await upload(token),
    other = await upload(observer),
    roomAvatar = await upload(token),
    avatar = await upload(token);
  await client(pathFor(orphan) + "state/m.room.avatar", "PUT", {
    url: roomAvatar,
  });
  for (const url of [unique, shared, other, avatar, roomAvatar]) {
    await client(
      pathFor(orphan) + "send/m.room.message/" + crypto.randomUUID(),
      "PUT",
      { msgtype: "m.image", body: "file", url },
    );
  }
  await send("m.image", "still in use", { url: shared });
  await client(
    "profile/" + encodeURIComponent(peer.data.user_id) + "/avatar_url",
    "PUT",
    { avatar_url: avatar },
    observer,
  );
  for (const id of [firstEmpty, orphan, rejoined])
    await client(pathFor(id) + "leave", "POST", {});
  const plan = await api("/orphan-rooms/preview", "POST", {});
  assert.ok(plan.rooms.some((r) => r.roomId === orphan));
  assert.ok(plan.rooms.some((r) => r.roomId === rejoined));
  assert.ok(!plan.rooms.some((r) => r.roomId === roomId));
  const firstInput = {
    planId: plan.planId,
    rooms: [firstEmpty],
    confirm: "删除 1 个房间",
  };
  const firstJob = await api("/orphan-rooms/run", "POST", firstInput);
  assert.ok(firstJob.nextPlanId && firstJob.nextPlanId !== plan.planId);
  let firstResult;
  for (let i = 0; i < 100; i++) {
    firstResult = await api("/orphan-rooms");
    if (!firstResult.running) break;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  assert.equal(firstResult.ok, true);
  assert.equal(firstResult.deleted, 1);
  assert.equal(firstResult.nextPlanId, undefined);
  await api("/orphan-rooms/run", "POST", firstInput, 409);
  console.log(
    "First room deleted. Continuing with the untouched subset, without a second preview.",
  );
  const run = {
    planId: firstJob.nextPlanId,
    rooms: [orphan, rejoined],
    confirm: "删除 2 个房间",
  };
  await api(
    "/orphan-rooms/run",
    "POST",
    { ...run, rooms: [orphan, roomId] },
    409,
  );
  await api("/orphan-rooms/run", "POST", { ...run, confirm: "" }, 400);
  await client(pathFor(rejoined) + "join", "POST", {}, observer);
  const task = await api("/orphan-rooms/run", "POST", run);
  let report;
  for (let i = 0; i < 200; i++) {
    report = await api("/orphan-rooms");
    if (!report.running) break;
    await new Promise((r) => setTimeout(r, 100));
  }
  assert.equal(report.id, task.id);
  assert.equal(report.running, false);
  assert.equal(report.failed, 1, JSON.stringify(report));
  assert.equal(report.issues[0].roomId, rejoined);
  assert.equal(report.deleted, 1);
  assert.equal(report.media.deleted, 1, JSON.stringify(report));
  assert.equal(report.media.kept, 4);
  await api("/orphan-rooms/run", "POST", run, 409);
  const inspect = (path) =>
    matrix("/_synapse/admin/v1/" + path, "GET", undefined, token);
  assert.equal(
    (await inspect("rooms/" + encodeURIComponent(orphan))).status,
    404,
  );
  assert.equal(
    (await inspect("rooms/" + encodeURIComponent(rejoined))).status,
    200,
  );
  for (const url of [unique, shared, other, avatar, roomAvatar]) {
    assert.equal(
      (await inspect("media/" + url.slice(6))).status,
      url === unique ? 404 : 200,
    );
  }
  console.log(
    "Orphan cleanup verified. Rejoined room, user and room avatars, shared and third-party media protected. Unique file removed.",
  );
  // Exercise the same upstream age/size + keep_profiles operation as the
  // scheduler against genuine user/room avatars and an eligible ordinary file.
  await client(room + "state/m.room.avatar", "PUT", { url: roomAvatar });
  const toExpire = await upload(token);
  await api("/media/sweep", "POST", {
    kind: "local",
    beforeTs: Date.now() + 5000,
    sizeGt: 0,
    keepProfiles: true,
    confirm: true,
  });
  let result;
  for (let i = 0; i < 200; i++) {
    result = await api("/media/sweep");
    if (!result.running) break;
    await new Promise((r) => setTimeout(r, 100));
  }
  assert.equal(result.lastResult?.ok, true, JSON.stringify(result.lastResult));
  assert.equal((await inspect("media/" + toExpire.slice(6))).status, 404);
  for (const url of [roomAvatar, avatar]) {
    assert.equal((await inspect("media/" + url.slice(6))).status, 200);
  }
  console.log(
    "Local media retention verified. Eligible attachment expired, current room and profile avatars remained available.",
  );
} finally {
  await app.stop();
}
