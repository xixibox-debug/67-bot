document.getElementById("btnExportJson").onclick = async function () {
  try {
    const entries = await loadBoard();
    downloadBlob(
      "67-levels-" + guildId + ".json",
      JSON.stringify(
        {
          version: 1,
          type: "67-level-board",
          xp_semantics: "within_level", // xp = progress in current level; total_xp = cumulative
          guild_id: guildId,
          entries: entries,
          exported_at: new Date().toISOString(),
        },
        null,
        2
      ),
      "application/json"
    );
    toast("Exported " + entries.length + " players");
  } catch (e) {
    toast(String(e.message || e), true);
  }
};
document.getElementById("btnExportCsv").onclick = async function () {
  try {
    const entries = await loadBoard();
    let csv = "user_id,level,xp,count_67,total_xp\n";
    entries.forEach(function (r) {
      csv +=
        r.user_id +
        "," +
        r.level +
        "," +
        r.xp +
        "," +
        (r.count_67 || 0) +
        "," +
        (r.total_xp != null ? r.total_xp : "") +
        "\n";
    });
    downloadBlob("67-levels-" + guildId + ".csv", csv, "text/csv");
    toast("Exported " + entries.length + " players");
  } catch (e) {
    toast(String(e.message || e), true);
  }
};
document.getElementById("btnExportTxt").onclick = async function () {
  try {
    const entries = await loadBoard();
    let t = "# user_id,level,xp,count_67,total_xp\n";
    entries.forEach(function (r) {
      t +=
        r.user_id +
        "," +
        r.level +
        "," +
        r.xp +
        "," +
        (r.count_67 || 0) +
        "," +
        (r.total_xp != null ? r.total_xp : "") +
        "\n";
    });
    downloadBlob("67-levels-" + guildId + ".txt", t, "text/plain");
    toast("Exported " + entries.length + " players");
  } catch (e) {
    toast(String(e.message || e), true);
  }
};
document.getElementById("f-file").onchange = async function () {
  const f = this.files && this.files[0];
  if (!f) return;
  document.getElementById("f-import").value = await f.text();
};
document.getElementById("btnImport").onclick = async function () {
  const raw = document.getElementById("f-import").value.trim();
  if (!raw) {
    toast("Paste level table or URL", true);
    return;
  }
  document.getElementById("importHint").textContent = "Importing player levels…";
  const modeEl = document.getElementById("f-import-mode");
  const mode = modeEl ? modeEl.value : "replace";
  try {
    const body = { guild_id: guildId, mode: mode };
    if (/^https?:\/\//i.test(raw)) body.url = raw;
    else body.text = raw;
    const res = await fetch("/api/level-board", {
      method: "POST",
      credentials: "include",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    const data = await res.json().catch(function () {
      return {};
    });
    if (!res.ok || !data.ok) {
      document.getElementById("importHint").textContent =
        data.message || data.error || "Import failed";
      toast(data.message || data.error || "Import failed", true);
      return;
    }
    var unmatched = (data.unmatched || []).length
      ? " Unmatched: " + data.unmatched.slice(0, 5).join(", ")
      : "";
    document.getElementById("importHint").textContent =
      "Imported " +
      (data.imported || 0) +
      " players (" +
      (data.mode || mode) +
      ")." +
      unmatched +
      " Bot applies it within a few seconds.";
    toast("Imported " + (data.imported || 0) + " players");
  } catch (e) {
    toast("Network error", true);
    document.getElementById("importHint").textContent = String(e);
  }
};

["f-xp"].forEach(function (id) {
  var el = document.getElementById(id);
  if (!el) return;
  el.addEventListener("input", function () {
    readFormToState();
    updateBar();
  });
  el.addEventListener("change", function () {
    readFormToState();
    updateBar();
  });
});

if (window.ComponentEditor67) {
  cv2Field = ComponentEditor67.mountMessageField(
    document.getElementById("cv2MessageField"),
    {
      label: "Level-up message",
      kind: "level",
      defaultText: DEFAULT_LEVEL_UP,
      value: levelup.message_components,
      placeholders: ["{user.mention}", "{user.name}", "{user.username}", "{level}", "{server.name}", "{guild.name}", "{member.count}"],
      samples: { "{server.name}": guildName, "{guild.name}": guildName },
      helpText:
        "Click text in the preview to edit it; type { for placeholders: " +
        "{user.mention}, {user.name}, {user.username}, {level}, " +
        "{server.name}, {guild.name}, {member.count}. " +
        "Images can use User avatar ({user.avatar}) and containers " +
        "can use Avatar 顏色 for the accent color.",
      onApply: function (value) {
        levelup.message_components = value;
        updateBar();
      },
    }
  );
}

var sysSw = document.getElementById("sysEnabled");
if (sysSw) {
  sysSw.addEventListener("change", function () {
    setEnabled(!!sysSw.checked);
  });
}

document.getElementById("btnPickChannel").onclick = function () {
  openPicker("channel");
};
document.getElementById("btnPickRole").onclick = function () {
  openPicker("role");
};
document.getElementById("pickerClose").onclick = closePicker;
document.getElementById("pickerBackdrop").onclick = closePicker;
document.getElementById("pickerSearch").oninput = renderPicker;
document.getElementById("btnAddRole").onclick = function () {
  const level = parseInt(document.getElementById("f-role-level").value, 10);
  const role_id = document.getElementById("f-role-id").value.trim();
  if (!level || level < 1) {
    toast("Level required", true);
    return;
  }
  if (!role_id) {
    toast("Pick a role", true);
    return;
  }
  if (
    roles.some(function (r) {
      return Number(r.level) === level;
    })
  ) {
    toast("Level already has a reward", true);
    return;
  }
  if (roleBlockedForNew(role_id)) {
    toast("Role already used on another level", true);
    return;
  }
  roles.push({ level: level, role_id: role_id });
  roles.sort(function (a, b) {
    return a.level - b.level;
  });
  document.getElementById("f-role-level").value = "";
  document.getElementById("f-role-id").value = "";
  document.getElementById("rolePickLabel").textContent = "No role";
  renderRoles();
};
document.getElementById("roleList").onclick = function (e) {
  const btn = e.target.closest(".role-del");
  if (!btn) return;
  roles.splice(Number(btn.dataset.i), 1);
  renderRoles();
};
document.getElementById("btnReset").onclick = function () {
  if (!saved) return;
  const o = JSON.parse(saved);
  levelup = o.levelup;
  roles = o.roles;
  syncFormFromState();
};
document.getElementById("btnSave").onclick = async function () {
  readFormToState();
  const btn = document.getElementById("btnSave");
  btn.disabled = true;
  try {
    const res = await fetch("/api/level", {
      method: "POST",
      credentials: "include",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ guild_id: guildId, levelup: levelup, roles: roles }),
    });
    const data = await res.json().catch(function () {
      return {};
    });
    if (!res.ok) toast(data.message || data.error || "Save failed", true);
    else {
      levelup = data.levelup || levelup;
      roles = data.roles || roles;
      normalizeLevelup();
      saved = snap();
      syncFormFromState();
      toast("Saved");
    }
  } catch (e) {
    toast("Network error", true);
  }
  btn.disabled = false;
};

(async function init() {
  let me = {};
  try {
    if (window.Nav67 && Nav67.mount) {
      me =
        (await Nav67.mount({
          mode: "guild",
          guildId: guildId,
          guildIcon: guildIcon,
          guildName: guildName,
          pageTitle: "Level",
        })) || {};
    }
  } catch (e) {}
  if (!me.loggedIn) {
    location.href = "/api/me?go=login";
    return;
  }
  if (!guildId) {
    document.getElementById("guildLabel").textContent = "Missing server id";
    document.getElementById("loadingBox").innerHTML =
      "<span>Missing server id</span>";
    return;
  }
  document.getElementById("guildLabel").textContent = guildName + " · loading";
  try {
    const lvRes = await fetch(
      "/api/level?guild_id=" + encodeURIComponent(guildId),
      {
        credentials: "include",
        cache: "no-store",
      }
    );
    const grRes = await fetch(
      "/api/guild-resources?guild_id=" + encodeURIComponent(guildId),
      {
        credentials: "include",
        cache: "no-store",
      }
    );
    const lv = await lvRes.json().catch(function () {
      return {};
    });
    const gr = await grRes.json().catch(function () {
      return {};
    });
    if (!lvRes.ok) {
      document.getElementById("loadingBox").innerHTML =
        "<span>Could not load level (" +
        (lv.error || lvRes.status) +
        ")</span>";
      return;
    }
    levelup = Object.assign(
      {
        channel_id: "",
        message_components: JSON.stringify([
          { type: 10, content: DEFAULT_LEVEL_UP },
        ]),
        reply_mode: 0,
        admin_xp_per_level: 500,
        enabled: 1,
      },
      lv.levelup || {}
    );
    if (levelup.enabled === undefined || levelup.enabled === null)
      levelup.enabled = 1;
    roles = Array.isArray(lv.roles) ? lv.roles : [];
    legacyRoleIds = new Set(
      roles.map(function (r) {
        return String(r.role_id);
      })
    );
    channels = gr.channels || [];
    guildRoles = gr.roles || [];
    normalizeLevelup();
    saved = snap();
    document.getElementById("loadingBox").hidden = true;
    document.getElementById("mainContent").hidden = false;
    document.getElementById("guildLabel").textContent = guildName + " · loaded";
    syncFormFromState();
  } catch (e) {
    document.getElementById("loadingBox").innerHTML =
      "<span>Network error</span>";
  }
})();
