export async function onRequestGet(context) {
  const url = new URL(context.request.url);
  return new Response(
    JSON.stringify(
      {
        hit: true,
        hasCode: !!url.searchParams.get("code"),
        error: url.searchParams.get("error"),
        appUrl: context.env.APP_URL || null,
        hasClientId: !!context.env.DISCORD_CLIENT_ID,
        hasSecret: !!context.env.DISCORD_CLIENT_SECRET,
        hasSessionSecret: !!context.env.SESSION_SECRET,
      },
      null,
      2
    ),
    { headers: { "content-type": "application/json; charset=utf-8" } }
  );
}
