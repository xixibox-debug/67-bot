import { getCookie, openSession } from "../_lib/session.js";

export async function onRequestGet(context) {
  const { request, env } = context;
  const raw = getCookie(request, "session");
  const session = await openSession(env.SESSION_SECRET || "", raw);
  if (!session || !session.id) {
    return new Response(JSON.stringify({ loggedIn: false }), {
      headers: { "content-type": "application/json" },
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
    { headers: { "content-type": "application/json" } }
  );
}
