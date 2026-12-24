/**
 * Pages Functions middleware (runs for /api/* per _routes.json).
 *
 * 1) CSRF Origin check on state-changing requests. The session
 *    cookie is SameSite=Lax, which already withholds it from
 *    cross-site POSTs in modern browsers; this is defense in depth
 *    for the cookie-authenticated dashboard APIs:
 *    - Origin header present -> must match the request origin
 *      exactly ("null" and any cross-site origin are rejected).
 *    - Origin absent but Sec-Fetch-Site present -> must be
 *      same-origin (or "none", e.g. a typed navigation).
 *    - Both absent -> allowed: non-browser clients cannot ride a
 *      victim's ambient cookie, and every modern browser sends
 *      Origin on POST fetches/forms.
 *    Bot-to-server endpoints authenticated by a shared secret
 *    rather than the session cookie are exempt, since the bot
 *    sends no Origin: /api/heartbeat and /api/health (POST,
 *    body secret) and /api/dashboard-sync (GET, Bearer secret —
 *    listed explicitly so a future POST there stays exempt) and
 *    /api/image-queue (Bearer secret, bot + Muse queue bridge).
 *
 * 2) Security headers on API responses (_headers only covers
 *    static assets, not Functions responses).
 */

const CSRF_EXEMPT_PATHS = new Set([
  "/api/heartbeat",
  "/api/health",
  "/api/dashboard-sync",
  "/api/image-queue",
]);

const STATE_CHANGING_METHODS = new Set(["POST", "PUT", "PATCH", "DELETE"]);

export function csrfOriginError(request) {
  if (!STATE_CHANGING_METHODS.has(request.method)) return null;
  const url = new URL(request.url);
  if (CSRF_EXEMPT_PATHS.has(url.pathname)) return null;

  const origin = request.headers.get("origin");
  if (origin) {
    let originUrl;
    try {
      originUrl = new URL(origin);
    } catch (_) {
      return "csrf_origin_mismatch";
    }
    if (originUrl.origin !== url.origin) return "csrf_origin_mismatch";
    return null;
  }

  const fetchSite = (request.headers.get("sec-fetch-site") || "")
    .trim()
    .toLowerCase();
  if (fetchSite && fetchSite !== "same-origin" && fetchSite !== "none") {
    return "csrf_origin_mismatch";
  }
  return null;
}

export async function onRequest(context) {
  const csrfError = csrfOriginError(context.request);
  if (csrfError) {
    return new Response(
      JSON.stringify({
        error: csrfError,
        message: "Cross-site request rejected",
      }),
      {
        status: 403,
        headers: {
          "content-type": "application/json",
          "cache-control": "no-store",
          "x-content-type-options": "nosniff",
        },
      }
    );
  }

  const response = await context.next();
  // Mutate in place (the documented Pages middleware pattern):
  // rebuilding the Response from copied Headers can merge multiple
  // Set-Cookie headers into one, which would break the OAuth
  // callback's session + oauth_state cookies.
  if (!response.headers.has("x-content-type-options")) {
    response.headers.set("x-content-type-options", "nosniff");
  }
  if (!response.headers.has("referrer-policy")) {
    response.headers.set("referrer-policy", "strict-origin-when-cross-origin");
  }
  if (!response.headers.has("x-frame-options")) {
    response.headers.set("x-frame-options", "DENY");
  }
  return response;
}
