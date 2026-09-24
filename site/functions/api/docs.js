import { getCookie, openSession } from "../_lib/session.js";

const OWNER_ID = "936410788242001970";
const MAX_PINS = 5;
const KV_KEY = "docs_posts";

const SEED = [
  {
    id: "tos",
    title: "Terms of Service",
    body: `# Terms of Service\n\n**Last updated:** 24 September 2026\n\nWelcome to **67 Bot** (\"67\", \"we\", \"us\"). By inviting the bot, using our website (including 67.bot.cd), or interacting with 67 features, you agree to these Terms.\n\n## 1. Service\n67 provides Discord server tools such as moderation helpers, levels, streaks, economy, music/voice helpers, settings, and related web dashboard features. Features may change, break, or be removed without notice.\n\n## 2. Eligibility\nYou must comply with Discord's Terms of Service and Community Guidelines. You are responsible for how the bot is used in servers you control.\n\n## 3. Acceptable use\nYou agree **not** to:\n- Use 67 to spam, harass, scam, or impersonate others in a harmful way\n- Attempt to abuse APIs, bypass rate limits, or disrupt the service\n- Use the bot for illegal activity\n- Share credentials, tokens, or private server data publicly through our tools\n\nWe may restrict features or access when abuse is detected.\n\n## 4. Data\nWe process data needed to run the bot (for example guild IDs, channel IDs, user IDs for levels/warns/settings). See the **Privacy Policy** for details.\n\n## 5. No warranty\n67 is provided **as is**. We do not guarantee uptime, accuracy of AI replies, music playback quality, or that features will always work on free hosting.\n\n## 6. Limitation of liability\nTo the maximum extent allowed by law, we are not liable for indirect damages, lost data, moderation mistakes made by server staff using the bot, or third-party services (Discord, hosting, AI providers, Lavalink nodes).\n\n## 7. AI features\n67+AI may produce incorrect or inappropriate text. Always verify important information. Do not rely on AI for legal, medical, or financial advice.\n\n## 8. Changes\nWe may update these Terms. Continued use after changes means you accept the updated Terms.\n\n## 9. Contact\nFor questions about these Terms, contact the bot owner through the support channels published on the 67 website or Discord application page.\n",
    pinned: true,
    pin_order: 0,
    updated_at: 0,
    created_at: 0,
  },
  {
    id: "privacy",
    title: "Privacy Policy",
    body: `# Privacy Policy\n\n**Last updated:** 24 September 2026\n\nThis Privacy Policy explains what information **67 Bot** (\"67\", \"we\", \"us\") processes when you use the Discord bot and related website.\n\n## 1. Who we are\n67 is a Discord application and companion website used to manage and entertain Discord servers.\n\n## 2. Data we process\nDepending on enabled features, we may store:\n- **Discord identifiers:** guild (server) IDs, channel IDs, role IDs, user IDs\n- **Feature settings:** toggles, welcome text, level roles, auto-mute words, warn settings, etc.\n- **Gameplay/progress:** XP/levels, economy balances, streaks\n- **Moderation records:** warns and related metadata when dashboard logging is enabled\n- **Operational logs:** limited status heartbeats and error logs for reliability\n- **Website login:** Discord OAuth identity (user ID, username, avatar) in a signed session cookie when you log in to the dashboard\n\nWe do **not** intentionally collect payment card numbers. We do not sell personal data.\n\n## 3. Why we process data\n- Provide bot features you enable\n- Remember configuration per server\n- Show dashboard and status information\n- Prevent abuse and debug failures\n\n## 4. Where data is stored\nData may be stored on the host running the bot (for example SQLite), optional cloud database sync (for example Turso) if configured, and Cloudflare KV for website status/docs. Third parties such as Discord, hosting providers, and AI APIs process data under their own policies when features call them.\n\n## 5. Sharing\nWe share data only as needed to operate the service (Discord API, hosting, optional AI/search providers you enable via keys). We do not sell data to advertisers.\n\n## 6. Retention\nData is kept while the bot remains in a server or while needed for the feature. Removing the bot does not always auto-wipe historical rows; contact the owner if you need deletion help for a specific guild.\n\n## 7. Your choices\nServer admins control most features via **/settings**. You can log out of the website anytime. You may request deletion of website session data by logging out and clearing cookies.\n\n## 8. Children\n67 is not directed at children under 13. Use must comply with Discord's age requirements.\n\n## 9. Changes\nWe may update this Policy. Continued use means you accept the updated Policy.\n\n## 10. Contact\nPrivacy questions can be sent to the bot owner via the support channels listed on the 67 website.\n",
    pinned: true,
    pin_order: 1,
    updated_at: 0,
    created_at: 0,
  },
];

function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "content-type": "application/json; charset=utf-8" },
  });
}

async function requireOwner(request, env) {
  const raw = getCookie(request, "session");
  const session = await openSession(env.SESSION_SECRET || "", raw);
  if (!session || String(session.id) !== OWNER_ID) return null;
  return session;
}

function sortDocs(list) {
  return list.slice().sort((a, b) => {
    const ap = a.pinned ? 1 : 0;
    const bp = b.pinned ? 1 : 0;
    if (ap !== bp) return bp - ap;
    if (a.pinned && b.pinned) return (a.pin_order ?? 0) - (b.pin_order ?? 0);
    return (b.updated_at || 0) - (a.updated_at || 0);
  });
}

async function loadDocs(env) {
  if (!env.STATUS_KV) return { list: [], error: "no_kv" };
  const raw = await env.STATUS_KV.get(KV_KEY);
  let list = raw ? JSON.parse(raw) : [];
  if (!list.length) {
    const now = Date.now();
    list = SEED.map((d, i) => ({
      ...d,
      created_at: now,
      updated_at: now,
      pin_order: i,
    }));
    await env.STATUS_KV.put(KV_KEY, JSON.stringify(list));
  }
  return { list: sortDocs(list) };
}

async function saveDocs(env, list) {
  await env.STATUS_KV.put(KV_KEY, JSON.stringify(list));
}

export async function onRequestGet(context) {
  const { env } = context;
  const { list, error } = await loadDocs(env);
  if (error) return json({ ok: true, docs: [], error }, 200);
  return json({ ok: true, docs: list });
}

export async function onRequestPost(context) {
  const { request, env } = context;
  if (!env.STATUS_KV) return json({ ok: false, error: "no_kv" }, 500);
  const owner = await requireOwner(request, env);
  if (!owner) return json({ ok: false, error: "forbidden" }, 403);

  let body;
  try {
    body = await request.json();
  } catch {
    return json({ ok: false, error: "bad_json" }, 400);
  }

  const action = body.action;
  const { list } = await loadDocs(env);
  const now = Date.now();

  if (action === "create") {
    const title = String(body.title || "").trim().slice(0, 200);
    const content = String(body.body || "").trim().slice(0, 50000);
    if (!title || !content) return json({ ok: false, error: "missing_fields" }, 400);
    const item = {
      id: `${now}-${Math.random().toString(36).slice(2, 8)}`,
      title,
      body: content,
      pinned: false,
      pin_order: 99,
      created_at: now,
      updated_at: now,
    };
    list.unshift(item);
    await saveDocs(env, list);
    return json({ ok: true, docs: sortDocs(list) });
  }

  if (action === "update") {
    const id = String(body.id || "");
    const idx = list.findIndex((d) => d.id === id);
    if (idx < 0) return json({ ok: false, error: "not_found" }, 404);
    if (body.title != null) list[idx].title = String(body.title).trim().slice(0, 200);
    if (body.body != null) list[idx].body = String(body.body).trim().slice(0, 50000);
    list[idx].updated_at = now;
    await saveDocs(env, list);
    return json({ ok: true, docs: sortDocs(list) });
  }

  if (action === "delete") {
    const id = String(body.id || "");
    const next = list.filter((d) => d.id !== id);
    await saveDocs(env, next);
    return json({ ok: true, docs: sortDocs(next) });
  }

  if (action === "pin") {
    const id = String(body.id || "");
    const idx = list.findIndex((d) => d.id === id);
    if (idx < 0) return json({ ok: false, error: "not_found" }, 404);
    const want = !!body.pinned;
    if (want) {
      const pinnedCount = list.filter((d) => d.pinned).length;
      if (!list[idx].pinned && pinnedCount >= MAX_PINS) {
        return json({ ok: false, error: "max_pins" }, 400);
      }
      list[idx].pinned = true;
      list[idx].pin_order =
        typeof body.pin_order === "number" ? body.pin_order : pinnedCount;
    } else {
      list[idx].pinned = false;
      list[idx].pin_order = 99;
    }
    list[idx].updated_at = now;
    await saveDocs(env, list);
    return json({ ok: true, docs: sortDocs(list) });
  }

  return json({ ok: false, error: "unknown_action" }, 400);
}
