const MANAGE_GUILD = 0x20n;
const ADMIN = 0x8n;

/**
 * Server-side per-guild authorization: re-verifies against Discord
 * (/users/@me/guilds) with the user's session access_token.
 * Passes for the guild owner, or when the user's permission bitfield
 * includes ADMINISTRATOR (0x8) or MANAGE_GUILD (0x20).
 * Returns false when Discord rejects the token or the guild is absent.
 */
export async function userCanManageGuild(accessToken, guildId) {
  const res = await fetch("https://discord.com/api/users/@me/guilds", {
    headers: { Authorization: `Bearer ${accessToken}` },
  });
  if (!res.ok) return false;
  const guilds = await res.json();
  const g = (Array.isArray(guilds) ? guilds : []).find(
    (x) => String(x.id) === String(guildId)
  );
  if (!g) return false;
  if (g.owner) return true;
  const perms = BigInt(g.permissions || "0");
  return (perms & ADMIN) === ADMIN || (perms & MANAGE_GUILD) === MANAGE_GUILD;
}
