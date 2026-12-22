/**
 * 67 shared top bar — single source of truth.
 */
(function () {
  var INVITE =
    "https://discord.com/oauth2/authorize?client_id=1509040704406556682&permissions=1103743020151&scope=bot%20applications.commands";
  var SUPPORT = "https://discord.gg/tUACC3a3yy";
  var loggedIn = false;
  var menu = null;
  var accountBtn = null;
  var sheet = null;
  var wired = false;
  var openFrom = null;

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

  function buildDesktopLeft(root) {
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
        '<span class="nav-sep">\u203a</span>';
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
          '<span class="nav-sep">\u203a</span>' +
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
      '<a href="/" id="logoLink" class="nav-logo-link">' +
      '<img class="nav-logo" src="/67-logo.png" alt="67" width="40" height="40" />' +
      "</a>"
    );
  }

  function buildNavHTML(root) {
    return (
      '<div class="nav-wrap">' +
      '<nav class="nav nav-desktop" aria-label="Main">' +
      '<div class="nav-left">' +
      buildDesktopLeft(root) +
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
      '<form class="logout-form" method="POST" action="/api/me?go=logout">' +
      '<button type="submit" class="menu-logout" role="menuitem">' +
      "Log Out " +
      '<span class="material-symbols-outlined">logout</span></button></form>' +
      "</div></div></div></nav>" +
      '<nav class="nav nav-mobile" aria-label="Mobile">' +
      '<div class="mob-slot mob-slot-left">' +
      '<button type="button" class="mob-icon-btn mob-face mob-face-open" id="mobMenuBtn" aria-label="Open menu" aria-expanded="false">' +
      '<span class="material-symbols-outlined">menu</span>' +
      "</button>" +
      '<button type="button" class="mob-icon-btn mob-face mob-face-close" id="mobCloseLeft" aria-label="Close menu">' +
      '<span class="material-symbols-outlined">close</span>' +
      "</button>" +
      "</div>" +
      '<a href="/" class="mob-logo-link" id="mobLogoLink">' +
      '<img class="nav-logo" src="/67-logo.png" alt="67" width="36" height="36" />' +
      "</a>" +
      '<div class="mob-slot mob-slot-right">' +
      '<button type="button" class="mob-icon-btn nav-account mob-face mob-face-open" id="mobAccountBtn" aria-label="Account">' +
      '<span class="material-symbols-outlined user-icon">account_circle</span>' +
      '<img class="user-avatar" id="mobUserAvatar" alt="" width="28" height="28" />' +
      "</button>" +
      '<button type="button" class="mob-icon-btn mob-face mob-face-close" id="mobCloseRight" aria-label="Close menu">' +
      '<span class="material-symbols-outlined">close</span>' +
      "</button>" +
      "</div>" +
      "</nav>" +
      "</div>" +
      '<div class="mob-sheet" id="mobSheet" aria-hidden="true">' +
      '<div class="mob-sheet-body">' +
      '<a class="mob-nav-link" href="/commands">Commands</a>' +
      '<a class="mob-nav-link" href="/status">Status</a>' +
      '<a class="mob-nav-link" href="/docs">Docs</a>' +
      '<div class="mob-divider"></div>' +
      '<a class="mob-row" id="mobDash" href="/dashboard">' +
      '<span class="material-symbols-outlined">dashboard</span> Dashboard</a>' +
      '<a class="mob-row" href="' +
      SUPPORT +
      '" target="_blank" rel="noopener">' +
      '<span class="material-symbols-outlined">help</span> Support Server</a>' +
      "</div>" +
      '<div class="mob-sheet-foot">' +
      '<div class="mob-foot-in" id="mobFootIn" hidden>' +
      '<div class="mob-foot-user">' +
      '<img class="mob-foot-avatar" id="mobFootAvatar" alt="" width="40" height="40" />' +
      '<span class="mob-foot-name" id="mobFootName">User</span>' +
      "</div>" +
      '<form class="logout-form" method="POST" action="/api/me?go=logout">' +
      '<button type="submit" class="mob-foot-logout">Log Out ' +
      '<span class="material-symbols-outlined">logout</span></button></form>' +
      "</div>" +
      '<div class="mob-foot-out" id="mobFootOut">' +
      '<a class="mob-foot-login" href="/api/me?go=login">Log In ' +
      '<span class="material-symbols-outlined">login</span></a>' +
      "</div>" +
      "</div>" +
      "</div>"
    );
  }

  function closeDesktopMenu() {
    if (!menu) return;
    menu.classList.remove("open");
    if (accountBtn) accountBtn.setAttribute("aria-expanded", "false");
  }
  function openDesktopMenu() {
    if (!menu) return;
    menu.classList.add("open");
    if (accountBtn) accountBtn.setAttribute("aria-expanded", "true");
  }

  function openSheet(from) {
    if (!sheet) return;
    openFrom = from === "account" ? "account" : "menu";
    document.body.classList.remove("mob-open-from-menu", "mob-open-from-account");
    document.body.classList.add("mob-menu-open", "mob-open-from-" + openFrom);
    sheet.classList.add("open");
    sheet.setAttribute("aria-hidden", "false");
    var btn = document.getElementById("mobMenuBtn");
    if (btn) btn.setAttribute("aria-expanded", "true");
  }

  function closeSheet() {
    if (!sheet) return;
    sheet.classList.remove("open");
    sheet.setAttribute("aria-hidden", "true");
    document.body.classList.remove(
      "mob-menu-open",
      "mob-open-from-menu",
      "mob-open-from-account"
    );
    openFrom = null;
    var btn = document.getElementById("mobMenuBtn");
    if (btn) btn.setAttribute("aria-expanded", "false");
  }

  function wire() {
    menu = document.getElementById("accountMenu");
    accountBtn = document.getElementById("accountBtn");
    sheet = document.getElementById("mobSheet");

    if (accountBtn) {
      accountBtn.onclick = function (e) {
        e.stopPropagation();
        if (!loggedIn) {
          location.href = "/api/me?go=login";
          return;
        }
        if (menu && menu.classList.contains("open")) closeDesktopMenu();
        else openDesktopMenu();
      };
    }

    if (!wired) {
      document.addEventListener("click", function (e) {
        if (!menu || !menu.classList.contains("open")) return;
        if (menu.contains(e.target) || (accountBtn && accountBtn.contains(e.target))) return;
        closeDesktopMenu();
      });
      document.addEventListener("keydown", function (e) {
        if (e.key === "Escape") {
          closeDesktopMenu();
          closeSheet();
        }
      });
      wired = true;
    }

    var mobMenuBtn = document.getElementById("mobMenuBtn");
    var mobCloseLeft = document.getElementById("mobCloseLeft");
    var mobCloseRight = document.getElementById("mobCloseRight");
    var mobAccountBtn = document.getElementById("mobAccountBtn");
    var mobDash = document.getElementById("mobDash");

    if (mobMenuBtn) {
      mobMenuBtn.onclick = function (e) {
        e.stopPropagation();
        openSheet("menu");
      };
    }
    if (mobCloseLeft) {
      mobCloseLeft.onclick = function (e) {
        e.stopPropagation();
        closeSheet();
      };
    }
    if (mobCloseRight) {
      mobCloseRight.onclick = function (e) {
        e.stopPropagation();
        closeSheet();
      };
    }
    if (mobAccountBtn) {
      mobAccountBtn.onclick = function (e) {
        e.stopPropagation();
        if (!loggedIn) {
          location.href = "/api/me?go=login";
          return;
        }
        openSheet("account");
      };
    }
    if (mobDash) {
      mobDash.onclick = function (e) {
        if (!loggedIn) {
          e.preventDefault();
          location.href = "/api/me?go=login";
        }
      };
    }
  }

  function applyLoggedOutNav() {
    loggedIn = false;
    document.body.classList.remove("is-logged-in");
    closeDesktopMenu();
    closeSheet();
    var logo = document.getElementById("logoLink");
    if (logo) logo.href = "/";
    var mobLogo = document.getElementById("mobLogoLink");
    if (mobLogo) mobLogo.href = "/";
    ["userAvatar", "mobUserAvatar", "menuAvatar", "mobFootAvatar"].forEach(function (id) {
      var el = document.getElementById(id);
      if (el) el.removeAttribute("src");
    });
    if (accountBtn) accountBtn.setAttribute("aria-label", "Login");
    var footIn = document.getElementById("mobFootIn");
    var footOut = document.getElementById("mobFootOut");
    if (footIn) footIn.hidden = true;
    if (footOut) footOut.hidden = false;
    var mobDash = document.getElementById("mobDash");
    if (mobDash) mobDash.classList.add("is-disabled");
  }

  function applyLoggedInNav(me) {
    loggedIn = true;
    document.body.classList.add("is-logged-in");
    var name = me.global_name || me.username || "User";
    var url = avatarUrl(me);
    var logo = document.getElementById("logoLink");
    if (logo) logo.href = "/dashboard";
    var mobLogo = document.getElementById("mobLogoLink");
    if (mobLogo) mobLogo.href = "/dashboard";
    ["userAvatar", "mobUserAvatar", "menuAvatar", "mobFootAvatar"].forEach(function (id) {
      var el = document.getElementById(id);
      if (el) el.src = url;
    });
    if (accountBtn) accountBtn.setAttribute("aria-label", name);
    var mn = document.getElementById("menuName");
    if (mn) mn.textContent = name;
    var fn = document.getElementById("mobFootName");
    if (fn) fn.textContent = name;
    var footIn = document.getElementById("mobFootIn");
    var footOut = document.getElementById("mobFootOut");
    if (footIn) footIn.hidden = false;
    if (footOut) footOut.hidden = true;
    var mobDash = document.getElementById("mobDash");
    if (mobDash) mobDash.classList.remove("is-disabled");
  }

  function ensureCss() {
    if (!document.querySelector('link[href="/shared-nav.css"]') && !document.querySelector('link[href^="/shared-nav.css"]')) {
      var link = document.createElement("link");
      link.rel = "stylesheet";
      link.href = "/shared-nav.css";
      document.head.appendChild(link);
    }
    if (!document.querySelector('link[href^="/tap-reset.css"]')) {
      var tap = document.createElement("link");
      tap.rel = "stylesheet";
      tap.href = "/tap-reset.css?v=1";
      document.head.appendChild(tap);
    }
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
    wire();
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

  ensureCss();
  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", autoMount);
  } else {
    autoMount();
  }

  window.Nav67 = {
    mount: mount,
    applyLoggedOut: applyLoggedOutNav,
    applyLoggedIn: applyLoggedInNav,
    wire: wire,
    openSheet: openSheet,
    closeSheet: closeSheet,
    get loggedIn() {
      return loggedIn;
    },
  };
  window.applyLoggedOutNav = applyLoggedOutNav;
  window.applyLoggedInNav = applyLoggedInNav;
})();
