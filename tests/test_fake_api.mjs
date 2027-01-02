import assert from "node:assert/strict";
import { sealSession } from "../site/functions/_lib/session.js";
import * as fakeApi from "../site/functions/api/fake.js";

const SECRET = "test-session-secret-0123456789abcdef0123456789";

function makeEnv(extra = {}) {
  return {
    SESSION_SECRET: SECRET,
    TURSO_DATABASE_URL: "libsql://fake.turso.io",
    TURSO_AUTH_TOKEN: "fake-token",
    DISCORD_BOT_TOKEN: "bot-tok",
    ...extra,
  };
}

async function makeCookie(id = "42", access_token = "user-tok") {
  const sealed = await sealSession(SECRET, { id, access_token });
  return `session=${sealed}`;
}

function mockFetch({ manageOk = true, guildChannels = [], guildRoles = [], tursoRows = {}, memberCount = 100 } = {}) {
  const calls = [];
  globalThis.fetch = async (url, init = {}) => {
    const u = String(url);
    calls.push({ url: u, init });
    if (u.includes("/users/@me/guilds")) {
      return new Response(
        JSON.stringify([
          { id: "1234567890", permissions: manageOk ? "32" : "0", owner: false },
        ]),
        { status: 200, headers: { "content-type": "application/json" } }
      );
    }
    if (u.includes("/guilds/1234567890?with_counts=true")) {
      if (memberCount == null) return new Response("{}", { status: 403 });
      return new Response(
        JSON.stringify({ id: "1234567890", approximate_member_count: memberCount }),
        { status: 200, headers: { "content-type": "application/json" } }
      );
    }
    if (u.endsWith("/guilds/1234567890/channels")) {
      return new Response(JSON.stringify(guildChannels), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }
    if (u.endsWith("/guilds/1234567890/roles")) {
      return new Response(JSON.stringify(guildRoles), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }
    if (u.includes("turso.io")) {
      const body = JSON.parse(init.body || "{}");
      const reqs = body.requests || [];
      const results = reqs.map((r) => {
        if (r.type !== "execute") return { type: "ok" };
        const sql = r.stmt?.sql || "";
        if (sql.includes("FROM feature_toggles")) {
          return {
            type: "ok",
            response: {
              type: "execute",
              result: {
                cols: [{ name: "enabled" }],
                rows: tursoRows.toggle != null ? [[{ type: "integer", value: String(tursoRows.toggle) }]] : [],
              },
            },
          };
        }
        if (sql.includes("FROM fake_settings")) {
          return {
            type: "ok",
            response: {
              type: "execute",
              result: {
                cols: [
                  { name: "access_mode" },
                  { name: "allowed_roles" },
                  { name: "channel_mode" },
                  { name: "channels" },
                  { name: "cooldown" },
                  { name: "protected_roles" },
                  { name: "log_channel_id" },
                ],
                rows: tursoRows.row ? [tursoRows.row.map((v) => ({ type: "text", value: String(v) }))] : [],
              },
            },
          };
        }
        return {
          type: "ok",
          response: { type: "execute", result: { cols: [], rows: [] } },
        };
      });
      return new Response(JSON.stringify({ results }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }
    throw new Error(`Unexpected fetch: ${u}`);
  };
  return calls;
}

let passed = 0;
async function test(name, fn) {
  await fn();
  console.log(`ok - ${name}`);
  passed++;
}

await test("GET unauthorized returns 401", async () => {
  mockFetch();
  const res = await fakeApi.onRequestGet({
    request: new Request("https://67.bot.cd/api/fake?guild_id=1234567890"),
    env: makeEnv(),
  });
  assert.equal(res.status, 401);
});

await test("GET forbidden without manage permission returns 403", async () => {
  mockFetch({ manageOk: false });
  const cookie = await makeCookie("42", "tok-forbidden");
  const res = await fakeApi.onRequestGet({
    request: new Request("https://67.bot.cd/api/fake?guild_id=1234567890", {
      headers: { cookie },
    }),
    env: makeEnv(),
  });
  assert.equal(res.status, 403);
});

await test("GET returns defaults when row missing", async () => {
  mockFetch();
  const cookie = await makeCookie("42", "tok-get-defaults");
  const res = await fakeApi.onRequestGet({
    request: new Request("https://67.bot.cd/api/fake?guild_id=1234567890", {
      headers: { cookie },
    }),
    env: makeEnv(),
  });
  assert.equal(res.status, 200);
  const data = await res.json();
  assert.equal(data.ok, true);
  assert.equal(data.fake.enabled, 0);
  assert.equal(data.member_count, 100);
  assert.equal(data.fake_available, true);
  assert.equal(data.fake.access, "everyone");
  assert.equal(data.fake.channel_mode, "blacklist");
  assert.equal(data.fake.cooldown, "10s");
});

await test("POST rejects invalid cooldown", async () => {
  mockFetch();
  const cookie = await makeCookie("42", "tok-bad-cd");
  const res = await fakeApi.onRequestPost({
    request: new Request("https://67.bot.cd/api/fake", {
      method: "POST",
      headers: { cookie, "content-type": "application/json" },
      body: JSON.stringify({
        guild_id: "1234567890",
        fake: { cooldown: "99d" },
      }),
    }),
    env: makeEnv(),
  });
  assert.equal(res.status, 400);
  const data = await res.json();
  assert.equal(data.error, "invalid_cooldown");
});

await test("POST rejects cross-guild channel id", async () => {
  mockFetch({
    guildChannels: [{ id: "11111111", type: 0, name: "general" }],
    guildRoles: [{ id: "22222222", name: "Admin" }],
  });
  const cookie = await makeCookie("42", "tok-cross-guild");
  const res = await fakeApi.onRequestPost({
    request: new Request("https://67.bot.cd/api/fake", {
      method: "POST",
      headers: { cookie, "content-type": "application/json" },
      body: JSON.stringify({
        guild_id: "1234567890",
        fake: {
          channels: ["99999999"],
          cooldown: "10s",
        },
      }),
    }),
    env: makeEnv(),
  });
  assert.equal(res.status, 400);
  const data = await res.json();
  assert.equal(data.error, "invalid_channel");
});

await test("POST saves settings and touches sync_meta fake", async () => {
  const calls = mockFetch({
    guildChannels: [
      { id: "11111111", type: 0, name: "announcements" },
      { id: "33333333", type: 0, name: "mod-log" },
    ],
    guildRoles: [
      { id: "22222222", name: "Owner" },
      { id: "44444444", name: "VIP" },
    ],
  });
  const cookie = await makeCookie("42", "tok-save-ok");
  const res = await fakeApi.onRequestPost({
    request: new Request("https://67.bot.cd/api/fake", {
      method: "POST",
      headers: { cookie, "content-type": "application/json" },
      body: JSON.stringify({
        guild_id: "1234567890",
        fake: {
          enabled: 1,
          access: "roles",
          allowed_roles: ["44444444"],
          channel_mode: "whitelist",
          channels: ["11111111"],
          cooldown: "30s",
          protected_roles: ["22222222"],
          log_channel_id: "33333333",
        },
      }),
    }),
    env: makeEnv(),
  });
  assert.equal(res.status, 200);
  const data = await res.json();
  assert.equal(data.ok, true);
  assert.equal(data.fake.access, "roles");
  assert.deepEqual(data.fake.allowed_roles, ["44444444"]);
  assert.equal(data.fake.channel_mode, "whitelist");
  assert.deepEqual(data.fake.channels, ["11111111"]);
  assert.equal(data.fake.cooldown, "30s");
  assert.deepEqual(data.fake.protected_roles, ["22222222"]);
  assert.equal(data.fake.log_channel_id, "33333333");

  const tursoBodies = calls
    .filter((c) => c.url.includes("turso.io"))
    .map((c) => c.init.body || "")
    .join("\n");
  assert.ok(tursoBodies.includes("fake_settings"));
  assert.ok(tursoBodies.includes("sync_meta"));
  assert.ok(tursoBodies.includes("fake"));
});

await test("POST rejects enabling at 2000 members", async () => {
  mockFetch({ memberCount: 2000 });
  const cookie = await makeCookie("42", "tok-gate-2000");
  const res = await fakeApi.onRequestPost({
    request: new Request("https://67.bot.cd/api/fake", {
      method: "POST",
      headers: { cookie, "content-type": "application/json" },
      body: JSON.stringify({ guild_id: "1234567890", fake: { enabled: 1, cooldown: "10s" } }),
    }),
    env: makeEnv(),
  });
  assert.equal(res.status, 403);
  const data = await res.json();
  assert.equal(data.error, "fake_member_limit");
  assert.match(data.message, /fewer than 2,000 members/);
});

await test("POST allows enabling at 1999 members", async () => {
  mockFetch({ memberCount: 1999 });
  const cookie = await makeCookie("42", "tok-gate-1999");
  const res = await fakeApi.onRequestPost({
    request: new Request("https://67.bot.cd/api/fake", {
      method: "POST",
      headers: { cookie, "content-type": "application/json" },
      body: JSON.stringify({ guild_id: "1234567890", fake: { enabled: 1, cooldown: "10s" } }),
    }),
    env: makeEnv(),
  });
  assert.equal(res.status, 200);
  const data = await res.json();
  assert.equal(data.fake.enabled, 1);
});

await test("POST enabling fails closed when member count unknown, disabling still saves", async () => {
  mockFetch({ memberCount: null });
  const cookie = await makeCookie("42", "tok-gate-unknown");
  const res = await fakeApi.onRequestPost({
    request: new Request("https://67.bot.cd/api/fake", {
      method: "POST",
      headers: { cookie, "content-type": "application/json" },
      body: JSON.stringify({ guild_id: "1234567890", fake: { enabled: 1, cooldown: "10s" } }),
    }),
    env: makeEnv(),
  });
  assert.equal(res.status, 502);
  assert.equal((await res.json()).error, "member_count_unavailable");

  mockFetch({ memberCount: null });
  const res2 = await fakeApi.onRequestPost({
    request: new Request("https://67.bot.cd/api/fake", {
      method: "POST",
      headers: { cookie, "content-type": "application/json" },
      body: JSON.stringify({ guild_id: "1234567890", fake: { enabled: 0, cooldown: "10s" } }),
    }),
    env: makeEnv(),
  });
  assert.equal(res2.status, 200);
  assert.equal((await res2.json()).fake.enabled, 0);
});

await test("GET reports fake unavailable at 2000+ members", async () => {
  mockFetch({ memberCount: 2500, tursoRows: { toggle: 1 } });
  const cookie = await makeCookie("42", "tok-gate-get");
  const res = await fakeApi.onRequestGet({
    request: new Request("https://67.bot.cd/api/fake?guild_id=1234567890", {
      headers: { cookie },
    }),
    env: makeEnv(),
  });
  assert.equal(res.status, 200);
  const data = await res.json();
  assert.equal(data.member_count, 2500);
  assert.equal(data.fake_available, false);
});

console.log(`ALL PASS (${passed} tests)`);
