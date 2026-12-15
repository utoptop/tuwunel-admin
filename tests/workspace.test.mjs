import { test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { readFile, writeFile, mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { startRust } from "./helpers.mjs";
const signal = "@signal_188eba50-45a2-4c06-bf35-1810d88a44ee:test",
  telegram = "@telegram_1065132603:test";
async function fixture(t, extraConfig = () => "") {
  const calls = [],
    users = new Map([
      [
        "@admin:test",
        {
          name: "@admin:test",
          admin: true,
          displayname: "管理员",
          avatar_url: "mxc://test/admin",
        },
      ],
      [
        signal,
        {
          name: signal,
          admin: false,
          displayname: "Signal 用户",
          avatar_url: "mxc://test/signal",
        },
      ],
      [telegram, { name: telegram, admin: false }],
      ["@signal_invalid:test", { name: "@signal_invalid:test", admin: false }],
      ["@telegram_bot:test", { name: "@telegram_bot:test", admin: false }],
      ["@telegram_99:test", { name: "@telegram_99:test", admin: true }],
      ["@alice:test", { name: "@alice:test", admin: false }],
    ]),
    media = new Map([
      [signal, ["a", "b", "c"]],
      [telegram, ["d"]],
    ]);
  let failMedia = false,
    failVersion = false;
  const server = http.createServer(async (req, res) => {
    let text = "";
    for await (const c of req) text += c;
    const u = new URL(req.url, "http://local"),
      path = decodeURIComponent(u.pathname),
      body = text ? JSON.parse(text) : null;
    calls.push({
      path,
      method: req.method,
      body,
      query: Object.fromEntries(u.searchParams),
    });
    const send = (data, status = 200) => {
      res.writeHead(status, { "Content-Type": "application/json" });
      res.end(JSON.stringify(data));
    };
    if (path.endsWith("/whoami")) return send({ user_id: "@admin:test" });
    if (path === "/_matrix/client/v3/login")
      return send(
        req.method === "GET"
          ? { flows: [{ type: "m.login.password" }] }
          : { access_token: "fixture-only", user_id: "@admin:test" },
      );
    if (path.includes("auth_metadata") || path.includes("auth_issuer"))
      return send({ errcode: "M_UNRECOGNIZED" }, 404);
    if (path.endsWith("server_version"))
      return failVersion
        ? send({ error: "version unavailable" }, 503)
        : send({ server_name: "Tuwunel", server_version: "2.0.0" });
    if (path === "/_synapse/admin/v2/users") {
      const from = Number(u.searchParams.get("from") || 0),
        all = [...users.values()],
        rows = all.slice(from, from + 2);
      return send({
        users: rows,
        total: all.length,
        ...(from + 2 < all.length ? { next_token: String(from + 2) } : {}),
      });
    }
    const user = path.match(/^\/_synapse\/admin\/v2\/users\/([^/]+)$/)?.[1];
    if (user)
      return users.has(user)
        ? send(users.get(user))
        : send({ errcode: "M_NOT_FOUND" }, 404);
    const singleMedia = path.match(
      /^\/_synapse\/admin\/v1\/media\/([^/]+)\/([^/]+)$/,
    );
    if (singleMedia && req.method === "DELETE") {
      if (failMedia) return send({ error: "storage error" }, 500);
      const mid = singleMedia[2];
      for (const [, files] of media) {
        const idx = files.indexOf(mid);
        if (idx !== -1) {
          files.splice(idx, 1);
          return send({ deleted_media: [mid], total: 1 });
        }
      }
      return send({ errcode: "M_NOT_FOUND", error: "Media not found" }, 404);
    }
    const id = path.match(
      /^\/_synapse\/admin\/(?:v1|v2)\/users\/(.+)\/(media|devices|joined_rooms|accountdata)$/,
    );
    if (id) {
      const user = users.get(id[1]);
      if (!user) return send({}, 404);
      if (id[2] === "media") {
        const files = media.get(id[1]) || [];
        if (req.method === "DELETE") {
          if (failMedia) return send({ deleted_media: [], total: 0 });
          return send({ deleted_media: files.splice(0, 2), total: 2 });
        }
        const from = Number(u.searchParams.get("from") || 0),
          limit = Number(u.searchParams.get("limit") || 20),
          slice = files.slice(from, from + (limit === 5000 ? 2 : limit));
        return send({
          media: slice.map((media_id) =>
            typeof media_id === "string" ? { media_id } : media_id,
          ),
          total: files.length,
          ...(from + slice.length < files.length
            ? { next_token: from + slice.length }
            : {}),
        });
      }
      if (id[2] === "devices")
        return send({
          devices: user.deactivated ? [] : [{ device_id: "ONE" }],
        });
      if (id[2] === "joined_rooms")
        return send({
          joined_rooms: user.deactivated ? [] : ["!named:test", "!gone:test"],
        });
      if (id[2] === "accountdata")
        return send({
          account_data: {
            global: user.deactivated ? {} : { "m.direct": {} },
            rooms: {},
          },
        });
    }
    const deactivate = path.match(
      /^\/_synapse\/admin\/v1\/deactivate\/(.+)$/,
    )?.[1];
    if (deactivate) {
      const u = users.get(deactivate);
      Object.assign(u, {
        deactivated: true,
        erased: true,
        avatar_url: null,
        displayname: null,
      });
      return send({});
    }
    if (path === "/_synapse/admin/v1/rooms")
      return send({
        rooms: [
          { room_id: "!named:test", name: "测试房间", version: "11" },
          { room_id: "!gone:test", name: null, version: "11" },
          {
            room_id: "!yB1w4A_UpperCaseV12",
            name: "V12 新版房间",
            version: "12",
          },
        ],
        total_rooms: 42,
        next_batch: 20,
      });
    if (path === "/_synapse/admin/v1/rooms/!named:test")
      return send({
        room_id: "!named:test",
        name: "测试房间",
        avatar: "mxc://test/room",
        joined_members: 3,
      });
    if (path === "/_synapse/admin/v1/rooms/!yB1w4A_UpperCaseV12")
      return send({
        room_id: "!yB1w4A_UpperCaseV12",
        name: "V12 新版房间",
        version: "12",
        public: false,
        joined_members: 2,
        joined_local_members: 2,
      });
    if (path === "/_synapse/admin/v1/rooms/!gone:test")
      return send({ error: "Room gone", errcode: "M_NOT_FOUND" }, 404);
    if (path === "/_synapse/admin/v1/registration_tokens")
      return send({
        registration_tokens: [
          {
            token: "from-config",
            uses_allowed: null,
            expiry_time: null,
            completed: 0,
          },
          {
            token: "unlimited-db",
            uses_allowed: null,
            expiry_time: null,
            completed: 0,
          },
        ],
      });
    if (path.endsWith("/registration_tokens/from-config"))
      return send(
        {
          error: "Tokens set in the config file can't be updated",
          errcode: "M_FORBIDDEN",
        },
        403,
      );
    if (path.endsWith("/registration_tokens/unlimited-db"))
      return send({ token: "unlimited-db" });
    if (path.endsWith("/logout")) return send({});
    return send({ error: "unknown " + path }, 404);
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  t.after(
    () =>
      new Promise((r) => {
        server.close(r);
        server.closeAllConnections();
      }),
  );
  const origin = `http://127.0.0.1:${server.address().port}`,
    app = await startRust({
      homeserver: origin,
      extraConfig: extraConfig(origin),
    });
  t.after(() => app.stop());
  function client() {
    let cookie = "",
      csrf = "";
    return async (path, method = "GET", body, extra = {}) => {
      const r = await fetch(app.base + "/api" + path, {
        method,
        headers: {
          Origin: "http://admin.test",
          Cookie: cookie,
          "X-CSRF-Token": csrf,
          "Content-Type": "application/json",
          ...extra,
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
      const data = await r.json();
      if (path === "/login" && r.ok) {
        cookie = r.headers.get("set-cookie").split(";")[0];
        csrf = data.csrf;
      }
      return { status: r.status, data };
    };
  }
  const call = client();
  await call("/login", "POST", { username: "admin", password: "fixture" });
  return {
    app,
    call,
    client,
    calls,
    users,
    media,
    origin,
    setMediaFailure: (v) => (failMedia = v),
    setVersionFailure: (v) => (failVersion = v),
  };
}
async function finished(f, id) {
  for (let i = 0; i < 200; i++) {
    const job = (await f.call("/bridges/jobs")).data.jobs.find(
      (j) => j.id === id,
    );
    if (job?.status !== "running") return job;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw Error("job timed out");
}
async function plan(f, ids) {
  const r = await f.call("/bridges/preview", "POST", { ids });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  return r.data;
}
async function start(f, p) {
  const r = await f.call("/bridges/cleanup", "POST", {
    plan: p.plan,
    confirm: p.confirmation,
  });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  return r.data.id;
}
test("authenticated context and paginated room enrichment preserve missing room IDs", async (t) => {
  const f = await fixture(t);
  assert.equal((await f.client()("/context")).status, 401);
  const c = (await f.call("/context")).data;
  assert.equal(c.profile.avatar_url, "mxc://test/admin");
  assert.equal(c.version.server_version, "2.0.0");
  f.setVersionFailure(true);
  const fail = (await f.call("/context")).data;
  assert.equal(fail.profile.name, "@admin:test");
  assert.match(fail.versionError, /version unavailable/);
  const rooms = (await f.call("/user-rooms", "POST", { user_id: signal })).data;
  assert.equal(rooms.rooms[0].name, "测试房间");
  assert.equal(rooms.rooms[0].avatar, "mxc://test/room");
  assert.equal(rooms.rooms[1].room_id, "!gone:test");
  assert.match(rooms.rooms[1].error, /Room gone/);
  assert.equal(
    (await f.call("/user-rooms", "POST", { user_id: "../../evil" })).status,
    400,
  );
});
test("bridge directory classifies strict UUID/numeric formats across upstream pages", async (t) => {
  const f = await fixture(t),
    regular = (await f.call("/directory", "POST", {})).data;
  assert.equal(regular.total, 4);
  assert.ok(regular.users.some((u) => u.name === "@signal_invalid:test"));
  assert.equal(regular.counts.bridges, 3);
  const bridges = (await f.call("/directory", "POST", { group: "bridges" }))
    .data;
  assert.deepEqual(bridges.groups, { Signal: 1, Telegram: 2 });
  assert.equal(
    bridges.users.find((u) => u.name === "@telegram_99:test").protected,
    true,
  );
  assert.equal(
    (await f.call("/directory", "POST", { group: "Telegram", search: "1065" }))
      .data.total,
    1,
  );
  const preview = await f.call("/bridges/preview", "POST", {
    all: true,
    filter: { group: "bridges" },
  });
  assert.equal(preview.data.count, 2);
  assert.ok(
    !f.calls.some(
      (c) => c.method === "DELETE" || c.path.includes("/deactivate/"),
    ),
  );
  for (const id of [
    "@admin:test",
    "@telegram_99:test",
    "@alice:test",
    "@missing:test",
  ])
    assert.ok(
      (await f.call("/bridges/preview", "POST", { ids: [id] })).status >= 400,
    );
});
test("cleanup binds exact preview to session, drains all media from offset zero and verifies erasure", async (t) => {
  const f = await fixture(t),
    p = await plan(f, [signal, telegram]);
  assert.equal(
    (await f.call("/bridges/cleanup", "POST", { plan: p.plan, confirm: "yes" }))
      .status,
    400,
  );
  const other = f.client();
  await other("/login", "POST", { username: "admin", password: "fixture" });
  assert.equal(
    (
      await other("/bridges/cleanup", "POST", {
        plan: p.plan,
        confirm: p.confirmation,
      })
    ).status,
    403,
  );
  const id = await start(f, p);
  assert.equal(
    (
      await f.call("/bridges/cleanup", "POST", {
        plan: p.plan,
        confirm: p.confirmation,
      })
    ).status,
    409,
  );
  const job = await finished(f, id);
  assert.equal(job.status, "complete", JSON.stringify(job));
  assert.equal(job.processed, 2);
  assert.equal(
    job.results.reduce((n, r) => n + r.mediaDeleted, 0),
    4,
  );
  assert.equal(f.calls.filter((c) => c.method === "DELETE").length, 3);
  assert.ok(
    f.calls
      .filter((c) => c.method === "DELETE")
      .every((c) => c.query.from === "0"),
  );
  assert.ok(job.results.every((r) => r.accountVerified && r.mediaVerified));
  const text = await readFile(join(f.app.directory, "state.json"), "utf8");
  assert.ok(!text.includes("fixture-only"));
});
test("promotion after preview prevents cleanup; partial media failure is retained and retryable", async (t) => {
  const f = await fixture(t),
    p = await plan(f, [signal]);
  f.users.get(signal).admin = true;
  const protectedJob = await finished(f, await start(f, p));
  assert.equal(protectedJob.status, "partial");
  assert.ok(!f.calls.some((c) => c.path.includes("/deactivate/")));
  f.users.get(signal).admin = false;
  f.setMediaFailure(true);
  const second = await finished(f, await start(f, await plan(f, [signal])));
  assert.equal(second.status, "partial");
  assert.equal(second.results[0].deactivated, true);
  assert.equal(second.results[0].mediaVerified, undefined);
  f.setMediaFailure(false);
  const retry = await finished(f, await start(f, await plan(f, [signal])));
  assert.equal(retry.status, "complete");
  assert.equal(f.media.get(signal).length, 0);
});
test("config-file token errors become persistent read-only markers without misclassifying unlimited database tokens", async (t) => {
  const f = await fixture(t);
  const api = (id, params = {}, body = {}) =>
    f.call("/admin", "POST", { id, params, body, confirm: true });
  let list = (await api("tokens")).data.registration_tokens;
  assert.ok(list.every((t) => !t.read_only));
  const rejected = await api(
    "saveToken",
    { token: "from-config" },
    { uses_allowed: 3 },
  );
  assert.equal(rejected.status, 403);
  assert.equal(rejected.data.errcode, "M_CONFIG_TOKEN_READ_ONLY");
  assert.match(rejected.data.error, /registration_token/);
  list = (await api("tokens")).data.registration_tokens;
  assert.equal(list[0].read_only, true);
  assert.equal(list[1].read_only, false);
  assert.equal(
    (await api("saveToken", { token: "unlimited-db" }, { uses_allowed: null }))
      .status,
    200,
  );
  const disk = JSON.parse(
    await readFile(join(f.app.directory, "state.json"), "utf8"),
  );
  assert.equal(Object.keys(disk.readonlyTokens).length, 1);
  assert.ok(!JSON.stringify(disk).includes("from-config"));
});

test("custom bridge prefixes are scoped to exact configured homeserver", async (t) => {
  const f = await fixture(
    t,
    (origin) => `[bridges]
detect_common = false
[[bridges.rules]]
homeserver = ${JSON.stringify(origin)}
name = "Custom Telegram bot"
user_prefix = "@telegram_bot"
[[bridges.rules]]
homeserver = "https://different.example.com"
name = "Different server only"
user_prefix = "@alice"
`,
  );
  const rows = (await f.call("/directory", "POST", { group: "bridges" })).data;
  assert.equal(rows.total, 1);
  assert.equal(rows.users[0].name, "@telegram_bot:test");
  assert.equal(rows.users[0].bridge.source, "部署规则");
  assert.equal(
    (await f.call("/bridges/preview", "POST", { ids: ["@alice:test"] })).status,
    403,
  );
  const p = await plan(f, ["@telegram_bot:test"]);
  delete f.users.get("@telegram_bot:test").admin;
  const job = await finished(f, await start(f, p));
  assert.equal(job.status, "partial");
  assert.ok(!f.calls.some((c) => c.path.includes("/deactivate/")));
});

test("restart marks unfinished cleanup interrupted and never replays deletion", async (t) => {
  const f = await fixture(t);
  const directory = await mkdtemp(join(tmpdir(), "tuwunel-restart-test-"));
  const data = JSON.parse(
    await readFile(join(f.app.directory, "state.json"), "utf8"),
  );
  data.cleanupJobs = {
    unfinished: {
      id: "unfinished",
      homeserver: f.origin,
      status: "running",
      targets: [signal],
      total: 1,
      processed: 0,
      results: [],
    },
  };
  data.mediaJobs = {
    unfinished: {
      id: "unfinished",
      homeserver: f.origin,
      status: "running",
      users: [{ userId: signal, status: "running", deleted: 100 }],
    },
  };
  await writeFile(join(directory, "state.json"), JSON.stringify(data));
  const restarted = await startRust({ homeserver: f.origin, directory });
  t.after(async () => {
    await restarted.stop();
    await rm(directory, { recursive: true, force: true });
  });
  const disk = JSON.parse(
    await readFile(join(directory, "state.json"), "utf8"),
  );
  assert.equal(disk.cleanupJobs.unfinished.status, "interrupted");
  assert.equal(disk.mediaJobs.unfinished.status, "interrupted");
  assert.equal(disk.mediaJobs.unfinished.users[0].deleted, 100);
  assert.match(disk.cleanupJobs.unfinished.message, /不会自动重放/);
  assert.ok(
    !f.calls.some(
      (c) => c.path.includes("/deactivate/") || c.method === "DELETE",
    ),
  );
});

test("media cleanup processes every batch for multiple users without deactivating accounts and preserves current avatar by default", async (t) => {
  const f = await fixture(t);
  f.media.set(signal, [
    "signal",
    ...Array.from({ length: 251 }, (_, i) => "s" + i),
  ]);
  f.media.set(
    telegram,
    Array.from({ length: 113 }, (_, i) => "t" + i),
  );
  const started = await f.call("/media/jobs", "POST", {
    users: [signal, telegram],
    confirmation: "删除 2 位用户的全部媒体",
  });
  assert.equal(started.status, 200, JSON.stringify(started.data));
  let job;
  for (let i = 0; i < 800; i++) {
    job = (await f.call("/media/jobs")).data.jobs.find(
      (j) => j.id === started.data.id,
    );
    if (job.status !== "running") break;
    await new Promise((r) => setTimeout(r, 10));
  }
  assert.equal(job.status, "complete", JSON.stringify(job));
  const sigRow = job.users.find((u) => u.userId === signal);
  const tgRow = job.users.find((u) => u.userId === telegram);
  assert.equal(sigRow.deleted, 251);
  assert.equal(sigRow.preserved, 1);
  assert.equal(tgRow.deleted, 113);
  assert.equal(tgRow.preserved, 0);
  assert.ok(job.users.every((u) => u.verified && u.remaining === 0));
  assert.deepEqual(f.media.get(signal), ["signal"]);
  assert.equal(f.media.get(telegram).length, 0);
  assert.ok(!f.calls.some((c) => c.path.includes("/deactivate/")));
  assert.ok(
    !f.calls.some(
      (c) =>
        c.method === "DELETE" &&
        c.path === `/_synapse/admin/v1/users/${signal}/media`,
    ),
  );
  assert.ok(
    !f.calls.some(
      (c) =>
        c.method === "DELETE" &&
        c.path === "/_synapse/admin/v1/media/test/signal",
    ),
  );
  // Explicitly disabling keepAvatar removes the avatar too.
  const purgeAll = await f.call("/media/jobs", "POST", {
    users: [signal],
    confirmation: "删除 1 位用户的全部媒体",
    keepAvatar: false,
  });
  assert.equal(purgeAll.status, 200);
  for (let i = 0; i < 400; i++) {
    job = (await f.call("/media/jobs")).data.jobs.find(
      (j) => j.id === purgeAll.data.id,
    );
    if (job.status !== "running") break;
    await new Promise((r) => setTimeout(r, 10));
  }
  assert.equal(job.status, "complete");
  assert.equal(f.media.get(signal).length, 0);
});
test("bridge directory globally hides erased users from all lists and counts and supports job cancellation", async (t) => {
  const f = await fixture(t);
  const id = await start(f, await plan(f, [signal]));
  const job = await finished(f, id);
  assert.equal(job.status, "complete", JSON.stringify(job));
  const pending = (
    await f.call("/directory", "POST", {
      group: "bridges",
      refresh: true,
    })
  ).data;
  assert.equal(pending.counts.bridges, 2);
  assert.equal(pending.counts.all, 6);
  assert.equal(pending.total, 2);
  assert.ok(!pending.users.some((u) => u.name === signal));
  const allUsers = (await f.call("/directory", "POST", { group: "all" })).data;
  assert.equal(allUsers.total, 6);
  assert.ok(!allUsers.users.some((u) => u.name === signal));
  const preview = await f.call("/bridges/preview", "POST", {
    all: true,
    filter: { group: "bridges" },
  });
  assert.equal(preview.status, 200);
  assert.equal(preview.data.count, 1);
  assert.equal(preview.data.users[0].name, telegram);
  assert.equal(
    (await f.call("/bridges/jobs/cancel", "POST", { id: "nonexistent" }))
      .status,
    404,
  );
});
test("media jobs enforce confirmation, local users, conflicts, cancellation and stalled progress", async (t) => {
  const f = await fixture(t);
  assert.equal(
    (
      await f.call("/media/jobs", "POST", {
        users: [signal],
        confirmation: "yes",
      })
    ).status,
    400,
  );
  assert.equal(
    (
      await f.call("/media/jobs", "POST", {
        users: ["@a:foreign"],
        confirmation: "删除 1 位用户的全部媒体",
      })
    ).status,
    400,
  );
  f.media.set(
    signal,
    Array.from({ length: 1000 }, (_, i) => "s" + i),
  );
  const start = await f.call("/media/jobs", "POST", {
    users: [signal],
    confirmation: "删除 1 位用户的全部媒体",
  });
  assert.equal(start.status, 200);
  assert.equal(
    (
      await f.call("/media/jobs", "POST", {
        users: [telegram],
        confirmation: "删除 1 位用户的全部媒体",
      })
    ).status,
    409,
  );
  assert.equal(
    (await f.call("/media/jobs/cancel", "POST", { id: start.data.id })).status,
    200,
  );
  let job;
  for (let i = 0; i < 200; i++) {
    job = (await f.call("/media/jobs")).data.jobs.find(
      (j) => j.id === start.data.id,
    );
    if (job.status !== "running") break;
    await new Promise((r) => setTimeout(r, 10));
  }
  assert.equal(job.status, "canceled");
  assert.ok(f.media.get(signal).length > 0);
  f.setMediaFailure(true);
  const retry = await f.call("/media/jobs", "POST", {
    users: [telegram],
    confirmation: "删除 1 位用户的全部媒体",
  });
  for (let i = 0; i < 200; i++) {
    job = (await f.call("/media/jobs")).data.jobs.find(
      (j) => j.id === retry.data.id,
    );
    if (job.status !== "running") break;
    await new Promise((r) => setTimeout(r, 10));
  }
  assert.equal(job.status, "partial");
  assert.match(job.users[0].error, /未删除/);
  assert.equal((await f.client()("/media/jobs")).status, 401);
});
test("observability matches logged-in origin and Matrix server name and strips unapproved config", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "tuwunel-observer-test-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = join(dir, "snapshot.json");
  const f = await fixture(
    t,
    (origin) =>
      `[[observability.sources]]\nhomeserver="${origin}"\nsnapshot_file=${JSON.stringify(file)}`,
  );
  const snapshot = {
    schema: 1,
    homeserver: f.origin,
    server_name: "test",
    generated_at: Date.now(),
    metrics: null,
    history: [],
    configuration: {
      server_name: "test",
      registration_token: "NEVER-SHOW",
      unknown: "SECRET",
    },
    registrations: {
      available: false,
      truncated: false,
      since: null,
      invalid_lines: 0,
      ips: [],
      accounts: [],
    },
    diagnostics: [],
  };
  await writeFile(file, JSON.stringify(snapshot));
  let r = await f.call("/observability");
  assert.equal(r.status, 200);
  assert.equal(r.data.available, true);
  assert.equal(r.data.stale, false);
  assert.deepEqual(r.data.snapshot.configuration, { server_name: "test" });
  snapshot.generated_at -= 60000;
  await writeFile(file, JSON.stringify(snapshot));
  assert.equal((await f.call("/observability")).data.stale, true);
  snapshot.server_name = "different";
  await writeFile(file, JSON.stringify(snapshot));
  assert.equal((await f.call("/observability")).status, 502);
  snapshot.server_name = "test";
  snapshot.homeserver = "https://unrelated.example";
  await writeFile(file, JSON.stringify(snapshot));
  assert.equal((await f.call("/observability")).status, 502);
  assert.equal((await f.client()("/observability")).status, 401);
  // Default allow_reload = false must reject reload attempts.
  assert.equal(
    (await f.call("/observability/reload", "POST", { confirm: true })).status,
    403,
  );
});

test("observability exposes HTTP concurrency telemetry and opt-in SIGUSR1 hot reload with audit", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "tuwunel-reload-test-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = join(dir, "server.json");
  const reqFile = join(dir, "server.reload.req.json");
  const resFile = join(dir, "server.reload.res.json");
  const f = await fixture(
    t,
    (origin) =>
      `[[observability.sources]]\nhomeserver=${JSON.stringify(origin)}\nsnapshot_file=${JSON.stringify(file)}\nallow_reload=true`,
  );
  const snapshot = {
    schema: 1,
    homeserver: f.origin,
    server_name: "test",
    generated_at: Date.now(),
    reload_enabled: true,
    metrics: {
      at: Date.now(),
      pid: 1,
      rss_bytes: 128 * 1024 * 1024,
      threads: 12,
      cpu_percent: 4.5,
      read_bytes_per_second: 0,
      write_bytes_per_second: 0,
      received_bytes_per_second: 1024,
      sent_bytes_per_second: 2048,
      tcp_connections: 18,
      active_http_requests: 7,
      queued_http_requests: 1,
      max_http_requests: 42,
      http_requests_per_second: 12.5,
      http_avg_response_ms: 19,
      inbound_connections: 8,
      http_source: "haproxy",
    },
    history: [],
    configuration: { server_name: "test" },
    registrations: {
      available: false,
      truncated: false,
      since: null,
      invalid_lines: 0,
      ips: [],
      accounts: [],
    },
    diagnostics: [],
  };
  await writeFile(file, JSON.stringify(snapshot));

  const obs = await f.call("/observability");
  assert.equal(obs.status, 200);
  assert.equal(obs.data.reloadAvailable, true);
  assert.equal(obs.data.reloadConfigured, true);
  assert.equal(obs.data.snapshot.metrics.active_http_requests, 7);
  assert.equal(obs.data.snapshot.metrics.queued_http_requests, 1);
  assert.equal(obs.data.snapshot.metrics.max_http_requests, 42);
  assert.equal(obs.data.snapshot.metrics.http_requests_per_second, 12.5);
  assert.equal(obs.data.snapshot.metrics.http_avg_response_ms, 19);
  assert.equal(obs.data.snapshot.metrics.inbound_connections, 8);
  assert.equal(obs.data.snapshot.metrics.http_source, "haproxy");

  // Unconfirmed or unauthenticated reload must be rejected.
  assert.equal((await f.call("/observability/reload", "POST", {})).status, 400);
  assert.equal(
    (await f.client()("/observability/reload", "POST", { confirm: true }))
      .status,
    401,
  );

  // Simulate tuwunel-observer polling and responding to server.reload.req.json.
  let seenReq = null;
  const responder = (async () => {
    for (let i = 0; i < 100; i++) {
      try {
        seenReq = JSON.parse(await readFile(reqFile, "utf8"));
        await writeFile(
          resFile,
          JSON.stringify({
            id: seenReq.id,
            ok: true,
            at: Date.now(),
            pid: 1,
            actor: seenReq.actor,
            message:
              "已向 tuwunel (PID 1) 发送 SIGUSR1 热重载信号并刷新配置快照",
          }),
        );
        return;
      } catch {
        await new Promise((r) => setTimeout(r, 25));
      }
    }
  })();

  const reloaded = await f.call("/observability/reload", "POST", {
    confirm: true,
  });
  await responder;
  assert.equal(reloaded.status, 200, JSON.stringify(reloaded.data));
  assert.equal(reloaded.data.ok, true);
  assert.equal(seenReq.homeserver, f.origin);
  assert.equal(seenReq.serverName, "test");
  assert.equal(seenReq.actor, "@admin:test");
  assert.equal(reloaded.data.result.ok, true);

  // Reload must be recorded in the audit log.
  const audit = await f.call("/audit");
  assert.equal(audit.status, 200);
  assert.ok(
    audit.data.entries.some(
      (item) =>
        item.action === "热重载服务器配置 (SIGUSR1)" &&
        item.status === "success",
    ),
  );
});

test("room directory preserves pagination and retains rooms whose metadata is unavailable", async (t) => {
  const f = await fixture(t);
  const r = await f.call("/rooms", "POST", { from: 0, search: "test" });
  assert.equal(r.status, 200);
  assert.equal(r.data.next_batch, 20);
  assert.equal(r.data.total_rooms, 42);
  assert.equal(r.data.rooms[0].avatar, "mxc://test/room");
  assert.equal(r.data.rooms[1].room_id, "!gone:test");
  assert.ok(r.data.rooms[1].avatarError);
  const upstream = f.calls.find((c) => c.path === "/_synapse/admin/v1/rooms");
  assert.equal(upstream.query.search_term, "test");
  assert.equal(upstream.query.limit, "20");

  // Empty search omits search_term (so Tuwunel does not hide unnamed rooms) and forwards filters.
  f.calls.length = 0;
  const filtered = await f.call("/rooms", "POST", {
    from: 0,
    search: "",
    order_by: "joined_members",
    dir: "b",
    public_rooms: false,
    empty_rooms: false,
  });
  assert.equal(filtered.status, 200);
  const listCall = f.calls.find((c) => c.path === "/_synapse/admin/v1/rooms");
  assert.equal("search_term" in listCall.query, false);
  assert.equal(listCall.query.order_by, "joined_members");
  assert.equal(listCall.query.dir, "b");
  assert.equal(listCall.query.public_rooms, "false");
  assert.equal(listCall.query.empty_rooms, "false");

  // Exact Matrix v12 Room ID (with uppercase, no :server) resolves directly via /rooms/{id}.
  f.calls.length = 0;
  const v12Exact = await f.call("/rooms", "POST", {
    from: 0,
    search: "!yB1w4A_UpperCaseV12",
  });
  assert.equal(v12Exact.status, 200);
  assert.equal(v12Exact.data.total_rooms, 1);
  assert.equal(v12Exact.data.rooms[0].room_id, "!yB1w4A_UpperCaseV12");
  assert.equal(v12Exact.data.rooms[0].version, "12");
  assert.ok(!f.calls.some((c) => c.path === "/_synapse/admin/v1/rooms"));

  // Partial lowercase Matrix v12 Room ID prefix falls back to case-insensitive scan.
  const v12Prefix = await f.call("/rooms", "POST", {
    from: 0,
    search: "!yb1w4a",
  });
  assert.equal(v12Prefix.status, 200);
  assert.equal(v12Prefix.data.total_rooms, 1);
  assert.equal(v12Prefix.data.rooms[0].room_id, "!yB1w4A_UpperCaseV12");
});

test("monitor incremental history survives rollover and restart, and each view restricts payloads", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "ta-observation-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = join(dir, "snapshot.json");
  const f = await fixture(
    t,
    (origin) =>
      '[[observability.sources]]\nhomeserver="' +
      origin +
      '"\nsnapshot_file=' +
      JSON.stringify(file),
  );
  const row = (at) => ({
    at,
    pid: 1,
    rss_bytes: 1024,
    threads: 15,
    cpu_percent: 4,
    received_bytes_per_second: 2795,
    http_source: "haproxy",
    active_http_requests: 7,
    tcp_connections: 150,
  });
  const at = Date.now();
  const snapshot = {
    schema: 1,
    homeserver: f.origin,
    server_name: "test",
    generated_at: at,
    history: Array.from({ length: 120 }, (_, i) => row(at - (119 - i) * 5000)),
    metrics: row(at),
    configuration: { server_name: "test", password: "hidden" },
    registrations: {
      available: true,
      truncated: false,
      invalid_lines: 0,
      ips: [],
      accounts: [
        { user_id: "@a:test", ip: "192.0.2.4", at },
        { user_id: "@b:test", ip: "192.0.2.5", at },
      ],
    },
    diagnostics: [],
  };
  const save = () => writeFile(file, JSON.stringify(snapshot));
  await save();
  const url = "/observability?view=";
  const obs = async (view) => (await f.call(url + view)).data.snapshot;
  const full = await obs("metrics");
  assert.equal(full.history.length, 120);
  assert.equal(full.historyDelta, false);
  assert.equal(full.registrations, undefined);
  assert.equal(full.configuration, undefined);
  assert.equal((await obs("metrics&since=" + at)).history.length, 0);
  snapshot.history.shift();
  snapshot.history.push(row(at + 5000));
  snapshot.metrics = row(at + 5000);
  await save();
  const delta = await obs("metrics&since=" + at);
  assert.equal(delta.historyCount, 120);
  assert.equal(delta.historyDelta, true);
  assert.deepEqual(
    delta.history.map((p) => p.at),
    [at + 5000],
  );
  const size = (d) => Buffer.byteLength(JSON.stringify(d));
  assert.ok(size(delta) < size(full) / 20);
  console.log(
    "120 sample baseline and one-update snapshot bytes",
    size(full),
    size(delta),
  );
  const config = await obs("configuration");
  assert.equal(config.metrics, undefined);
  assert.equal(config.registrations, undefined);
  assert.deepEqual(config.configuration, { server_name: "test" });
  const reg = await obs("registration");
  assert.equal(reg.history, undefined);
  assert.equal(reg.registrations.accounts.length, 2);
  const one = await f.call("/observability/account", "POST", {
    user_id: "@a:test",
  });
  assert.deepEqual(one.data, {
    available: true,
    creation: snapshot.registrations.accounts[0],
  });
  assert.equal(
    (await f.client()("/observability/account", "POST", { user_id: "@a:test" }))
      .status,
    401,
  );
  assert.equal((await f.call(url + "registration&since=123")).status, 400);
  snapshot.history = [row(at + 10000)];
  await save();
  const reset = await obs("metrics&since=" + at);
  assert.equal(reset.historyDelta, false);
  assert.equal(reset.history.length, 1);
  snapshot.server_name = "other";
  await save();
  assert.equal((await f.call(url + "metrics&since=" + at)).status, 502);
  assert.equal(
    (await f.call("/observability/account", "POST", { user_id: "@a:test" }))
      .status,
    502,
  );
});

// Independently validate bucket requests at the HTTP boundary, including SigV4 and XML.
async function objectStore(
  t,
  { malformed = false, mount = true, denied = false } = {},
) {
  const { createHash, createHmac } = await import("node:crypto");
  const dir = await mkdtemp(join(tmpdir(), "ta-objects-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const keyfile = join(dir, "s3.toml");
  await writeFile(
    keyfile,
    'key="fixture-access"\nsecret="fixture-storage-secret"\ntoken="temporary-identity"\n',
  );
  const prefix = "media & rooms/";
  // Independent Tuwunel original key fixtures, including a double replica.
  const object = (id) =>
    createHash("sha256")
      .update("mxc://test/" + id)
      .update(Buffer.from([255, 0, 0, 0, 0, 0, 0, 0, 0, 255]))
      .update('inline; filename="cat.png"')
      .update(Buffer.from([255]))
      .update("image/png")
      .digest("base64url");
  const { mkdir, symlink } = await import("node:fs/promises");
  const disk = join(dir, "media");
  await mkdir(disk);
  await writeFile(join(disk, object("b")), "xyz");
  await writeFile(join(disk, object("c")), "12345");
  await symlink(keyfile, join(disk, object("d")));
  const requests = [];
  const service = http.createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    const url = new URL(req.url, "http://test"),
      params = url.searchParams;
    requests.push({ path: url.pathname, method: req.method, body });
    const h = req.headers,
      auth = h.authorization || "";
    const names = auth.match(/SignedHeaders=([^,]+)/)?.[1];
    const headerText = names
      .split(";")
      .map((k) => k + ":" + h[k] + "\n")
      .join("");
    const hash = (s) => createHash("sha256").update(s).digest("hex");
    const canonical = [
      req.method,
      url.pathname,
      url.search.slice(1),
      headerText,
      names,
      hash(body),
    ].join("\n");
    const stamp = h["x-amz-date"],
      scope = [stamp.slice(0, 8), "auto", "s3", "aws4_request"];
    const calc = (key, s) => createHmac("sha256", key).update(s).digest();
    const signature = calc(
      scope.reduce(calc, "AWS4fixture-storage-secret"),
      ["AWS4-HMAC-SHA256", stamp, scope.join("/"), hash(canonical)].join("\n"),
    ).toString("hex");
    assert.ok(auth.endsWith("Signature=" + signature));
    assert.equal(h["x-amz-security-token"], "temporary-identity");
    assert.equal(h["x-amz-content-sha256"], hash(body));
    assert.equal(url.pathname, "/matrix-assets");
    assert.equal(params.has("lifecycle"), false);
    if (denied) {
      res.writeHead(403);
      return res.end(
        "<Error><Message>fixture-storage-secret</Message></Error>",
      );
    }
    assert.equal(req.method, "GET");
    assert.equal(params.get("prefix"), prefix);
    assert.equal(params.get("list-type"), "2");
    assert.ok(req.url.includes("media%20%26%20rooms%2F"));
    const next = params.has("continuation-token");
    if (next) assert.equal(params.get("continuation-token"), "p+/= &");
    const size = next ? 3 : 1073742;
    const entries = Array.from(
      { length: next ? 1 : 1000 },
      (_, n) =>
        "<Contents><Key>" +
        encodeURIComponent(
          (malformed && next ? "other/" : prefix) +
            (next ? object("b") : n === 0 ? object("a") : n),
        ) +
        "</Key><Size>" +
        size +
        "</Size></Contents>",
    ).join("");
    res.end(
      '<ListBucketResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/"><Name>matrix-assets</Name><EncodingType>url</EncodingType><KeyCount>' +
        (next ? 1 : 1000) +
        "</KeyCount><IsTruncated>" +
        !next +
        "</IsTruncated>" +
        entries +
        (next
          ? ""
          : "<NextContinuationToken>p+/= &amp;</NextContinuationToken>") +
        "</ListBucketResult>",
    );
  });
  await new Promise((r) => service.listen(0, "127.0.0.1", r));
  t.after(() => {
    service.closeAllConnections();
    service.close();
  });
  const f = await fixture(t, (origin) =>
    ["main", "other"]
      .map(
        (id) => `[[s3.buckets]]
id="${id}"
homeserver="${origin}"
server_name="${id === "main" ? "test" : "different.test"}"
bucket="${id === "main" ? "matrix-assets" : "other-assets"}"
endpoint="http://127.0.0.1:${service.address().port}"
prefix="media & rooms"
credentials_file="${keyfile}"
allow_lifecycle=true
refresh_minutes=1
${mount ? 'local_media_dir="' + disk + '"' : ""}
budget={limit_gib=1,warn_percent=85}
`,
      )
      .join("\n"),
  );
  const list = async () => (await f.call("/s3")).data.buckets;
  const scan = async () => {
    assert.equal(
      (await f.call("/s3/refresh", "POST", { id: "main" })).status,
      200,
    );
    for (let tries = 0; tries < 120; tries++) {
      const rows = await list();
      assert.equal(rows.length, 1);
      if (!rows[0].running) return rows[0];
      await new Promise((r) => setTimeout(r, 15));
    }
    throw new Error("scan timeout");
  };
  return { ...f, requests, list, scan, object };
}
test("S3 limits aggregate signed paginated scans, filter server identities and protect avatars", async (t) => {
  const f = await objectStore(t);
  assert.equal((await f.client()("/s3")).status, 401);
  assert.equal(
    (
      await f.call(
        "/s3/refresh",
        "POST",
        { id: "main" },
        { "X-CSRF-Token": "bad" },
      )
    ).status,
    403,
  );
  assert.equal(
    (await f.call("/s3/refresh", "POST", { id: "other" })).status,
    404,
  );
  const row = await f.scan();
  assert.equal(row.usage.count, 1001);
  assert.equal(row.usage.bytes, 1073742003);
  assert.equal(row.level, "over");
  assert.equal("lifecycle" in row, false);
  assert.deepEqual((await f.call("/tasks/overview")).data.s3Alerts, ["main"]);
  assert.equal(
    (
      await f.call("/s3/budget", "POST", {
        id: "main",
        limitGiB: 2,
        warnPercent: 50,
      })
    ).status,
    200,
  );
  assert.equal((await f.list())[0].level, "warning");
  assert.equal(
    (
      await f.call("/s3/budget", "POST", {
        id: "main",
        limitGiB: 2,
        warnPercent: 80,
      })
    ).status,
    200,
  );
  assert.equal((await f.list())[0].level, "ok");
  assert.equal(
    (await f.call("/s3/refresh", "POST", { id: "main" })).status,
    429,
  );
  for (const kind of ["local", "remote"])
    assert.equal(
      (
        await f.call("/media/sweep", "POST", {
          kind,
          beforeTs: 100,
          confirm: true,
          keepProfiles: kind === "remote",
        })
      ).status,
      409,
    );
  const policy = (await f.call("/policy")).data;
  for (const patch of [
    { keepProfiles: false, cleanRemote: false },
    { keepProfiles: true, cleanRemote: true },
  ]) {
    assert.equal(
      (
        await f.call("/policy", "PUT", {
          ...policy,
          ...patch,
          enabled: true,
          confirm: true,
        })
      ).status,
      409,
    );
  }
  assert.equal(
    (
      await f.call("/media/jobs", "POST", {
        users: [signal],
        keepAvatar: false,
        confirmation: "删除 1 位用户的全部媒体",
      })
    ).status,
    409,
  );
  assert.equal(f.requests.length, 2);
  assert.ok(f.requests.every((r) => r.method === "GET"));
  for (const output of [
    JSON.stringify(await f.list()),
    JSON.stringify((await f.call("/audit")).data),
    await readFile(join(f.app.directory, "state.json"), "utf8"),
  ]) {
    assert.doesNotMatch(
      output,
      /fixture-storage-secret|temporary-identity|fixture-access/,
    );
  }
});
test("S3 visible refresh starts a real scan and coalesces tabs during cooldown", async (t) => {
  const f = await objectStore(t);
  const refresh = () =>
    f.call("/s3/refresh", "POST", { id: "main", automatic: true });
  assert.equal((await refresh()).data.running, true);
  await Promise.all([refresh(), refresh()]);
  for (let i = 0; i < 100 && (await f.list())[0].running; i++)
    await new Promise((r) => setTimeout(r, 20));
  assert.equal((await refresh()).data.running, false);
  assert.equal(f.requests.length, 2);
  assert.equal((await f.list())[0].usage.count, 1001);
});
function original(media_id, media_length) {
  return {
    media_id,
    media_length,
    media_type: "image/png",
    upload_name: "cat.png",
  };
}
test("S3 per-user original sizes verify keys across pages and count replicas independently", async (t) => {
  const f = await objectStore(t);
  const row = await f.scan();
  assert.equal(row.disk.count, 2);
  assert.equal(row.disk.bytes, 8);
  f.media.set(signal, [
    original("a", 1073742),
    original("b", 3),
    original("c", 5),
    original("d", 3),
    original("e", 1073742),
  ]);
  const usage = async (user_id) => f.call("/s3/users", "POST", { user_id });
  const result = await usage(signal);
  assert.equal(result.status, 200);
  assert.equal(result.data.s3, 1073745);
  assert.equal(result.data.disk, 8);
  assert.equal(result.data.unmatched, 2);
  assert.equal(result.data.count, 5);
  assert.ok(!JSON.stringify(row).includes(f.object("b")));
  assert.equal((await usage("@someone:else")).status, 400);
  f.media.set(signal, [original("a", 3), original("b", 5)]);
  assert.equal((await usage(signal)).data.unmatched, 2);
  f.media.set(signal, [original("a", 3), original("a", 3)]);
  assert.equal((await usage(signal)).status, 502);
});
test("S3 unavailable disk has no numeric estimate", async (t) => {
  const f = await objectStore(t, { mount: false });
  await f.scan();
  f.media.set(signal, [original("b", 3)]);
  const result = await f.call("/s3/users", "POST", { user_id: signal });
  assert.equal(result.data.disk, null);
  assert.equal(result.data.s3, 3);
});
test("S3 invalid prefix discards the partial scan", async (t) => {
  const f = await objectStore(t, { malformed: true });
  const row = await f.scan();
  assert.equal(row.usage, null);
  assert.ok(row.usageError);
  assert.equal(
    (await f.call("/s3/users", "POST", { user_id: signal })).data.s3,
    null,
  );
});
test("S3 denied ListObjects reports the relevant permission without upstream data", async (t) => {
  const f = await objectStore(t, { denied: true });
  const row = await f.scan();
  assert.equal(row.usage, null);
  assert.match(row.usageError, /ListBucket/);
  assert.doesNotMatch(JSON.stringify(row), /fixture-storage-secret/);
  assert.equal(row.disk.bytes, 8);
});
