/** Discord access_token 過期處理：優先用 refresh_token 換新 token。
 *  回傳 { token, refreshed }：
 *  - token 還在效期內 → { token: 現值, refreshed: null }
 *  - 過期但 refresh 成功 → { token: 新 token, refreshed: {新 session 欄位} }
 *  - 過期且無法 refresh（無 refresh_token / invalid_grant）→ { token: null, refreshed: null }
 *    （呼叫端回 401 token_expired，前端導向 /api/me?go=login 重新登入）
 */
export async function getValidAccessToken(env, session) {
  if (!session) return { token: null, refreshed: null };
  if (
    !session.token_exp ||
    Date.now() < Number(session.token_exp) - 60000
  ) {
    return { token: session.access_token, refreshed: null };
  }
  if (!session.refresh_token) return { token: null, refreshed: null };
  let res;
  try {
    res = await fetch("https://discord.com/api/oauth2/token", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        client_id: env.DISCORD_CLIENT_ID,
        client_secret: env.DISCORD_CLIENT_SECRET,
        grant_type: "refresh_token",
        refresh_token: session.refresh_token,
      }),
    });
  } catch {
    return { token: null, refreshed: null };
  }
  if (!res.ok) return { token: null, refreshed: null }; // invalid_grant → 401 重登
  const j = await res.json().catch(() => null);
  if (!j || !j.access_token) return { token: null, refreshed: null };
  return {
    token: j.access_token,
    refreshed: {
      access_token: j.access_token,
      refresh_token: j.refresh_token || session.refresh_token,
      token_exp: Date.now() + (Number(j.expires_in) || 604800) * 1000,
    },
  };
}
