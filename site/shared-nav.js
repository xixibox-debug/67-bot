/**
 * 67 shared top bar — single source of truth.
 * Usage:
 *   <link rel="stylesheet" href="/shared-nav.css" />
 *   <div id="nav-root"></div>
 *   <script src="/shared-nav.js"></script>
 * Optional on #nav-root:
 *   data-mode="guild" data-guild-id data-guild-icon data-guild-name data-page-title
 * Also auto-replaces any legacy .nav-wrap when script loads.
 */
(function () {
  var INVITE =
    "https://discord.com/oauth2/authorize?client_id=1509040704406556682&permissions=8&scope=bot%20applications.commands";
  var SUPPORT = "https://discord.gg/tUACC3a3yy";
  var loggedIn = false;
  var menu = null;
  var accountBtn = null;

  function esc(s) {
    return String(s == null ? "" : s)
      .replace(/&/g, "\u0026amp;")
      .replace(/</g, "\u0026lt;")
      .replace(/>/g, "\u0026gt;")
      .replace(/"/g, "\u0026quot;");
  }

  function avatarUrl(me) {
    return me.avatar && me.id
      ? "https://cdn.discordapp.com/avatars/" + me.id + "/" + me.avatar + ".png?size=128"
      : "https://cdn.discordapp.com/embed/avatars/" + (Number(me.id) % 6) + ".png";
  }

  function guildIconUrl(guildId, iconHash) {
    if (!guildId || !iconHash) return "/67-logo.png";
    return "https://cdn.discordapp.com/icons/" + guildId + "/" + iconHash + ".png?size=64";
  }

  function buildLeft(root) {
    var mode = (root.getAttribute("data-mode") || "default").toLowerCase();
    if (mode === "guild") {
      var gid = root.getAttribute("data-guild-id") || "";
      var gicon = root.getAttribute("data-guild-icon") || "";
      var gname = root.getAttribute("data-guild-name") || "Server";
      var pageTitle = root.getAttribute("data-page-title") || "";
      var back =
        "/guild.html?id=" +
        encodeURIComponent(gid) +
        "&name=" +
        encodeURIComponent(gname) +
        (gicon ? "&icon=" + encodeURIComponent(gicon) : "");
      var iconSrc = guildIconUrl(gid, gicon);
      var html =
        '<div class="nav-crumb">' +
        '<a href="/dashboard" title="Dashboard">' +
        '<img class="nav-logo" src="/67-logo.png" alt="67" width="36" height="36" />' +
        "</a>" +
        '<span class="nav-sep">›</span>';
      if (pageTitle) {
        html +=
          '<a href="' +
          esc(back) +
          '" title="' +
          esc(gname) +
          '">' +
          '<img class="nav-guild-icon" id="guildIcon" src="' +
          esc(iconSrc) +
          '" alt="" width="36" height="36" onerror="this.src=\'/67-logo.png\'" />' +
          "</a>" +
          '<span class="nav-sep">›</span>' +
          '<span class="nav-page-title">' +
          esc(pageTitle) +
          "</span>";
      } else {
        html +=
          '<img class="nav-guild-icon" id="guildIcon" src="' +
          esc(iconSrc) +
          '" alt="" width="36" height="36" onerror="this.src=\'/67-logo.png\'" />';
      }
      html += "</div>";
      return html;
    }
    return (
      '<a href="/" id="logoLink">' +
      '<img class="nav-logo" src="/67-logo.png" alt="67" width="40" height="40" />' +
      "</a>"
    );
  }

  function buildNavHTML(root) {
    return (
      '<div class="nav-wrap"><nav class="nav">' +
      '<div class="nav-left">' +
      buildLeft(root) +
      "</div>" +
      '<div class="nav-actions">' +
      '<div class="nav-links">' +
      '<a href="/commands">Commands</a>' +
      '<a href="/status">Status</a>' +
      '<a href="/docs">Docs</a>' +
      "</div>" +
      '<a class="btn-add" href="' +
      INVITE +
      '">Add to Server</a>' +
      '<div class="account-wrap">' +
      '<button type="button" class="nav-account" id="accountBtn" aria-label="Account" aria-expanded="false">' +
      '<span class="material-symbols-outlined user-icon">account_circle</span>' +
      '<img class="user-avatar" id="userAvatar" alt="" width="32" height="32" />' +
      "</button>" +
      '<div class="account-menu" id="accountMenu" role="menu">' +
      '<div class="menu-head">' +
      '<span class="menu-name" id="menuName">User</span>' +
      '<img class="menu-avatar" id="menuAvatar" alt="" width="52" height="52" />' +
      "</div>" +
      '<a class="menu-item" href="/dashboard" role="menuitem">' +
      '<span class="material-symbols-outlined">dashboard</span> Dashboard</a>' +
      '<a class="menu-item" href="' +
      SUPPORT +
      '" target="_blank" rel="noopener" role="menuitem">' +
      '<span class="material-symbols-outlined">help</span> Support Server</a>' +
      '<a class="menu-logout" href="/api/me?go=logout" role="menuitem">' +
      "Log Out " +
      '<span class="material-symbols-outlined">logout</span></a>' +
      "</div></div></div></nav></div>"
    );
  }

  function closeMenu() {
    if (!menu) return;
    menu.classList.remove("open");
    if (accountBtn) accountBtn.setAttribute("aria-expanded", "false");
  }
  function openMenu() {
    if (!menu) return;
    menu.classList.add("open");
    if (accountBtn) accountBtn.setAttribute("aria-expanded", "true");
  }

  function wireAccountMenu() {
    menu = document.getElementById("accountMenu");
    accountBtn = document.getElementById("accountBtn");
    if (!accountBtn) return;
    accountBtn.onclick = function (e) {
      e.stopPropagation();
      if (!loggedIn) {
        location.href = "/api/me?go=login";
        return;
      }
      if (menu && menu.classList.contains("open")) closeMenu();
      else openMenu();
    };
    document.addEventListener("click", function (e) {
      if (!menu || !menu.classList.contains("open")) return;
      if (menu.contains(e.target) || accountBtn.contains(e.target)) return;
      closeMenu();
    });
    document.addEventListener("keydown", function (e) {
      if (e.key === "Escape") closeMenu();
    });
  }

  function applyLoggedOutNav() {
    loggedIn = false;
    document.body.classList.remove("is-logged-in");
    closeMenu();
    var logo = document.getElementById("logoLink");
    var avatar = document.getElementById("userAvatar");
    if (logo) logo.href = "/";
    if (avatar) avatar.removeAttribute("src");
    if (accountBtn) accountBtn.setAttribute("aria-label", "Login");
  }

  function applyLoggedInNav(me) {
    loggedIn = true;
    document.body.classList.add("is-logged-in");
    var name = me.global_name || me.username || "User";
    var url = avatarUrl(me);
    var logo = document.getElementById("logoLink");
    var avatar = document.getElementById("userAvatar");
    if (logo) logo.href = "/dashboard";
    if (avatar) avatar.src = url;
    if (accountBtn) accountBtn.setAttribute("aria-label", name);
    var mn = document.getElementById("menuName");
    var ma = document.getElementById("menuAvatar");
    if (mn) mn.textContent = name;
    if (ma) ma.src = url;
  }

  function ensureCss() {
    if (document.querySelector('link[href="/shared-nav.css"]')) return;
    var link = document.createElement("link");
    link.rel = "stylesheet";
    link.href = "/shared-nav.css";
    document.head.appendChild(link);
  }

  function getRoot() {
    var root = document.getElementById("nav-root");
    if (root) return root;
    var legacy = document.querySelector(".nav-wrap");
    if (legacy) {
      root = document.createElement("div");
      root.id = "nav-root";
      legacy.parentNode.replaceChild(root, legacy);
      return root;
    }
    root = document.createElement("div");
    root.id = "nav-root";
    if (document.body.firstChild) document.body.insertBefore(root, document.body.firstChild);
    else document.body.appendChild(root);
    return root;
  }

  function mount(opts) {
    opts = opts || {};
    ensureCss();
    var root = getRoot();
    if (opts.mode) root.setAttribute("data-mode", opts.mode);
    if (opts.guildId != null) root.setAttribute("data-guild-id", opts.guildId);
    if (opts.guildIcon != null) root.setAttribute("data-guild-icon", opts.guildIcon);
    if (opts.guildName != null) root.setAttribute("data-guild-name", opts.guildName);
    if (opts.pageTitle != null) root.setAttribute("data-page-title", opts.pageTitle);
    root.innerHTML = buildNavHTML(root);
    wireAccountMenu();
    applyLoggedOutNav();
    return fetch("/api/me", { cache: "no-store", credentials: "include" })
      .then(function (r) {
        return r.json();
      })
      .then(function (me) {
        if (me && me.loggedIn) applyLoggedInNav(me);
        return me || {};
      })
      .catch(function () {
        return {};
      });
  }

  function autoMount() {
    if (!document.body) return;
    return mount();
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", autoMount);
  } else {
    autoMount();
  }

  window.Nav67 = {
    mount: mount,
    applyLoggedOut: applyLoggedOutNav,
    applyLoggedIn: applyLoggedInNav,
    wire: wireAccountMenu,
    get loggedIn() {
      return loggedIn;
    },
  };
  window.applyLoggedOutNav = applyLoggedOutNav;
  window.applyLoggedInNav = applyLoggedInNav;
})();
