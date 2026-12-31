import assert from "node:assert/strict";
import { sealSession } from "../site/functions/_lib/session.js";
import * as counterfeitApi from "../site/functions/api/counterfeit.js";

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

function mockFetch({ manageOk = true, guildChannels = [], guildRoles = [], tursoRows = {} } = {}) {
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
        if (sql.includes("FROM counterfeit_settings")) {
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
  const res = await counterfeitApi.onRequestGet({
    request: new Request("https://67.bot.cd/api/counterfeit?guild_id=1234567890"),
    env: makeEnv(),
  });
  assert.equal(res.status, 401);
});

await test("GET forbidden without manage permission returns 403", async () => {
  mockFetch({ manageOk: false });
  const cookie = await makeCookie("42", "tok-forbidden");
  const res = await counterfeitApi.onRequestGet({
    request: new Request("https://67.bot.cd/api/counterfeit?guild_id=1234567890", {
      headers: { cookie },
    }),
    env: makeEnv(),
  });
  assert.equal(res.status, 403);
});

await test("GET returns defaults when row missing", async () => {
  mockFetch();
  const cookie = await makeCookie("42", "tok-get-defaults");
  const res = await counterfeitApi.onRequestGet({
    request: new Request("https://67.bot.cd/api/counterfeit?guild_id=1234567890", {
      headers: { cookie },
    }),
    env: makeEnv(),
  });
  assert.equal(res.status, 200);
  const data = await res.json();
  assert.equal(data.ok, true);
  assert.equal(data.counterfeit.enabled, 1);
  assert.equal(data.counterfeit.access, "everyone");
  assert.equal(data.counterfeit.channel_mode, "blacklist");
  assert.equal(data.counterfeit.cooldown, "10s");
});

await test("POST rejects invalid cooldown", async () => {
  mockFetch();
  const cookie = await makeCookie("42", "tok-bad-cd");
  const res = await counterfeitApi.onRequestPost({
    request: new Request("https://67.bot.cd/api/counterfeit", {
      method: "POST",
      headers: { cookie, "content-type": "application/json" },
      body: JSON.stringify({
        guild_id: "1234567890",
        counterfeit: { cooldown: "99d" },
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
  const res = await counterfeitApi.onRequestPost({
    request: new Request("https://67.bot.cd/api/counterfeit", {
      method: "POST",
      headers: { cookie, "content-type": "application/json" },
      body: JSON.stringify({
        guild_id: "1234567890",
        counterfeit: {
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

await test("POST saves settings and touches sync_meta counterfeit", async () => {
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
  const res = await counterfeitApi.onRequestPost({
    request: new Request("https://67.bot.cd/api/counterfeit", {
      method: "POST",
      headers: { cookie, "content-type": "application/json" },
      body: JSON.stringify({
        guild_id: "1234567890",
        counterfeit: {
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
  assert.equal(data.counterfeit.access, "roles");
  assert.deepEqual(data.counterfeit.allowed_roles, ["44444444"]);
  assert.equal(data.counterfeit.channel_mode, "whitelist");
  assert.deepEqual(data.counterfeit.channels, ["11111111"]);
  assert.equal(data.counterfeit.cooldown, "30s");
  assert.deepEqual(data.counterfeit.protected_roles, ["22222222"]);
  assert.equal(data.counterfeit.log_channel_id, "33333333");

  const tursoBodies = calls
    .filter((c) => c.url.includes("turso.io"))
    .map((c) => c.init.body || "")
    .join("\n");
  assert.ok(tursoBodies.includes("counterfeit_settings"));
  assert.ok(tursoBodies.includes("sync_meta"));
  assert.ok(tursoBodies.includes("counterfeit"));
});

console.log(`ALL PASS (${passed} tests)`);
