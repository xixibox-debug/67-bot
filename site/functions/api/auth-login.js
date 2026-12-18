export async function onRequestGet(context) {
  const { env } = context;
  const clientId = env.DISCORD_CLIENT_ID;
  const appUrl = (env.APP_URL || "").replace(/\/$/, "");
  if (!clientId || !appUrl) {
    return new Response("Missing DISCORD_CLIENT_ID or APP_URL", { status: 500 });
  }

  const redirectUri = `${appUrl}/api/auth-callback`;
  const stateBytes = crypto.getRandomValues(new Uint8Array(16));
  const state = [...stateBytes]
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
  const params = new URLSearchParams({
    client_id: clientId,
    response_type: "code",
    scope: "identify guilds",
    redirect_uri: redirectUri,
    state,
  });

  return new Response(null, {
    status: 302,
    headers: {
      Location: `https://discord.com/api/oauth2/authorize?${params}`,
      "Set-Cookie": `oauth_state=${state}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=300`,
    },
  });
}
