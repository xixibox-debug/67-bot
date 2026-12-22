import {
  sealSession,
  sessionCookie,
  getCookie,
  openSession,
  clearSessionCookie,
  timingSafeEqualStr,
  isSameOriginRequest,
} from "../_lib/session.js";

// Every response here is auth state or carries Set-Cookie: never cacheable.
const NO_STORE = { "cache-control": "no-store" };

function appUrl(env, request) {
  const fromEnv = (env.APP_URL || "").replace(/\/$/, "");
  if (fromEnv) return fromEnv;
  const u = new URL(request.url);
  return `${u.protocol}//${u.host}`;
}

function redirect(location, extraHeaders = {}) {
  return new Response(null, {
    status: 302,
    headers: { Location: location, ...NO_STORE, ...extraHeaders },
  });
}

function plainError(message, status) {
  return new Response(message, { status, headers: { ...NO_STORE } });
}

export async function onRequestPost(context) {
  const { request, env } = context;
  const url = new URL(request.url);
  const base = appUrl(env, request);

  // —— 登出（POST only + same-origin：GET 登出可被 <img> CSRF 觸發）——
  if (url.searchParams.get("go") === "logout") {
    if (!isSameOriginRequest(request)) {
      return plainError("Forbidden", 403);
    }
    return redirect(`${base}/`, { "Set-Cookie": clearSessionCookie() });
  }
  return plainError("Method Not Allowed", 405);
}

export async function onRequestGet(context) {
  const { request, env } = context;
  const url = new URL(request.url);
  const code = url.searchParams.get("code");
  const err = url.searchParams.get("error");
  const go = url.searchParams.get("go");
  const base = appUrl(env, request);
  const redirectUri = `${base}/api/me`; // Discord Redirect 必須完全一致

  // —— 登出已改 POST（見 onRequestPost）；GET 不再清 session ——
  if (go === "logout") {
    return plainError("Method Not Allowed", 405);
  }

  // —— 開始登入：導向 Discord ——
  if (go === "login") {
    if (!env.DISCORD_CLIENT_ID) {
      return plainError("Login not configured", 500);
    }
    const stateBytes = crypto.getRandomValues(new Uint8Array(16));
    const state = [...stateBytes]
      .map((b) => b.toString(16).padStart(2, "0"))
      .join("");
    const params = new URLSearchParams({
      client_id: env.DISCORD_CLIENT_ID,
      response_type: "code",
      scope: "identify guilds",
      redirect_uri: redirectUri,
      state,
    });
    return redirect(`https://discord.com/api/oauth2/authorize?${params}`, {
      "Set-Cookie": `oauth_state=${state}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=300`,
    });
  }

  // —— Discord 拒絕 ——
  if (err) {
    return redirect(`${base}/?login=denied`);
  }

  // —— OAuth callback（有 code）——
  if (code) {
    const state = url.searchParams.get("state") || "";
    const cookieState = getCookie(request, "oauth_state") || "";
    if (!state || !cookieState || !timingSafeEqualStr(state, cookieState)) {
      return plainError("Invalid OAuth state", 400);
    }
    if (!env.DISCORD_CLIENT_ID || !env.DISCORD_CLIENT_SECRET || !env.SESSION_SECRET) {
      return plainError("Login not configured", 500);
    }

    const body = new URLSearchParams({
      client_id: env.DISCORD_CLIENT_ID,
      client_secret: env.DISCORD_CLIENT_SECRET,
      grant_type: "authorization_code",
      code,
      redirect_uri: redirectUri,
    });

    const tokenRes = await fetch("https://discord.com/api/oauth2/token", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body,
    });
    if (!tokenRes.ok) {
      // Do not echo Discord's error body to the client.
      return plainError("Token exchange failed", 400);
    }
    const tokenJson = await tokenRes.json().catch(() => null);
    const accessToken =
      tokenJson && typeof tokenJson === "object" ? tokenJson.access_token : null;
    if (!accessToken) return plainError("Token exchange failed", 400);

    const meRes = await fetch("https://discord.com/api/users/@me", {
      headers: { Authorization: `Bearer ${accessToken}` },
    });
    if (!meRes.ok) return plainError("Failed to fetch user", 400);
    const me = await meRes.json().catch(() => null);
    if (!me || typeof me !== "object" || !me.id) {
      return plainError("Failed to fetch user", 400);
    }

    const session = await sealSession(env.SESSION_SECRET, {
      id: me.id,
      username: me.username,
      global_name: me.global_name || me.username,
      avatar: me.avatar,
      access_token: accessToken,
      refresh_token: tokenJson.refresh_token || null,
      token_exp: Date.now() + (Number(tokenJson.expires_in) || 604800) * 1000,
      at: Date.now(),
    });

    const headers = new Headers({ Location: `${base}/dashboard`, ...NO_STORE });
    headers.append("Set-Cookie", sessionCookie(session));
    headers.append(
      "Set-Cookie",
      "oauth_state=; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=0"
    );
    return new Response(null, { status: 302, headers });
  }

  // —— 一般查詢：目前登入狀態（JSON）——
  const raw = getCookie(request, "session");
  const session = await openSession(env.SESSION_SECRET, raw);
  if (!session || !session.id) {
    return new Response(JSON.stringify({ loggedIn: false }), {
      headers: { "content-type": "application/json", ...NO_STORE },
    });
  }
  return new Response(
    JSON.stringify({
      loggedIn: true,
      id: session.id,
      username: session.username,
      global_name: session.global_name,
      avatar: session.avatar,
    }),
    { headers: { "content-type": "application/json", ...NO_STORE } }
  );
}
