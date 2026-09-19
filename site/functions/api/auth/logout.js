import { clearSessionCookie } from "../../_lib/session.js";

export async function onRequestGet(context) {
  const appUrl = (context.env.APP_URL || "").replace(/\/$/, "") || "";
  return new Response(null, {
    status: 302,
    headers: {
      Location: `${appUrl}/`,
      "Set-Cookie": clearSessionCookie(),
    },
  });
}
