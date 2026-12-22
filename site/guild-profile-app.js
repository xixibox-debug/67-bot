const params = new URLSearchParams(location.search);
const guildId = params.get("id") || "";
const guildName = params.get("name") || "Server";
const guildIcon = params.get("icon") || "";
const CDN = ["cdn.discordapp.com", "media.discordapp.net", "cdn.discord.com"];
const FALLBACK_FONTS = [
  { id: 11, label: "GG Sans (default)" },
  { id: 1, label: "Bangers" },
  { id: 2, label: "Bio Rhyme" },
  { id: 3, label: "Cherry Bomb" },
  { id: 4, label: "Chicle" },
  { id: 5, label: "Compagnon" },
  { id: 6, label: "Museo Moderno" },
  { id: 7, label: "Neo-Castel" },
  { id: 8, label: "Pixelify" },
  { id: 9, label: "Ribes" },
  { id: 10, label: "Sinistre" },
  { id: 12, label: "Zilla Slab" },
];
const FALLBACK_EFFECTS = [
  { id: 1, label: "Solid" },
  { id: 2, label: "Gradient" },
  { id: 3, label: "Neon" },
  { id: 4, label: "Toon" },
  { id: 5, label: "Pop" },
  { id: 6, label: "Glow" },
];
const FONT_CSS = {
  11: "GG Sans, Ubuntu, system-ui, sans-serif",
  1: "Bangers, system-ui, sans-serif",
  2: "BioRhyme, serif",
  3: "'Cherry Bomb One', system-ui, sans-serif",
  4: "Chicle, system-ui, sans-serif",
  5: "'Courier Prime', ui-monospace, monospace",
  6: "MuseoModerno, system-ui, sans-serif",
  7: "'Pirata One', system-ui, sans-serif",
  8: "'Pixelify Sans', system-ui, sans-serif",
  9: "'Rubik Mono One', system-ui, sans-serif",
  10: "'Metal Mania', system-ui, sans-serif",
  12: "'Zilla Slab', serif",
};
const SWATCHES = [0xffffff, 0x000000, 0xed4245, 0xfee75c, 0x57f287, 0x5865f2, 0xeb459e, 0xf47b67, 0x00a8fc, 0x9b59b6];

let state = { name: "", bio: "", avatar_url: "", banner_url: "", enabled: 0, font_id: 11, effect_id: 1, colors: [0xffffff], ai_persona: "", level_bg_url: "", level_watermark: 1, level_accent: "", level_board_bg_url: "" };
let saved = { ...state };
let defaults = { name: "67", bio: "", avatar_url: "", banner_url: "", font_id: 11, effect_id: 1, colors: [0xffffff] };
let fonts = FALLBACK_FONTS.slice();
let effects = FALLBACK_EFFECTS.slice();
let paid = false;
let coin = { price: 30, balance: 0, paid_until: 0, payment: null, payments: [] };
let botUsername = "67";
let botDiscriminator = "0";
let modalFeature = null;
let draft = {};
let cropImg = null;
let cropOff = { x: 0, y: 0 };
let cropDrag = null;

function $(id) { return document.getElementById(id); }
function toast(msg, err) {
  const el = $("toast");
  if (!el) return;
  el.textContent = msg;
  el.classList.toggle("err", !!err);
  el.classList.add("show");
  setTimeout(() => el.classList.remove("show"), 2400);
}
function isDirty() {
  return JSON.stringify({
    name: state.name, bio: state.bio, avatar_url: state.avatar_url, banner_url: state.banner_url,
    enabled: state.enabled, font_id: state.font_id, effect_id: state.effect_id, colors: state.colors,
    ai_persona: state.ai_persona, level_bg_url: state.level_bg_url, level_watermark: state.level_watermark, level_accent: state.level_accent, level_board_bg_url: state.level_board_bg_url
  }) !== JSON.stringify({
    name: saved.name, bio: saved.bio, avatar_url: saved.avatar_url, banner_url: saved.banner_url,
    enabled: saved.enabled, font_id: saved.font_id, effect_id: saved.effect_id, colors: saved.colors,
    ai_persona: saved.ai_persona, level_bg_url: saved.level_bg_url, level_watermark: saved.level_watermark, level_accent: saved.level_accent, level_board_bg_url: saved.level_board_bg_url
  });
}
function updateUnsaved() {
  const bar = $("unsavedBar");
  if (!bar) return;
  bar.classList.toggle("show", isDirty());
}
function paintEnabled() {
  const on = !!state.enabled;
  const card = $("profileCard");
  if (card) card.classList.toggle("is-disabled", !on);
  const sw = $("sysEnabled");
  if (sw) sw.checked = on;
}
function hexColor(n) {
  return "#" + (Number(n) & 0xffffff).toString(16).padStart(6, "0");
}
function applyNameStyle(el) {
  if (!el) return;
  const fid = state.font_id || 11;
  const eid = state.effect_id || 1;
  const cols = Array.isArray(state.colors) && state.colors.length ? state.colors : [0xffffff];
  el.style.fontFamily = FONT_CSS[fid] || FONT_CSS[11];
  el.style.textShadow = "none";
  el.style.webkitTextStroke = "";
  if (eid === 2 && cols.length >= 2) {
    el.style.backgroundImage = `linear-gradient(90deg, ${hexColor(cols[0])}, ${hexColor(cols[1])})`;
    el.style.webkitBackgroundClip = "text";
    el.style.backgroundClip = "text";
    el.style.color = "transparent";
  } else {
    el.style.backgroundImage = "none";
    el.style.webkitBackgroundClip = "unset";
    el.style.backgroundClip = "unset";
    el.style.color = hexColor(cols[0] || 0xffffff);
    if (eid === 3) el.style.textShadow = `0 0 8px ${hexColor(cols[0])}, 0 0 16px ${hexColor(cols[0])}`;
    if (eid === 6) el.style.textShadow = `0 0 12px ${hexColor(cols[0])}`;
    if (eid === 4) el.style.webkitTextStroke = "1px rgba(0,0,0,.45)";
  }
}
function escapeHtml(raw) {
  return String(raw == null ? "" : raw).replace(/[&<>"']/g, (c) => ({
    "&": "&amp;",
    "<": "&lt;",
    ">": "&gt;",
    '"': "&quot;",
    "'": "&#39;",
  }[c]));
}
function formatBioHtml(raw) {
  // Escape first, then apply the tiny markdown subset on the escaped
  // text: user markup can never become live HTML (the old replaces
  // were no-ops — "&" -> "&" — so a bio could inject arbitrary tags
  // into the preview via innerHTML).
  let t = escapeHtml(raw || "");
  t = t.replace(/\*\*(.+?)\*\*/g, "<strong>$1</strong>");
  t = t.replace(/\*(.+?)\*/g, "<em>$1</em>");
  t = t.replace(/(https?:\/\/[^\s<]+)/g, '<span class="bio-link">$1</span>');
  t = t.replace(/\n/g, "<br>");
  return t;
}
/**
 * Only Discord CDN https URLs and uploaded data:image URLs may be
 * used as avatar/banner sources (mirrors the API-side validation in
 * profile.js). Anything else — javascript:, data:text/html, a
 * CSS-breaking url(...) payload with quotes/parens — is rejected
 * instead of being interpolated into style.backgroundImage.
 */
function safeImageUrl(raw) {
  const v = String(raw || "").trim();
  if (!v) return "";
  if (/^data:image\/(?:png|jpeg|gif|webp);base64,[A-Za-z0-9+/=\s]+$/.test(v)) {
    return v.replace(/\s/g, "");
  }
  if (/[\s"'()\\<>]/.test(v)) return "";
  try {
    const u = new URL(v);
    if (u.protocol !== "https:") return "";
    if (!CDN.includes(u.hostname)) return "";
    return u.href;
  } catch (_) {
    return "";
  }
}
function cssImageUrl(raw) {
  const v = safeImageUrl(raw);
  // Quoted url("...") with JSON string escaping as a second layer.
  return v ? `url(${JSON.stringify(v)})` : "";
}
function renderPreview() {
  const nameEl = $("pvName");
  const bioEl = $("pvBio");
  const av = $("pvAvatar");
  const ban = $("pvBanner");
  const tag = $("pvTag");
  if (nameEl) {
    nameEl.textContent = state.name || defaults.name || "67";
    applyNameStyle(nameEl);
  }
  if (tag) tag.textContent = `${botUsername}${botDiscriminator && botDiscriminator !== "0" ? "#" + botDiscriminator : ""}`;
  if (bioEl) {
    const b = state.bio || "";
    bioEl.classList.toggle("is-empty", !b);
    bioEl.innerHTML = b ? formatBioHtml(b) : "Click to set bio";
  }
  if (av) {
    av.src =
      safeImageUrl(state.avatar_url) ||
      safeImageUrl(defaults.avatar_url) ||
      "/67-logo.png";
  }
  if (ban) {
    const bannerCss =
      cssImageUrl(state.banner_url) || cssImageUrl(defaults.banner_url);
    if (bannerCss) {
      ban.classList.remove("empty");
      ban.style.backgroundImage = bannerCss;
    } else {
      ban.classList.add("empty");
      ban.style.backgroundImage = "";
    }
  }
  const lbg = $("levelBgInput");
  if (lbg) lbg.value = state.level_bg_url || "";
  const bbg = $("boardBgInput");
  if (bbg) bbg.value = state.level_board_bg_url || "";
  const wm = $("wmToggle");
  if (wm) wm.checked = !!state.level_watermark;
  const per = $("personaInput");
  if (per) per.value = state.ai_persona || "";
  const lac = $("levelAccentInput");
  if (lac) lac.value = state.level_accent || "#ff9f9f";
  paintEnabled();
  updateUnsaved();
}
function openModal(feature) {
  modalFeature = feature;
  draft = { ...state };
  const root = $("modalRoot");
  const title = $("modalTitle");
  const desc = $("modalDesc");
  const field = $("modalField");
  if (!root || !field) return;
  if (feature === "name") {
    title.textContent = "Edit display name";
    desc.textContent = "Server nickname and display-name style.";
    field.innerHTML = `<input type="text" id="modalInput" maxlength="32" value="" />
      <div class="style-preview" id="stylePreview">Preview</div>
      <div class="style-section-title">Font</div>
      <div class="font-grid" id="fontGrid"></div>
      <div class="style-divider"></div>
      <div class="style-section-title">Effect</div>
      <div class="effect-grid" id="effectGrid"></div>
      <div class="style-divider"></div>
      <div class="style-section-title">Color</div>
      <div class="color-row" id="colorRow"></div>
      <div class="swatches" id="swatches"></div>
      <div class="custom-color">Custom <input type="color" id="customColor" /> <input type="text" id="customHex" maxlength="7" placeholder="#ffffff" /></div>
      <p class="style-note">Gradient needs two colors. Style is applied when you save.</p>`;
    const inp = $("modalInput");
    if (inp) inp.value = draft.name || "";
    buildStylePickers();
    updateStylePreview();
    inp && inp.addEventListener("input", () => { draft.name = inp.value; updateStylePreview(); });
  } else if (feature === "bio") {
    title.textContent = "Edit bio";
    desc.textContent = "Up to 190 characters. **bold** *italic* supported.";
    field.innerHTML = `<textarea class="bio-area" id="modalInput" maxlength="190"></textarea>`;
    const inp = $("modalInput");
    if (inp) inp.value = draft.bio || "";
  } else if (feature === "avatar" || feature === "banner") {
    title.textContent = feature === "avatar" ? "Edit avatar" : "Edit banner";
    desc.textContent = "Paste a Discord CDN URL or upload an image.";
    field.innerHTML = `<div class="tabs">
        <button type="button" class="tab active" data-tab="url">Link</button>
        <button type="button" class="tab" data-tab="upload">Upload</button>
      </div>
      <input type="url" id="modalInput" placeholder="https://cdn.discordapp.com/..." />
      <div class="file-row" id="fileRow" hidden><input type="file" id="fileInput" accept="image/*" /></div>
      <div class="crop-wrap" id="cropWrap"><canvas id="cropCanvas" width="400" height="240"></canvas></div>
      <p class="crop-hint" id="cropHint" hidden>Drag to reposition</p>`;
    const inp = $("modalInput");
    if (inp) inp.value = feature === "avatar" ? (draft.avatar_url || "") : (draft.banner_url || "");
    setupImageTabs(feature);
  }
  root.classList.add("open");
  root.setAttribute("aria-hidden", "false");
  document.body.classList.add("modal-open");
}
function closeModal() {
  const root = $("modalRoot");
  if (root) {
    root.classList.remove("open");
    root.setAttribute("aria-hidden", "true");
  }
  document.body.classList.remove("modal-open");
  modalFeature = null;
}
function buildStylePickers() {
  const fg = $("fontGrid");
  const eg = $("effectGrid");
  if (fg) {
    fg.innerHTML = fonts.map(f => {
      const active = (draft.font_id || 11) === f.id ? " active" : "";
      const css = FONT_CSS[f.id] || FONT_CSS[11];
      return `<button type="button" class="style-tile font-tile${active}" data-font="${f.id}" style="font-family:${css}"><span class="tip">${f.label}</span>Gg</button>`;
    }).join("");
    fg.querySelectorAll("[data-font]").forEach(btn => btn.addEventListener("click", () => {
      draft.font_id = Number(btn.getAttribute("data-font"));
      buildStylePickers(); updateStylePreview();
    }));
  }
  if (eg) {
    eg.innerHTML = effects.map(e => {
      const active = (draft.effect_id || 1) === e.id ? " active" : "";
      return `<button type="button" class="style-tile effect-tile${active}" data-effect="${e.id}"><span class="tip">${e.label}</span>${e.label}</button>`;
    }).join("");
    eg.querySelectorAll("[data-effect]").forEach(btn => btn.addEventListener("click", () => {
      draft.effect_id = Number(btn.getAttribute("data-effect"));
      if (draft.effect_id === 2 && (!draft.colors || draft.colors.length < 2))
        draft.colors = [draft.colors?.[0] || 0xffffff, 0x5865f2];
      buildStylePickers(); updateStylePreview();
    }));
  }
  const row = $("colorRow");
  const need = (draft.effect_id === 2) ? 2 : 1;
  if (row) {
    const cols = Array.isArray(draft.colors) ? draft.colors.slice() : [0xffffff];
    while (cols.length < need) cols.push(0xffffff);
    draft.colors = cols.slice(0, need);
    row.innerHTML = draft.colors.map((c, i) =>
      `<div class="color-slot-wrap"><button type="button" class="color-slot${i===0?" active":""}" data-slot="${i}" style="background:${hexColor(c)}"></button><div class="color-slot-label">${need>1?(i?"B":"A"):"Color"}</div></div>`
    ).join("");
    let activeSlot = 0;
    row.querySelectorAll("[data-slot]").forEach(btn => btn.addEventListener("click", () => {
      activeSlot = Number(btn.getAttribute("data-slot"));
      row.querySelectorAll(".color-slot").forEach(b => b.classList.toggle("active", Number(b.getAttribute("data-slot"))===activeSlot));
    }));
    const sw = $("swatches");
    if (sw) {
      sw.innerHTML = SWATCHES.map(c => `<button type="button" class="swatch" style="background:${hexColor(c)}" data-c="${c}"></button>`).join("");
      sw.querySelectorAll("[data-c]").forEach(btn => btn.addEventListener("click", () => {
        const v = Number(btn.getAttribute("data-c"));
        draft.colors[activeSlot] = v;
        buildStylePickers(); updateStylePreview();
      }));
    }
    const cc = $("customColor");
    const hx = $("customHex");
    if (cc) {
      cc.value = hexColor(draft.colors[0] || 0xffffff);
      cc.oninput = () => {
        draft.colors[activeSlot] = parseInt(cc.value.slice(1), 16) || 0xffffff;
        if (hx) hx.value = cc.value;
        buildStylePickers(); updateStylePreview();
      };
    }
    if (hx) {
      hx.value = hexColor(draft.colors[0] || 0xffffff);
      hx.onchange = () => {
        let v = hx.value.trim();
        if (!v.startsWith("#")) v = "#" + v;
        const n = parseInt(v.slice(1), 16);
        if (!Number.isNaN(n)) {
          draft.colors[activeSlot] = n & 0xffffff;
          buildStylePickers(); updateStylePreview();
        }
      };
    }
  }
}
function updateStylePreview() {
  const el = $("stylePreview");
  const inp = $("modalInput");
  if (!el) return;
  el.textContent = (inp && inp.value) || draft.name || defaults.name || "67";
  const prev = { ...state };
  state = { ...state, ...draft };
  applyNameStyle(el);
  state = prev;
}
function setupImageTabs(feature) {
  const tabs = document.querySelectorAll(".tab");
  const fileRow = $("fileRow");
  const inp = $("modalInput");
  tabs.forEach(t => t.addEventListener("click", () => {
    tabs.forEach(x => x.classList.remove("active"));
    t.classList.add("active");
    const up = t.getAttribute("data-tab") === "upload";
    if (fileRow) fileRow.hidden = !up;
    if (inp) inp.hidden = up;
  }));
  const fileInput = $("fileInput");
  if (fileInput) fileInput.addEventListener("change", async () => {
    const f = fileInput.files && fileInput.files[0];
    if (!f) return;
    const reader = new FileReader();
    reader.onload = () => {
      const dataUrl = reader.result;
      if (feature === "avatar") draft.avatar_url = dataUrl;
      else draft.banner_url = dataUrl;
      if (inp) inp.value = "(uploaded image)";
    };
    reader.readAsDataURL(f);
  });
}

/* ---- Server Coin 開通：介面/流程比照關閉 67 Auto Reply 扣款視窗 ---- */
function fmtPayDate(ts) { try { return new Date(Number(ts) * 1000).toLocaleDateString(); } catch (e) { return ""; } }
function renderPayHistory() {
  const box = $("payHistory"); if (!box) return;
  const payments = Array.isArray(coin.payments) ? coin.payments : [];
  if (!payments.length) { box.innerHTML = '<div class="tx-empty">No transactions yet</div>'; return; }
  box.innerHTML = payments.slice(0, 5).map((pay) => {
    const st = pay.status === "paid" ? "Paid" : (pay.status === "insufficient" ? "Insufficient" : "Pending");
    const when = pay.updated_at > 1e12 ? Math.floor(pay.updated_at / 1000) : pay.updated_at;
    return '<div class="tx-row"><span>' + fmtPayDate(when) + '</span><span>' + (pay.amount > 0 ? pay.amount + " coins" : "free") + '</span><span class="tx-' + pay.status + '">' + st + "</span></div>";
  }).join("");
}
function openPayModal() {
  const price = Number(coin.price) || 30;
  const balance = Number(coin.balance) || 0;
  $("payPrice").textContent = price;
  const bal = $("payBalance");
  bal.innerHTML = "<span>Server wallet</span><b>" + (balance < 0 ? "Unlimited" : balance + " coins") + "</b>";
  bal.classList.toggle("low", balance >= 0 && balance < price);
  $("payBody").textContent =
    "Cost: " + price + " server coins for 30 days. Server Coins belong to the server, not to any member; " +
    "the amount is deducted from the server's coin wallet. After 30 days it auto-renews from the server wallet " +
    "while the balance is enough; otherwise Customize profile locks again (your settings are kept).";
  renderPayHistory();
  const root = $("payModal");
  root.classList.add("open"); root.setAttribute("aria-hidden", "false");
  document.body.classList.add("modal-open");
}
function closePayModal() {
  const root = $("payModal");
  root.classList.remove("open"); root.setAttribute("aria-hidden", "true");
  document.body.classList.remove("modal-open");
}
function showPageLoading(txt) { $("pageLoadingText").textContent = txt || "Processing…"; $("pageLoading").hidden = false; }
function hidePageLoading() { $("pageLoading").hidden = true; }
async function pollUnlockPayment() {
  for (let k = 0; k < 14; k++) {
    await new Promise((r) => setTimeout(r, 3000));
    try {
      const res = await fetch("/api/profile?guild_id=" + encodeURIComponent(guildId), { cache: "no-store", credentials: "include" });
      const data = await res.json().catch(() => ({}));
      if (res.ok && data.coin) {
        coin = data.coin;
        if (data.paid) return { status: "paid", amount: coin.payment ? coin.payment.amount : 0 };
        if (coin.payment && coin.payment.status === "insufficient") return coin.payment;
      }
    } catch (e) {}
  }
  return null;
}
async function confirmUnlock() {
  closePayModal();
  showPageLoading("Processing payment…");
  try {
    const res = await fetch("/api/profile", {
      method: "POST", credentials: "include",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ guild_id: guildId, unlock_request: 1 }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) { hidePageLoading(); toast(data.message || data.error || "Failed", true); return; }
    if (data.already_paid) { hidePageLoading(); location.reload(); return; }
  } catch (e) { hidePageLoading(); toast("Network error", true); return; }
  const result = await pollUnlockPayment();
  hidePageLoading();
  if (result && result.status === "paid") {
    toast(result.amount > 0 ? ("Paid " + result.amount + " server coins — Customize profile unlocked for 30 days") : "Customize profile unlocked");
    setTimeout(() => location.reload(), 900);
  } else if (result && result.status === "insufficient") {
    toast("Not enough server coins: need " + result.amount, true);
  } else {
    toast("Still processing — check back in a moment", true);
  }
}
async function saveProfile() {
  if (!guildId) { toast("Missing guild id", true); return; }
  const body = {
    guild_id: guildId,
    name: state.name || "",
    bio: state.bio || "",
    avatar_url: state.avatar_url || "",
    banner_url: state.banner_url || "",
    enabled: state.enabled ? 1 : 0,
    font_id: state.font_id ?? 11,
    effect_id: state.effect_id ?? 1,
    colors: state.colors || [0xffffff],
    ai_persona: state.ai_persona || "",
    level_bg_url: state.level_bg_url || "",
    level_watermark: state.level_watermark ? 1 : 0,
    level_accent: state.level_accent || "",
    level_board_bg_url: state.level_board_bg_url || "",
  };
  try {
    const res = await fetch("/api/profile", {
      method: "POST",
      credentials: "include",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.message || data.error || "save_failed");
    // server 可能把 avatar/banner 換成 Discord CDN URL（已套用）或清空（Restore/清除）
    if (data.avatar_url != null) state.avatar_url = data.avatar_url;
    if (data.banner_url != null) state.banner_url = data.banner_url;
    saved = { ...state };
    renderPreview();
    updateUnsaved();
    if (data.warning) toast(data.warning, true);
    else toast("Saved");
  } catch (e) {
    toast(String(e.message || e), true);
  }
}
async function refreshStatus() {
  const dot = $("statusDot");
  if (!dot) return;
  try {
    const r = await fetch("/api/status", { credentials: "include" });
    if (r.ok) {
      const d = await r.json();
      const online = d && (d.online === true || d.status === "online");
      dot.classList.toggle("offline", !online);
    }
  } catch (_) {}
}
(async function init() {
  const gl = document.getElementById("guildLabel");
  if (gl) gl.textContent = guildName + " · loading";
  if (!guildId) {
    $("loadingBox").innerHTML = "<span>Missing server id</span>";
    return;
  }
  try {
    const res = await fetch("/api/profile?guild_id=" + encodeURIComponent(guildId), { credentials: "include" });
    const data = await res.json();
    if (!res.ok && data.error === "unauthorized") {
      $("loadingBox").innerHTML = "<span>Please log in</span>";
      return;
    }
    paid = !!data.paid;
    if (data.coin) coin = data.coin;
    const lock = $("lockedBanner");
    const swWrap = $("sysSwitchWrap");
    if (lock) lock.hidden = paid;
    if (swWrap) swWrap.hidden = !paid;
    // Level Card / AI Persona 同付費牆：未付費 Other settings 全部鎖定不可編輯
    ["levelBgInput", "boardBgInput", "wmToggle", "levelAccentInput", "personaInput"]
      .forEach((id) => { const el = $(id); if (el) el.disabled = !paid; });
    // 未付費 Other settings 整區灰階（同 Bot Profile 卡片），overlay 擋操作、點了開扣款 modal
    const otherStack = $("otherStack");
    if (otherStack) {
      otherStack.classList.toggle("is-locked", !paid);
      if (!paid) otherStack.addEventListener("click", () => { if (!paid) openPayModal(); });
    }
    fonts = Array.isArray(data.fonts) && data.fonts.length ? data.fonts : FALLBACK_FONTS;
    effects = Array.isArray(data.effects) && data.effects.length ? data.effects : FALLBACK_EFFECTS;
    botUsername = data.bot_username || data.defaults?.username || "67";
    botDiscriminator = data.bot_discriminator != null ? String(data.bot_discriminator) : (data.defaults?.discriminator || "0");
    defaults = {
      name: data.defaults?.name || "67",
      bio: data.defaults?.bio || "",
      avatar_url: data.defaults?.avatar_url || "",
      banner_url: data.defaults?.banner_url || "",
      font_id: 11, effect_id: 1, colors: [0xffffff],
    };
    state = {
      name: data.name || "",
      bio: data.bio || "",
      avatar_url: data.avatar_url || "",
      banner_url: data.banner_url || "",
      enabled: data.enabled ? 1 : 0,
      font_id: data.font_id ?? 11,
      effect_id: data.effect_id ?? 1,
      colors: Array.isArray(data.colors) && data.colors.length ? data.colors : [0xffffff],
      ai_persona: data.ai_persona || "",
      level_bg_url: data.level_bg_url || "",
      level_watermark: data.level_watermark === 0 ? 0 : 1,
      level_accent: data.level_accent || "",
      level_board_bg_url: data.level_board_bg_url || data.board_bg_url || "",
    };
    saved = { ...state };
    document.getElementById("loadingBox").hidden = true;
    document.getElementById("mainContent").hidden = false;
    document.getElementById("guildLabel").textContent = guildName + " · loaded";
    renderPreview();
    setInterval(refreshStatus, 60000);
    refreshStatus();

    $("sysEnabled")?.addEventListener("change", (e) => {
      state.enabled = e.target.checked ? 1 : 0;
      paintEnabled(); updateUnsaved();
    });
    $("levelBgInput")?.addEventListener("input", (e) => {
      state.level_bg_url = e.target.value.trim();
      updateUnsaved();
    });
    $("boardBgInput")?.addEventListener("input", (e) => {
      state.level_board_bg_url = e.target.value.trim();
      updateUnsaved();
    });
    $("wmToggle")?.addEventListener("change", (e) => {
      state.level_watermark = e.target.checked ? 1 : 0;
      updateUnsaved();
    });
    $("personaInput")?.addEventListener("input", (e) => {
      state.ai_persona = e.target.value;
      updateUnsaved();
    });
    $("levelAccentInput")?.addEventListener("input", (e) => {
      state.level_accent = (e.target.value || "").toLowerCase();
      updateUnsaved();
    });
    document.querySelectorAll("[data-feature]").forEach(el => {
      el.addEventListener("click", () => {
        // Where the four callouts are pulled out (>=560px) they are the
        // only edit entry; tapping profile-card elements directly is a
        // mobile-only (<560px) affordance.
        const inCard = el.closest && el.closest(".profile-card");
        if (inCard && window.matchMedia("(min-width: 560px)").matches) return;
        if (!paid) { openPayModal(); return; }
        openModal(el.getAttribute("data-feature"));
      });
    });
    // Keep card-element tooltips honest across the breakpoint: no
    // "Edit ..." title where direct tap-to-edit is disabled.
    const cardMq = window.matchMedia("(min-width: 560px)");
    const syncCardTitles = () => {
      document.querySelectorAll(".profile-card [data-feature]").forEach(el => {
        if (cardMq.matches) {
          if (el.title) el.dataset.editTitle = el.title;
          el.removeAttribute("title");
        } else if (el.dataset.editTitle) {
          el.title = el.dataset.editTitle;
        }
      });
    };
    if (cardMq.addEventListener) cardMq.addEventListener("change", syncCardTitles);
    syncCardTitles();
    $("modalClose")?.addEventListener("click", closeModal);
    $("modalBackdrop")?.addEventListener("click", closeModal);
    $("modalRestore")?.addEventListener("click", () => {
      if (modalFeature === "name") {
        draft.name = defaults.name || "";
        draft.font_id = 11; draft.effect_id = 1; draft.colors = [0xffffff];
        const inp = $("modalInput"); if (inp) inp.value = draft.name;
        buildStylePickers(); updateStylePreview();
      } else if (modalFeature === "bio") {
        draft.bio = defaults.bio || "";
        const inp = $("modalInput"); if (inp) inp.value = draft.bio;
      } else if (modalFeature === "avatar") {
        draft.avatar_url = defaults.avatar_url || "";
        const inp = $("modalInput"); if (inp) inp.value = draft.avatar_url;
      } else if (modalFeature === "banner") {
        draft.banner_url = defaults.banner_url || "";
        const inp = $("modalInput"); if (inp) inp.value = draft.banner_url;
      }
    });
    $("modalDone")?.addEventListener("click", () => {
      if (modalFeature === "name") {
        const inp = $("modalInput");
        state.name = (inp ? inp.value : draft.name || "").trim().slice(0, 32);
        state.font_id = draft.font_id ?? 11;
        state.effect_id = draft.effect_id ?? 1;
        state.colors = Array.isArray(draft.colors) ? draft.colors.slice() : [0xffffff];
      } else if (modalFeature === "bio") {
        const inp = $("modalInput");
        state.bio = (inp ? inp.value : draft.bio || "").slice(0, 190);
      } else if (modalFeature === "avatar") {
        const inp = $("modalInput");
        const v = inp && inp.value !== "(uploaded image)" ? inp.value.trim() : draft.avatar_url;
        state.avatar_url = v || "";
      } else if (modalFeature === "banner") {
        const inp = $("modalInput");
        const v = inp && inp.value !== "(uploaded image)" ? inp.value.trim() : draft.banner_url;
        state.banner_url = v || "";
      }
      closeModal();
      renderPreview();
    });
    $("btnUnlock")?.addEventListener("click", openPayModal);
    $("payCancel")?.addEventListener("click", closePayModal);
    $("payBackdrop")?.addEventListener("click", closePayModal);
    $("payConfirm")?.addEventListener("click", confirmUnlock);
    $("btnSave")?.addEventListener("click", saveProfile);
    $("btnReset")?.addEventListener("click", () => {
      state = { ...saved };
      renderPreview();
    });
  } catch (e) {
    document.getElementById("loadingBox").innerHTML = "<span>Network error</span>";
  }
})();
