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

async function hmac(secret, data) {
  const key = await crypto.subtle.importKey(
    "raw",
    encoder.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"]
  );
  const sig = await crypto.subtle.sign("HMAC", key, encoder.encode(data));
  return btoa(String.fromCharCode(...new Uint8Array(sig)))
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
}

export async function sealSession(secret, payload, ttlMs = 7 * 24 * 60 * 60 * 1000) {
  if (!hasValidSecret(secret)) throw new Error("SESSION_SECRET not configured");
  const wrapped = { ...payload, exp: Date.now() + ttlMs };
  const body = btoa(unescape(encodeURIComponent(JSON.stringify(wrapped))))
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
  const sig = await hmac(secret, body);
  return `${body}.${sig}`;
}

export async function openSession(secret, token) {
  if (!hasValidSecret(secret)) return null;
  if (!token || !token.includes(".")) return null;
  const [body, sig] = token.split(".");
  const expect = await hmac(secret, body);
  if (!timingSafeEqualStr(sig, expect)) return null;
  try {
    const json = decodeURIComponent(
      escape(atob(body.replace(/-/g, "+").replace(/_/g, "/")))
    );
    const data = JSON.parse(json);
    // Sessions sealed before exp existed are rejected: everyone logs in once.
    if (typeof data.exp !== "number" || Date.now() >= data.exp) return null;
    return data;
  } catch {
    return null;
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
    if (p.slice(0, i) === name) return decodeURIComponent(p.slice(i + 1));
  }
  return null;
}
