var loggedIn = false;
var menu = document.getElementById("accountMenu");
var accountBtn = document.getElementById("accountBtn");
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
function avatarUrl(me) {
  return me.avatar && me.id
    ? "https://cdn.discordapp.com/avatars/" + me.id + "/" + me.avatar + ".png?size=128"
    : "https://cdn.discordapp.com/embed/avatars/" + (Number(me.id) % 6) + ".png";
}
function wireAccountMenu() {
  if (!accountBtn) return;
  accountBtn.addEventListener("click", function (e) {
    e.stopPropagation();
    if (!loggedIn) { location.href = "/api/me?go=login"; return; }
    if (menu.classList.contains("open")) closeMenu(); else openMenu();
  });
  document.addEventListener("click", function (e) {
    if (!menu || !menu.classList.contains("open")) return;
    if (menu.contains(e.target) || accountBtn.contains(e.target)) return;
    closeMenu();
  });
  document.addEventListener("keydown", function (e) { if (e.key === "Escape") closeMenu(); });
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
wireAccountMenu();
window.Nav67 = {
  applyLoggedOut: applyLoggedOutNav,
  applyLoggedIn: applyLoggedInNav,
  wire: wireAccountMenu,
  get loggedIn() { return loggedIn; }
};
