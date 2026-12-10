/**
 * ComponentEditor67 - visual Components V2 editor for the 67 dashboard.
 *
 * Discoflow-style visual editing for the streaks-up / level-up
 * announcement definitions (JSON array of raw Discord Components V2
 * component objects). Each announcement is ONE always-V2 message: the
 * definition can never be empty and there is no plain-text fallback.
 * Pages mount a compact message field (mountMessageField: live preview
 * + Edit button); the full editor opens in a modal and edits are staged
 * until Apply commits them to the page state (persistence still happens
 * only through the page's normal Save).
 *
 * The validation logic below is a faithful copy of
 * site/functions/_lib/components-v2.js (which mirrors the bot renderer in
 * main.py). KEEP THE THREE IN SYNC: same whitelist, same limits, same
 * error messages. The editor only offers whitelist components, so a
 * definition built visually can only fail validation on content issues
 * (empty/invalid URLs, over-long text), which are flagged inline.
 *
 * The pure logic (tree ops, validation, markdown, preview rendering) is
 * exported for node tests; mount() builds the DOM UI in the browser.
 */
(function (global) {
  "use strict";

  var T_ACTION_ROW = 1;
  var T_BUTTON = 2;
  var T_SECTION = 9;
  var T_TEXT = 10;
  var T_THUMBNAIL = 11;
  var T_GALLERY = 12;
  var T_SEPARATOR = 14;
  var T_CONTAINER = 17;

  var MAX_COMPONENTS = 40;
  var MAX_TEXT = 4000;
  var MAX_LABEL = 80;
  var MAX_DESC = 1024;
  var MAX_BYTES = 32768;

  var TOP_TYPES = [T_CONTAINER, T_TEXT, T_SEPARATOR, T_SECTION, T_GALLERY, T_ACTION_ROW];
  var CONTAINER_TYPES = [T_TEXT, T_SEPARATOR, T_SECTION, T_GALLERY, T_ACTION_ROW];

  var TYPE_NAMES = {};
  TYPE_NAMES[T_CONTAINER] = "Container";
  TYPE_NAMES[T_TEXT] = "Text";
  TYPE_NAMES[T_SEPARATOR] = "Separator";
  TYPE_NAMES[T_SECTION] = "Section";
  TYPE_NAMES[T_GALLERY] = "Media gallery";
  TYPE_NAMES[T_ACTION_ROW] = "Link buttons";
  TYPE_NAMES[T_THUMBNAIL] = "Thumbnail";
  TYPE_NAMES[T_BUTTON] = "Link button";

  function isObj(v) {
    return v !== null && typeof v === "object" && !Array.isArray(v);
  }
  function isInt(v) {
    return typeof v === "number" && Number.isInteger(v);
  }
  function clone(v) {
    return v === undefined ? undefined : JSON.parse(JSON.stringify(v));
  }
  function escHtml(s) {
    return String(s == null ? "" : s)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  }

  /* ---------------- component factories ---------------- */

  function createButton() {
    return { type: T_BUTTON, style: 5, label: "Open link", url: "https://example.com" };
  }
  function createThumbnail() {
    return { type: T_THUMBNAIL, media: { url: "https://67.bot.cd/67-logo.png" } };
  }
  function createComponent(type) {
    switch (type) {
      case T_CONTAINER:
        return {
          type: T_CONTAINER,
          accent_color: 0xf7b0b8,
          components: [{ type: T_TEXT, content: "Text inside the container" }],
        };
      case T_TEXT:
        return { type: T_TEXT, content: "New text" };
      case T_SEPARATOR:
        return { type: T_SEPARATOR, divider: true, spacing: 1 };
      case T_SECTION:
        return {
          type: T_SECTION,
          components: [{ type: T_TEXT, content: "**Heading**" }],
          accessory: createThumbnail(),
        };
      case T_GALLERY:
        return {
          type: T_GALLERY,
          items: [{ media: { url: "https://67.bot.cd/67-logo.png" } }],
        };
      case T_ACTION_ROW:
        return { type: T_ACTION_ROW, components: [createButton()] };
      default:
        return null;
    }
  }

  /* ---------------- counting ---------------- */

  function countNode(node) {
    if (!isObj(node)) return 0;
    var n = 1;
    if (node.type === T_CONTAINER && Array.isArray(node.components)) {
      node.components.forEach(function (c) { n += countNode(c); });
    } else if (node.type === T_SECTION) {
      if (Array.isArray(node.components))
        node.components.forEach(function (c) { n += countNode(c); });
      if (isObj(node.accessory)) n += countNode(node.accessory);
    } else if (node.type === T_ACTION_ROW && Array.isArray(node.components)) {
      node.components.forEach(function (c) { n += countNode(c); });
    }
    // MediaGallery items are not counted (matches Discord / the validator).
    return n;
  }
  function countComponents(def) {
    if (!Array.isArray(def)) return 0;
    return def.reduce(function (sum, node) { return sum + countNode(node); }, 0);
  }

  /* ---------------- validation (copy of _lib/components-v2.js) ----------------
   * Same rules and messages as the server validator. The server throws on
   * the first error; here errors are collected so the UI can list them,
   * and errors[0] is the same first error the server would report. */

  function mediaUrl(node) {
    if (!isObj(node.media)) return null;
    var url = node.media.url;
    if (typeof url !== "string" || !url) return null;
    if (
      url.indexOf("https://") === 0 ||
      url.indexOf("http://") === 0 ||
      url.indexOf("attachment://") === 0
    ) {
      return url;
    }
    return null;
  }

  function Checker() {
    this.count = 0;
    this.errors = [];
  }
  Checker.prototype.err = function (msg) {
    this.errors.push(msg);
  };
  Checker.prototype.take = function (node) {
    if (!isObj(node)) { this.err("component is not an object"); return false; }
    this.count += 1;
    if (this.count > MAX_COMPONENTS) this.err("too many components (max 40)");
    if (!isInt(node.type)) { this.err("component type missing"); return false; }
    return true;
  };
  Checker.prototype.text = function (node) {
    if (typeof node.content !== "string") this.err("TextDisplay content missing");
    else if (node.content.length > MAX_TEXT)
      this.err("TextDisplay content too long (max 4000)");
  };
  Checker.prototype.desc = function (node) {
    if (node.description === undefined || node.description === null) return;
    if (typeof node.description !== "string") this.err("description is not a string");
    else if (node.description.length > MAX_DESC)
      this.err("description too long (max 1024)");
  };
  Checker.prototype.any = function (node) {
    if (!this.take(node)) return;
    switch (node.type) {
      case T_TEXT: this.text(node); return;
      case T_SEPARATOR: this.separator(node); return;
      case T_CONTAINER: this.container(node); return;
      case T_SECTION: this.section(node); return;
      case T_GALLERY: this.gallery(node); return;
      case T_ACTION_ROW: this.actionRow(node); return;
      default:
        this.err("component type " + node.type + " is not allowed here");
        return;
    }
  };
  Checker.prototype.separator = function (node) {
    if (node.divider !== undefined && typeof node.divider !== "boolean")
      this.err("separator divider must be a boolean");
    if (
      node.spacing !== undefined &&
      !(isInt(node.spacing) && (node.spacing === 1 || node.spacing === 2))
    )
      this.err("separator spacing must be 1 or 2");
  };
  Checker.prototype.container = function (node) {
    if (!Array.isArray(node.components) || node.components.length === 0) {
      this.err("container needs components");
    } else {
      var self = this;
      node.components.forEach(function (child) {
        if (!isObj(child) || CONTAINER_TYPES.indexOf(child.type) < 0) {
          self.err("component type not allowed in container");
          return;
        }
        self.any(child);
      });
    }
    if (node.accent_color !== undefined && node.accent_color !== null) {
      if (!isInt(node.accent_color) || node.accent_color < 0 || node.accent_color > 0xffffff)
        this.err("accent_color must be an integer 0..16777215");
    }
    if (node.spoiler !== undefined && typeof node.spoiler !== "boolean")
      this.err("container spoiler must be a boolean");
  };
  Checker.prototype.section = function (node) {
    if (
      !Array.isArray(node.components) ||
      node.components.length < 1 ||
      node.components.length > 3
    ) {
      this.err("section needs 1-3 TextDisplays");
    } else {
      var self = this;
      node.components.forEach(function (child) {
        if (!isObj(child) || child.type !== T_TEXT) {
          self.err("section children must be TextDisplay");
          return;
        }
        self.any(child);
      });
    }
    if (!isObj(node.accessory)) {
      this.err("section accessory missing");
    } else if (node.accessory.type === T_THUMBNAIL) this.thumbnail(node.accessory);
    else if (node.accessory.type === T_BUTTON) this.button(node.accessory);
    else this.err("section accessory must be a Thumbnail or a link Button");
  };
  Checker.prototype.thumbnail = function (node) {
    this.take(node);
    if (mediaUrl(node) === null) this.err("thumbnail media url invalid");
    if (node.spoiler !== undefined && typeof node.spoiler !== "boolean")
      this.err("thumbnail spoiler must be a boolean");
    this.desc(node);
  };
  Checker.prototype.gallery = function (node) {
    if (!Array.isArray(node.items) || node.items.length < 1 || node.items.length > 10) {
      this.err("media gallery needs 1-10 items");
      return;
    }
    var self = this;
    node.items.forEach(function (it) {
      if (!isObj(it)) { self.err("gallery item is not an object"); return; }
      if (mediaUrl(it) === null) self.err("gallery item media url invalid");
      if (it.spoiler !== undefined && typeof it.spoiler !== "boolean")
        self.err("gallery item spoiler must be a boolean");
      self.desc(it);
    });
  };
  Checker.prototype.button = function (node) {
    this.take(node);
    if (node.custom_id !== undefined && node.custom_id !== null)
      this.err("interactive buttons (custom_id) are not allowed");
    if (node.style !== 5) this.err("only link buttons (style 5) are allowed");
    if (
      typeof node.url !== "string" ||
      !(node.url.indexOf("https://") === 0 || node.url.indexOf("http://") === 0)
    )
      this.err("link button url invalid");
    var hasLabel = false;
    if (node.label !== undefined && node.label !== null) {
      if (typeof node.label !== "string") this.err("button label is not a string");
      else if (node.label.length > MAX_LABEL)
        this.err("button label too long (max 80)");
      else hasLabel = node.label.length > 0;
    }
    var hasEmoji = false;
    if (node.emoji !== undefined && node.emoji !== null) {
      if (!isObj(node.emoji) || typeof node.emoji.name !== "string" || !node.emoji.name)
        this.err("button emoji invalid");
      else if (
        node.emoji.id !== undefined &&
        node.emoji.id !== null &&
        !(typeof node.emoji.id === "string" && /^\d+$/.test(node.emoji.id))
      )
        this.err("button emoji id invalid");
      else hasEmoji = true;
    }
    if (!hasLabel && !hasEmoji) this.err("link button needs a label or an emoji");
    if (node.disabled !== undefined && typeof node.disabled !== "boolean")
      this.err("button disabled must be a boolean");
  };
  Checker.prototype.actionRow = function (node) {
    if (
      !Array.isArray(node.components) ||
      node.components.length < 1 ||
      node.components.length > 5
    ) {
      this.err("action row needs 1-5 buttons");
      return;
    }
    var self = this;
    node.components.forEach(function (child) {
      if (!isObj(child) || child.type !== T_BUTTON) {
        self.err("action row children must be buttons");
        return;
      }
      self.button(child);
    });
  };

  var EMPTY_ERROR = "components must be a non-empty JSON array";

  /**
   * Validate a definition given as a raw string (like the server) or as an
   * already-parsed array (editor state). The message is always V2, so an
   * empty definition (null, "", "[]", []) is invalid — there is no
   * cleared/plain-text state to fall back to.
   * Returns { ok, error, errors, value, count } where value is the
   * canonical JSON string to store.
   */
  function validateDefinition(raw) {
    if (raw === null || raw === undefined)
      return { ok: false, error: EMPTY_ERROR, errors: [EMPTY_ERROR], value: null, count: 0 };
    var data;
    if (Array.isArray(raw)) {
      data = raw;
      if (data.length === 0)
        return { ok: false, error: EMPTY_ERROR, errors: [EMPTY_ERROR], value: null, count: 0 };
    } else if (typeof raw === "string") {
      var trimmed = raw.trim();
      if (!trimmed)
        return { ok: false, error: EMPTY_ERROR, errors: [EMPTY_ERROR], value: null, count: 0 };
      var bytes =
        typeof TextEncoder !== "undefined"
          ? new TextEncoder().encode(trimmed).length
          : trimmed.length;
      if (bytes > MAX_BYTES)
        return {
          ok: false,
          error: "components JSON too large (max 32768 bytes)",
          errors: ["components JSON too large (max 32768 bytes)"],
          value: null,
          count: 0,
        };
      try {
        data = JSON.parse(trimmed);
      } catch (e) {
        return {
          ok: false,
          error: "invalid JSON: " + e.message,
          errors: ["invalid JSON: " + e.message],
          value: null,
          count: 0,
        };
      }
      if (!Array.isArray(data) || data.length === 0)
        return {
          ok: false,
          error: EMPTY_ERROR,
          errors: [EMPTY_ERROR],
          value: null,
          count: 0,
        };
    } else {
      return {
        ok: false,
        error: "components must be a JSON string",
        errors: ["components must be a JSON string"],
        value: null,
        count: 0,
      };
    }
    var check = new Checker();
    data.forEach(function (node) {
      if (!isObj(node) || TOP_TYPES.indexOf(node.type) < 0) {
        check.err("top-level component type not allowed");
        return;
      }
      check.any(node);
    });
    var value = JSON.stringify(data);
    if (value.length > MAX_BYTES && check.errors.length === 0)
      check.err("components JSON too large (max 32768 bytes)");
    return {
      ok: check.errors.length === 0,
      error: check.errors.length ? check.errors[0] : null,
      errors: check.errors,
      value: check.errors.length ? null : value,
      count: check.count,
    };
  }

  function parseDefinition(raw) {
    var v = validateDefinition(raw);
    if (!v.ok) return { ok: false, error: v.error, errors: v.errors, def: null };
    return { ok: true, error: null, errors: [], def: JSON.parse(v.value) };
  }
  function serializeDefinition(def) {
    return JSON.stringify(Array.isArray(def) ? def : []);
  }

  /* The feature defaults: a single top-level TextDisplay. Reset-to-default
   * in the modal loads this as a staged edit. */
  var DEFAULT_TEXTS = {
    streaks: "{user.mention}, Streak up! 🔥{streak}",
    level: "Level up to {level}!",
  };
  function defaultTextFor(kind) {
    return DEFAULT_TEXTS[kind] || DEFAULT_TEXTS.streaks;
  }
  function defaultDefinition(kindOrText) {
    var text =
      kindOrText && DEFAULT_TEXTS[kindOrText]
        ? DEFAULT_TEXTS[kindOrText]
        : kindOrText || DEFAULT_TEXTS.streaks;
    return [{ type: T_TEXT, content: text }];
  }

  /* ---------------- tree operations ----------------
   * Paths address structural nodes: [i] is a top-level item, [i, j] is
   * child j of the container at top-level i. Section texts/accessory,
   * gallery items and buttons are edited through the property panel of
   * their parent node, not as tree nodes. All ops mutate a deep-cloned
   * definition and return { def, path } (path = new selection) or
   * { def, path, error } when the op is not allowed. */

  function getNode(def, path) {
    if (!Array.isArray(def) || !path || !path.length) return null;
    var node = def[path[0]];
    if (path.length === 1) return node || null;
    if (!isObj(node) || !Array.isArray(node.components)) return null;
    return node.components[path[1]] || null;
  }
  function parentList(def, path) {
    if (!path || path.length === 1) return def;
    var parent = def[path[0]];
    return isObj(parent) && Array.isArray(parent.components)
      ? parent.components
      : null;
  }
  function allowedInList(listPath, type) {
    // listPath [] = top level, [i] = inside the container at i
    if (!listPath || listPath.length === 0) return TOP_TYPES.indexOf(type) >= 0;
    return CONTAINER_TYPES.indexOf(type) >= 0;
  }

  function addComponent(def, selectedPath, type) {
    var next = clone(def) || [];
    var node = createComponent(type);
    if (!node) return { def: next, path: selectedPath, error: "Unknown component" };
    if (countComponents(next) + countNode(node) > MAX_COMPONENTS)
      return { def: def, path: selectedPath, error: "Too many components (max 40)" };
    var sel = getNode(next, selectedPath);
    // Selected container + type allowed inside it -> append as its child.
    if (sel && sel.type === T_CONTAINER && allowedInList(selectedPath, type)) {
      sel.components.push(node);
      return { def: next, path: [selectedPath[0], sel.components.length - 1] };
    }
    // Otherwise insert as a sibling after the selection when allowed there.
    if (sel && selectedPath && selectedPath.length) {
      var listPath = selectedPath.slice(0, -1);
      if (allowedInList(listPath, type)) {
        var list = parentList(next, selectedPath);
        var at = selectedPath[selectedPath.length - 1] + 1;
        list.splice(at, 0, node);
        return { def: next, path: listPath.concat([at]) };
      }
    }
    // Fall back to appending at the top level.
    if (TOP_TYPES.indexOf(type) < 0)
      return { def: def, path: selectedPath, error: "That component cannot go here" };
    next.push(node);
    return { def: next, path: [next.length - 1] };
  }

  function deleteComponent(def, path) {
    var next = clone(def) || [];
    var list = parentList(next, path);
    if (!list || !path || !path.length || !list[path[path.length - 1]])
      return { def: def, path: path, error: "Nothing selected" };
    var idx = path[path.length - 1];
    list.splice(idx, 1);
    // A container must keep at least one child: removing its last child
    // removes the container itself.
    if (path.length === 2 && list.length === 0) {
      next.splice(path[0], 1);
      var selAfter = Math.min(path[0], next.length - 1);
      return { def: next, path: next.length ? [selAfter] : null };
    }
    if (list.length === 0) return { def: next, path: null };
    var newIdx = Math.min(idx, list.length - 1);
    return { def: next, path: path.slice(0, -1).concat([newIdx]) };
  }

  function duplicateComponent(def, path) {
    var next = clone(def) || [];
    var node = getNode(next, path);
    var list = parentList(next, path);
    if (!node || !list) return { def: def, path: path, error: "Nothing selected" };
    if (countComponents(next) + countNode(node) > MAX_COMPONENTS)
      return { def: def, path: path, error: "Too many components (max 40)" };
    var idx = path[path.length - 1];
    list.splice(idx + 1, 0, clone(node));
    return { def: next, path: path.slice(0, -1).concat([idx + 1]) };
  }

  function moveComponent(def, path, dir) {
    var next = clone(def) || [];
    var list = parentList(next, path);
    if (!list || !path || !path.length)
      return { def: def, path: path, error: "Nothing selected" };
    var idx = path[path.length - 1];
    var to = idx + (dir < 0 ? -1 : 1);
    if (to < 0 || to >= list.length)
      return { def: def, path: path, error: dir < 0 ? "Already at the top" : "Already at the bottom" };
    var tmp = list[idx];
    list[idx] = list[to];
    list[to] = tmp;
    return { def: next, path: path.slice(0, -1).concat([to]) };
  }

  function moveIntoContainer(def, path) {
    var next = clone(def) || [];
    if (!path || path.length !== 1)
      return { def: def, path: path, error: "Only top-level items can move into a container" };
    var node = next[path[0]];
    if (!node) return { def: def, path: path, error: "Nothing selected" };
    if (CONTAINER_TYPES.indexOf(node.type) < 0)
      return { def: def, path: path, error: TYPE_NAMES[node.type] + " cannot go inside a container" };
    // Prefer the container right above, else the one right below.
    var target = -1;
    if (path[0] > 0 && next[path[0] - 1].type === T_CONTAINER) target = path[0] - 1;
    else if (path[0] + 1 < next.length && next[path[0] + 1].type === T_CONTAINER)
      target = path[0] + 1;
    if (target < 0)
      return { def: def, path: path, error: "No neighbouring container to move into" };
    next.splice(path[0], 1);
    if (target > path[0]) target -= 1;
    next[target].components.push(node);
    return { def: next, path: [target, next[target].components.length - 1] };
  }

  function moveOutOfContainer(def, path) {
    var next = clone(def) || [];
    if (!path || path.length !== 2)
      return { def: def, path: path, error: "Only items inside a container can move out" };
    var container = next[path[0]];
    if (!isObj(container) || !Array.isArray(container.components))
      return { def: def, path: path, error: "Nothing selected" };
    var node = container.components[path[1]];
    if (!node) return { def: def, path: path, error: "Nothing selected" };
    container.components.splice(path[1], 1);
    var insertAt = path[0] + 1;
    next.splice(insertAt, 0, node);
    // Container left empty -> remove it; selection index shifts down.
    if (container.components.length === 0) {
      next.splice(path[0], 1);
      insertAt -= 1;
    }
    return { def: next, path: [insertAt] };
  }

  /* ---------------- drag-and-drop reordering ----------------
   * A drop target is { listPath, index }: insert the dragged node into
   * the list addressed by listPath ([] = top level, [i] = children of
   * the container at top-level i) at position index, where index is in
   * PRE-removal coordinates (0..list length, as the user sees the tree
   * before the drop). moveNodeTo converts to post-removal coordinates,
   * including removing a container left empty by dragging its last
   * child out (same rule as delete/move-out). Nesting rules reuse
   * allowedInList, so drag can never produce a definition the palette
   * could not: containers only at the top level, everything else at
   * the top level or inside a container. Whole nodes move, so inner
   * limits (section 1-3 texts, gallery 1-10 items, action row 1-5
   * buttons, total count) are unaffected by a drop. */

  function sameListPath(a, b) {
    if (!a || !b || a.length !== b.length) return false;
    for (var i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
    return true;
  }

  function dropList(def, listPath) {
    if (!listPath || listPath.length === 0) return def;
    if (listPath.length !== 1) return null;
    var parent = def[listPath[0]];
    if (!isObj(parent) || parent.type !== T_CONTAINER || !Array.isArray(parent.components))
      return null;
    return parent.components;
  }

  function isNoopDrop(fromPath, target) {
    if (!fromPath || !target) return false;
    if (!sameListPath(fromPath.slice(0, -1), target.listPath)) return false;
    var idx = fromPath[fromPath.length - 1];
    return target.index === idx || target.index === idx + 1;
  }

  function canDrop(def, fromPath, target) {
    if (!Array.isArray(def) || !fromPath || !target || !Array.isArray(target.listPath))
      return false;
    var node = getNode(def, fromPath);
    if (!node) return false;
    // Never into itself or its own descendant: dragging the container
    // at [i] into the list [i] (its children).
    if (fromPath.length === 1 && target.listPath.length === 1 &&
        target.listPath[0] === fromPath[0])
      return false;
    var list = dropList(def, target.listPath);
    if (!list) return false;
    if (!isInt(target.index) || target.index < 0 || target.index > list.length)
      return false;
    if (!allowedInList(target.listPath, node.type)) return false;
    if (isNoopDrop(fromPath, target)) return false;
    return true;
  }

  function moveNodeTo(def, fromPath, target) {
    if (!canDrop(def, fromPath, target))
      return { def: def, path: fromPath, error: "That component cannot go there" };
    var next = clone(def);
    var node = getNode(next, fromPath);
    var srcIdx = fromPath[fromPath.length - 1];
    var listPath = target.listPath.slice();
    var index = target.index;
    var sameList = sameListPath(fromPath.slice(0, -1), listPath);
    var removedTop = -1;
    if (fromPath.length === 1) {
      next.splice(srcIdx, 1);
      removedTop = srcIdx;
    } else {
      var container = next[fromPath[0]];
      container.components.splice(srcIdx, 1);
      if (container.components.length === 0 && !sameList) {
        next.splice(fromPath[0], 1);
        removedTop = fromPath[0];
      }
    }
    if (sameList) {
      if (srcIdx < index) index -= 1;
    } else if (removedTop >= 0) {
      if (listPath.length === 1 && removedTop < listPath[0]) listPath[0] -= 1;
      if (listPath.length === 0 && removedTop < index) index -= 1;
    }
    var list = dropList(next, listPath);
    if (!list) return { def: def, path: fromPath, error: "That component cannot go there" };
    if (index < 0) index = 0;
    if (index > list.length) index = list.length;
    list.splice(index, 0, node);
    return { def: next, path: listPath.concat([index]) };
  }

  /**
   * Pure geometry: given the tree rows in visual order
   * ({ path, top, bottom, left } in tree-box coordinates, left = the
   * row's indent) and a pointer position in the same coordinates,
   * return the drop target the indicator should show, or null when
   * the pointer is over a no-op / invalid spot with no sensible
   * fallback. Candidates are tried in order; the first canDrop wins,
   * except a no-op primary candidate suppresses fallbacks (hovering
   * the dragged row itself shows no indicator rather than jumping to
   * a neighbouring target).
   */
  function dropTargetForPointer(def, fromPath, rows, pointer) {
    if (!rows || !rows.length || !pointer) return null;
    function pick(candidates) {
      for (var i = 0; i < candidates.length; i++) {
        var c = candidates[i];
        if (isNoopDrop(fromPath, c)) return null;
        if (canDrop(def, fromPath, c)) return c;
      }
      return null;
    }
    function intoEnd(i) {
      var list = dropList(def, [i]);
      return { listPath: [i], index: list ? list.length : 0 };
    }
    var first = rows[0];
    var last = rows[rows.length - 1];
    if (pointer.y < first.top) return pick([{ listPath: [], index: 0 }]);
    if (pointer.y > last.bottom) {
      var cands = [];
      if (last.path.length === 2 && pointer.x >= last.left - 4)
        cands.push(intoEnd(last.path[0]));
      cands.push({ listPath: [], index: def.length });
      if (last.path.length === 2) cands.push(intoEnd(last.path[0]));
      return pick(cands);
    }
    var row = null;
    for (var r = 0; r < rows.length; r++) {
      if (pointer.y >= rows[r].top && pointer.y <= rows[r].bottom) { row = rows[r]; break; }
    }
    if (!row) {
      // In a gap between rows: snap to the nearest row edge.
      for (var g = 0; g < rows.length - 1; g++) {
        if (pointer.y > rows[g].bottom && pointer.y < rows[g + 1].top) {
          row = pointer.y - rows[g].bottom <= rows[g + 1].top - pointer.y
            ? rows[g] : rows[g + 1];
          break;
        }
      }
      if (!row) return null;
    }
    var node = getNode(def, row.path);
    if (!node) return null;
    var h = Math.max(1, row.bottom - row.top);
    var f = (pointer.y - row.top) / h;
    if (row.path.length === 1 && node.type === T_CONTAINER) {
      var i = row.path[0];
      if (f < 0.35)
        return pick([
          { listPath: [], index: i },
          intoEnd(i),
        ]);
      return pick([
        intoEnd(i),
        { listPath: [], index: i + 1 },
        { listPath: [], index: i },
      ]);
    }
    if (row.path.length === 2) {
      var ci = row.path[0];
      var cj = row.path[1];
      // Pointer in the top-level gutter (left of the child indent)
      // prefers dropping out of the container at the top level.
      var gutter = pointer.x < row.left - 4;
      if (f < 0.5) {
        return pick(gutter
          ? [{ listPath: [], index: ci }, { listPath: [ci], index: cj }]
          : [{ listPath: [ci], index: cj }, { listPath: [], index: ci }]);
      }
      return pick(gutter
        ? [{ listPath: [], index: ci + 1 }, { listPath: [ci], index: cj + 1 }]
        : [{ listPath: [ci], index: cj + 1 }, { listPath: [], index: ci + 1 }]);
    }
    var ti = row.path[0];
    return pick([{ listPath: [], index: f < 0.5 ? ti : ti + 1 }]);
  }

  function nodeLabel(node) {
    if (!isObj(node)) return "Component";
    var name = TYPE_NAMES[node.type] || "Component";
    if (node.type === T_TEXT) {
      var first = String(node.content || "").split("\n")[0].replace(/[*_~`#>|]/g, "").trim();
      if (first) name += ": " + (first.length > 28 ? first.slice(0, 28) + "…" : first);
    } else if (node.type === T_SECTION) {
      var t = node.components && node.components[0];
      if (t && t.content) {
        var s = String(t.content).split("\n")[0].replace(/[*_~`#>|]/g, "").trim();
        if (s) name += ": " + (s.length > 28 ? s.slice(0, 28) + "…" : s);
      }
    } else if (node.type === T_GALLERY) {
      name += " (" + (Array.isArray(node.items) ? node.items.length : 0) + ")";
    } else if (node.type === T_ACTION_ROW) {
      name += " (" + (Array.isArray(node.components) ? node.components.length : 0) + ")";
    }
    return name;
  }

  /* ---------------- placeholders + markdown preview ---------------- */

  var DEFAULT_SAMPLES = {
    "{user.mention}": "@Member",
    "{user.name}": "member",
    "{user.username}": "member",
    "{server.name}": "Sample Server",
    "{guild.name}": "Sample Server",
    "{member.count}": "1,024",
    "{streak}": "7",
    "{streaks}": "7",
    "{level}": "12",
  };

  function substitutePlaceholders(text, samples) {
    var map = {};
    Object.keys(DEFAULT_SAMPLES).forEach(function (k) { map[k] = DEFAULT_SAMPLES[k]; });
    if (samples) Object.keys(samples).forEach(function (k) { map[k] = samples[k]; });
    var out = String(text == null ? "" : text);
    // Longest tokens first so {streaks} wins over {streak}.
    Object.keys(map)
      .sort(function (a, b) { return b.length - a.length; })
      .forEach(function (k) {
        out = out.split(k).join(map[k]);
      });
    return out;
  }

  function renderInline(escaped) {
    var stash = [];
    function keep(html) {
      stash.push(html);
      return "\u0001" + (stash.length - 1) + "\u0002";
    }
    var s = escaped;
    // Inline code first: no formatting inside.
    s = s.replace(/`([^`\n]+)`/g, function (m, code) {
      return keep('<code class="cv2e-code">' + code + "</code>");
    });
    // Custom emoji <:name:id> / <a:name:id> (already HTML-escaped).
    s = s.replace(/&lt;(a?):([A-Za-z0-9_]+):(\d+)&gt;/g, function (m, anim, name, id) {
      var ext = anim ? "gif" : "png";
      return keep(
        '<img class="cv2e-emoji" alt=":' + name + ':" title=":' + name +
          ':" src="https://cdn.discordapp.com/emojis/' + id + "." + ext + '?size=48" />'
      );
    });
    // Masked links [label](url) - http/https only.
    s = s.replace(/\[([^\]\n]+)\]\((https?:\/\/[^\s)]+)\)/g, function (m, label, url) {
      return keep(
        '<a class="cv2e-link" href="' + url + '" target="_blank" rel="noopener noreferrer">' +
          renderInline(label) + "</a>"
      );
    });
    // Bare URLs.
    s = s.replace(/(^|[\s(])(https?:\/\/[^\s<]+)/g, function (m, pre, url) {
      var trail = "";
      while (/[.,;:!?]$/.test(url)) { trail = url.slice(-1) + trail; url = url.slice(0, -1); }
      return pre + keep(
        '<a class="cv2e-link" href="' + url + '" target="_blank" rel="noopener noreferrer">' +
          url + "</a>"
      ) + trail;
    });
    // Mentions: sample @Name chips and raw <@id> / <#id> / <@&id>.
    s = s.replace(/&lt;@!?(\d+)&gt;/g, function () {
      return keep('<span class="cv2e-mention">@Member</span>');
    });
    s = s.replace(/&lt;@&amp;(\d+)&gt;/g, function () {
      return keep('<span class="cv2e-mention">@Role</span>');
    });
    s = s.replace(/&lt;#(\d+)&gt;/g, function () {
      return keep('<span class="cv2e-mention">#channel</span>');
    });
    s = s.replace(/@Member\b/g, function () {
      return keep('<span class="cv2e-mention">@Member</span>');
    });
    // Emphasis. Order matters: bold-italic, bold, underline, strike,
    // spoiler, then single-asterisk / underscore italic.
    s = s.replace(/\*\*\*([^*\n]+)\*\*\*/g, "<strong><em>$1</em></strong>");
    s = s.replace(/\*\*([^*\n]+)\*\*/g, "<strong>$1</strong>");
    s = s.replace(/__([^_\n]+)__/g, "<u>$1</u>");
    s = s.replace(/~~([^~\n]+)~~/g, "<s>$1</s>");
    s = s.replace(/\|\|([^|\n]+)\|\|/g, '<span class="cv2e-spoiler">$1</span>');
    s = s.replace(/(^|[^*])\*([^*\n]+)\*/g, "$1<em>$2</em>");
    s = s.replace(/(^|[^A-Za-z0-9_])_([^_\n]+)_/g, "$1<em>$2</em>");
    s = s.replace(/\u0001(\d+)\u0002/g, function (m, i) {
      return stash[Number(i)] || "";
    });
    return s;
  }

  /**
   * Render Discord-flavoured markdown (the subset announcement text uses)
   * to preview HTML. Placeholders are substituted with sample values.
   */
  function renderMarkdown(text, samples) {
    var src = substitutePlaceholders(text, samples);
    var lines = src.split("\n");
    var html = [];
    var inCode = false;
    var codeBuf = [];
    var listType = null;
    function closeList() {
      if (listType) { html.push("</" + listType + ">"); listType = null; }
    }
    lines.forEach(function (line) {
      if (/^\s*```/.test(line)) {
        if (inCode) {
          html.push('<pre class="cv2e-codeblock">' + escHtml(codeBuf.join("\n")) + "</pre>");
          codeBuf = [];
          inCode = false;
        } else {
          closeList();
          inCode = true;
        }
        return;
      }
      if (inCode) { codeBuf.push(line); return; }
      var m;
      if ((m = line.match(/^(#{1,3})\s+(.*)$/))) {
        closeList();
        var lvl = m[1].length;
        html.push(
          '<div class="cv2e-h' + lvl + '">' + renderInline(escHtml(m[2])) + "</div>"
        );
      } else if ((m = line.match(/^-#\s+(.*)$/))) {
        closeList();
        html.push('<div class="cv2e-subtext">' + renderInline(escHtml(m[1])) + "</div>");
      } else if ((m = line.match(/^>\s?(.*)$/))) {
        closeList();
        html.push(
          '<div class="cv2e-quote">' + renderInline(escHtml(m[1])) + "</div>"
        );
      } else if ((m = line.match(/^\s*[-*]\s+(.*)$/))) {
        if (listType !== "ul") { closeList(); html.push('<ul class="cv2e-list">'); listType = "ul"; }
        html.push("<li>" + renderInline(escHtml(m[1])) + "</li>");
      } else if ((m = line.match(/^\s*\d+[.)]\s+(.*)$/))) {
        if (listType !== "ol") { closeList(); html.push('<ol class="cv2e-list">'); listType = "ol"; }
        html.push("<li>" + renderInline(escHtml(m[1])) + "</li>");
      } else if (line.trim() === "") {
        closeList();
        html.push('<div class="cv2e-blank"></div>');
      } else {
        closeList();
        html.push('<div class="cv2e-line">' + renderInline(escHtml(line)) + "</div>");
      }
    });
    if (inCode)
      html.push('<pre class="cv2e-codeblock">' + escHtml(codeBuf.join("\n")) + "</pre>");
    closeList();
    return html.join("");
  }

  /* ---------------- Discord-style preview ---------------- */

  function previewMediaUrl(url) {
    if (typeof url !== "string") return null;
    if (url.indexOf("https://") === 0 || url.indexOf("http://") === 0) return url;
    return null; // attachment:// and anything else renders as a placeholder
  }
  function emojiHtml(emoji) {
    if (!isObj(emoji) || typeof emoji.name !== "string" || !emoji.name) return "";
    if (typeof emoji.id === "string" && /^\d+$/.test(emoji.id)) {
      return (
        '<img class="cv2e-emoji" alt=":' + escHtml(emoji.name) + ':" src="' +
        "https://cdn.discordapp.com/emojis/" + emoji.id + '.png?size=48" />'
      );
    }
    return escHtml(emoji.name);
  }
  function buttonHtml(node, samples) {
    var label = substitutePlaceholders(node.label || "", samples);
    var url =
      typeof node.url === "string" &&
      (node.url.indexOf("https://") === 0 || node.url.indexOf("http://") === 0)
        ? node.url
        : "#";
    return (
      '<a class="cv2e-btn" href="' + escHtml(url) +
      '" target="_blank" rel="noopener noreferrer">' +
      emojiHtml(node.emoji) +
      (label ? "<span>" + escHtml(label) + "</span>" : "") +
      '<span class="cv2e-btn-ext" aria-hidden="true">↗</span></a>'
    );
  }
  function thumbHtml(node) {
    var url = previewMediaUrl(node.media && node.media.url);
    var alt = escHtml(node.description || "");
    if (!url)
      return '<div class="cv2e-thumb cv2e-thumb-empty" title="' + alt + '">image</div>';
    return (
      '<img class="cv2e-thumb' + (node.spoiler ? " cv2e-spoiler-img" : "") +
      '" src="' + escHtml(url) + '" alt="' + alt + '" loading="lazy" />'
    );
  }

  function previewNode(node, samples) {
    if (!isObj(node)) return "";
    switch (node.type) {
      case T_TEXT:
        return (
          '<div class="cv2e-text">' +
          renderMarkdown(node.content || "", samples) +
          "</div>"
        );
      case T_SEPARATOR: {
        var large = node.spacing === 2;
        return (
          '<div class="cv2e-sep' + (large ? " cv2e-sep-large" : "") + '">' +
          (node.divider === false ? "" : '<div class="cv2e-sep-line"></div>') +
          "</div>"
        );
      }
      case T_CONTAINER: {
        var accent =
          isInt(node.accent_color) && node.accent_color >= 0 && node.accent_color <= 0xffffff
            ? "#" + node.accent_color.toString(16).padStart(6, "0")
            : null;
        var inner = (Array.isArray(node.components) ? node.components : [])
          .map(function (c) { return previewNode(c, samples); })
          .join("");
        return (
          '<div class="cv2e-container' + (node.spoiler ? " cv2e-spoiler-img" : "") +
          '"' + (accent ? ' style="border-left-color:' + accent + '"' : "") +
          ">" + inner + "</div>"
        );
      }
      case T_SECTION: {
        var texts = (Array.isArray(node.components) ? node.components : [])
          .map(function (c) { return previewNode(c, samples); })
          .join("");
        var acc = "";
        if (isObj(node.accessory) && node.accessory.type === T_THUMBNAIL)
          acc = thumbHtml(node.accessory);
        else if (isObj(node.accessory) && node.accessory.type === T_BUTTON)
          acc = buttonHtml(node.accessory, samples);
        return (
          '<div class="cv2e-section"><div class="cv2e-section-text">' +
          texts + '</div><div class="cv2e-section-acc">' + acc + "</div></div>"
        );
      }
      case T_GALLERY: {
        var items = Array.isArray(node.items) ? node.items : [];
        var cells = items
          .map(function (it) {
            var url = previewMediaUrl(it && it.media && it.media.url);
            var alt = escHtml((it && it.description) || "");
            if (!url)
              return '<div class="cv2e-gallery-cell cv2e-thumb-empty" title="' + alt + '">image</div>';
            return (
              '<img class="cv2e-gallery-cell' +
              (it.spoiler ? " cv2e-spoiler-img" : "") +
              '" src="' + escHtml(url) + '" alt="' + alt + '" loading="lazy" />'
            );
          })
          .join("");
        var cols = items.length <= 1 ? 1 : items.length === 2 || items.length === 4 ? 2 : 3;
        return (
          '<div class="cv2e-gallery" style="grid-template-columns:repeat(' +
          cols + ',1fr)">' + cells + "</div>"
        );
      }
      case T_ACTION_ROW:
        return (
          '<div class="cv2e-row">' +
          (Array.isArray(node.components) ? node.components : [])
            .map(function (b) { return buttonHtml(b, samples); })
            .join("") +
          "</div>"
        );
      default:
        return "";
    }
  }

  function renderPreviewHtml(def, samples) {
    if (!Array.isArray(def) || def.length === 0)
      return '<div class="cv2e-preview-empty">The message can\'t be empty — add a component, pick a template, or reset to default.</div>';
    return def
      .map(function (node) { return previewNode(node, samples); })
      .join("");
  }

  /* ---------------- starter templates ---------------- */

  function starterTemplates(kind) {
    var isLevel = kind === "level";
    var heading = isLevel ? "## ⭐ Level up!" : "## 🔥 Streak up!";
    var body = isLevel
      ? "{user.mention} reached **level {level}** in {server.name}!"
      : "{user.mention} reached a **{streak}**-day streak in {server.name}!";
    return [
      {
        id: "basic",
        label: "Basic card",
        def: [
          {
            type: T_CONTAINER,
            accent_color: 0xf7b0b8,
            components: [
              { type: T_TEXT, content: heading },
              { type: T_TEXT, content: body },
            ],
          },
        ],
      },
      {
        id: "image",
        label: "Image card",
        def: [
          {
            type: T_CONTAINER,
            accent_color: 0x5865f2,
            components: [
              {
                type: T_SECTION,
                components: [
                  { type: T_TEXT, content: heading },
                  { type: T_TEXT, content: body },
                ],
                accessory: {
                  type: T_THUMBNAIL,
                  media: { url: "https://67.bot.cd/67-logo.png" },
                },
              },
              { type: T_SEPARATOR, divider: true, spacing: 1 },
              {
                type: T_TEXT,
                content: "-# Keep it going, {user.name}!",
              },
            ],
          },
        ],
      },
    ];
  }

  /* ---------------- DOM editor UI ---------------- */

  function el(tag, cls, text) {
    var e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text != null) e.textContent = text;
    return e;
  }
  function iconBtn(icon, title, onClick) {
    var b = el("button", "cv2e-icon-btn");
    b.type = "button";
    b.title = title;
    b.setAttribute("aria-label", title);
    var s = el("span", "material-symbols-outlined", icon);
    s.setAttribute("aria-hidden", "true");
    b.appendChild(s);
    b.addEventListener("click", function (ev) {
      ev.stopPropagation();
      onClick();
    });
    return b;
  }

  /**
   * Mount the full editor into rootEl (inside the message-field modal).
   * Edits are staged in this instance: visual edits write the canonical
   * JSON into the JSON textarea (created here when not supplied, and
   * shown only in JSON mode) and report through opts.onChange; nothing
   * reaches the page until the modal's Apply reads getValidation().
   *
   * opts: { textarea, kind: "streaks"|"level", defaultText,
   *         placeholders: [tokens], samples: {token: sampleValue},
   *         onChange(validation) }
   * Returns { setValue(str), getValue(), getValidation(),
   *           resetToDefault() }.
   */
  function mount(rootEl, opts) {
    opts = opts || {};
    var textarea = opts.textarea || el("textarea", "cv2e-input cv2e-json");
    var placeholders = opts.placeholders || [];
    var samples = opts.samples || {};
    var templates = starterTemplates(opts.kind);
    var defaultText = opts.defaultText || defaultTextFor(opts.kind);

    var state = {
      mode: "visual",
      def: [],
      selected: null,
      jsonError: null,
      lastTextField: null,
    };

    rootEl.classList.add("cv2e");
    rootEl.innerHTML = "";

    /* toolbar */
    var toolbar = el("div", "cv2e-toolbar");
    var modeWrap = el("div", "cv2e-mode");
    var btnVisual = el("button", "cv2e-mode-btn", "Visual");
    var btnJson = el("button", "cv2e-mode-btn", "JSON");
    btnVisual.type = "button";
    btnJson.type = "button";
    modeWrap.appendChild(btnVisual);
    modeWrap.appendChild(btnJson);
    var counter = el("span", "cv2e-counter");
    var status = el("span", "cv2e-status");
    toolbar.appendChild(modeWrap);
    toolbar.appendChild(counter);
    toolbar.appendChild(status);
    rootEl.appendChild(toolbar);

    var errorBox = el("div", "cv2e-errors");
    errorBox.hidden = true;
    rootEl.appendChild(errorBox);

    /* JSON mode textarea (lives inside the editor/modal only) */
    var jsonWrap = el("div", "cv2e-json-wrap");
    textarea.classList.add("cv2e-input");
    textarea.classList.add("cv2e-json");
    textarea.rows = 14;
    textarea.spellcheck = false;
    textarea.setAttribute("aria-label", "Message components JSON");
    textarea.setAttribute(
      "placeholder",
      '[{"type":10,"content":"' + defaultText + '"}]'
    );
    jsonWrap.appendChild(textarea);
    jsonWrap.appendChild(
      el("p", "cv2e-hint",
        "Paste a Discord Components V2 components array — for example " +
        "exported from a visual builder like Discoflow. Allowed: " +
        "containers, text displays, sections, separators, media " +
        "galleries and link buttons only (no interactive buttons).")
    );
    rootEl.appendChild(jsonWrap);

    /* templates (always available; there is no Blank/cleared state) */
    var emptyBox = el("div", "cv2e-templates");
    var emptyText = el("p", "cv2e-empty-text",
      "The message can't be empty — pick a template, add a component " +
      "below, or reset to default.");
    emptyBox.appendChild(emptyText);
    var tplRow = el("div", "cv2e-tpl-row");
    tplRow.appendChild(el("span", "cv2e-palette-label", "Templates:"));
    templates.forEach(function (tpl) {
      var b = el("button", "cv2e-tpl-btn", tpl.label);
      b.type = "button";
      b.addEventListener("click", function () {
        state.def = clone(tpl.def);
        state.selected = state.def.length ? [0] : null;
        commit(true);
      });
      tplRow.appendChild(b);
    });
    emptyBox.appendChild(tplRow);
    rootEl.appendChild(emptyBox);

    /* palette */
    var palette = el("div", "cv2e-palette");
    palette.appendChild(el("span", "cv2e-palette-label", "Add:"));
    [
      [T_CONTAINER, "Container"],
      [T_TEXT, "Text"],
      [T_SEPARATOR, "Separator"],
      [T_SECTION, "Section"],
      [T_GALLERY, "Media gallery"],
      [T_ACTION_ROW, "Link buttons"],
    ].forEach(function (pair) {
      var b = el("button", "cv2e-pal-btn", "+ " + pair[1]);
      b.type = "button";
      b.addEventListener("click", function () {
        applyOp(addComponent(state.def, state.selected, pair[0]));
      });
      palette.appendChild(b);
    });
    rootEl.appendChild(palette);

    /* tree + properties */
    var grid = el("div", "cv2e-grid");
    var treeBox = el("div", "cv2e-tree");
    var propsBox = el("div", "cv2e-props");
    grid.appendChild(treeBox);
    grid.appendChild(propsBox);
    rootEl.appendChild(grid);

    /* preview */
    var previewWrap = el("div", "cv2e-preview-wrap");
    previewWrap.appendChild(el("div", "cv2e-preview-label", "Preview · sample values"));
    var previewMsg = el("div", "cv2e-preview-msg");
    var avatar = el("img", "cv2e-preview-avatar");
    avatar.src = "/67-logo.png";
    avatar.alt = "";
    var previewMain = el("div", "cv2e-preview-main");
    var head = el("div", "cv2e-preview-head");
    head.innerHTML =
      '67 <span class="cv2e-app">APP</span> <time>Today</time>';
    var previewBody = el("div", "cv2e-preview-body");
    previewMain.appendChild(head);
    previewMain.appendChild(previewBody);
    previewMsg.appendChild(avatar);
    previewMsg.appendChild(previewMain);
    previewWrap.appendChild(previewMsg);
    rootEl.appendChild(previewWrap);

    function samePath(a, b) {
      if (!a || !b || a.length !== b.length) return false;
      for (var i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
      return true;
    }

    function currentValidation() {
      // A JSON-mode parse failure (incl. empty text) blocks Apply even
      // though the last valid visual definition is still previewed.
      if (state.jsonError)
        return {
          ok: false,
          error: state.jsonError,
          errors: [state.jsonError],
          value: null,
          count: countComponents(state.def),
        };
      if (state.mode === "json") return validateDefinition(textarea.value);
      return validateDefinition(state.def);
    }

    function notifyChange() {
      if (typeof opts.onChange === "function") opts.onChange(currentValidation());
    }

    function renderStatus() {
      var v = currentValidation();
      counter.textContent = v.count + " / " + MAX_COMPONENTS + " components";
      counter.classList.toggle("cv2e-over", v.count > MAX_COMPONENTS);
      var errors = state.jsonError ? [state.jsonError] : v.errors;
      if (errors.length) {
        status.textContent = "⚠ " + errors.length + " problem" + (errors.length > 1 ? "s" : "");
        status.className = "cv2e-status cv2e-status-err";
        errorBox.hidden = false;
        errorBox.innerHTML = "";
        errors.slice(0, 6).forEach(function (msg) {
          errorBox.appendChild(el("div", "cv2e-error", msg));
        });
      } else {
        status.textContent = "✓ Valid";
        status.className = "cv2e-status cv2e-status-ok";
        errorBox.hidden = true;
        errorBox.innerHTML = "";
      }
      btnVisual.classList.toggle("on", state.mode === "visual");
      btnJson.classList.toggle("on", state.mode === "json");
      btnVisual.setAttribute("aria-pressed", state.mode === "visual" ? "true" : "false");
      btnJson.setAttribute("aria-pressed", state.mode === "json" ? "true" : "false");
      var visual = state.mode === "visual";
      emptyBox.hidden = !visual;
      emptyText.hidden = state.def.length > 0;
      palette.hidden = !visual;
      grid.hidden = !visual || state.def.length === 0;
      jsonWrap.hidden = visual;
    }

    function renderPreview() {
      previewBody.innerHTML = renderPreviewHtml(state.def, samples);
    }

    /* ----- drag-and-drop reordering (Pointer Events: mouse + touch) -----
     * Pickup: mouse drags from the row after a 5px movement threshold;
     * touch drags immediately from the handle (touch-action:none) or
     * after a 400ms long-press on the row, so taps still select and
     * ordinary swipes still scroll the modal. While dragging, a ghost
     * follows the pointer, the source row dims, and an insertion line
     * (+ container highlight when dropping inside one) shows exactly
     * where the node will land; invalid/no-op spots show no indicator.
     * Esc / pointercancel aborts with the definition unchanged. The
     * up/down/in/out buttons remain as the accessible fallback. */
    var suppressClickUntil = 0;
    var drag = null;

    function attachDrag(row, handle, path) {
      row.addEventListener("pointerdown", function (ev) {
        if (drag) return;
        if (ev.button !== undefined && ev.button !== null && ev.button !== 0) return;
        var t = ev.target;
        if (t && t.closest && t.closest(".cv2e-tree-actions")) return;
        var isHandle = t === handle || (handle.contains && handle.contains(t));
        var isTouch = !!ev.pointerType && ev.pointerType !== "mouse";
        drag = {
          pointerId: ev.pointerId,
          path: path.slice(),
          row: row,
          startX: ev.clientX || 0,
          startY: ev.clientY || 0,
          lastX: ev.clientX || 0,
          lastY: ev.clientY || 0,
          active: false,
          target: null,
          ghost: null,
          indicator: null,
          timer: null,
          scrollEl: null,
          raf: null,
        };
        document.addEventListener("pointermove", onDragMove);
        document.addEventListener("pointerup", onDragUp);
        document.addEventListener("pointercancel", onDragCancel);
        if (isTouch && !isHandle) {
          drag.timer = setTimeout(function () {
            if (drag && !drag.active) activateDrag();
          }, 400);
        }
      });
      row.addEventListener("contextmenu", function (ev) {
        if (drag && drag.row === row) ev.preventDefault();
      });
    }

    function activateDrag() {
      if (!drag || drag.active) return;
      drag.active = true;
      if (drag.timer) { clearTimeout(drag.timer); drag.timer = null; }
      var row = drag.row;
      row.classList.add("cv2e-drag-source");
      treeBox.classList.add("cv2e-dragging");
      var rect = row.getBoundingClientRect ? row.getBoundingClientRect() : null;
      var ghost = row.cloneNode
        ? row.cloneNode(true)
        : el("div", "cv2e-tree-row", nodeLabel(getNode(state.def, drag.path)));
      ghost.classList.add("cv2e-drag-ghost");
      ghost.classList.remove("selected");
      ghost.classList.remove("cv2e-drag-source");
      if (rect) {
        ghost.style.width = rect.width + "px";
        drag.grabDX = drag.lastX - rect.left;
        drag.grabDY = drag.lastY - rect.top;
      } else {
        drag.grabDX = 10;
        drag.grabDY = 10;
      }
      document.body.appendChild(ghost);
      drag.ghost = ghost;
      drag.indicator = el("div", "cv2e-drop-line");
      drag.indicator.hidden = true;
      treeBox.appendChild(drag.indicator);
      document.addEventListener("keydown", onDragKey, true);
      document.addEventListener("touchmove", onDragTouchMove, { passive: false });
      drag.scrollEl = findScrollParent(treeBox);
      positionGhost();
      updateDropTarget();
      startAutoScroll();
    }

    function findScrollParent(node) {
      var cur = node && node.parentNode;
      while (cur && cur !== document.body) {
        var oy = "";
        try {
          oy = (typeof getComputedStyle === "function"
            ? getComputedStyle(cur).overflowY : "") || "";
        } catch (e) { oy = ""; }
        if ((oy === "auto" || oy === "scroll") &&
            cur.scrollHeight > cur.clientHeight)
          return cur;
        cur = cur.parentNode;
      }
      return document.scrollingElement || document.documentElement || null;
    }

    function positionGhost() {
      if (!drag || !drag.ghost) return;
      drag.ghost.style.left = drag.lastX - (drag.grabDX || 0) + "px";
      drag.ghost.style.top = drag.lastY - (drag.grabDY || 0) + "px";
    }

    function treeRowsGeometry() {
      var treeRect = treeBox.getBoundingClientRect
        ? treeBox.getBoundingClientRect() : { top: 0, left: 0 };
      var rows = [];
      var els = treeBox.querySelectorAll(".cv2e-tree-row");
      for (var i = 0; i < els.length; i++) {
        var path = (els[i].getAttribute("data-path") || "")
          .split(",").filter(function (s) { return s !== ""; })
          .map(function (s) { return Number(s); });
        if (!path.length) continue;
        var top = els[i].offsetTop || 0;
        var height = els[i].offsetHeight || 32;
        rows.push({
          path: path,
          top: top,
          bottom: top + height,
          left: 6 + (path.length - 1) * 16,
          el: els[i],
        });
      }
      return {
        rows: rows,
        pointer: {
          x: drag.lastX - treeRect.left,
          y: drag.lastY - treeRect.top + (treeBox.scrollTop || 0),
        },
      };
    }

    function updateDropTarget() {
      if (!drag || !drag.active) return;
      var geo = treeRowsGeometry();
      drag.target = dropTargetForPointer(state.def, drag.path, geo.rows, geo.pointer);
      renderIndicator(geo.rows);
    }

    function renderIndicator(rows) {
      var ind = drag.indicator;
      rows.forEach(function (r) { r.el.classList.remove("cv2e-drop-into"); });
      if (!drag.target || !ind) {
        if (ind) ind.hidden = true;
        return;
      }
      var target = drag.target;
      function rowFor(path) {
        for (var i = 0; i < rows.length; i++)
          if (samePath(rows[i].path, path)) return rows[i];
        return null;
      }
      var y = null;
      var left = 6;
      if (target.listPath.length === 0) {
        if (target.index < state.def.length) {
          var anchor = rowFor([target.index]);
          if (anchor) y = anchor.top;
        } else if (rows.length) {
          y = rows[rows.length - 1].bottom;
        }
      } else {
        var ci = target.listPath[0];
        left = 22;
        var container = state.def[ci];
        var childCount = container && Array.isArray(container.components)
          ? container.components.length : 0;
        if (target.index < childCount) {
          var child = rowFor([ci, target.index]);
          if (child) y = child.top;
        } else {
          var lastChild = rowFor([ci, childCount - 1]);
          if (lastChild) y = lastChild.bottom;
        }
        rows.forEach(function (r) {
          if (r.path[0] === ci) r.el.classList.add("cv2e-drop-into");
        });
      }
      if (y === null) { ind.hidden = true; return; }
      ind.hidden = false;
      ind.style.top = y - 1 + "px";
      ind.style.left = left + "px";
    }

    function startAutoScroll() {
      if (typeof requestAnimationFrame !== "function") return;
      var step = function () {
        if (!drag || !drag.active) return;
        var sc = drag.scrollEl;
        if (sc && sc.getBoundingClientRect) {
          var rect = sc.getBoundingClientRect();
          var edge = 48;
          var dy = 0;
          if (drag.lastY < rect.top + edge)
            dy = -Math.ceil((rect.top + edge - drag.lastY) / 4);
          else if (drag.lastY > rect.bottom - edge)
            dy = Math.ceil((drag.lastY - (rect.bottom - edge)) / 4);
          if (dy) {
            sc.scrollTop += dy;
            updateDropTarget();
          }
        }
        drag.raf = requestAnimationFrame(step);
      };
      drag.raf = requestAnimationFrame(step);
    }

    function onDragMove(ev) {
      if (!drag || (ev.pointerId !== undefined && drag.pointerId !== undefined &&
          ev.pointerId !== drag.pointerId)) return;
      drag.lastX = ev.clientX || 0;
      drag.lastY = ev.clientY || 0;
      if (!drag.active) {
        var dx = drag.lastX - drag.startX;
        var dy = drag.lastY - drag.startY;
        var dist = Math.sqrt(dx * dx + dy * dy);
        if (drag.timer) {
          // Touch long-press pending: movement means the user is
          // scrolling, not picking up.
          if (dist > 8) endDrag(false);
          return;
        }
        if (dist > 5) activateDrag();
        return;
      }
      if (ev.preventDefault) ev.preventDefault();
      positionGhost();
      updateDropTarget();
    }

    function onDragTouchMove(ev) {
      if (drag && drag.active && ev.preventDefault) ev.preventDefault();
    }

    function onDragKey(ev) {
      if (drag && drag.active && ev.key === "Escape") {
        ev.preventDefault();
        ev.stopPropagation();
        endDrag(false);
      }
    }

    function onDragUp(ev) {
      if (!drag || (ev.pointerId !== undefined && drag.pointerId !== undefined &&
          ev.pointerId !== drag.pointerId)) return;
      endDrag(true);
    }
    function onDragCancel() {
      endDrag(false);
    }

    function endDrag(commitDrop) {
      if (!drag) return;
      var wasActive = drag.active;
      var path = drag.path;
      var target = drag.target;
      if (drag.timer) clearTimeout(drag.timer);
      if (drag.raf && typeof cancelAnimationFrame === "function")
        cancelAnimationFrame(drag.raf);
      document.removeEventListener("pointermove", onDragMove);
      document.removeEventListener("pointerup", onDragUp);
      document.removeEventListener("pointercancel", onDragCancel);
      document.removeEventListener("keydown", onDragKey, true);
      document.removeEventListener("touchmove", onDragTouchMove);
      if (drag.ghost && drag.ghost.parentNode)
        drag.ghost.parentNode.removeChild(drag.ghost);
      if (drag.indicator && drag.indicator.parentNode)
        drag.indicator.parentNode.removeChild(drag.indicator);
      if (drag.row) drag.row.classList.remove("cv2e-drag-source");
      treeBox.classList.remove("cv2e-dragging");
      var els = treeBox.querySelectorAll(".cv2e-tree-row");
      for (var i = 0; i < els.length; i++)
        els[i].classList.remove("cv2e-drop-into");
      drag = null;
      if (wasActive) {
        suppressClickUntil = Date.now() + 350;
        if (commitDrop && target)
          applyOp(moveNodeTo(state.def, path, target));
      }
    }

    function treeRow(node, path, depth) {
      var row = el("div", "cv2e-tree-row");
      row.style.paddingLeft = 6 + depth * 16 + "px";
      row.setAttribute("data-path", path.join(","));
      if (samePath(path, state.selected)) row.classList.add("selected");
      var handle = el("span", "cv2e-drag-handle material-symbols-outlined", "drag_indicator");
      handle.title = "Drag to reorder";
      handle.setAttribute("aria-hidden", "true");
      row.appendChild(handle);
      var label = el("button", "cv2e-tree-label", nodeLabel(node));
      label.type = "button";
      label.addEventListener("click", function () {
        if (Date.now() < suppressClickUntil) return;
        state.selected = path;
        renderTree();
        renderProps();
      });
      row.appendChild(label);
      attachDrag(row, handle, path);
      var actions = el("span", "cv2e-tree-actions");
      actions.appendChild(iconBtn("arrow_upward", "Move up", function () {
        applyOp(moveComponent(state.def, path, -1));
      }));
      actions.appendChild(iconBtn("arrow_downward", "Move down", function () {
        applyOp(moveComponent(state.def, path, 1));
      }));
      if (path.length === 1 && CONTAINER_TYPES.indexOf(node.type) >= 0) {
        actions.appendChild(iconBtn("subdirectory_arrow_right", "Move into neighbouring container", function () {
          applyOp(moveIntoContainer(state.def, path));
        }));
      }
      if (path.length === 2) {
        actions.appendChild(iconBtn("subdirectory_arrow_left", "Move out of container", function () {
          applyOp(moveOutOfContainer(state.def, path));
        }));
      }
      actions.appendChild(iconBtn("content_copy", "Duplicate", function () {
        applyOp(duplicateComponent(state.def, path));
      }));
      actions.appendChild(iconBtn("delete", "Delete", function () {
        applyOp(deleteComponent(state.def, path));
      }));
      row.appendChild(actions);
      return row;
    }

    function renderTree() {
      treeBox.innerHTML = "";
      treeBox.appendChild(el("div", "cv2e-panel-title", "Components"));
      if (!state.def.length) {
        treeBox.appendChild(el("p", "cv2e-hint", "No components yet."));
        return;
      }
      state.def.forEach(function (node, i) {
        treeBox.appendChild(treeRow(node, [i], 0));
        if (node.type === T_CONTAINER && Array.isArray(node.components)) {
          node.components.forEach(function (child, j) {
            treeBox.appendChild(treeRow(child, [i, j], 1));
          });
        }
      });
    }

    /* ----- property panel helpers ----- */

    function field(labelText, input, hint) {
      var wrap = el("div", "cv2e-field");
      var lab = el("label", "cv2e-field-label", labelText);
      wrap.appendChild(lab);
      wrap.appendChild(input);
      if (hint) wrap.appendChild(el("p", "cv2e-hint", hint));
      return wrap;
    }
    function textInput(value, onInput, placeholder) {
      var input = el("input", "cv2e-input");
      input.type = "text";
      input.value = value == null ? "" : value;
      if (placeholder) input.placeholder = placeholder;
      input.addEventListener("input", function () { onInput(input.value); });
      input.addEventListener("focus", function () { state.lastTextField = input; });
      return input;
    }
    function textArea(value, onInput, rows) {
      var input = el("textarea", "cv2e-input cv2e-textarea");
      input.rows = rows || 3;
      input.value = value == null ? "" : value;
      input.addEventListener("input", function () { onInput(input.value); });
      input.addEventListener("focus", function () { state.lastTextField = input; });
      return input;
    }
    function charCounter(getLen, max) {
      var c = el("span", "cv2e-char-count");
      c.textContent = getLen() + " / " + max;
      c.classList.toggle("cv2e-over", getLen() > max);
      return c;
    }
    function refreshCounters() {
      propsBox.querySelectorAll("[data-count-for]").forEach(function (c) {
        var target = propsBox.querySelector(
          '[data-count-id="' + c.getAttribute("data-count-for") + '"]'
        );
        if (!target) return;
        var max = Number(c.getAttribute("data-count-max"));
        c.textContent = target.value.length + " / " + max;
        c.classList.toggle("cv2e-over", target.value.length > max);
      });
    }
    var countSeq = 0;
    function countedTextArea(value, onInput, max, rows) {
      var wrap = el("div");
      var ta = textArea(value, function (v) {
        onInput(v);
        refreshCounters();
      }, rows);
      var id = "c" + ++countSeq;
      ta.setAttribute("data-count-id", id);
      var c = charCounter(function () { return ta.value.length; }, max);
      c.setAttribute("data-count-for", id);
      c.setAttribute("data-count-max", String(max));
      wrap.appendChild(ta);
      wrap.appendChild(c);
      return wrap;
    }
    function placeholderChips() {
      if (!placeholders.length) return null;
      var row = el("div", "cv2e-chips");
      placeholders.forEach(function (token) {
        var chip = el("button", "cv2e-chip", token);
        chip.type = "button";
        chip.title = "Insert " + token;
        chip.addEventListener("click", function () {
          var target = state.lastTextField;
          if (!target || !propsBox.contains(target)) {
            target = propsBox.querySelector("textarea.cv2e-textarea, input.cv2e-input");
          }
          if (!target) return;
          var start = target.selectionStart != null ? target.selectionStart : target.value.length;
          var end = target.selectionEnd != null ? target.selectionEnd : target.value.length;
          target.value =
            target.value.slice(0, start) + token + target.value.slice(end);
          target.focus();
          var pos = start + token.length;
          try { target.setSelectionRange(pos, pos); } catch (e) {}
          target.dispatchEvent(new Event("input", { bubbles: true }));
        });
        row.appendChild(chip);
      });
      return row;
    }
    function checkField(labelText, checked, onChange) {
      var wrap = el("label", "cv2e-check");
      var input = el("input");
      input.type = "checkbox";
      input.checked = !!checked;
      input.addEventListener("change", function () { onChange(input.checked); });
      wrap.appendChild(input);
      wrap.appendChild(el("span", null, labelText));
      return wrap;
    }
    function smallBtn(label, onClick, danger) {
      var b = el("button", "cv2e-small-btn" + (danger ? " cv2e-danger" : ""), label);
      b.type = "button";
      b.addEventListener("click", onClick);
      return b;
    }

    function buttonFields(btn, onStructural) {
      var box = el("div", "cv2e-sub-box");
      box.appendChild(field("Button label (max 80)", textInput(btn.label || "", function (v) {
        if (v) btn.label = v; else delete btn.label;
        commit(false);
      })));
      box.appendChild(field("Link URL (https://…)", textInput(btn.url || "", function (v) {
        btn.url = v;
        commit(false);
      })));
      var emoji = isObj(btn.emoji) ? btn.emoji : {};
      box.appendChild(field("Emoji name (optional)", textInput(emoji.name || "", function (v) {
        if (!isObj(btn.emoji)) btn.emoji = {};
        if (v) btn.emoji.name = v;
        else { delete btn.emoji.name; if (!btn.emoji.id) delete btn.emoji; }
        commit(false);
      }, "e.g. 🔥 or a custom emoji name")));
      box.appendChild(field("Custom emoji ID (optional)", textInput(emoji.id || "", function (v) {
        if (!isObj(btn.emoji)) btn.emoji = {};
        if (v) btn.emoji.id = v;
        else { delete btn.emoji.id; if (!btn.emoji.name) delete btn.emoji; }
        commit(false);
      }, "Digits only")));
      if (onStructural) box.appendChild(onStructural);
      return box;
    }

    function renderProps() {
      propsBox.innerHTML = "";
      propsBox.appendChild(el("div", "cv2e-panel-title", "Properties"));
      var node = getNode(state.def, state.selected);
      if (!node) {
        propsBox.appendChild(
          el("p", "cv2e-hint", "Select a component to edit its properties.")
        );
        return;
      }
      propsBox.appendChild(
        el("div", "cv2e-props-name", TYPE_NAMES[node.type] || "Component")
      );
      var chips = placeholderChips();
      var needsChips =
        node.type === T_TEXT || node.type === T_SECTION || node.type === T_CONTAINER;
      if (chips && needsChips) propsBox.appendChild(chips);

      if (node.type === T_TEXT) {
        propsBox.appendChild(field("Text (Discord markdown)",
          countedTextArea(node.content || "", function (v) {
            node.content = v;
            commit(false);
          }, MAX_TEXT, 4)));
      } else if (node.type === T_CONTAINER) {
        var hasAccent = isInt(node.accent_color);
        var colorRow = el("div", "cv2e-color-row");
        var picker = el("input", "cv2e-color-picker");
        picker.type = "color";
        picker.value = hasAccent
          ? "#" + node.accent_color.toString(16).padStart(6, "0")
          : "#f7b0b8";
        var hex = textInput(
          hasAccent ? "#" + node.accent_color.toString(16).padStart(6, "0") : "",
          function (v) {
            var m = v.trim().match(/^#?([0-9a-fA-F]{6})$/);
            if (m) {
              node.accent_color = parseInt(m[1], 16);
              picker.value = "#" + m[1].toLowerCase();
            } else if (!v.trim()) {
              delete node.accent_color;
            }
            commit(false);
          },
          "#f7b0b8 or empty for none"
        );
        picker.addEventListener("input", function () {
          node.accent_color = parseInt(picker.value.slice(1), 16);
          hex.value = picker.value;
          commit(false);
        });
        colorRow.appendChild(picker);
        colorRow.appendChild(hex);
        colorRow.appendChild(smallBtn("None", function () {
          delete node.accent_color;
          hex.value = "";
          commit(false);
        }));
        propsBox.appendChild(field("Accent colour", colorRow));
        propsBox.appendChild(checkField("Spoiler (blur until clicked)", node.spoiler, function (on) {
          if (on) node.spoiler = true; else delete node.spoiler;
          commit(false);
        }));
        propsBox.appendChild(el("p", "cv2e-hint",
          "Use the palette with this container selected to add components inside it."));
      } else if (node.type === T_SEPARATOR) {
        var sel = el("select", "cv2e-input");
        [["1", "Small spacing"], ["2", "Large spacing"]].forEach(function (pair) {
          var o = el("option", null, pair[1]);
          o.value = pair[0];
          sel.appendChild(o);
        });
        sel.value = String(node.spacing === 2 ? 2 : 1);
        sel.addEventListener("change", function () {
          node.spacing = Number(sel.value);
          commit(false);
        });
        propsBox.appendChild(field("Spacing", sel));
        propsBox.appendChild(checkField("Show divider line", node.divider !== false, function (on) {
          node.divider = on;
          commit(false);
        }));
      } else if (node.type === T_SECTION) {
        if (!Array.isArray(node.components)) node.components = [];
        node.components.forEach(function (child, i) {
          var wrap = el("div", "cv2e-sub-box");
          wrap.appendChild(field("Section text " + (i + 1),
            countedTextArea(child.content || "", function (v) {
              child.content = v;
              commit(false);
            }, MAX_TEXT, 2)));
          if (node.components.length > 1) {
            wrap.appendChild(smallBtn("Remove this text", function () {
              node.components.splice(i, 1);
              commit(true);
            }, true));
          }
          propsBox.appendChild(wrap);
        });
        if (node.components.length < 3) {
          propsBox.appendChild(smallBtn("+ Add text (max 3)", function () {
            node.components.push({ type: T_TEXT, content: "More text" });
            commit(true);
          }));
        }
        var acc = isObj(node.accessory) ? node.accessory : createThumbnail();
        node.accessory = acc;
        var accSel = el("select", "cv2e-input");
        [["thumbnail", "Thumbnail image"], ["button", "Link button"]].forEach(function (pair) {
          var o = el("option", null, pair[1]);
          o.value = pair[0];
          accSel.appendChild(o);
        });
        accSel.value = acc.type === T_BUTTON ? "button" : "thumbnail";
        accSel.addEventListener("change", function () {
          node.accessory =
            accSel.value === "button" ? createButton() : createThumbnail();
          commit(true);
        });
        propsBox.appendChild(field("Accessory (right side)", accSel));
        if (acc.type === T_THUMBNAIL) {
          if (!isObj(acc.media)) acc.media = { url: "" };
          propsBox.appendChild(field("Thumbnail URL",
            textInput(acc.media.url || "", function (v) {
              acc.media.url = v;
              commit(false);
            }, "https://… (attachment:// also allowed)")));
          propsBox.appendChild(field("Description (alt text, optional)",
            textInput(acc.description || "", function (v) {
              if (v) acc.description = v; else delete acc.description;
              commit(false);
            })));
          propsBox.appendChild(checkField("Spoiler", acc.spoiler, function (on) {
            if (on) acc.spoiler = true; else delete acc.spoiler;
            commit(false);
          }));
        } else {
          propsBox.appendChild(buttonFields(acc, null));
        }
      } else if (node.type === T_GALLERY) {
        if (!Array.isArray(node.items)) node.items = [];
        node.items.forEach(function (item, i) {
          if (!isObj(item.media)) item.media = { url: "" };
          var wrap = el("div", "cv2e-sub-box");
          wrap.appendChild(field("Image " + (i + 1) + " URL",
            textInput(item.media.url || "", function (v) {
              item.media.url = v;
              commit(false);
            }, "https://… (attachment:// also allowed)")));
          wrap.appendChild(field("Description (alt text, optional)",
            textInput(item.description || "", function (v) {
              if (v) item.description = v; else delete item.description;
              commit(false);
            })));
          wrap.appendChild(checkField("Spoiler", item.spoiler, function (on) {
            if (on) item.spoiler = true; else delete item.spoiler;
            commit(false);
          }));
          if (node.items.length > 1) {
            wrap.appendChild(smallBtn("Remove image", function () {
              node.items.splice(i, 1);
              commit(true);
            }, true));
          }
          propsBox.appendChild(wrap);
        });
        if (node.items.length < 10) {
          propsBox.appendChild(smallBtn("+ Add image (max 10)", function () {
            node.items.push({ media: { url: "https://67.bot.cd/67-logo.png" } });
            commit(true);
          }));
        }
      } else if (node.type === T_ACTION_ROW) {
        if (!Array.isArray(node.components)) node.components = [];
        node.components.forEach(function (btn, i) {
          var wrap = buttonFields(btn, null);
          if (node.components.length > 1) {
            wrap.appendChild(smallBtn("Remove button", function () {
              node.components.splice(i, 1);
              commit(true);
            }, true));
          }
          propsBox.appendChild(wrap);
        });
        if (node.components.length < 5) {
          propsBox.appendChild(smallBtn("+ Add link button (max 5)", function () {
            node.components.push(createButton());
            commit(true);
          }));
        }
        propsBox.appendChild(el("p", "cv2e-hint",
          "Only link buttons are supported in announcements."));
      }
    }

    function renderAll() {
      renderStatus();
      renderTree();
      renderProps();
      renderPreview();
    }

    /** Keep the (modal-internal) JSON textarea mirroring visual edits. */
    function syncTextarea() {
      var json = serializeDefinition(state.def);
      if (textarea.value !== json) textarea.value = json;
    }

    function commit(structural) {
      state.jsonError = null;
      syncTextarea();
      renderStatus();
      renderPreview();
      if (structural) {
        renderTree();
        renderProps();
      } else {
        // Keep tree labels fresh without stealing focus from the props panel.
        renderTree();
      }
      notifyChange();
    }

    function applyOp(result) {
      if (result.error) {
        status.textContent = "⚠ " + result.error;
        status.className = "cv2e-status cv2e-status-err";
        return;
      }
      state.def = result.def;
      state.selected = result.path;
      commit(true);
    }

    function setMode(mode) {
      if (mode === state.mode) return;
      if (mode === "visual") {
        // Parse whatever is in the textarea; never discard invalid input.
        var parsed = parseDefinition(textarea.value);
        if (!parsed.ok) {
          state.jsonError = parsed.error;
          renderStatus();
          notifyChange();
          return; // stay in JSON mode with the text intact
        }
        state.def = parsed.def;
        state.selected = state.def.length ? [0] : null;
        state.jsonError = null;
        state.mode = "visual";
        renderAll();
        notifyChange();
      } else {
        state.mode = "json";
        state.jsonError = null;
        textarea.value = JSON.stringify(state.def, null, 2);
        renderStatus();
        renderPreview();
        notifyChange();
      }
    }
    btnVisual.addEventListener("click", function () { setMode("visual"); });
    btnJson.addEventListener("click", function () { setMode("json"); });

    textarea.addEventListener("input", function () {
      if (state.mode !== "json") return; // our own sync writes
      var parsed = parseDefinition(textarea.value);
      if (parsed.ok) {
        state.def = parsed.def;
        state.jsonError = null;
        if (!getNode(state.def, state.selected))
          state.selected = state.def.length ? [0] : null;
      } else {
        state.jsonError = parsed.error;
      }
      renderStatus();
      renderPreview();
      notifyChange();
    });

    renderAll();

    return {
      setValue: function (str) {
        var parsed = parseDefinition(str || "");
        if (parsed.ok) {
          state.def = parsed.def;
          state.jsonError = null;
          state.selected = state.def.length ? [0] : null;
          textarea.value =
            state.mode === "json"
              ? JSON.stringify(state.def, null, 2)
              : serializeDefinition(state.def);
        } else {
          // Value we cannot parse (incl. empty): show it in JSON mode
          // untouched; validation blocks Apply until it is fixed.
          state.def = [];
          state.selected = null;
          state.jsonError = parsed.error;
          state.mode = "json";
          textarea.value = str || "";
        }
        renderAll();
        notifyChange();
      },
      getValue: function () {
        var v = currentValidation();
        return v.ok ? v.value : serializeDefinition(state.def);
      },
      getValidation: currentValidation,
      resetToDefault: function () {
        state.def = defaultDefinition(defaultText);
        state.selected = [0];
        state.mode = "visual";
        commit(true);
      },
    };
  }

  /* ---------------- compact message field + modal ---------------- */

  var fieldSeq = 0;

  function previewShell(samples) {
    var wrap = el("div", "cv2e-preview-wrap");
    wrap.appendChild(el("div", "cv2e-preview-label", "Preview · sample values"));
    var msg = el("div", "cv2e-preview-msg");
    var avatar = el("img", "cv2e-preview-avatar");
    avatar.src = "/67-logo.png";
    avatar.alt = "";
    var main = el("div", "cv2e-preview-main");
    var head = el("div", "cv2e-preview-head");
    head.innerHTML = '67 <span class="cv2e-app">APP</span> <time>Today</time>';
    var body = el("div", "cv2e-preview-body");
    main.appendChild(head);
    main.appendChild(body);
    msg.appendChild(avatar);
    msg.appendChild(main);
    wrap.appendChild(msg);
    return { wrap: wrap, body: body };
  }

  /**
   * Mount the page-level message field: label, non-editable live preview
   * of the current effective definition, and an Edit button opening the
   * full editor in a modal. Modal edits are staged in a fresh editor
   * instance per open; Apply commits to this field and calls
   * opts.onApply(value) so the page can mark itself dirty (persistence
   * still happens only via the page's normal Save). Cancel / X /
   * backdrop / Esc discard without touching the field value.
   *
   * opts: { label, kind: "streaks"|"level", defaultText, placeholders,
   *         samples, helpText, value, onApply(value) }
   * Returns { setValue(str), getValue(), open(), close(), isOpen(),
   *           elements }.
   */
  function mountMessageField(rootEl, opts) {
    opts = opts || {};
    var label = opts.label || "Message";
    var samples = opts.samples || {};
    var defaultText = opts.defaultText || defaultTextFor(opts.kind);
    var titleId = "cv2m-title-" + ++fieldSeq;

    /* Canonical page-level value; invalid/empty input falls back to the
     * feature default so the page always holds a saveable definition. */
    function canonical(str) {
      var v = validateDefinition(str || "");
      return v.ok ? v.value : JSON.stringify(defaultDefinition(defaultText));
    }
    var value = canonical(opts.value);

    rootEl.classList.add("cv2m-field");
    rootEl.innerHTML = "";
    var headRow = el("div", "cv2m-head");
    headRow.appendChild(el("span", "cv2m-label", label));
    var editBtn = el("button", "cv2m-edit-btn", "Edit message");
    editBtn.type = "button";
    headRow.appendChild(editBtn);
    rootEl.appendChild(headRow);
    var preview = previewShell(samples);
    preview.wrap.classList.add("cv2m-preview");
    rootEl.appendChild(preview.wrap);

    function renderPagePreview() {
      var parsed = parseDefinition(value);
      preview.body.innerHTML = renderPreviewHtml(
        parsed.ok ? parsed.def : defaultDefinition(defaultText),
        samples
      );
    }
    renderPagePreview();

    /* modal DOM (appended to body: above unsaved bar / pickers, and
     * unaffected by the page card's disabled greying) */
    var backdrop = el("div", "cv2m-backdrop");
    backdrop.hidden = true;
    var dialog = el("div", "cv2m-dialog");
    dialog.setAttribute("role", "dialog");
    dialog.setAttribute("aria-modal", "true");
    dialog.setAttribute("aria-labelledby", titleId);
    backdrop.appendChild(dialog);

    var modalHead = el("div", "cv2m-modal-head");
    var titleWrap = el("div", "cv2m-title-wrap");
    var title = el("h2", "cv2m-title", "Edit " + label.toLowerCase());
    title.id = titleId;
    titleWrap.appendChild(title);
    titleWrap.appendChild(
      el("p", "cv2m-subtitle",
        "Changes are staged here — Apply puts them on the page, then " +
        "Save Changes stores them.")
    );
    var closeBtn = el("button", "cv2m-close-btn", "×");
    closeBtn.type = "button";
    closeBtn.setAttribute("aria-label", "Close without applying");
    modalHead.appendChild(titleWrap);
    modalHead.appendChild(closeBtn);
    dialog.appendChild(modalHead);

    var modalBody = el("div", "cv2m-modal-body");
    if (opts.helpText) modalBody.appendChild(el("p", "cv2m-help", opts.helpText));
    var editorRoot = el("div", "cv2m-editor-root");
    modalBody.appendChild(editorRoot);
    dialog.appendChild(modalBody);

    var modalFoot = el("div", "cv2m-modal-foot");
    var resetBtn = el("button", "cv2m-btn cv2m-btn-ghost", "Reset to default");
    resetBtn.type = "button";
    var footError = el("p", "cv2m-foot-error");
    footError.setAttribute("role", "alert");
    footError.hidden = true;
    var cancelBtn = el("button", "cv2m-btn cv2m-btn-ghost cv2m-btn-cancel", "Cancel");
    cancelBtn.type = "button";
    var applyBtn = el("button", "cv2m-btn cv2m-btn-apply", "Apply");
    applyBtn.type = "button";
    modalFoot.appendChild(resetBtn);
    modalFoot.appendChild(footError);
    modalFoot.appendChild(cancelBtn);
    modalFoot.appendChild(applyBtn);
    dialog.appendChild(modalFoot);
    document.body.appendChild(backdrop);

    var editor = null;
    var open = false;
    var prevBodyOverflow = "";

    function refreshApply(validation) {
      var v = validation || (editor ? editor.getValidation() : null);
      var ok = !!(v && v.ok);
      applyBtn.disabled = !ok;
      if (ok) {
        footError.hidden = true;
        footError.textContent = "";
      } else {
        footError.hidden = false;
        footError.textContent =
          "Can't apply yet: " + ((v && v.error) || "the message is invalid") + ".";
      }
      return ok;
    }

    function focusables() {
      var nodes = dialog.querySelectorAll(
        'button, input, textarea, select, a[href], [tabindex]'
      );
      var out = [];
      nodes.forEach(function (n) {
        if (n.disabled || n.type === "hidden") return;
        var cur = n;
        var visible = true;
        while (cur && cur !== backdrop) {
          if (cur.hidden || (cur.style && cur.style.display === "none")) {
            visible = false;
            break;
          }
          cur = cur.parentNode;
        }
        if (visible) out.push(n);
      });
      return out;
    }

    function onKeydown(ev) {
      if (!open) return;
      if (ev.key === "Escape") {
        ev.preventDefault();
        ev.stopPropagation();
        close();
      } else if (ev.key === "Tab") {
        var items = focusables();
        if (!items.length) return;
        var first = items[0];
        var last = items[items.length - 1];
        if (ev.shiftKey && document.activeElement === first) {
          ev.preventDefault();
          last.focus();
        } else if (!ev.shiftKey && document.activeElement === last) {
          ev.preventDefault();
          first.focus();
        }
      }
    }

    function openModal() {
      if (open) return;
      open = true;
      editorRoot.innerHTML = "";
      editor = mount(editorRoot, {
        kind: opts.kind,
        defaultText: defaultText,
        placeholders: opts.placeholders || [],
        samples: samples,
        onChange: function (validation) {
          if (open) refreshApply(validation);
        },
      });
      editor.setValue(value);
      refreshApply();
      backdrop.hidden = false;
      prevBodyOverflow = document.body.style.overflow || "";
      document.body.style.overflow = "hidden";
      document.addEventListener("keydown", onKeydown, true);
      closeBtn.focus();
    }

    function close() {
      if (!open) return;
      open = false;
      backdrop.hidden = true;
      editor = null;
      editorRoot.innerHTML = "";
      document.body.style.overflow = prevBodyOverflow;
      document.removeEventListener("keydown", onKeydown, true);
      editBtn.focus();
    }

    function apply() {
      if (!open || !editor) return false;
      var v = editor.getValidation();
      if (!refreshApply(v)) return false; // blocked; inline error shown
      value = v.value;
      renderPagePreview();
      close();
      if (typeof opts.onApply === "function") opts.onApply(value);
      return true;
    }

    editBtn.addEventListener("click", openModal);
    closeBtn.addEventListener("click", close);
    cancelBtn.addEventListener("click", close);
    applyBtn.addEventListener("click", apply);
    resetBtn.addEventListener("click", function () {
      if (editor) editor.resetToDefault();
    });
    backdrop.addEventListener("click", function (ev) {
      if (ev.target === backdrop) close();
    });

    return {
      setValue: function (str) {
        value = canonical(str);
        renderPagePreview();
      },
      getValue: function () {
        return value;
      },
      open: openModal,
      close: close,
      apply: apply,
      isOpen: function () {
        return open;
      },
      elements: {
        editButton: editBtn,
        previewBody: preview.body,
        backdrop: backdrop,
        dialog: dialog,
        editorRoot: editorRoot,
        closeButton: closeBtn,
        cancelButton: cancelBtn,
        applyButton: applyBtn,
        resetButton: resetBtn,
        footError: footError,
      },
    };
  }

  var api = {
    TYPES: {
      ACTION_ROW: T_ACTION_ROW,
      BUTTON: T_BUTTON,
      SECTION: T_SECTION,
      TEXT: T_TEXT,
      THUMBNAIL: T_THUMBNAIL,
      GALLERY: T_GALLERY,
      SEPARATOR: T_SEPARATOR,
      CONTAINER: T_CONTAINER,
    },
    TOP_TYPES: TOP_TYPES,
    CONTAINER_TYPES: CONTAINER_TYPES,
    MAX_COMPONENTS: MAX_COMPONENTS,
    createComponent: createComponent,
    createButton: createButton,
    createThumbnail: createThumbnail,
    countComponents: countComponents,
    validateDefinition: validateDefinition,
    parseDefinition: parseDefinition,
    serializeDefinition: serializeDefinition,
    getNode: getNode,
    addComponent: addComponent,
    deleteComponent: deleteComponent,
    duplicateComponent: duplicateComponent,
    moveComponent: moveComponent,
    moveIntoContainer: moveIntoContainer,
    moveOutOfContainer: moveOutOfContainer,
    allowedInList: allowedInList,
    canDrop: canDrop,
    isNoopDrop: isNoopDrop,
    moveNodeTo: moveNodeTo,
    dropTargetForPointer: dropTargetForPointer,
    nodeLabel: nodeLabel,
    substitutePlaceholders: substitutePlaceholders,
    renderMarkdown: renderMarkdown,
    renderPreviewHtml: renderPreviewHtml,
    starterTemplates: starterTemplates,
    DEFAULT_TEXTS: DEFAULT_TEXTS,
    defaultTextFor: defaultTextFor,
    defaultDefinition: defaultDefinition,
    mount: mount,
    mountMessageField: mountMessageField,
  };

  if (typeof module !== "undefined" && module.exports) module.exports = api;
  global.ComponentEditor67 = api;
})(typeof window !== "undefined" ? window : globalThis);
