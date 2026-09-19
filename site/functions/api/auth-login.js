export async function onRequestGet(context) {
  const { env } = context;
  const clientId = env.DISCORD_CLIENT_ID;
  const appUrl = (env.APP_URL || "").replace(/\/$/, "");
  if (!clientId || !appUrl) {
    return new Response("Missing DISCORD_CLIENT_ID or APP_URL", { status: 500 });
  }

  const redirectUri = `${appUrl}/api/auth-callback`;
  const params = new URLSearchParams({
    client_id: clientId,
    response_type: "code",
    scope: "identify guilds",
    redirect_uri: redirectUri,
  });

  return Response.redirect(
    `https://discord.com/api/oauth2/authorize?${params}`,
    302
  );
}
