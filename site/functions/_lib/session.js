const encoder = new TextEncoder();

// Fail-closed: a missing/short SESSION_SECRET must never silently sign or
// verify sessions (empty-string HMAC would let anyone forge a session).
export function hasValidSecret(secret) {
  return typeof secret === "string" && secret.length >= 32;
}

export function timingSafeEqualStr(a, b) {
  const ba = encoder.encode(String(a ?? ""));
  const bb = encoder.encode(String(b ?? ""));
  if (ba.byteLength !== bb.byteLength) return false;
  if (crypto.subtle.timingSafeEqual) {
    return crypto.subtle.timingSafeEqual(ba, bb);
  }
  let diff = 0;
  for (let i = 0; i < ba.byteLength; i++) diff |= ba[i] ^ bb[i];
  return diff === 0;
}

// ---------------------------------------------------------------------------
// Session v2: AES-256-GCM 加密（舊版只是 base64+HMAC，cookie 值可被直接解讀，
// 裡面含 Discord access_token）。HKDF-SHA256 從 SESSION_SECRET 派 key，
// info 帶版本字串，未來可輪替。GCM 自帶完整性，不需另加 HMAC。
// 部署即所有 v1 session 失效（一次性重登）：舊格式一律拒絕，不留明文讀取路徑。
// ---------------------------------------------------------------------------

async function sessionKey(secret) {
  const ikm = await crypto.subtle.importKey(
    "raw",
    encoder.encode(secret),
    "HKDF",
    false,
    ["deriveKey"]
  );
  return crypto.subtle.deriveKey(
    { name: "HKDF", hash: "SHA-256", salt: new Uint8Array(0), info: encoder.encode("67bot-session-v2") },
    ikm,
    { name: "AES-GCM", length: 256 },
    false,
    ["encrypt", "decrypt"]
  );
}

const b64url = (buf) =>
  btoa(String.fromCharCode(...new Uint8Array(buf)))
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");

const unb64url = (s) =>
  Uint8Array.from(atob(s.replace(/-/g, "+").replace(/_/g, "/")), (c) =>
    c.charCodeAt(0)
  );

export async function sealSession(secret, payload, ttlMs = 7 * 24 * 60 * 60 * 1000) {
  if (!hasValidSecret(secret)) throw new Error("SESSION_SECRET not configured");
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const wrapped = { ...payload, exp: Date.now() + ttlMs };
  const ct = await crypto.subtle.encrypt(
    { name: "AES-GCM", iv },
    await sessionKey(secret),
    encoder.encode(JSON.stringify(wrapped))
  );
  return `v2.${b64url(iv)}.${b64url(ct)}`;
}

export async function openSession(secret, token) {
  if (!hasValidSecret(secret)) return null;
  if (!token) return null;
  const parts = token.split(".");
  if (parts.length !== 3 || parts[0] !== "v2") return null; // 舊格式 / 壞格式：重登
  try {
    const pt = await crypto.subtle.decrypt(
      { name: "AES-GCM", iv: unb64url(parts[1]) },
      await sessionKey(secret),
      unb64url(parts[2])
    );
    const data = JSON.parse(new TextDecoder().decode(pt));
    if (!data || typeof data !== "object" || Array.isArray(data)) return null;
    if (typeof data.exp !== "number" || Date.now() >= data.exp) return null;
    return data;
  } catch {
    return null; // 竄改 / 壞 key / 壞格式：fail-closed
  }
}

export function sessionCookie(value, maxAge = 60 * 60 * 24 * 7) {
  return [
    `session=${value}`,
    "Path=/",
    "HttpOnly",
    "Secure",
    "SameSite=Lax",
    `Max-Age=${maxAge}`,
  ].join("; ");
}

export function clearSessionCookie() {
  return [
    "session=",
    "Path=/",
    "HttpOnly",
    "Secure",
    "SameSite=Lax",
    "Max-Age=0",
    "Expires=Thu, 01 Jan 1970 00:00:00 GMT",
  ].join("; ");
}

export function getCookie(request, name) {
  const raw = request.headers.get("Cookie") || "";
  for (const part of raw.split(";")) {
    const p = part.trim();
    const i = p.indexOf("=");
    if (i === -1) continue;
    if (p.slice(0, i) === name) {
      const value = p.slice(i + 1);
      try {
        return decodeURIComponent(value);
      } catch {
        // Malformed %-encoding in a client-supplied cookie must not 500
        // every endpoint that reads it; return the raw value and let the
        // caller's own validation (session open / state compare) reject it.
        return value;
      }
    }
  }
  return null;
}

/** CSRF guard for state-changing POSTs authenticated by cookie (logout):
 *  reject when Origin is present and cross-origin, or Sec-Fetch-Site says
 *  cross-site. Same-origin form/fetch sends a matching Origin; non-browser
 *  clients send neither header and are unaffected. */
export function isSameOriginRequest(request) {
  const origin = request.headers.get("Origin");
  if (origin) {
    try {
      return new URL(origin).origin === new URL(request.url).origin;
    } catch {
      return false;
    }
  }
  const site = request.headers.get("Sec-Fetch-Site");
  return !site || site === "same-origin" || site === "none";
}
