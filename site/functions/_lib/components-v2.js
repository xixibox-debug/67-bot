/**
 * Shared validation for user-supplied Components V2 message definitions
 * (streaks_settings.notify_components / levelup.message_components).
 *
 * Mirrors the bot-side renderer rules in main.py (build_custom_announce_view):
 * same whitelist, same limits. Keep the two implementations in sync.
 * The stored format is a JSON array of raw Discord Components V2 component
 * objects (the shape visual builders like Discoflow export).
 *
 * There is exactly one V2 message per feature: the definition columns are
 * the source of truth. The legacy plain-text columns
 * (streaks_settings.notify_message / levelup.message) survive only as
 * schema/rollback/migration source — the dashboard API never writes them,
 * and an absent/invalid saved definition resolves to the default layout
 * wrapping the legacy text (or the feature default) instead of "off".
 */

export const CV2_MAX_BYTES = 32768;
const CV2_MAX_COMPONENTS = 40;
const CV2_MAX_TEXT = 4000;
const CV2_MAX_LABEL = 80;
const CV2_MAX_DESC = 1024;

// Dynamic avatar support (keep in sync with main.py): a media url may be
// exactly "{user.avatar}" (the bot substitutes the member's display avatar
// URL at render time), and a Container accent_color may be the string
// "avatar" (the bot resolves it to the avatar average color at render time).
const CV2_AVATAR_URL_TOKEN = "{user.avatar}";
const CV2_AVATAR_ACCENT = "avatar";

const T_ACTION_ROW = 1;
const T_BUTTON = 2;
const T_SECTION = 9;
const T_TEXT = 10;
const T_THUMBNAIL = 11;
const T_GALLERY = 12;
const T_SEPARATOR = 14;
const T_CONTAINER = 17;

const TOP_TYPES = new Set([
  T_CONTAINER,
  T_TEXT,
  T_SEPARATOR,
  T_SECTION,
  T_GALLERY,
  T_ACTION_ROW,
]);
const CONTAINER_TYPES = new Set([
  T_TEXT,
  T_SEPARATOR,
  T_SECTION,
  T_GALLERY,
  T_ACTION_ROW,
]);

function isObj(v) {
  return v !== null && typeof v === "object" && !Array.isArray(v);
}
function isInt(v) {
  return typeof v === "number" && Number.isInteger(v);
}

function mediaUrl(node) {
  if (!isObj(node.media)) return null;
  const url = node.media.url;
  if (typeof url !== "string" || !url) return null;
  if (url === CV2_AVATAR_URL_TOKEN) return url;
  if (
    url.startsWith("https://") ||
    url.startsWith("http://") ||
    url.startsWith("attachment://")
  ) {
    return url;
  }
  return null;
}

class Cv2Check {
  constructor() {
    this.count = 0;
  }
  take(node) {
    if (!isObj(node)) throw new Error("component is not an object");
    this.count += 1;
    if (this.count > CV2_MAX_COMPONENTS)
      throw new Error("too many components (max 40)");
    if (!isInt(node.type)) throw new Error("component type missing");
  }
  text(node) {
    if (typeof node.content !== "string")
      throw new Error("TextDisplay content missing");
    if (node.content.length > CV2_MAX_TEXT)
      throw new Error("TextDisplay content too long (max 4000)");
  }
  desc(node) {
    if (node.description === undefined || node.description === null) return;
    if (typeof node.description !== "string")
      throw new Error("description is not a string");
    if (node.description.length > CV2_MAX_DESC)
      throw new Error("description too long (max 1024)");
  }
  any(node) {
    this.take(node);
    switch (node.type) {
      case T_TEXT:
        this.text(node);
        return;
      case T_SEPARATOR:
        this.separator(node);
        return;
      case T_CONTAINER:
        this.container(node);
        return;
      case T_SECTION:
        this.section(node);
        return;
      case T_GALLERY:
        this.gallery(node);
        return;
      case T_ACTION_ROW:
        this.actionRow(node);
        return;
      default:
        throw new Error("component type " + node.type + " is not allowed here");
    }
  }
  separator(node) {
    if (node.divider !== undefined && typeof node.divider !== "boolean")
      throw new Error("separator divider must be a boolean");
    if (
      node.spacing !== undefined &&
      !(isInt(node.spacing) && (node.spacing === 1 || node.spacing === 2))
    )
      throw new Error("separator spacing must be 1 or 2");
  }
  container(node) {
    if (!Array.isArray(node.components) || node.components.length === 0)
      throw new Error("container needs components");
    for (const child of node.components) {
      if (!isObj(child) || !CONTAINER_TYPES.has(child.type))
        throw new Error("component type not allowed in container");
      this.any(child);
    }
    if (node.accent_color !== undefined && node.accent_color !== null) {
      if (
        node.accent_color !== CV2_AVATAR_ACCENT &&
        (!isInt(node.accent_color) ||
          node.accent_color < 0 ||
          node.accent_color > 0xffffff)
      )
        throw new Error("accent_color must be an integer 0..16777215");
    }
    if (node.spoiler !== undefined && typeof node.spoiler !== "boolean")
      throw new Error("container spoiler must be a boolean");
  }
  section(node) {
    if (
      !Array.isArray(node.components) ||
      node.components.length < 1 ||
      node.components.length > 3
    )
      throw new Error("section needs 1-3 TextDisplays");
    for (const child of node.components) {
      if (!isObj(child) || child.type !== T_TEXT)
        throw new Error("section children must be TextDisplay");
      this.any(child);
    }
    if (!isObj(node.accessory)) throw new Error("section accessory missing");
    if (node.accessory.type === T_THUMBNAIL) this.thumbnail(node.accessory);
    else if (node.accessory.type === T_BUTTON) this.button(node.accessory);
    else
      throw new Error("section accessory must be a Thumbnail or a link Button");
  }
  thumbnail(node) {
    this.take(node);
    if (mediaUrl(node) === null) throw new Error("thumbnail media url invalid");
    if (node.spoiler !== undefined && typeof node.spoiler !== "boolean")
      throw new Error("thumbnail spoiler must be a boolean");
    this.desc(node);
  }
  gallery(node) {
    if (!Array.isArray(node.items) || node.items.length < 1 || node.items.length > 10)
      throw new Error("media gallery needs 1-10 items");
    for (const it of node.items) {
      if (!isObj(it)) throw new Error("gallery item is not an object");
      if (mediaUrl(it) === null) throw new Error("gallery item media url invalid");
      if (it.spoiler !== undefined && typeof it.spoiler !== "boolean")
        throw new Error("gallery item spoiler must be a boolean");
      this.desc(it);
    }
  }
  button(node) {
    this.take(node);
    if (node.custom_id !== undefined && node.custom_id !== null)
      throw new Error("interactive buttons (custom_id) are not allowed");
    if (node.style !== 5)
      throw new Error("only link buttons (style 5) are allowed");
    if (
      typeof node.url !== "string" ||
      !(node.url.startsWith("https://") || node.url.startsWith("http://"))
    )
      throw new Error("link button url invalid");
    let hasLabel = false;
    if (node.label !== undefined && node.label !== null) {
      if (typeof node.label !== "string")
        throw new Error("button label is not a string");
      if (node.label.length > CV2_MAX_LABEL)
        throw new Error("button label too long (max 80)");
      hasLabel = node.label.length > 0;
    }
    let hasEmoji = false;
    if (node.emoji !== undefined && node.emoji !== null) {
      if (!isObj(node.emoji) || typeof node.emoji.name !== "string" || !node.emoji.name)
        throw new Error("button emoji invalid");
      if (
        node.emoji.id !== undefined &&
        node.emoji.id !== null &&
        !(typeof node.emoji.id === "string" && /^\d+$/.test(node.emoji.id))
      )
        throw new Error("button emoji id invalid");
      hasEmoji = true;
    }
    if (!hasLabel && !hasEmoji)
      throw new Error("link button needs a label or an emoji");
    if (node.disabled !== undefined && typeof node.disabled !== "boolean")
      throw new Error("button disabled must be a boolean");
  }
  actionRow(node) {
    if (
      !Array.isArray(node.components) ||
      node.components.length < 1 ||
      node.components.length > 5
    )
      throw new Error("action row needs 1-5 buttons");
    for (const child of node.components) {
      if (!isObj(child) || child.type !== T_BUTTON)
        throw new Error("action row children must be buttons");
      this.button(child);
    }
  }
}

/**
 * Validate a raw components definition from the dashboard.
 * Returns { ok: true, value } — value is the canonical JSON string to store
 * — or { ok: false, error }. A definition is required: null/undefined,
 * empty/whitespace strings, non-strings, and "[]" are all invalid (there is
 * no "cleared / plain-text template" state anymore). Callers that want to
 * preserve the stored definition must omit the field entirely instead of
 * sending an empty value.
 */
export function validateComponentsV2(raw) {
  if (raw === null || raw === undefined)
    return { ok: false, error: "components must be a non-empty JSON array" };
  if (typeof raw !== "string")
    return { ok: false, error: "components must be a JSON string" };
  const trimmed = raw.trim();
  if (!trimmed)
    return { ok: false, error: "components must be a non-empty JSON array" };
  if (new TextEncoder().encode(trimmed).length > CV2_MAX_BYTES)
    return { ok: false, error: "components JSON too large (max 32768 bytes)" };
  let data;
  try {
    data = JSON.parse(trimmed);
  } catch (e) {
    return { ok: false, error: "invalid JSON: " + e.message };
  }
  if (!Array.isArray(data) || data.length === 0)
    return { ok: false, error: "components must be a non-empty JSON array" };
  try {
    const check = new Cv2Check();
    for (const node of data) {
      if (!isObj(node) || !TOP_TYPES.has(node.type))
        return { ok: false, error: "top-level component type not allowed" };
      check.any(node);
    }
  } catch (e) {
    return { ok: false, error: e.message };
  }
  return { ok: true, value: JSON.stringify(data) };
}

/** Feature default texts, wrapped in the default layout when a guild has
 * neither a saved definition nor legacy custom text. Keep in sync with the
 * bot defaults in main.py (DEFAULT_STREAK_UP_TEMPLATE /
 * DEFAULT_LEVEL_UP_TEMPLATE). */
export const STREAKS_DEFAULT_TEXT = "{user.mention}, Streak up! 🔥{streak}";
export const LEVEL_DEFAULT_TEXT = "Level up to {level}!";

/** The default layout: one top-level TextDisplay holding the given text. */
export function defaultComponentsV2(text) {
  return JSON.stringify([{ type: T_TEXT, content: String(text) }]);
}

/**
 * Resolve the effective definition for a feature.
 *
 * - Saved definition present and valid → its canonical JSON, migrated=false.
 * - Saved definition absent/invalid → the default layout wrapping the
 *   legacy custom text (stripped), or the feature default text when the
 *   legacy text is empty; migrated=true. The legacy text is capped at the
 *   TextDisplay limit so the effective definition is always valid/saveable.
 *
 * Pure: resolving never persists anything. Callers decide whether a
 * migrated value gets stored (only an explicit dashboard save does).
 */
export function resolveEffectiveComponentsV2(saved, legacyText, featureDefaultText) {
  if (typeof saved === "string" && saved.trim()) {
    const v = validateComponentsV2(saved);
    if (v.ok) return { value: v.value, migrated: false };
  }
  const legacy = typeof legacyText === "string" ? legacyText.trim() : "";
  const text = (legacy || featureDefaultText).slice(0, CV2_MAX_TEXT);
  return { value: defaultComponentsV2(text), migrated: true };
}
