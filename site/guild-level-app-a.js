const params = new URLSearchParams(location.search);
const guildId = params.get("id") || "";
const guildName = params.get("name") || "Server";
const guildIcon = params.get("icon") || "";

const DEFAULT_LEVEL_UP = "Level up to {level}!";
let levelup = {
  channel_id: "",
  message_components: JSON.stringify([{ type: 10, content: DEFAULT_LEVEL_UP }]),
  reply_mode: 0,
  admin_xp_per_level: 500,
  enabled: 1,
};
let roles = [];
let cv2Field = null;
let saved = null;
let channels = [];
let guildRoles = [];
let pickerMode = "channel";
let legacyRoleIds = new Set();

function toast(msg, isErr) {
  const t = document.getElementById("toast");
  t.textContent = msg;
  t.classList.toggle("err", !!isErr);
  t.classList.add("show");
  setTimeout(function () {
    t.classList.remove("show");
  }, 2800);
}
function snap() {
  return JSON.stringify({ levelup: levelup, roles: roles });
}
function isDirty() {
  return saved != null && snap() !== saved;
}
function updateBar() {
  document.getElementById("unsavedBar").classList.toggle("show", isDirty());
}
function roleColor(id) {
  const r = guildRoles.find(function (x) {
    return String(x.id) === String(id);
  });
  const c = r && r.color ? Number(r.color) : 0;
  if (!c) return "#b9bbbe";
  return "#" + c.toString(16).padStart(6, "0");
}
function roleName(id) {
  const r = guildRoles.find(function (x) {
    return String(x.id) === String(id);
  });
  return r ? r.name : id;
}
function channelName(id) {
  const c = channels.find(function (x) {
    return String(x.id) === String(id);
  });
  return c ? "#" + c.name : id ? "#" + id : "Select channel…";
}
function roleBlockedForNew(roleId) {
  if (legacyRoleIds.has(String(roleId))) return false;
  return roles.some(function (r) {
    return String(r.role_id) === String(roleId);
  });
}
function renderRoles() {
  const box = document.getElementById("roleList");
  box.innerHTML = "";
  if (!roles.length) {
    box.innerHTML = '<p class="hint">No role rewards yet.</p>';
    updateBar();
    return;
  }
  roles.forEach(function (r, i) {
    const div = document.createElement("div");
    div.className = "role-row";
    div.innerHTML =
      '<div style="flex:1"><div style="font-weight:700">Level ' +
      r.level +
      '</div><div class="role-chip" style="color:' +
      roleColor(r.role_id) +
      '"></div></div><button type="button" class="role-del" data-i="' +
      i +
      '">×</button>';
    div.querySelector(".role-chip").textContent = "@" + roleName(r.role_id);
    box.appendChild(div);
  });
  updateBar();
}

/** Message = show channel only. Reply = hide channel (reply to trigger msg). Never show Reply-in-context. */
function paintMode() {
  const reply = Number(levelup.reply_mode) === 1;
  const msgBtn = document.getElementById("modeMsg");
  const replyBtn = document.getElementById("modeReply");
  if (msgBtn) msgBtn.classList.toggle("on", !reply);
  if (replyBtn) replyBtn.classList.toggle("on", reply);
  const channelBlock = document.getElementById("channelBlock");
  if (channelBlock) channelBlock.hidden = reply;
  const hint = document.getElementById("modeHint");
  if (hint) {
    hint.textContent = reply
      ? "Reply mode: reply to the message that caused the level-up (any channel)."
      : "Message mode: post the level-up message in the channel below.";
  }
}

function paintEnabled() {
  const on = Number(levelup.enabled) !== 0;
  const sw = document.getElementById("sysEnabled");
  if (sw) sw.checked = on;
  const main = document.getElementById("mainContent");
  if (main) main.classList.toggle("is-disabled", !on);
}

function syncFormFromState() {
  document.getElementById("f-channel").value = levelup.channel_id || "";
  document.getElementById("channelLabel").textContent = channelName(
    levelup.channel_id
  );
  if (cv2Field) cv2Field.setValue(levelup.message_components);
  document.getElementById("f-xp").value = levelup.admin_xp_per_level || 500;
  paintMode();
  paintEnabled();
  renderRoles();
}

function readFormToState() {
  levelup = {
    channel_id: document.getElementById("f-channel").value.trim(),
    message_components: cv2Field
      ? cv2Field.getValue()
      : levelup.message_components,
    reply_mode: Number(levelup.reply_mode) === 1 ? 1 : 0,
    admin_xp_per_level:
      parseInt(document.getElementById("f-xp").value, 10) || 500,
    enabled: Number(levelup.enabled) === 0 ? 0 : 1,
  };
}

/** Strip legacy/migration fields; normalize to the field's canonical
 * definition so snapshots and save payloads only carry the effective one. */
function normalizeLevelup() {
  delete levelup.message;
  delete levelup.message_components_migrated;
  if (cv2Field) {
    cv2Field.setValue(levelup.message_components);
    levelup.message_components = cv2Field.getValue();
  }
}

function setMode(mode) {
  levelup.reply_mode = mode === 1 ? 1 : 0;
  paintMode();
  updateBar();
}

function setEnabled(on) {
  levelup.enabled = on ? 1 : 0;
  paintEnabled();
  updateBar();
}

function openPicker(mode) {
  pickerMode = mode;
  document.getElementById("pickerTitle").textContent =
    mode === "channel" ? "Select channel" : "Select role";
  document.getElementById("pickerSheet").hidden = false;
  document.getElementById("pickerSearch").value = "";
  renderPicker();
}
function closePicker() {
  document.getElementById("pickerSheet").hidden = true;
}
function renderPicker() {
  const q = (document.getElementById("pickerSearch").value || "").toLowerCase();
  const box = document.getElementById("pickerList");
  box.innerHTML = "";
  if (pickerMode === "channel") {
    channels
      .filter(function (c) {
        return !q || (c.name || "").toLowerCase().indexOf(q) >= 0;
      })
      .forEach(function (c) {
        const b = document.createElement("button");
        b.type = "button";
        b.className =
          "picker-item" +
          (String(c.id) === String(levelup.channel_id) ? " active" : "");
        b.textContent = "#" + c.name;
        b.onclick = function () {
          levelup.channel_id = c.id;
          document.getElementById("f-channel").value = c.id;
          document.getElementById("channelLabel").textContent = "#" + c.name;
          closePicker();
          updateBar();
        };
        box.appendChild(b);
      });
  } else {
    guildRoles
      .filter(function (r) {
        return !q || (r.name || "").toLowerCase().indexOf(q) >= 0;
      })
      .forEach(function (r) {
        const blocked = roleBlockedForNew(r.id);
        const b = document.createElement("button");
        b.type = "button";
        b.className = "picker-item";
        b.style.color = roleColor(r.id);
        b.textContent = "@" + r.name + (blocked ? " (in use)" : "");
        b.disabled = blocked;
        b.onclick = function () {
          if (blocked) return;
          document.getElementById("f-role-id").value = r.id;
          document.getElementById("rolePickLabel").textContent = "@" + r.name;
          document.getElementById("rolePickLabel").style.color = roleColor(r.id);
          closePicker();
        };
        box.appendChild(b);
      });
  }
  if (!box.children.length)
    box.innerHTML = '<p class="hint" style="padding:12px">Nothing found</p>';
}

async function loadBoard() {
  const res = await fetch(
    "/api/level-board?guild_id=" + encodeURIComponent(guildId),
    {
      credentials: "include",
      cache: "no-store",
    }
  );
  const data = await res.json().catch(function () {
    return {};
  });
  if (!res.ok) throw new Error(data.message || data.error || "board load failed");
  return data.entries || [];
}
function downloadBlob(filename, text, mime) {
  const blob = new Blob([text], { type: mime });
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = filename;
  a.click();
  URL.revokeObjectURL(a.href);
}
