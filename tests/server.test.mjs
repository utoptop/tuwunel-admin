import { test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { mkdtemp, readFile, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startRust } from "./helpers.mjs";

async function fake(t) {
  const calls = [];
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
    if (url.pathname.endsWith("/whoami"))
      return send({ user_id: "@admin:test" });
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
    const msgMatch = decodeURIComponent(url.pathname).match(
      /^\/_synapse\/admin\/v1\/rooms\/([^/]+)\/messages$/,
    );
    if (msgMatch && req.method === "GET") {
      const roomId = msgMatch[1];
      const nowMs = Date.now();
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
            sender: "@admin:test",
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
          chunk: dir === "b" ? [events[events.length - 1]] : events,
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
          chunk: dir === "b" ? [events[events.length - 1]] : events,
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
            { room_id: "!yB1w4A_V12RoomNoColon", name: "V12 Room", version: "12" },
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
test("message history retention supports exclude/include room scopes, skips 404 rooms, and audits", async (t) => {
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
  // paginate all rooms, skip !keep:test, treat !empty:test 404 as skipped, purge !alpha:test.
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
  // !alpha:test had result.purged=0 -> reclassified to skipped; !empty:test returned 404 -> skipped;
  // !yB1w4A_V12RoomNoColon had result.purged=14 -> 1 purged room, 14 purged events!
  assert.equal(runExc.data.lastResult.counts.eventsCountKnown, true);
  assert.equal(runExc.data.lastResult.counts.percent, 100);
  assert.equal(runExc.data.lastResult.counts.purgedRooms, 1);
  assert.equal(runExc.data.lastResult.counts.purgedEvents, 14);
  assert.equal(runExc.data.lastResult.counts.skippedRooms, 2);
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
      "/_synapse/admin/v1/purge_history/!empty:test",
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
  assert.equal(prev.data.rooms.length, 2);
  const rOld = prev.data.rooms.find((r) => r.roomId === "!diag_old:test");
  assert.equal(rOld.eligibleMessages, 1);
  assert.equal(rOld.stateEventsBeforeCutoff, 1);
  assert.equal(rOld.boundaryEventId, "$fresh1");
  assert.equal(rOld.oldestMessages.length, 2);
  assert.equal(rOld.totalPreviouslyPurged, 1);
  const rNone = prev.data.rooms.find((r) => r.roomId === "!diag_none:test");
  assert.equal(rNone.eligibleMessages, 0);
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
  assert.equal(purgeCalls[0].path, "/_synapse/admin/v1/purge_history/!diag_old:test");
  assert.equal(purgeCalls[0].body.purge_up_to_event_id, "$fresh1");
  assert.equal(purgeCalls[0].body.purge_up_to_ts, undefined);
  assert.equal(purgeCalls[0].body.delete_local_events, true);
});
