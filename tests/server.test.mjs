import { test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { mkdtemp, readFile, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startRust } from "./helpers.mjs";

async function fake(t) {
  const calls = [];
  const orphan = {};
  const redacted = new Set();
  const completedPurges = new Map();
  let ignorePurge = false;
  const timelines = new Map();
  const memberships = new Set([
    "!diag_none:test",
    "!alpha:test",
    "!cleanup:test",
    "!yB1w4A_V12RoomNoColon",
  ]);
  let roomRoles = null;
  const adminTask = { status: "complete", failed_redactions: {} };
  const page = (room, events) =>
    events.map((event) =>
      redacted.has(room + "/" + event.event_id)
        ? {
            ...event,
            content: {},
            unsigned: { redacted_because: { type: "m.room.redaction" } },
          }
        : event,
    );
  let isAdmin = true,
    failRemote = false,
    timeoutRemote = false,
    slowRemoteMs = 0,
    redirect = false;
  const server = http.createServer(async (req, res) => {
    let text = "";
    for await (const c of req) text += c;
    const url = new URL(req.url, "http://localhost");
    calls.push({
      method: req.method,
      path: decodeURIComponent(url.pathname),
      query: Object.fromEntries(url.searchParams),
      body: text ? JSON.parse(text) : null,
      auth: req.headers.authorization,
    });
    const send = (data, status = 200) => {
      res.writeHead(status, { "Content-Type": "application/json" });
      res.end(JSON.stringify(data));
    };
    if (redirect) {
      res.writeHead(302, { Location: "http://127.0.0.1:1/credentials" });
      return res.end();
    }
    if (req.headers.authorization === "Bearer bad")
      return send({ error: "Invalid token", errcode: "M_UNKNOWN_TOKEN" }, 401);
    if (url.pathname === "/_matrix/client/v3/login" && req.method === "GET")
      return send({ flows: [{ type: "m.login.password" }] });
    if (
      url.pathname.includes("/auth_metadata") ||
      url.pathname.includes("/auth_issuer")
    )
      return send({ errcode: "M_UNRECOGNIZED" }, 404);
    if (url.pathname === "/_matrix/client/v3/login")
      return send({ access_token: "password-token", user_id: "@admin:test" });
    if (roomRoles && url.pathname.endsWith("/state"))
      return send({ state: roomRoles });
    if (
      url.pathname.endsWith("/whoami") &&
      req.headers.authorization === "Bearer moderator-only"
    )
      return send({ user_id: "@a:test" });
    if (url.pathname.endsWith("/whoami"))
      return send({ user_id: "@admin:test" });
    if (
      decodeURIComponent(url.pathname) ===
      "/_synapse/admin/v1/users/@admin:test/joined_rooms"
    )
      return send({ joined_rooms: [...memberships], total: memberships.size });
    if (url.pathname === "/_synapse/admin/v1/server_version")
      return send({ server_version: "2.1.0" });
    if (orphan.handle && orphan.handle(calls.at(-1), send)) return;
    if (url.pathname.endsWith("/members"))
      return send({ members: ["@a:test"], total: 1 });
    if (
      decodeURIComponent(url.pathname) ===
      "/_synapse/admin/v1/user/@a:test/redact"
    ) {
      const { rooms, before_ts, after_ts, limit } = JSON.parse(text);
      const room = rooms[0];
      if (room === "!diag_old:test") redacted.add(room + "/$oldmsg1");
      const matches = (timelines.get(room) || []).filter(
        (e) =>
          e.sender === "@a:test" &&
          e.origin_server_ts >= after_ts &&
          e.origin_server_ts <= before_ts,
      );
      for (const e of matches.slice(-limit)) {
        if (e.event_id !== "$unverified") redacted.add(room + "/" + e.event_id);
      }
      return send({ redact_id: "task-1" });
    }
    if (url.pathname === "/_synapse/admin/v1/user/redact_status/task-1")
      return send(adminTask);
    if (
      decodeURIComponent(url.pathname) ===
      "/_synapse/admin/v2/users/@admin:test"
    )
      return send({ name: "@admin:test", admin: isAdmin });
    if (url.pathname.endsWith("/media/delete")) {
      const gt = Number(url.searchParams.get("size_gt") || 0);
      const total =
        gt >= 300 * 1024 * 1024
          ? 2
          : gt >= 50 * 1024 * 1024
            ? 5
            : gt === 0
              ? 11
              : 3;
      const prefix =
        gt >= 300 * 1024 * 1024
          ? "mid-large"
          : gt >= 50 * 1024 * 1024
            ? "mid-mid"
            : "mid-std";
      return send({
        total,
        deleted_media: [`${prefix}-1`, `${prefix}-2`],
      });
    }
    const revoke = decodeURIComponent(url.pathname).match(
      /^\/_matrix\/client\/v3\/rooms\/([^/]+)\/redact\/([^/]+)\/([^/]+)$/,
    );
    if (revoke && req.method === "PUT") {
      if (revoke[2] === "$denied")
        return send({ errcode: "M_FORBIDDEN", error: "No power" }, 403);
      if (revoke[2] === "$slow") await new Promise((r) => setTimeout(r, 300));
      if (revoke[2] !== "$unverified")
        redacted.add(revoke[1] + "/" + revoke[2]);
      if (revoke[2] === "$missing") {
        timelines.get(revoke[1]).push(
          event("receipt", "", {
            type: "m.room.redaction",
            content: { redacts: revoke[2] },
          }),
        );
      }
      return send({ event_id: "$receipt" });
    }
    const msgMatch = decodeURIComponent(url.pathname).match(
      /^\/_synapse\/admin\/v1\/rooms\/([^/]+)\/messages$/,
    );
    if (msgMatch && req.method === "GET") {
      const roomId = msgMatch[1];
      if (completedPurges.has(roomId)) {
        const boundary = completedPurges.get(roomId);
        completedPurges.delete(roomId);
        return send({
          chunk: [
            {
              type: "m.room.message",
              sender: "@a:test",
              event_id: boundary,
              origin_server_ts: Date.now(),
            },
          ],
        });
      }
      const nowMs = Date.now();
      if (roomId === "!cycle:test") return send({ chunk: [], end: "same" });
      if (timelines.has(roomId)) {
        const events = timelines.get(roomId);
        const from = Number(url.searchParams.get("from")?.split("+")[1] || 0);
        const limit = Math.min(100, Number(url.searchParams.get("limit")));
        const chunk = events.slice(from, from + limit);
        return send({
          chunk: page(roomId, chunk),
          ...(chunk.length ? { end: "next+" + (from + chunk.length) } : {}),
        });
      }
      if (roomId === "!diag_old:test") {
        const events = [
          {
            event_id: "$state1",
            type: "m.room.create",
            state_key: "",
            sender: "@admin:test",
            origin_server_ts: nowMs - 120 * 86400000,
          },
          {
            event_id: "$oldmsg1",
            type: "m.room.message",
            sender: "@a:test",
            origin_server_ts: nowMs - 100 * 86400000,
          },
          {
            event_id: "$fresh1",
            type: "m.room.message",
            sender: "@admin:test",
            origin_server_ts: nowMs - 5 * 86400000,
          },
        ];
        const dir = url.searchParams.get("dir") || "f";
        return send({
          chunk:
            dir === "b" ? [events[events.length - 1]] : page(roomId, events),
        });
      }
      if (roomId === "!diag_none:test") {
        const events = [
          {
            event_id: "$state2",
            type: "m.room.create",
            state_key: "",
            sender: "@admin:test",
            origin_server_ts: nowMs - 120 * 86400000,
            content: {
              room_version: "12",
              predecessor: { room_id: "!diag_old:test" },
            },
          },
          {
            event_id: "$recent1",
            type: "m.room.message",
            sender: "@admin:test",
            origin_server_ts: nowMs - 10 * 86400000,
          },
        ];
        const dir = url.searchParams.get("dir") || "f";
        return send({
          chunk:
            dir === "b" ? [events[events.length - 1]] : page(roomId, events),
        });
      }
      if (roomId === "!empty:test") return send({ chunk: [] });
      if (["!alpha:test", "!yB1w4A_V12RoomNoColon"].includes(roomId)) {
        return send({
          chunk: page(roomId, [
            {
              type: "m.room.message",
              sender: "@user:remote",
              event_id: "$first",
              origin_server_ts: 1,
              content: { msgtype: "m.text" },
            },
            {
              type: "m.room.message",
              sender: "@user:remote",
              event_id: "$last",
              origin_server_ts: nowMs,
              content: { msgtype: "m.text" },
            },
          ]),
        });
      }
    }
    const singleRoomMatch = decodeURIComponent(url.pathname).match(
      /^\/_synapse\/admin\/v1\/rooms\/([^/]+)$/,
    );
    if (singleRoomMatch && req.method === "GET") {
      if (singleRoomMatch[1] === "!yB1w4A_V12RoomNoColon") {
        return send({
          room_id: "!yB1w4A_V12RoomNoColon",
          name: "V12 Room",
          version: "12",
        });
      }
      return send({ room_id: singleRoomMatch[1], name: "Alpha" });
    }
    if (url.pathname === "/_synapse/admin/v1/rooms") {
      const from = Number(url.searchParams.get("from") || 0);
      const pages = [
        {
          rooms: [
            { room_id: "!alpha:test", name: "Alpha" },
            {
              room_id: "!yB1w4A_V12RoomNoColon",
              name: "V12 Room",
              version: "12",
            },
            { room_id: "!keep:test", name: "Protected" },
          ],
          next_batch: 3,
          total_rooms: 4,
        },
        {
          rooms: [{ room_id: "!empty:test", name: "No Old Messages" }],
          total_rooms: 4,
        },
      ];
      return send(from === 0 ? pages[0] : pages[1]);
    }
    const purgeMatch = decodeURIComponent(url.pathname).match(
      /^\/_synapse\/admin\/v1\/purge_history\/([^/]+)$/,
    );
    if (purgeMatch && req.method === "POST") {
      const roomId = purgeMatch[1];
      if (roomId === "!empty:test") {
        return send(
          {
            errcode: "M_NOT_FOUND",
            error: "No event found before the given timestamp",
          },
          404,
        );
      }
      const { purge_up_to_event_id: boundary, delete_local_events: local } =
        JSON.parse(text);
      const timeline = timelines.get(roomId);
      if (timeline && !ignorePurge) {
        const fence = timeline.findIndex((e) => e.event_id === boundary);
        assert.ok(fence >= 0);
        timelines.set(
          roomId,
          timeline.filter(
            (e, i) =>
              i >= fence ||
              "state_key" in e ||
              (!local && e.sender.endsWith(":test")),
          ),
        );
      } else if (!timeline) completedPurges.set(roomId, boundary);
      return send({ purge_id: `purge-${roomId}` });
    }
    const statusMatch = decodeURIComponent(url.pathname).match(
      /^\/_synapse\/admin\/v1\/purge_history_status\/([^/]+)$/,
    );
    if (statusMatch) {
      return send({ status: "complete" });
    }
    if (url.pathname === "/_synapse/admin/v1/scheduled_tasks") {
      return send({
        scheduled_tasks: [
          {
            id: "purge-!alpha:test",
            action: "purge_history",
            status: "complete",
            resource_id: "!alpha:test",
            result: { purged: 0 },
          },
          {
            id: "purge-!yB1w4A_V12RoomNoColon",
            action: "purge_history",
            status: "complete",
            resource_id: "!yB1w4A_V12RoomNoColon",
            result: { purged: 14 },
          },
          {
            id: "purge-!diag_old:test",
            action: "purge_history",
            status: "complete",
            resource_id: "!diag_old:test",
            result: { purged: 1 },
          },
        ],
      });
    }
    if (url.pathname.endsWith("/purge_media_cache")) {
      if (slowRemoteMs > 0) {
        await new Promise((r) => setTimeout(r, slowRemoteMs));
      }
      if (timeoutRemote) {
        res.writeHead(408);
        return res.end();
      }
      return failRemote
        ? send({ error: "Remote failed" }, 503)
        : send({ deleted: 2 });
    }
    if (url.pathname.endsWith("/accountdata"))
      return send({ errcode: "M_UNRECOGNIZED" }, 404);
    return send({
      ok: true,
      users: [{ name: "@admin:test", admin: true }],
      total: 1,
    });
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  t.after(
    () =>
      new Promise((r) => {
        server.close(r);
        server.closeAllConnections();
      }),
  );
  return {
    origin: `http://127.0.0.1:${server.address().port}`,
    calls,
    orphan,
    timelines,
    memberships,
    adminTask,
    setIgnorePurge: (v) => (ignorePurge = v),
    setRoles: (v) => (roomRoles = v),
    setAdmin: (v) => (isAdmin = v),
    setRemoteFailure: (v) => (failRemote = v),
    setRemoteTimeout: (v) => (timeoutRemote = v),
    setSlowRemoteMs: (v) => (slowRemoteMs = v),
    setRedirect: (v) => (redirect = v),
  };
}
function client(app) {
  let cookie = "",
    csrf = "";
  return async function call(path, method = "GET", body, overrides = {}) {
    const res = await fetch(app.base + "/api" + path, {
      method,
      headers: {
        Origin: "http://admin.test",
        Cookie: cookie,
        "X-CSRF-Token": csrf,
        ...(body === undefined ? {} : { "Content-Type": "application/json" }),
        ...overrides,
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const data = await res.json();
    if (path === "/login" && res.ok) {
      cookie = res.headers.get("set-cookie").split(";")[0];
      csrf = data.csrf;
    }
    return { status: res.status, data, headers: res.headers };
  };
}
async function fixture(t, options = {}) {
  const upstream = await fake(t);
  const app = await startRust({ homeserver: upstream.origin, ...options });
  t.after(() => app.stop());
  return { upstream, app, call: client(app) };
}
const policy = {
  enabled: true,
  localDays: 90,
  remoteDays: 30,
  intervalHours: 24,
  sizeGt: 1024,
  keepProfiles: true,
  confirm: true,
};

test("Rust health, public config, 74-operation catalog and private session", async (t) => {
  const f = await fixture(t);
  assert.equal((await f.call("/health")).data.runtime, "rust");
  const config = (await f.call("/config")).data;
  assert.equal(config.locked, true);
  assert.equal(config.homeserver, f.upstream.origin);
  assert.equal((await f.call("/catalog")).status, 401);
  const login = await f.call("/login", "POST", {
    username: "admin",
    password: "typed-password",
  });
  assert.equal(login.status, 200);
  assert.match(login.headers.get("set-cookie"), /HttpOnly; SameSite=Strict/);
  assert.ok(!JSON.stringify(login.data).includes("password-token"));
  assert.equal((await f.call("/catalog")).data.length, 74);
  assert.equal((await f.call("/session")).data.homeserver, f.upstream.origin);
  const disk = await readFile(join(f.app.directory, "state.json"), "utf8");
  assert.ok(!disk.includes("typed-password"));
  assert.ok(!disk.includes("password-token"));
});
test("non-administrators and bad tokens cannot log in", async (t) => {
  const f = await fixture(t);
  f.upstream.setAdmin(false);
  assert.equal(
    (await f.call("/login", "POST", { username: "admin", password: "pw" }))
      .status,
    403,
  );
  assert.equal(f.upstream.calls.at(-1).path, "/_matrix/client/v3/logout");
  assert.equal(
    (await f.call("/login", "POST", { accessToken: "bad" })).status,
    401,
  );
});
test("locked server is enforced on the backend, not just the input field", async (t) => {
  const f = await fixture(t),
    other = await fake(t);
  assert.equal(
    (
      await f.call("/login", "POST", {
        homeserver: other.origin,
        accessToken: "test",
      })
    ).status,
    403,
  );
  assert.equal(other.calls.length, 0);
  assert.equal(f.upstream.calls.length, 0);
  assert.equal(
    (
      await f.call("/login", "POST", {
        homeserver: f.upstream.origin + "/",
        accessToken: "test",
      })
    ).status,
    200,
  );
});
test("custom mode with empty default accepts configured choices and rejects unlisted targets", async (t) => {
  const one = await fake(t),
    two = await fake(t),
    app = await startRust({ locked: false, allowed: [one.origin, two.origin] });
  t.after(() => app.stop());
  const a = client(app),
    b = client(app);
  assert.equal((await a("/config")).data.configured, true);
  assert.equal(
    (
      await a("/login", "POST", {
        homeserver: one.origin,
        accessToken: "first-token",
      })
    ).status,
    200,
  );
  assert.equal(
    (
      await b("/login", "POST", {
        homeserver: two.origin,
        accessToken: "second-token",
      })
    ).status,
    200,
  );
  assert.equal((await a("/session")).data.homeserver, one.origin);
  assert.equal((await b("/session")).data.homeserver, two.origin);
  assert.equal(
    (
      await a("/login", "POST", {
        homeserver: "https://unlisted.example",
        accessToken: "test",
      })
    ).status,
    403,
  );
});
test("custom public mode blocks private IP, HTTP, credentials and URL paths before sending tokens", async (t) => {
  const f = await fixture(t, { homeserver: "", locked: false });
  for (const homeserver of [
    "http://example.com",
    "https://127.0.0.1",
    "https://[::1]",
    "https://169.254.169.254",
    "https://[::ffff:127.0.0.1]",
    "https://user:pw@example.com",
    "https://example.com/path",
  ]) {
    const r = await f.call("/login", "POST", {
      homeserver,
      accessToken: "private-token",
    });
    assert.ok([400, 403].includes(r.status), homeserver);
  }
  assert.equal(f.upstream.calls.length, 0);
});
test("SSRF-safe DNS refuses localhost and redirects never forward credentials", async (t) => {
  const f = await fixture(t, { homeserver: "", locked: false });
  assert.equal(
    (
      await f.call("/login", "POST", {
        homeserver: "https://localhost",
        accessToken: "private-token",
      })
    ).status,
    502,
  );
  const g = await fixture(t);
  g.upstream.setRedirect(true);
  const r = await g.call("/login", "POST", { accessToken: "test" });
  assert.equal(r.status, 502);
  assert.match(r.data.error, /重定向/);
});
test("CSRF, origin, allowlist, body limits and mutation confirmation", async (t) => {
  const f = await fixture(t);
  await f.call("/login", "POST", { accessToken: "test" });
  assert.equal(
    (
      await f.call(
        "/admin",
        "POST",
        { id: "users" },
        { Origin: "https://evil.test" },
      )
    ).status,
    403,
  );
  assert.equal(
    (
      await f.call(
        "/admin",
        "POST",
        { id: "users" },
        { "X-CSRF-Token": "x".repeat(48) },
      )
    ).status,
    403,
  );
  assert.equal((await f.call("/admin", "POST", { id: "unknown" })).status, 400);
  assert.equal(
    (
      await f.call("/admin", "POST", {
        id: "users",
        homeserver: "https://other.test",
      })
    ).status,
    422,
  );
  assert.equal(
    (
      await f.call("/admin", "POST", {
        id: "users",
        query: { access_token: "test" },
      })
    ).status,
    400,
  );
  assert.equal(
    (
      await f.call("/admin", "POST", {
        id: "user",
        params: { user_id: "../evil" },
      })
    ).status,
    400,
  );
  assert.equal(
    (
      await f.call("/admin", "POST", {
        id: "users",
        body: { padding: "x".repeat(140000) },
      })
    ).status,
    413,
  );
  assert.equal(
    (
      await f.call("/admin", "POST", {
        id: "password",
        params: { user_id: "@alice:test" },
        body: { new_password: "secret" },
      })
    ).status,
    400,
  );
  const r = await f.call("/admin", "POST", {
    id: "password",
    params: { user_id: "@alice:test" },
    body: { new_password: "secret", logout_devices: true },
    confirm: true,
  });
  assert.equal(r.status, 200);
  assert.equal(
    f.upstream.calls.at(-1).path,
    "/_synapse/admin/v1/reset_password/@alice:test",
  );
  const audit = (await f.call("/audit")).data;
  assert.equal(audit.entries[0].action, "重置密码");
  assert.ok(!JSON.stringify(audit).includes("secret"));
});
test("upstream unsupported errors remain visible", async (t) => {
  const f = await fixture(t);
  await f.call("/login", "POST", { accessToken: "test" });
  const r = await f.call("/admin", "POST", {
    id: "accountData",
    params: { user_id: "@alice:test" },
  });
  assert.equal(r.status, 404);
  assert.match(r.data.error, /不支持此 API/);
});
test("server-isolated audits, policies and credentials, even with identical user IDs", async (t) => {
  const one = await fake(t),
    two = await fake(t),
    app = await startRust({ locked: false, allowed: [one.origin, two.origin] });
  t.after(() => app.stop());
  const a = client(app),
    b = client(app);
  await a("/login", "POST", { homeserver: one.origin, accessToken: "a" });
  await b("/login", "POST", { homeserver: two.origin, accessToken: "b" });
  assert.equal(
    (await a("/policy", "PUT", { ...policy, schedulerToken: "scheduler-a" }))
      .status,
    200,
  );
  assert.equal((await b("/policy")).data.hasCredential, false);
  assert.equal((await b("/policy", "PUT", policy)).status, 400);
  await b("/policy", "PUT", {
    ...policy,
    localDays: 7,
    schedulerToken: "scheduler-b",
  });
  assert.equal((await a("/policy")).data.localDays, 90);
  assert.equal((await b("/policy")).data.localDays, 7);
  const before = two.calls.length;
  assert.equal(
    (await a("/policy/run", "POST", { confirm: true })).data.lastResult.ok,
    true,
  );
  assert.equal(two.calls.length, before);
  assert.equal(one.calls.at(-1).auth, "Bearer scheduler-a");
  assert.ok(
    (await a("/audit")).data.entries.every((e) => e.homeserver === one.origin),
  );
  assert.ok(
    (await b("/audit")).data.entries.every((e) => e.homeserver === two.origin),
  );
  assert.ok(
    !(await readFile(join(app.directory, "state.json"), "utf8")).includes(
      "scheduler-a",
    ),
  );
});
test("persistent scheduler runs after restart without a browser session", async (t) => {
  const upstream = await fake(t),
    directory = await mkdtemp(join(tmpdir(), "tuwunel-persist-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const first = await startRust({ homeserver: upstream.origin, directory });
  let call = client(first);
  await call("/login", "POST", { accessToken: "test" });
  await call("/policy", "PUT", {
    ...policy,
    schedulerToken: "scheduler-persist",
  });
  await first.stop();
  const path = join(directory, "state.json"),
    saved = JSON.parse(await readFile(path, "utf8"));
  saved.policies[upstream.origin].nextRun = 0;
  await writeFile(path, JSON.stringify(saved));
  const second = await startRust({
    homeserver: upstream.origin,
    directory,
    scheduler: true,
  });
  t.after(() => second.stop());
  for (
    let i = 0;
    i < 30 &&
    !upstream.calls.some((c) => c.path.endsWith("/purge_media_cache"));
    i++
  )
    await new Promise((r) => setTimeout(r, 50));
  assert.equal(upstream.calls.at(-1).auth, "Bearer scheduler-persist");
  call = client(second);
  await call("/login", "POST", { accessToken: "test" });
  const p = (await call("/policy")).data;
  assert.equal(p.lastResult.ok, true);
  assert.equal(p.lastResult.counts.deleteOldMedia, 3);
  const local = upstream.calls.find((c) => c.path.endsWith("/media/delete"));
  assert.equal(local.query.keep_profiles, "true");
  assert.equal(local.query.size_gt, "1024");
  assert.ok(
    Math.abs(Number(local.query.before_ts) - (Date.now() - 90 * 86400000)) <
      5000,
  );
});
test("partial failure and revoked permissions never report successful cleanup", async (t) => {
  const f = await fixture(t);
  await f.call("/login", "POST", { accessToken: "test" });
  await f.call("/policy", "PUT", { ...policy, schedulerToken: "scheduler" });
  f.upstream.setRemoteFailure(true);
  const partial = (await f.call("/policy/run", "POST", { confirm: true })).data
    .lastResult;
  assert.equal(partial.ok, false);
  assert.deepEqual(partial.counts, { deleteOldMedia: 3 });
  const before = f.upstream.calls.filter((c) =>
    c.path.endsWith("/media/delete"),
  ).length;
  f.upstream.setAdmin(false);
  const denied = (await f.call("/policy/run", "POST", { confirm: true })).data
    .lastResult;
  assert.equal(denied.ok, false);
  assert.equal(
    f.upstream.calls.filter((c) => c.path.endsWith("/media/delete")).length,
    before,
  );
});
test("logout revokes password-created tokens but preserves imported credentials", async (t) => {
  const f = await fixture(t);
  await f.call("/login", "POST", { username: "admin", password: "pw" });
  await f.call("/logout", "POST", {});
  for (
    let i = 0;
    i < 10 && !f.upstream.calls.some((c) => c.path.endsWith("/logout"));
    i++
  )
    await new Promise((r) => setTimeout(r, 10));
  assert.equal(f.upstream.calls.at(-1).path, "/_matrix/client/v3/logout");
  assert.equal((await f.call("/session")).status, 401);
  await f.call("/login", "POST", { accessToken: "external" });
  const before = f.upstream.calls.length;
  await f.call("/logout", "POST", {});
  assert.equal(f.upstream.calls.length, before);
});
test("rate limit includes attempts with invalid custom URLs", async (t) => {
  const f = await fixture(t, {
    locked: false,
    homeserver: "",
    loginAttempts: 3,
  });
  for (let n = 0; n < 3; n++)
    assert.equal(
      (
        await f.call("/login", "POST", {
          homeserver: "invalid",
          accessToken: "test",
        })
      ).status,
      400,
    );
  assert.equal(
    (
      await f.call("/login", "POST", {
        homeserver: "invalid",
        accessToken: "test",
      })
    ).status,
    429,
  );
});
test("upstream timeout returns 504 with clear timeout error instead of generic network failure", async (t) => {
  const slow = http.createServer((_req, res) => {
    const timer = setTimeout(() => {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end("{}");
    }, 3000);
    res.on("close", () => clearTimeout(timer));
  });
  await new Promise((r) => slow.listen(0, "127.0.0.1", r));
  t.after(
    () =>
      new Promise((r) => {
        slow.close(r);
        slow.closeAllConnections();
      }),
  );
  const app = await startRust({
    homeserver: `http://127.0.0.1:${slow.address().port}`,
    requestTimeout: 1,
  });
  t.after(() => app.stop());
  const res = await fetch(app.base + "/api/auth/discover", {
    method: "POST",
    headers: {
      Origin: "http://admin.test",
      "Content-Type": "application/json",
    },
    body: "{}",
  });
  const data = await res.json();
  assert.equal(res.status, 504, JSON.stringify(data));
  assert.match(data.error, /超时/);
});
test("upstream empty HTTP 408 reports explicit timeout guidance and records audit detail", async (t) => {
  const f = await fixture(t);
  f.upstream.setRemoteTimeout(true);
  await f.call("/login", "POST", { accessToken: "test" });
  const r = await f.call("/admin", "POST", {
    id: "purgeRemote",
    query: { before_ts: 1700000000000 },
    body: {},
    confirm: true,
  });
  assert.equal(r.status, 408);
  assert.equal(r.data.errcode, "M_REQUEST_TIMEOUT");
  assert.match(r.data.error, /HTTP 408/);
  assert.match(r.data.error, /request_timeout/);
  const audit = (await f.call("/audit")).data;
  assert.equal(audit.entries[0].status, "failed");
  assert.match(audit.entries[0].detail || "", /HTTP 408/);
  assert.match(audit.entries[0].target || "", /before_ts=1700000000000/);

  const overview = await f.call("/tasks/overview");
  assert.equal(overview.status, 200);
  assert.equal(overview.data.activeCount, 0);
  assert.ok(Array.isArray(overview.data.mediaJobs));
  assert.ok(Array.isArray(overview.data.bridgeJobs));
  assert.equal(typeof overview.data.policy.enabled, "boolean");
});
test("background policy sweep can be cancelled, records history, and serves smart cache headers", async (t) => {
  const f = await fixture(t);
  f.upstream.setSlowRemoteMs(4000);
  await f.call("/login", "POST", { accessToken: "test" });

  const cfgRes = await fetch(f.app.base + "/api/config");
  assert.equal(cfgRes.headers.get("cache-control"), "no-store");

  await f.call("/policy", "PUT", { ...policy, schedulerToken: "scheduler" });
  const started = await f.call("/policy/run", "POST", {
    confirm: true,
    background: true,
  });
  assert.equal(started.status, 200);
  assert.equal(started.data.running, true);
  assert.equal(started.data.sweepTimeoutSeconds, 1800);

  await new Promise((r) => setTimeout(r, 80));
  const cancelRes = await f.call("/policy/cancel", "POST", {});
  assert.equal(cancelRes.status, 200);

  let pol;
  for (let i = 0; i < 30; i++) {
    await new Promise((r) => setTimeout(r, 50));
    pol = (await f.call("/policy")).data;
    if (!pol.running) break;
  }
  assert.equal(pol.running, false);
  assert.equal(pol.lastResult.canceled, true);
  assert.equal(pol.lastResult.ok, false);
  assert.ok(Array.isArray(pol.history) && pol.history.length >= 1);
  assert.equal(pol.history[0].canceled, true);
});
test("tiered local media lifecycle sorts descending, rejects conflicts, and runs each size tier", async (t) => {
  const f = await fixture(t);
  await f.call("/login", "POST", { accessToken: "test" });

  // Conflicting retention (larger file tier kept longer than smaller tier) must fail.
  const bad = await f.call("/policy", "PUT", {
    ...policy,
    schedulerToken: "scheduler",
    localRules: [
      { sizeGt: 300 * 1024 * 1024, days: 45, label: "大文件" },
      { sizeGt: 0, days: 30, label: "小文件" },
    ],
  });
  assert.equal(bad.status, 400);

  // Duplicate size threshold must fail.
  const dup = await f.call("/policy", "PUT", {
    ...policy,
    schedulerToken: "scheduler",
    localRules: [
      { sizeGt: 50 * 1024 * 1024, days: 7 },
      { sizeGt: 50 * 1024 * 1024, days: 30 },
    ],
  });
  assert.equal(dup.status, 400);

  // Unsorted valid 3-tier policy should auto-sort descending and execute largest-first.
  const saved = await f.call("/policy", "PUT", {
    ...policy,
    schedulerToken: "scheduler",
    cleanRemote: false,
    localRules: [
      { sizeGt: 0, days: 90, label: "小文件" },
      { sizeGt: 300 * 1024 * 1024, days: 7, label: "超大视频" },
      { sizeGt: 50 * 1024 * 1024, days: 30, label: "中大文件" },
    ],
  });
  assert.equal(saved.status, 200, JSON.stringify(saved.data));
  assert.deepEqual(
    saved.data.localRules.map((r) => [r.sizeGt, r.days]),
    [
      [300 * 1024 * 1024, 7],
      [50 * 1024 * 1024, 30],
      [0, 90],
    ],
  );

  f.upstream.calls.length = 0;
  const ran = await f.call("/policy/run", "POST", { confirm: true });
  assert.equal(ran.status, 200, JSON.stringify(ran.data));
  assert.equal(ran.data.lastResult.ok, true);
  assert.equal(ran.data.lastResult.counts.deleteOldMedia, 2 + 5 + 11);
  assert.equal(ran.data.lastResult.totalDeleted, 18);
  assert.equal(ran.data.lastResult.counts.localTiers.length, 3);
  assert.equal(ran.data.lastResult.steps.length, 3);
  assert.ok(ran.data.lastResult.steps.every((s) => s.status === "done"));
  assert.ok(ran.data.lastResult.deletedMedia.includes("mid-large-1"));
  const mediaCalls = f.upstream.calls.filter((c) =>
    c.path.endsWith("/media/delete"),
  );
  assert.equal(mediaCalls.length, 3);
  assert.deepEqual(
    mediaCalls.map((c) => Number(c.query.size_gt)),
    [300 * 1024 * 1024, 50 * 1024 * 1024, 0],
  );
  // Newer cutoff (7d) > 30d cutoff > 90d cutoff.
  assert.ok(
    Number(mediaCalls[0].query.before_ts) >
      Number(mediaCalls[1].query.before_ts),
  );
  assert.ok(
    Number(mediaCalls[1].query.before_ts) >
      Number(mediaCalls[2].query.before_ts),
  );
});
test("message history retention supports exclude/include room scopes, skips empty rooms, and audits", async (t) => {
  const f = await fixture(t);
  await f.call("/login", "POST", { accessToken: "test" });

  // Validation: include scope requires at least one room; invalid room ID rejected.
  assert.equal(
    (
      await f.call("/history-policy", "PUT", {
        enabled: false,
        retentionDays: 30,
        intervalHours: 24,
        scope: "include",
        rooms: [],
        deleteLocalEvents: true,
        confirm: true,
      })
    ).status,
    400,
  );
  assert.equal(
    (
      await f.call("/history-policy", "PUT", {
        enabled: false,
        retentionDays: 30,
        intervalHours: 24,
        scope: "exclude",
        rooms: ["not-valid"],
        deleteLocalEvents: true,
        confirm: true,
      })
    ).status,
    400,
  );

  // Exclude scope: save disabled policy (no scheduler token needed for manual run),
  // paginate all rooms, skip !keep:test, skip !empty:test without a write, purge !alpha:test.
  const saveExc = await f.call("/history-policy", "PUT", {
    enabled: false,
    retentionDays: 30,
    intervalHours: 24,
    scope: "exclude",
    rooms: ["!keep:test"],
    deleteLocalEvents: true,
    confirm: true,
  });
  assert.equal(saveExc.status, 200, JSON.stringify(saveExc.data));
  assert.equal(saveExc.data.scope, "exclude");

  f.upstream.calls.length = 0;
  const runExc = await f.call("/history-policy/run", "POST", { confirm: true });
  assert.equal(runExc.status, 200, JSON.stringify(runExc.data));
  assert.equal(runExc.data.lastResult.ok, true);
  // !alpha:test had a successful redaction and zero local deletions; !empty:test had no events -> skipped;
  // !yB1w4A_V12RoomNoColon had result.purged=14 -> 1 purged room, 14 purged events!
  assert.equal(runExc.data.lastResult.counts.eventsCountKnown, true);
  assert.equal(runExc.data.lastResult.counts.percent, 100);
  assert.equal(runExc.data.lastResult.counts.purgedRooms, 1);
  assert.equal(runExc.data.lastResult.counts.purgedEvents, 14);
  assert.equal(runExc.data.lastResult.counts.skippedRooms, 1);
  assert.equal(runExc.data.lastResult.counts.redactedEvents, 2);
  assert.equal(
    runExc.data.lastResult.roomDetails.find((d) => d.roomId === "!alpha:test")
      .status,
    "redacted",
  );
  assert.equal(runExc.data.lastResult.counts.excludedRooms, 1);
  assert.equal(runExc.data.lastResult.counts.failedRooms, 0);
  assert.equal(runExc.data.lastResult.roomDetails.length, 3);
  const v12Detail = runExc.data.lastResult.roomDetails.find(
    (d) => d.roomId === "!yB1w4A_V12RoomNoColon",
  );
  assert.equal(v12Detail.roomName, "V12 Room");
  assert.equal(v12Detail.status, "purged");
  assert.equal(v12Detail.purgedEvents, 14);
  const purgeCalls = f.upstream.calls.filter((c) =>
    c.path.startsWith("/_synapse/admin/v1/purge_history/"),
  );
  assert.deepEqual(
    purgeCalls.map((c) => c.path),
    [
      "/_synapse/admin/v1/purge_history/!alpha:test",
      "/_synapse/admin/v1/purge_history/!yB1w4A_V12RoomNoColon",
    ],
  );
  assert.equal(purgeCalls[0].body.delete_local_events, true);

  // Include scope with Matrix v12 room ID (no :server suffix): purge ONLY specified room.
  await f.call("/policy", "PUT", { ...policy, schedulerToken: "scheduler" });
  const saveInc = await f.call("/history-policy", "PUT", {
    enabled: true,
    retentionDays: 7,
    intervalHours: 12,
    scope: "include",
    rooms: ["!yB1w4A_V12RoomNoColon"],
    deleteLocalEvents: false,
    confirm: true,
  });
  assert.equal(saveInc.status, 200, JSON.stringify(saveInc.data));
  assert.equal(saveInc.data.enabled, true);

  f.upstream.calls.length = 0;
  const runInc = await f.call("/history-policy/run", "POST", { confirm: true });
  assert.equal(runInc.status, 200);
  assert.equal(runInc.data.lastResult.ok, true);
  assert.equal(runInc.data.lastResult.counts.purgedRooms, 1);
  assert.equal(runInc.data.lastResult.counts.purgedEvents, 14);
  assert.equal(runInc.data.lastResult.counts.percent, 100);
  assert.equal(runInc.data.lastResult.roomDetails[0].roomName, "V12 Room");
  assert.ok(
    !f.upstream.calls.some((c) => c.path === "/_synapse/admin/v1/rooms"),
  );
  const incPurge = f.upstream.calls.find((c) =>
    c.path.startsWith("/_synapse/admin/v1/purge_history/"),
  );
  assert.equal(
    incPurge.path,
    "/_synapse/admin/v1/purge_history/!yB1w4A_V12RoomNoColon",
  );
  assert.equal(incPurge.body.delete_local_events, false);

  // Tasks overview and audit log expose historyPolicy & run records.
  const overview = (await f.call("/tasks/overview")).data;
  assert.equal(overview.historyPolicy.enabled, true);
  assert.equal(overview.historyPolicy.retentionDays, 7);
  const audit = (await f.call("/audit")).data;
  assert.ok(
    audit.entries.some(
      (e) => e.action === "消息历史保留清理" && e.status === "success",
    ),
  );
});
test("manual media tools sweep runs asynchronously in background, supports cancel, and reports exact count", async (t) => {
  const f = await fixture(t);
  await f.call("/login", "POST", { accessToken: "test" });

  // Confirm required.
  assert.equal(
    (
      await f.call("/media/sweep", "POST", {
        kind: "local",
        beforeTs: Date.now() - 86400000,
        sizeGt: 0,
        keepProfiles: true,
      })
    ).status,
    400,
  );

  // Local media background sweep succeeds & records deleted count.
  const localStart = await f.call("/media/sweep", "POST", {
    kind: "local",
    beforeTs: Date.now() - 86400000,
    sizeGt: 50 * 1024 * 1024,
    keepProfiles: true,
    confirm: true,
  });
  assert.equal(localStart.status, 200, JSON.stringify(localStart.data));
  assert.equal(localStart.data.running, true);
  let state;
  for (let i = 0; i < 40; i++) {
    await new Promise((r) => setTimeout(r, 25));
    state = (await f.call("/media/sweep")).data;
    if (!state.running) break;
  }
  assert.equal(state.running, false);
  assert.equal(state.lastResult.ok, true);
  assert.equal(state.lastResult.kind, "local");
  assert.equal(state.lastResult.deleted, 5);
  assert.ok(state.lastResult.deletedMedia.includes("mid-mid-1"));

  // Slow remote media cache background sweep can be cancelled mid-flight and appears in overview.
  f.upstream.setSlowRemoteMs(4000);
  const remoteStart = await f.call("/media/sweep", "POST", {
    kind: "remote",
    beforeTs: Date.now() - 86400000,
    confirm: true,
  });
  assert.equal(remoteStart.status, 200);
  const overview = (await f.call("/tasks/overview")).data;
  assert.equal(overview.mediaSweep.running, true);
  assert.ok(overview.activeCount >= 1);

  await new Promise((r) => setTimeout(r, 60));
  assert.equal((await f.call("/media/sweep/cancel", "POST", {})).status, 200);
  for (let i = 0; i < 40; i++) {
    await new Promise((r) => setTimeout(r, 40));
    state = (await f.call("/media/sweep")).data;
    if (!state.running) break;
  }
  assert.equal(state.running, false);
  assert.equal(state.lastResult.canceled, true);
  assert.equal(state.lastResult.ok, false);
});
test("history preview diagnoses timeline dates and execution uses exact purge_up_to_event_id boundary", async (t) => {
  const f = await fixture(t);
  await f.call("/login", "POST", { accessToken: "test" });

  const prev = await f.call("/history-policy/preview", "POST", {
    retentionDays: 90,
    scope: "include",
    rooms: ["!diag_old:test", "!diag_none:test"],
    deleteLocalEvents: true,
  });
  assert.equal(prev.status, 200, JSON.stringify(prev.data));
  assert.equal(prev.data.totalEligibleMessages, 1);
  assert.equal(prev.data.executor, "@admin:test");
  assert.equal(prev.data.credentialType, "session");
  assert.equal(prev.data.rooms.length, 2);
  const rOld = prev.data.rooms.find((r) => r.roomId === "!diag_old:test");
  assert.equal(rOld.eligibleMessages, 1);
  assert.equal(rOld.executorJoined, false);
  assert.equal(rOld.stateEventsBeforeCutoff, 1);
  assert.equal(rOld.boundaryEventId, "$fresh1");
  assert.equal(rOld.oldestMessages.length, 2);
  assert.equal(rOld.totalPreviouslyPurged, 1);
  const rNone = prev.data.rooms.find((r) => r.roomId === "!diag_none:test");
  assert.equal(rNone.eligibleMessages, 0);
  assert.equal(rNone.executorJoined, true);
  assert.equal(rNone.stateEventsBeforeCutoff, 1);
  assert.equal(rNone.roomVersion, "12");
  assert.equal(rNone.predecessorRoomId, "!diag_old:test");
  assert.equal(rNone.predecessors.length, 1);
  assert.equal(rNone.predecessors[0].roomId, "!diag_old:test");
  assert.equal(rNone.predecessors[0].eligibleMessages, 1);
  assert.match(rNone.reason, /晚于截止时间/);

  // Executing against both rooms uses purge_up_to_event_id=$fresh1 for !diag_old:test
  // and cleanly skips !diag_none:test with diagnostic reason.
  await f.call("/history-policy", "PUT", {
    enabled: false,
    retentionDays: 90,
    intervalHours: 24,
    scope: "include",
    rooms: ["!diag_old:test", "!diag_none:test"],
    deleteLocalEvents: true,
    confirm: true,
  });
  f.upstream.calls.length = 0;
  const run = await f.call("/history-policy/run", "POST", { confirm: true });
  assert.equal(run.status, 200, JSON.stringify(run.data));
  assert.equal(run.data.lastResult.ok, true);
  assert.equal(run.data.lastResult.counts.purgedRooms, 1);
  assert.equal(run.data.lastResult.counts.purgedEvents, 1);
  assert.equal(run.data.lastResult.counts.skippedRooms, 1);
  const purgeCalls = f.upstream.calls.filter((c) =>
    c.path.startsWith("/_synapse/admin/v1/purge_history/"),
  );
  assert.equal(purgeCalls.length, 1);
  assert.equal(
    purgeCalls[0].path,
    "/_synapse/admin/v1/purge_history/!diag_old:test",
  );
  assert.equal(purgeCalls[0].body.purge_up_to_event_id, "$fresh1");
  assert.equal(purgeCalls[0].body.purge_up_to_ts, undefined);
  assert.equal(purgeCalls[0].body.delete_local_events, true);
});

function event(id, msgtype = "m.text", extra = {}) {
  return {
    type: "m.room.message",
    sender: "@other:remote",
    event_id: "$" + id,
    origin_server_ts: 100,
    content: { msgtype },
    ...extra,
  };
}
const roomRequest = {
  roomId: "!cleanup:test",
  kind: "media",
  deleteLocalEvents: true,
};
const redactCalls = (f) =>
  f.upstream.calls.filter((c) => c.path.includes("/redact/"));
const purgeCalls = (f) =>
  f.upstream.calls.filter((c) => c.path.includes("/purge_history/"));
async function setupRoom(t, events) {
  const f = await fixture(t);
  await f.call("/login", "POST", { accessToken: "test" });
  f.upstream.timelines.set(roomRequest.roomId, events);
  return f;
}
async function prepareRoom(f, changes = {}) {
  const body = { ...roomRequest, ...changes };
  const { status, data } = await f.call("/room-cleanup/preview", "POST", body);
  assert.equal(status, 200, JSON.stringify(data));
  return {
    preview: data,
    body: {
      ...body,
      previewAt: data.previewAt,
      planId: data.planId,
      confirmRoom: body.roomId,
    },
  };
}
async function finished(f) {
  for (let i = 0; i < 200; i++) {
    const { data } = await f.call("/room-cleanup");
    if (data && !data.running) return data;
    await new Promise((r) => setTimeout(r, 12));
  }
  assert.fail("room job timed out");
}
test("room cleanup traverses all pages, targets typed media only, and preserves shared files", async (t) => {
  const f = await setupRoom(t, [
    ...Array.from({ length: 522 }, (_, i) => event(i)),
    event("link", "m.text", {
      content: { msgtype: "m.text", url: "mxc://test/x" },
    }),
    event("pic", "m.image"),
    event("voice", "m.audio"),
    event("vid", "m.video"),
    event("doc", "m.file"),
    event("sticker", "", {
      type: "m.sticker",
      content: { url: "mxc://test/sticker" },
    }),
    event("edit", "", { content: { "m.new_content": { msgtype: "m.image" } } }),
    event("state", "m.image", { state_key: "" }),
    event("cipher", "m.image", { type: "m.room.encrypted" }),
    event("gone", "m.image", { unsigned: { redacted_because: {} } }),
    event("notice", "m.image", { type: "m.room.redaction" }),
  ]);
  const { preview, body } = await prepareRoom(f);
  assert.equal(preview.matched, 6);
  assert.equal(preview.encryptedSkipped, 1);
  assert.equal(preview.alreadyRedacted, 1);
  assert.equal(redactCalls(f).length, 0);
  assert.equal(
    (await f.call("/room-cleanup/run", "POST", { ...body, confirmRoom: "!" }))
      .status,
    400,
  );
  assert.equal((await f.call("/room-cleanup/run", "POST", body)).status, 200);
  const job = await finished(f);
  assert.equal(job.ok, true, JSON.stringify(job));
  assert.equal(job.redactedEvents, 6);
  assert.deepEqual(
    redactCalls(f).map((c) => c.path.split("/").at(-2)),
    ["$pic", "$voice", "$vid", "$doc", "$sticker", "$edit"],
  );
  assert.equal(purgeCalls(f).length, 0);
  assert.ok(!f.upstream.calls.some((c) => c.path.includes("/media/")));
  assert.equal((await prepareRoom(f)).preview.matched, 0);
  assert.equal((await f.call("/history-policy")).data.lastResult, undefined);
});
test("changed scope, new messages, missing event and cyclic cursor fail closed", async (t) => {
  const events = [event("a", "m.file")];
  const f = await setupRoom(t, events);
  const { body } = await prepareRoom(f);
  for (const changes of [
    { deleteLocalEvents: false },
    { previewAt: 1 },
    { kind: "time", beforeTs: 200 },
  ])
    assert.equal(
      (await f.call("/room-cleanup/run", "POST", { ...body, ...changes }))
        .status,
      409,
    );
  events.push(event("b", "m.video"));
  assert.equal((await f.call("/room-cleanup/run", "POST", body)).status, 409);
  assert.equal(
    (
      await f.call("/room-cleanup/preview", "POST", {
        ...roomRequest,
        kind: "event",
        eventId: "$foreign",
      })
    ).status,
    400,
  );
  assert.equal(
    (
      await f.call("/room-cleanup/preview", "POST", {
        ...roomRequest,
        roomId: "!cycle:test",
      })
    ).status,
    502,
  );
  assert.equal(redactCalls(f).length + purgeCalls(f).length, 0);
});
async function runPolicy(f, extra = {}) {
  const saved = await f.call("/history-policy", "PUT", {
    enabled: false,
    retentionDays: 1,
    scope: "include",
    rooms: [roomRequest.roomId],
    confirm: true,
    ...extra,
  });
  assert.equal(saved.status, 200);
  return (await f.call("/history-policy/run", "POST", { confirm: true })).data
    .lastResult;
}
test("policy redacts skewed old events without moving the exclusive purge fence or touching local senders", async (t) => {
  const f = await setupRoom(t, [
    event("local", "m.text", { sender: "@a:test" }),
    event("old"),
    event("keep", "m.text", { origin_server_ts: Date.now() }),
    event("skew", "", {
      type: "m.room.encrypted",
      content: { ciphertext: "opaque" },
    }),
  ]);
  const result = await runPolicy(f, { deleteLocalEvents: false });
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(result.counts.redactedEvents, 2);
  assert.equal(result.counts.verifiedRedactions, 2);
  assert.equal(result.roomDetails[0].outOfOrderTs, true);
  assert.deepEqual(
    redactCalls(f).map((c) => c.path.split("/").at(-2)),
    ["$old", "$skew"],
  );
  assert.deepEqual(purgeCalls(f)[0].body, {
    purge_up_to_event_id: "$keep",
    delete_local_events: false,
  });
  assert.ok(
    f.upstream.calls.indexOf(redactCalls(f)[1]) <
      f.upstream.calls.indexOf(purgeCalls(f)[0]),
  );
});
test("partial rejection, false acknowledgement and unreadable history never fall back to local purge", async (t) => {
  const f = await setupRoom(t, [event("one"), event("denied"), event("later")]);
  const rejected = await runPolicy(f);
  assert.equal(rejected.ok, false);
  assert.equal(rejected.counts.redactedEvents, 1);
  assert.match(rejected.errors[0].error, /撤回权限/);
  assert.equal((await runPolicy(f)).ok, false);
  assert.equal(redactCalls(f)[1].path, redactCalls(f)[2].path);
  f.upstream.timelines.set(roomRequest.roomId, [
    event("unverified"),
    event("fresh", "", { origin_server_ts: Date.now() }),
  ]);
  const unverified = await runPolicy(f);
  assert.equal(unverified.ok, false);
  assert.match(unverified.errors[0].error, /核实/);
  assert.equal((await runPolicy(f, { rooms: ["!unknown:test"] })).ok, false);
  assert.equal(purgeCalls(f).length, 0);
});
test("explicit local-only opt-out does not emit federated redactions", async (t) => {
  const f = await setupRoom(t, [
    event("old"),
    event("keep", "", { origin_server_ts: Date.now() }),
  ]);
  const result = await runPolicy(f, { syncRedactions: false });
  assert.equal(result.ok, true);
  assert.equal(redactCalls(f).length, 0);
  assert.equal(purgeCalls(f).length, 1);
});
test("cancel stops future writes and the shared per-server lock prevents overlapping jobs", async (t) => {
  const f = await setupRoom(t, [
    event("slow", "m.image"),
    event("later", "m.audio"),
  ]);
  const { body } = await prepareRoom(f);
  assert.equal((await f.call("/room-cleanup/run", "POST", body)).status, 200);
  assert.equal((await f.call("/room-cleanup/run", "POST", body)).status, 409);
  assert.equal(
    (await f.call("/tasks/overview")).data.roomCleanup.running,
    true,
  );
  assert.equal(
    (await f.call("/room-cleanup/cancel", "POST", { jobId: "other" })).status,
    409,
  );
  assert.equal(
    (await f.call("/room-cleanup/cancel", "POST", { jobId: body.planId }))
      .status,
    200,
  );
  assert.equal((await finished(f)).ok, false);
  assert.ok(!redactCalls(f).some((c) => c.path.includes("$later")));
  assert.equal(purgeCalls(f).length, 0);
});

test("legacy replay sends only absent targets and verifies exact room redaction receipts without a purge", async (t) => {
  const f = await setupRoom(t, [
    event("keep"),
    event("earlier", "", { type: "m.room.redaction", redacts: "$done" }),
  ]);
  const replay = { kind: "replay", eventIds: ["$missing", "$keep", "$done"] };
  const { body, preview } = await prepareRoom(f, replay);
  assert.equal(preview.presentEvents, 1);
  assert.equal(preview.alreadyRedacted, 1);
  assert.equal(preview.matched, 1);
  assert.equal(
    (
      await f.call("/room-cleanup/run", "POST", {
        ...body,
        eventIds: ["$other"],
      })
    ).status,
    409,
  );
  assert.equal((await f.call("/room-cleanup/run", "POST", body)).status, 200);
  const result = await finished(f);
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(result.verifiedRedactions, 1);
  assert.equal((await prepareRoom(f, replay)).preview.matched, 0);
  assert.equal(redactCalls(f).length, 1);
  assert.equal(purgeCalls(f).length, 0);
});
test("legacy replay rejects malformed or duplicate ids and cannot succeed from an unrelated receipt", async (t) => {
  const f = await setupRoom(t, [event("keep")]);
  for (const eventIds of [
    [],
    ["plain"],
    ["$a", "$a"],
    ["$bad#id"],
    Array.from({ length: 401 }, (_, i) => "$" + i),
  ]) {
    assert.equal(
      (
        await f.call("/room-cleanup/preview", "POST", {
          ...roomRequest,
          kind: "replay",
          eventIds,
        })
      ).status,
      400,
    );
  }
  const { body } = await prepareRoom(f, {
    kind: "replay",
    eventIds: ["$unverified"],
  });
  await f.call("/room-cleanup/run", "POST", body);
  const job = await finished(f);
  assert.equal(job.ok, false);
  assert.match(job.error, /补发事件/);
  assert.equal(purgeCalls(f).length, 0);
});
test("zero matches report a distinct outcome, with no writes and a frozen manual preview cutoff", async (t) => {
  const f = await setupRoom(t, [
    event("recent", "m.text", { origin_server_ts: Date.now() - 59 * 86400000 }),
  ]);
  const settings = {
    enabled: false,
    retentionDays: 80,
    intervalHours: 1,
    scope: "include",
    rooms: [roomRequest.roomId],
    syncRedactions: true,
    deleteLocalEvents: true,
  };
  const first = await runPolicy(f, settings);
  assert.equal(first.outcome, "no_match");
  assert.equal(first.counts.verifiedRedactions, 0);
  assert.equal(first.counts.matchedEvents, 0);
  const previewAt = Date.now() - 5000;
  const start = (review) =>
    f.call("/history-policy/run", "POST", {
      confirm: true,
      background: true,
      review,
    });
  assert.equal(
    (await start({ settings: { ...settings, retentionDays: 79 }, previewAt }))
      .status,
    409,
  );
  assert.equal((await start({ settings, previewAt: 1 })).status, 409);
  assert.equal((await start({ settings, previewAt })).status, 200);
  let r;
  for (let i = 0; i < 80; i++) {
    r = (await f.call("/history-policy")).data;
    if (!r.running) break;
    await new Promise((r) => setTimeout(r, 20));
  }
  assert.equal(r.lastResult.cutoffTs, previewAt - 80 * 86400000);
  assert.equal(redactCalls(f).length + purgeCalls(f).length, 0);
});

const localEvent = (id, ts, extra = {}) =>
  event(id, "m.text", { sender: "@a:test", origin_server_ts: ts, ...extra });
const outside = async (t, events) => {
  const f = await setupRoom(t, [
    ...events,
    event("keep", "m.text", { origin_server_ts: Date.now() }),
  ]);
  f.upstream.memberships.delete(roomRequest.roomId);
  return f;
};
const taskCalls = (f) =>
  f.upstream.calls.filter((c) => c.path.endsWith("/redact"));
test("non-member administrator scopes tasks to an exact room, sender and millisecond before purging", async (t) => {
  const f = await outside(t, [
    localEvent("edit", 100),
    localEvent("enc", 100, { type: "m.room.encrypted" }),
    localEvent("another", 102),
  ]);
  const result = await runPolicy(f);
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(result.counts.verifiedRedactions, 3);
  assert.equal(result.roomDetails[0].purgeMode, "admin_redact_then_purge");
  const tasks = taskCalls(f);
  assert.equal(tasks.length, 2);
  for (const [i, c] of tasks.entries()) {
    assert.equal(c.path, "/_synapse/admin/v1/user/@a:test/redact");
    assert.deepEqual(c.body.rooms, [roomRequest.roomId]);
    assert.equal(c.body.use_admin, false);
    assert.equal(c.body.before_ts, i === 0 ? 100 : 102);
    assert.equal(c.body.after_ts, c.body.before_ts);
    assert.equal(c.body.limit, i === 0 ? 2 : 1);
  }
  assert.equal(purgeCalls(f)[0].body.purge_up_to_event_id, "$keep");
  assert.ok(
    !f.upstream.calls.some(
      (c) =>
        c.path.includes("/join/") ||
        c.path.startsWith("/_matrix/client/v3/rooms/"),
    ),
  );
});
test("mixed retention requires explicit local cleanup approval for remote and departed senders", async (t) => {
  const f = await outside(t, [
    localEvent("ok", 101),
    event("remote"),
    localEvent("left", 102, { sender: "@left:test" }),
  ]);
  const strict = await runPolicy(f);
  assert.equal(strict.ok, false);
  assert.equal(taskCalls(f).length + purgeCalls(f).length, 0);
  const result = await runPolicy(f, { allowUnsyncedPurge: true });
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.deepEqual(result.roomDetails[0].adminRedaction, {
    unsynced: 2,
    remote: 1,
    departed: 1,
    ambiguous: 0,
  });
  assert.equal(result.counts.verifiedRedactions, 1);
  assert.equal(taskCalls(f).length, 1);
  assert.equal(purgeCalls(f).length, 1);
});
test("administrator never redacts an overlapping state event or retained message", async (t) => {
  const f = await outside(t, [
    localEvent("old", 123),
    localEvent("state", 123, { type: "m.room.member", state_key: "@a:test" }),
  ]);
  const result = await runPolicy(f);
  assert.equal(result.ok, false);
  assert.equal(result.roomDetails[0].adminRedaction.ambiguous, 1);
  f.upstream.timelines.set(roomRequest.roomId, [
    localEvent("old", 100),
    localEvent("fence", 100),
  ]);
  const { preview } = await prepareRoom(f, {
    kind: "event",
    eventId: "$fence",
  });
  assert.equal(preview.adminRedaction.ambiguous, 1);
  assert.equal(taskCalls(f).length + purgeCalls(f).length, 0);
});
test("administrator task failure and missing redaction evidence block even an opted-in local purge", async (t) => {
  const f = await outside(t, [localEvent("unverified", 100)]);
  f.upstream.adminTask.failed_redactions = { $unverified: "denied" };
  const failed = await runPolicy(f, { allowUnsyncedPurge: true });
  assert.equal(failed.ok, false);
  assert.match(failed.errors[0].error, /任务失败/);
  f.upstream.adminTask.failed_redactions = {};
  const missed = await runPolicy(f, { allowUnsyncedPurge: true });
  assert.equal(missed.ok, false);
  assert.match(missed.errors[0].error, /核实/);
  assert.equal(purgeCalls(f).length, 0);
});
test("non-member remote-only administration runs the server purge with no redaction or join", async (t) => {
  const f = await outside(t, [event("remote")]);
  const result = await runPolicy(f, { allowUnsyncedPurge: true });
  assert.equal(result.ok, true);
  assert.equal(result.counts.verifiedRedactions, 0);
  assert.equal(purgeCalls(f).length, 1);
  assert.equal(taskCalls(f).length + redactCalls(f).length, 0);
  assert.ok(!f.upstream.calls.some((c) => c.path.includes("/join/")));
});

const localRoles = (membership) => [
  {
    type: "m.room.create",
    state_key: "",
    sender: "@a:test",
    content: { room_version: "12" },
  },
  { type: "m.room.member", state_key: "@a:test", content: { membership } },
  {
    type: "m.room.member",
    state_key: "@admin:test",
    content: { membership: "join" },
  },
];
test("room authorization redacts federation events by ID and never delegates admin API access", async (t) => {
  const f = await outside(t, [event("remote")]);
  const body = {
    roomId: roomRequest.roomId,
    confirmRoom: roomRequest.roomId,
    token: "moderator-only",
  };
  f.upstream.setRoles(localRoles("join"));
  assert.equal((await f.call("/room-moderator", "POST", body)).status, 200);
  const result = await runPolicy(f);
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(result.counts.verifiedRedactions, 1);
  assert.equal(redactCalls(f).length, 1);
  assert.match(redactCalls(f)[0].path, /\/redact\/\$remote\//);
  assert.equal(redactCalls(f)[0].auth, "Bearer moderator-only");
  assert.equal(purgeCalls(f).length, 1);
  assert.ok(
    f.upstream.calls
      .filter((c) => c.path.startsWith("/_synapse/"))
      .every((c) => c.auth === "Bearer test"),
  );
  assert.equal(taskCalls(f).length, 0);
});
test("room authorization cannot be used after departure even with unsynced purge enabled", async (t) => {
  const f = await outside(t, [event("remote")]);
  f.upstream.setRoles(localRoles("join"));
  const body = {
    roomId: roomRequest.roomId,
    confirmRoom: roomRequest.roomId,
    token: "moderator-only",
  };
  assert.equal((await f.call("/room-moderator", "POST", body)).status, 200);
  f.upstream.setRoles(localRoles("leave"));
  const result = await runPolicy(f, { allowUnsyncedPurge: true });
  assert.equal(result.ok, false);
  assert.equal(
    redactCalls(f).length + taskCalls(f).length + purgeCalls(f).length,
    0,
  );
});
test("an administrator joined without moderation power can still use the local sender task", async (t) => {
  const f = await outside(t, [localEvent("msg", 100)]);
  f.upstream.memberships.add(roomRequest.roomId);
  f.upstream.setRoles(localRoles("join"));
  const result = await runPolicy(f);
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(taskCalls(f).length, 1);
  assert.equal(redactCalls(f).length, 0);
});

const oldState = (id, type, key, content, extra = {}) =>
  event(id, "", {
    sender: "@a:test",
    type,
    state_key: key,
    content,
    ...extra,
  });
const memberState = (id, name, extra = {}) =>
  oldState(
    id,
    "m.room.member",
    "@a:test",
    { membership: "join", displayname: name, avatar_url: "mxc://test/" + id },
    extra,
  );
const policyPreview = (f, settings = {}) =>
  f.call("/history-policy/preview", "POST", {
    retentionDays: 1,
    scope: "include",
    rooms: [roomRequest.roomId],
    ...settings,
  });
const profiles = { redactProfileHistory: true };
test("opt-in profile cleanup strips superseded fields, never current state, auth events, excluded senders or newer events", async (t) => {
  const current = memberState("current", "Now");
  const name = oldState("room", "m.room.name", "", { name: "New" });
  const f = await setupRoom(t, [
    memberState("old", "Before"),
    current,
    oldState("roomold", "m.room.name", "", { name: "Old" }),
    name,
    oldState("leave", "m.room.member", "@a:test", {
      membership: "leave",
      reason: "do not touch",
    }),
    oldState("pl", "m.room.power_levels", "", { users: {} }),
    oldState("create", "m.room.create", "", { creator: "@a:test" }),
    memberState("newer", "Newer", { origin_server_ts: Date.now() }),
  ]);
  f.upstream.setRoles([current, name]);
  assert.equal((await policyPreview(f)).data.totalProfileEvents, 0);
  assert.equal(
    (await policyPreview(f, { ...profiles, deleteLocalEvents: false })).data
      .totalProfileEvents,
    0,
  );
  const p = (await policyPreview(f, profiles)).data;
  assert.equal(p.totalProfileEvents, 2);
  assert.equal(p.rooms[0].profileHistory.current, 2);
  assert.equal(p.totalPurgeableEvents, 0);
  assert.doesNotMatch(JSON.stringify(p), /"Before"|mxc:\/\/test/);
  const report = await runPolicy(f, profiles);
  assert.equal(report.ok, true, JSON.stringify(report));
  assert.equal(report.counts.verifiedRedactions, 2);
  assert.deepEqual(
    redactCalls(f).map((c) => c.path.split("/redact/")[1].split("/")[0]),
    ["$old", "$roomold"],
  );
  assert.equal(purgeCalls(f).length, 0);
  assert.equal((await policyPreview(f, profiles)).data.totalProfileEvents, 0);
});
test("missing or conflicting current state blocks profile redaction and the regular purge", async (t) => {
  const f = await setupRoom(t, [
    event("first"),
    memberState("historical", "Former"),
    event("safe", "m.text", { origin_server_ts: Date.now() }),
  ]);
  for (const current of [
    [],
    [memberState("a", "A"), memberState("b", "B")],
    [memberState("x", "bad", { room_id: "!other:test" })],
  ]) {
    f.upstream.setRoles(current);
    const r = await runPolicy(f, { ...profiles, allowUnsyncedPurge: true });
    assert.equal(r.ok, false);
  }
  assert.equal(redactCalls(f).length + purgeCalls(f).length, 0);
  assert.equal(
    (await policyPreview(f, { syncRedactions: false, ...profiles })).status,
    400,
  );
});
test("a local admin task may redact a former member profile only in its own protected timestamp slot", async (t) => {
  const current = memberState("now", "Present", { origin_server_ts: 101 });
  const f = await outside(t, [memberState("former", "Old"), current]);
  f.upstream.setRoles([current]);
  const result = await runPolicy(f, profiles);
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(result.counts.verifiedRedactions, 1);
  assert.equal(taskCalls(f)[0].body.before_ts, 100);
  assert.equal(taskCalls(f)[0].body.after_ts, 100);
});
test("location-only cleanup covers both beacon namespaces and edited pins while keeping other data, active sharing and ciphertext", async (t) => {
  const now = Date.now();
  const beacon = (id, ns, content) =>
    oldState(id, ns + ".beacon_info", "@a:test", content);
  const f = await setupRoom(t, [
    event("photo", "m.image"),
    event("pin", "m.location"),
    event("edit", "m.text", {
      content: { "m.new_content": { msgtype: "m.location" } },
    }),
    event("map", "", {
      type: "org.matrix.msc3488.location",
      content: { uri: "geo:0,0" },
    }),
    beacon("ended", "m", { live: true, "m.ts": 100, timeout: 20 }),
    beacon("stop", "org.matrix.msc3672", { live: false }),
    event("position", "", {
      type: "m.beacon",
      content: { "m.relates_to": { event_id: "$ended" } },
    }),
    beacon("current", "m", { live: true, "m.ts": now, timeout: 300000 }),
    event("protected", "", {
      type: "org.matrix.msc3672.beacon",
      content: { "m.relates_to": { event_id: "$current" } },
    }),
    beacon("unknown", "m", { live: true }),
    event("cipher", "", {
      type: "m.room.encrypted",
      content: { ciphertext: "hidden" },
    }),
    event("maplink", "m.text", {
      content: { msgtype: "m.text", body: "geo:0,0" },
    }),
  ]);
  const { preview, body } = await prepareRoom(f, { kind: "location" });
  assert.equal(preview.matched, 6);
  assert.equal(preview.encryptedSkipped, 1);
  assert.deepEqual(preview.locationHistory, {
    matched: 6,
    pins: 3,
    updates: 1,
    sessions: 2,
    protected: 2,
    unsynced: 0,
  });
  assert.equal(preview.purgeableEvents, 0);
  assert.equal((await f.call("/room-cleanup/run", "POST", body)).status, 200);
  const job = await finished(f);
  assert.equal(job.verifiedRedactions, 6, JSON.stringify(job));
  assert.deepEqual(
    redactCalls(f).map((c) => c.path.split("/redact/")[1].split("/")[0]),
    ["$pin", "$edit", "$map", "$ended", "$stop", "$position"],
  );
  assert.equal(purgeCalls(f).length, 0);
});
test("retention includes ended sharing state by default even when no messages remain", async (t) => {
  const f = await setupRoom(t, [
    oldState("expired", "org.matrix.msc3672.beacon_info", "@a:test", {
      live: false,
    }),
  ]);
  assert.equal(
    (await policyPreview(f, { redactExpiredShares: false })).data
      .totalEligibleMessages,
    0,
  );
  assert.equal((await policyPreview(f)).data.totalEligibleMessages, 1);
  const r = await runPolicy(f);
  assert.equal(r.counts.verifiedRedactions, 1);
  assert.equal(purgeCalls(f).length, 0);
});

test("redacted-only native purge stops at an unredacted event even when it has empty content", async (t) => {
  const removed = (id) =>
    event(id, "", {
      content: {},
      unsigned: { redacted_because: { type: "m.room.redaction" } },
    });
  const f = await outside(t, [
    removed("gone"),
    event("receipt", "", { type: "m.room.redaction" }),
    memberState("member", "current"),
    event("fence", "", { content: {} }),
    removed("blocked"),
  ]);
  const { body, preview } = await prepareRoom(f, {
    kind: "redacted",
    beforeTs: Date.now() - 1000,
  });
  assert.equal(preview.purgeableEvents, 2);
  assert.equal(preview.deferredRedactions, 1);
  assert.equal(preview.matched, 0);
  assert.equal((await f.call("/room-cleanup/run", "POST", body)).status, 200);
  const job = await finished(f);
  assert.equal(job.verifiedPurgedEvents, 2, JSON.stringify(job));
  assert.equal(purgeCalls(f)[0].body.purge_up_to_event_id, "$fence");
  assert.equal(redactCalls(f).length + taskCalls(f).length, 0);
  assert.deepEqual(
    f.upstream.timelines.get(roomRequest.roomId).map((e) => e.event_id),
    ["$member", "$fence", "$blocked", "$keep"],
  );
});
test("a completed native purge that leaves original events visible is reported as a failure", async (t) => {
  const f = await outside(t, [localEvent("old", 123)]);
  f.upstream.setIgnorePurge(true);
  const result = await runPolicy(f);
  assert.equal(result.ok, false);
  assert.match(result.errors[0].error, /仍有 1 条/);
  assert.equal(result.counts.verifiedPurgedEvents, 0);
  assert.equal(result.counts.verifiedRedactions, 1);
});

test("default retention redacts expired per-user trackers, preserving active, foreign and recent state", async (t) => {
  const now = Date.now();
  const type = "org.matrix.msc3672.beacon_info.@a:test.";
  const f = await setupRoom(t, [
    oldState("expired", type + "1", "@a:test", {
      "m.beacon_info": { live: true, timeout: 100 },
      "m.ts": 100,
    }),
    oldState("active", type + "2", "@a:test", {
      live: true,
      "m.ts": now,
      timeout: 500000,
    }),
    oldState("foreign", type + "3", "@other:test", { live: false }),
    oldState(
      "recent",
      type + "4",
      "@a:test",
      { live: false },
      { origin_server_ts: now },
    ),
  ]);
  const preview = (await policyPreview(f)).data.rooms[0].locationHistory;
  assert.equal(preview.sessions, 1);
  assert.equal(preview.protected, 2);
  const result = await runPolicy(f);
  assert.equal(result.counts.verifiedRedactions, 1);
  assert.match(redactCalls(f)[0].path, /redact\/\$expired\//);
  assert.equal((await policyPreview(f)).data.totalEligibleMessages, 0);
});

test("orphan preview and execution require complete pages, a single session and fresh member proof even for federation", async (t) => {
  const f = await setupRoom(t, []);
  const rows = [
    "!unknown:test",
    "!active:test",
    "!foreign:remote",
    "!bridge:remote",
    "!partial:test",
    "!ghost:test",
  ].map((room_id, i) => ({
    room_id,
    joined_members: 1,
    ...(i ? { joined_local_members: i === 1 ? 1 : 0 } : {}),
  }));
  let incomplete = true;
  const removed = new Set();
  f.upstream.orphan.handle = ({ path, query, method, body }, send) => {
    const base = "/_synapse/admin/v1/rooms";
    if (path === base) {
      const first = query.from === "0";
      send({
        total_rooms: rows.length,
        rooms: first ? rows.slice(0, 2) : rows.slice(2),
        ...(first && !incomplete ? { next_batch: 2 } : {}),
      });
      return true;
    }
    const row = rows.find((r) => path.split("/").includes(r.room_id));
    if (!row) return false;
    const room = row.room_id;
    if (method === "DELETE") {
      assert.deepEqual(body, { purge: true, block: false });
      if (room !== "!ghost:test") removed.add(room);
      send({ kicked_users: [], failed_to_kick_users: [] });
    } else if (path.endsWith("/members")) {
      send({
        total: 1,
        members:
          room === "!partial:test"
            ? []
            : [
                room === "!bridge:remote"
                  ? "@telegram_12:test"
                  : "@user:remote",
              ],
      });
    } else if (path.endsWith("/media")) {
      send({ local: [], remote: ["mxc://remote/abc"] });
    } else if (removed.has(room)) send({ errcode: "M_NOT_FOUND" }, 404);
    else send(row);
    return true;
  };
  const route = "/orphan-rooms";
  const request = (action, body, call = f.call) =>
    call(route + "/" + action, "POST", body);
  assert.equal((await request("preview", {})).status, 502);
  incomplete = false;
  const { data: preview } = await request("preview", {});
  const rooms = preview.rooms.map((r) => r.roomId);
  assert.deepEqual(
    rooms,
    rows
      .slice(2)
      .map((r) => r.room_id)
      .sort(),
  );
  assert.equal(preview.total, 6);
  const chosen = { planId: preview.planId, rooms, confirm: "删除 4 个房间" };
  const other = client(f.app);
  await other("/login", "POST", { accessToken: "another" });
  assert.equal((await request("run", chosen, other)).status, 409);
  assert.equal(
    (await request("run", { ...chosen, rooms: rooms.map(() => rooms[0]) }))
      .status,
    400,
  );
  assert.equal(
    (
      await request("run", {
        ...chosen,
        rooms: [...rooms.slice(1), rows[1].room_id],
      })
    ).status,
    409,
  );
  assert.equal((await request("run", { ...chosen, all: true })).status, 400);
  const whole = { planId: preview.planId, all: true, confirm: chosen.confirm };
  assert.equal(
    (await request("run", { ...whole, confirm: "删除 3 个房间" })).status,
    400,
  );
  assert.equal((await request("run", whole)).status, 200);
  let job;
  for (let i = 0; i < 120; i++) {
    job = (await f.call(route)).data;
    if (!job.running) break;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  assert.equal(job.running, false);
  assert.equal(job.deleted, 1, JSON.stringify(job));
  assert.equal(job.media.remote, 1);
  assert.equal(job.failed, 3);
  assert.equal(job.ok, false);
  assert.equal((await request("run", chosen)).status, 409);
  assert.deepEqual(
    f.upstream.calls.filter((c) => c.method === "DELETE").map((c) => c.path),
    [
      "/_synapse/admin/v1/rooms/!foreign:remote",
      "/_synapse/admin/v1/rooms/!ghost:test",
    ],
  );
});

test("orphan cleanup rotates the private token for untouched rooms without another directory scan", async (t) => {
  const f = await setupRoom(t, []);
  const base = "/_synapse/admin/v1/rooms";
  const route = "/orphan-rooms";
  const rooms = ["!first:test", "!second:remote", "!rejoined:test"].map(
    (room_id) => ({ room_id, joined_local_members: 0, joined_members: 0 }),
  );
  let scans = 0;
  const removed = new Set();
  f.upstream.orphan.handle = ({ path, method }, send) => {
    if (path === base) {
      scans++;
      send({ total_rooms: rooms.length, rooms });
      return true;
    }
    const row = rooms.find((r) => path.split("/").includes(r.room_id));
    if (!row) return false;
    if (method === "DELETE") {
      removed.add(row.room_id);
      send({ kicked_users: [], failed_to_kick_users: [] });
    } else if (path.endsWith("/members")) send({ members: [], total: 0 });
    else if (path.endsWith("/media")) send({ local: [], remote: [] });
    else if (removed.has(row.room_id)) send({ errcode: "M_NOT_FOUND" }, 404);
    else send(row);
    return true;
  };
  async function done() {
    for (let i = 0; i < 100; i++) {
      const result = (await f.call(route)).data;
      assert.equal(result.nextPlanId, undefined);
      if (!result.running) return result;
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    assert.fail("orphan task did not complete");
  }
  const scan = await f.call(route + "/preview", "POST", {});
  const run = (planId, room) =>
    f.call(route + "/run", "POST", {
      planId,
      rooms: [room.room_id],
      confirm: "删除 1 个房间",
    });
  const old = scan.data.planId;
  const first = await run(old, rooms[0]);
  assert.equal(first.status, 200);
  const next = first.data.nextPlanId;
  assert.ok(next && next !== old);
  assert.equal((await done()).deleted, 1);
  assert.equal((await run(old, rooms[1])).status, 409);
  assert.equal((await run(next, rooms[0])).status, 409);
  const second = await run(next, rooms[1]);
  assert.equal(second.status, 200);
  assert.equal((await done()).deleted, 1);
  rooms[2].joined_local_members = 1;
  rooms[2].joined_members = 1;
  const third = await run(second.data.nextPlanId, rooms[2]);
  assert.equal(third.status, 200);
  assert.equal(third.data.nextPlanId, undefined);
  assert.equal((await done()).failed, 1);
  assert.deepEqual([...removed], ["!first:test", "!second:remote"]);
  assert.equal(scans, 1);
});

async function waitForOrphanJob(f) {
  for (let i = 0; i < 120; i++) {
    const job = (await f.call("/orphan-rooms")).data;
    if (!job.running) return job;
    await new Promise((r) => setTimeout(r, 15));
  }
  assert.fail("orphan task timeout");
}
test("orphan checks accept slash MXIDs as member data but never accept local or incomplete lists", async (t) => {
  const f = await setupRoom(t, []);
  const rows = [
    "!remote:else",
    "!local:else",
    "!partial:else",
    "!duplicate:else",
  ].map((room_id) => ({
    room_id,
    joined_members: 2644,
    joined_local_members: 0,
    state_events: 6092,
  }));
  const removed = [];
  f.upstream.orphan.handle = ({ path, method }, send) => {
    if (path === "/_synapse/admin/v1/rooms") {
      send({ total_rooms: rows.length, rooms: rows });
      return true;
    }
    const row = rows.find((x) => path.split("/").includes(x.room_id));
    if (!row) return false;
    if (method === "DELETE") {
      removed.push(row.room_id);
      send({ kicked_users: [], failed_to_kick_users: [] });
    } else if (path.endsWith("/media")) send({ local: [], remote: [] });
    else if (path.endsWith("/members")) {
      const members = Array.from(
        { length: 2644 },
        (_, i) => "@u" + i + ":remote",
      );
      members[0] = "@a/b=1:remote";
      members[1] = "@with/+slash:remote:8448";
      members[7] = "@legacy~account:else.example";
      members[8] = "@:historical.example";
      if (row === rows[1]) members[2] = "@local/member:TEST";
      if (row === rows[2]) members.pop();
      if (row === rows[3]) members[5] = members[4];
      send({ members, total: 2644 });
    } else if (removed.includes(row.room_id))
      send({ errcode: "M_NOT_FOUND" }, 404);
    else send(row);
    return true;
  };
  const { data } = await f.call("/orphan-rooms/preview", "POST", {});
  assert.equal(
    (
      await f.call("/orphan-rooms/run", "POST", {
        planId: data.planId,
        all: true,
        confirm: "删除 4 个房间",
      })
    ).status,
    200,
  );
  const job = await waitForOrphanJob(f);
  assert.deepEqual(removed, ["!remote:else"]);
  assert.equal(job.failed, 3);
  assert.match(job.issues.map((i) => i.message).join(" "), /本服成员/);
  assert.ok(!f.upstream.calls.some((c) => c.path.includes("a/b")));
});
test("orphan index cleanup requires separate confirmation, stable empty proofs and removal from directory", async (t) => {
  const f = await setupRoom(t, []);
  const base = "/_synapse/admin/v1/rooms",
    route = "/orphan-rooms";
  const rows = [
    "!index:test",
    "!changed:test",
    "!still:test",
    "!refs:test",
    "!unrecognized:test",
    "!live:test",
    "!notempty:test",
  ].map((room_id) => ({
    room_id,
    joined_local_members: 0,
    joined_members: 0,
    state_events: 0,
  }));
  const removed = [],
    attempted = [];
  f.upstream.orphan.handle = ({ path, method }, send) => {
    if (path === base) {
      const current = rows.filter((row) => !removed.includes(row.room_id));
      send({ total_rooms: current.length, rooms: current });
      return true;
    }
    const row = rows.find((x) => path.split("/").includes(x.room_id));
    if (!row) return false;
    if (method === "DELETE") {
      attempted.push(row.room_id);
      if (row !== rows[2]) removed.push(row.room_id);
      send({ kicked_users: [], failed_to_kick_users: [] });
    } else if (path.endsWith("/media")) {
      send({
        local: row === rows[3] ? ["mxc://test/still-used"] : [],
        remote: [],
      });
    } else if (row === rows[4]) send({ errcode: "M_UNRECOGNIZED" }, 404);
    else if (row === rows[5]) send(row);
    else if (row === rows[6] && path.endsWith("/members"))
      send({ members: ["@a:test"], total: 1 });
    else send({ errcode: "M_NOT_FOUND", error: "Room not found" }, 404);
    return true;
  };
  const { data } = await f.call(route + "/preview", "POST", {});
  assert.deepEqual(
    data.rooms.map((x) => x.roomId),
    ["!live:test"],
  );
  assert.deepEqual(
    data.indexes.map((x) => x.roomId),
    ["!changed:test", "!index:test", "!still:test"],
  );
  assert.equal(data.unavailable, 3);
  const run = (args) =>
    f.call(route + "/run", "POST", { planId: data.planId, ...args });
  assert.equal(
    (await run({ rooms: [rows[0].room_id], confirm: "删除 1 个房间" })).status,
    409,
  );
  assert.equal(
    (
      await run({
        rooms: [rows[5].room_id],
        indexOnly: true,
        confirm: "删除 1 个空索引",
      })
    ).status,
    409,
  );
  assert.equal(
    (await run({ all: true, indexOnly: true, confirm: "删除 3 个房间" }))
      .status,
    400,
  );
  rows[1].joined_local_members = 1;
  const start = await run({
    all: true,
    indexOnly: true,
    confirm: "删除 3 个空索引",
  });
  assert.equal(start.status, 200);
  assert.ok(start.data.nextPlanId);
  const result = await waitForOrphanJob(f);
  assert.equal(result.indexOnly, true);
  assert.equal(result.deleted, 1);
  assert.equal(result.failed, 2);
  assert.ok(result.issues.some((i) => i.message.includes("仍列出")));
  assert.deepEqual(attempted, ["!index:test", "!still:test"]);
  assert.ok(
    f.upstream.calls
      .filter((c) => c.method === "DELETE")
      .every((c) => c.path.startsWith(base + "/")),
  );
  assert.ok(!f.upstream.calls.some((c) => c.path.endsWith("/state")));
});
