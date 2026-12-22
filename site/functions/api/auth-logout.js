import { clearSessionCookie, isSameOriginRequest } from "../_lib/session.js";

// POST only + same-origin (same logout-CSRF guard as /api/me?go=logout):
// a GET here could be triggered cross-site by an <img> tag.
export async function onRequestPost(context) {
  if (!isSameOriginRequest(context.request)) {
    return new Response("Forbidden", {
      status: 403,
      headers: { "cache-control": "no-store" },
    });
  }
  const appUrl = (context.env.APP_URL || "").replace(/\/$/, "") || "";
  return new Response(null, {
    status: 302,
    headers: {
      Location: `${appUrl}/`,
      "Set-Cookie": clearSessionCookie(),
      "cache-control": "no-store",
    },
  });
}
