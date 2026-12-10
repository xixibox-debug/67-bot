/**
 * ComponentEditor67 - visual Components V2 editor for the 67 dashboard.
 *
 * Discoflow-style canvas editing: the preview IS the editor for the streaks-up / level-up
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
 * The pure logic (structural transforms, validation, markdown,
 * preview rendering) is exported for node tests; mount() builds the
 * canvas DOM UI in the browser.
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
          components: [{ type: T_TEXT, content: "" }],
        };
      case T_TEXT:
        return { type: T_TEXT, content: "" };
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
      url === "{user.avatar}" ||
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
      if (node.accent_color !== "avatar" &&
          (!isInt(node.accent_color) || node.accent_color < 0 || node.accent_color > 0xffffff))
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

  /* ---------------- canvas paths + structural transforms ----------------
   * Paths address every selectable/draggable thing on the canvas:
   *   [i] / [i, j]      structural node (top level / inside container i)
   *   [...section, "t", k]  k-th TextDisplay of a section
   *   [...section, "a"]     section accessory (Thumbnail or link Button)
   *   [...gallery, "i", k]  k-th media gallery item
   *   [...row, "b", k]      k-th button of an action row
   * All transforms are pure: they deep-clone the definition, mutate the
   * clone, and return { def, path } (path = new selection) or
   * { def, path, error } with the ORIGINAL def when not allowed. A
   * transform result is only accepted if it passes validateDefinition,
   * so drag-to-convert can never produce an invalid definition. */

  var AVATAR_TOKEN = "{user.avatar}";
  var AVATAR_ACCENT = "avatar";
  var SAMPLE_AVATAR_URL = "https://cdn.discordapp.com/embed/avatars/0.png";
  var SAMPLE_AVATAR_ACCENT = "#5865f2";

  function isStructuralPath(path) {
    return !!path && path.length >= 1 && path.length <= 2 &&
      path.every(function (p) { return typeof p === "number"; });
  }
  function structuralAncestorPath(path) {
    if (!path || !path.length) return null;
    if (isStructuralPath(path)) return path.slice();
    // sub-node path: structural part is everything before the marker
    var out = [];
    for (var i = 0; i < path.length; i++) {
      if (typeof path[i] !== "number") break;
      out.push(path[i]);
    }
    return out.length ? out : null;
  }
  function getNode(def, path) {
    if (!Array.isArray(def) || !path || !path.length) return null;
    var node = def[path[0]];
    if (path.length === 1) return node || null;
    if (!isObj(node)) return null;
    if (typeof path[1] === "number") {
      if (!Array.isArray(node.components)) return null;
      node = node.components[path[1]];
      if (path.length === 2) return node || null;
      if (!isObj(node)) return null;
      return getSubNode(node, path.slice(2));
    }
    return getSubNode(node, path.slice(1));
  }
  function getSubNode(node, rest) {
    if (!rest.length) return node;
    var marker = rest[0];
    if (marker === "a") return isObj(node.accessory) ? node.accessory : null;
    if (marker === "t" || marker === "b")
      return Array.isArray(node.components) ? node.components[rest[1]] || null : null;
    if (marker === "i")
      return Array.isArray(node.items) ? node.items[rest[1]] || null : null;
    return null;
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
  function samePath(a, b) {
    if (!a || !b || a.length !== b.length) return false;
    for (var i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
    return true;
  }
  function pathKey(path) { return path ? path.join(".") : ""; }

  /* Classify what a path points at, for drag sources / toolbar ops. */
  function classifyPath(def, path) {
    var node = getNode(def, path);
    if (!node) return null;
    if (isStructuralPath(path)) return { kind: "node", node: node, type: node.type };
    var marker = path[path.length - 2] !== undefined &&
      typeof path[path.length - 1] === "number"
      ? path[path.length - 2] : path[path.length - 1];
    if (marker === "i") return { kind: "galleryItem", node: node, type: T_GALLERY };
    if (marker === "b") return { kind: "button", node: node, type: T_BUTTON };
    if (marker === "t") return { kind: "sectionText", node: node, type: T_TEXT };
    if (marker === "a")
      return { kind: "accessory", node: node, type: node.type };
    return null;
  }
  function isImageSource(cls) {
    return !!cls && (cls.kind === "galleryItem" ||
      (cls.kind === "accessory" && cls.type === T_THUMBNAIL) ||
      (cls.kind === "node" && cls.type === T_GALLERY));
  }
  function isButtonSource(cls) {
    return !!cls && (cls.kind === "button" ||
      (cls.kind === "accessory" && cls.type === T_BUTTON) ||
      (cls.kind === "node" && cls.type === T_ACTION_ROW));
  }
  function isTextSource(cls) {
    return !!cls && (cls.kind === "sectionText" ||
      (cls.kind === "node" && cls.type === T_TEXT));
  }

  /* Find the path of an object identity inside a definition (used to
   * follow the selection after a transform moved/merged it). */
  function findPath(def, target) {
    var found = null;
    function visitNode(node, path) {
      if (found || !isObj(node)) return;
      if (node === target) { found = path; return; }
      if (node.type === T_CONTAINER && Array.isArray(node.components)) {
        node.components.forEach(function (c, j) { visitNode(c, path.concat([j])); });
      } else if (node.type === T_SECTION) {
        (node.components || []).forEach(function (c, k) {
          if (!found && c === target) found = path.concat(["t", k]);
        });
        if (!found && node.accessory === target) found = path.concat(["a"]);
      } else if (node.type === T_GALLERY) {
        (node.items || []).forEach(function (it, k) {
          if (!found && it === target) found = path.concat(["i", k]);
        });
      } else if (node.type === T_ACTION_ROW) {
        (node.components || []).forEach(function (b, k) {
          if (!found && b === target) found = path.concat(["b", k]);
        });
      }
    }
    (def || []).forEach(function (n, i) { visitNode(n, [i]); });
    return found;
  }

  function finishTransform(original, next, focusObj, fallbackPath) {
    var v = validateDefinition(next);
    if (!v.ok)
      return { def: original, path: fallbackPath, error: v.error };
    if (serializeDefinition(next) === serializeDefinition(original))
      return { def: original, path: fallbackPath, error: "Nothing changed" };
    return { def: next, path: findPath(next, focusObj) || fallbackPath };
  }

  /* Remove the thing at `path` from cloned def `next`, cleaning up
   * parents that would become invalid:
   *  - container left empty        -> container removed
   *  - gallery/row left empty      -> gallery/row removed
   *  - section left with no texts  -> dissolves: accessory becomes a
   *    standalone gallery/row at the section's position
   *  - accessory removed           -> section dissolves to its texts
   * Returns { payload, standalone, thumbnail } where payload is the
   * extracted object, standalone is its standalone structural form
   * (gallery/row/text/node) and thumbnail its Thumbnail form (images).
   * opts.keepEmptyContainer: do not remove a container left empty
   * (reinserting into that same container). */
  function extractSource(next, path, opts) {
    opts = opts || {};
    var cls = classifyPath(next, path);
    if (!cls) return null;
    var sPath = structuralAncestorPath(path);
    var sNode = getNode(next, sPath);
    var list = parentList(next, sPath);
    var sIdx = sPath[sPath.length - 1];
    function removeStructural() {
      list.splice(sIdx, 1);
      if (sPath.length === 2 && list.length === 0 && !opts.keepEmptyContainer) {
        next.splice(sPath[0], 1);
      }
    }
    function dissolveSectionToAccessory(section) {
      var acc = section.accessory;
      var standalone = acc.type === T_THUMBNAIL
        ? { type: T_GALLERY, items: [thumbToItem(acc)] }
        : { type: T_ACTION_ROW, components: [acc] };
      list.splice(sIdx, 1, standalone);
      if (sPath.length === 2 && list.length === 0 && !opts.keepEmptyContainer)
        next.splice(sPath[0], 1);
      return standalone;
    }
    if (cls.kind === "node") {
      removeStructural();
      var out = { payload: sNode, standalone: sNode, cls: cls };
      if (sNode.type === T_GALLERY && sNode.items.length === 1)
        out.thumbnail = itemToThumb(sNode.items[0]);
      if (sNode.type === T_ACTION_ROW && sNode.components.length === 1)
        out.button = sNode.components[0];
      return out;
    }
    if (cls.kind === "galleryItem") {
      var item = sNode.items.splice(path[path.length - 1], 1)[0];
      if (sNode.items.length === 0) removeStructural();
      return {
        payload: item,
        standalone: { type: T_GALLERY, items: [item] },
        thumbnail: itemToThumb(item),
        cls: cls,
      };
    }
    if (cls.kind === "button") {
      var btn = sNode.components.splice(path[path.length - 1], 1)[0];
      if (sNode.components.length === 0) removeStructural();
      return {
        payload: btn,
        standalone: { type: T_ACTION_ROW, components: [btn] },
        button: btn,
        cls: cls,
      };
    }
    if (cls.kind === "sectionText") {
      var text = sNode.components.splice(path[path.length - 1], 1)[0];
      if (sNode.components.length === 0) dissolveSectionToAccessory(sNode);
      return { payload: text, standalone: text, cls: cls };
    }
    if (cls.kind === "accessory") {
      var acc = sNode.accessory;
      // Section dissolves to its texts at the section's position.
      var texts = sNode.components.slice();
      list.splice.apply(list, [sIdx, 1].concat(texts));
      if (acc.type === T_THUMBNAIL)
        return {
          payload: acc,
          standalone: { type: T_GALLERY, items: [thumbToItem(acc)] },
          thumbnail: acc,
          cls: cls,
        };
      return {
        payload: acc,
        standalone: { type: T_ACTION_ROW, components: [acc] },
        button: acc,
        cls: cls,
      };
    }
    return null;
  }
  function itemToThumb(item) {
    var t = { type: T_THUMBNAIL, media: clone(item.media) };
    if (item.description !== undefined) t.description = item.description;
    if (item.spoiler !== undefined) t.spoiler = item.spoiler;
    return t;
  }
  function thumbToItem(thumb) {
    var it = { media: clone(thumb.media) };
    if (thumb.description !== undefined) it.description = thumb.description;
    if (thumb.spoiler !== undefined) it.spoiler = thumb.spoiler;
    return it;
  }

  /* ---------------- add / delete / duplicate / move ---------------- */

  var ADD_KINDS = [
    { kind: "text", label: "Text", type: T_TEXT },
    { kind: "separator", label: "Separator", type: T_SEPARATOR },
    { kind: "container", label: "Container", type: T_CONTAINER },
    { kind: "image", label: "Image", type: T_GALLERY },
    { kind: "linkButton", label: "Link Button", type: T_ACTION_ROW },
  ];
  function createPrimitive(kind) {
    switch (kind) {
      case "text": return { type: T_TEXT, content: "" };
      case "separator": return { type: T_SEPARATOR, divider: true, spacing: 1 };
      case "container":
        return {
          type: T_CONTAINER,
          accent_color: 0xf7b0b8,
          components: [{ type: T_TEXT, content: "" }],
        };
      case "image":
        return {
          type: T_GALLERY,
          items: [{ media: { url: "https://67.bot.cd/67-logo.png" } }],
        };
      case "linkButton":
        return { type: T_ACTION_ROW, components: [createButton()] };
      default: return null;
    }
  }
  /* Add-menu entries allowed for a selection: inside a container (or
   * with a container selected, where Add inserts into it) Container
   * itself is excluded. */
  function addMenuKinds(def, selectedPath) {
    var sPath = structuralAncestorPath(selectedPath);
    var sel = sPath ? getNode(def, sPath) : null;
    var inside = !!sPath && (sPath.length === 2 ||
      (sel && sel.type === T_CONTAINER));
    return ADD_KINDS.filter(function (k) {
      return !(inside && k.kind === "container");
    }).map(function (k) { return k.kind; });
  }
  function addPrimitive(def, selectedPath, kind) {
    var node = createPrimitive(kind);
    if (!node) return { def: def, path: selectedPath, error: "Unknown component" };
    if (addMenuKinds(def, selectedPath).indexOf(kind) < 0)
      return { def: def, path: selectedPath, error: "That component cannot go here" };
    var next = clone(def) || [];
    var sPath = structuralAncestorPath(selectedPath);
    var sel = sPath ? getNode(next, sPath) : null;
    if (sel && sel.type === T_CONTAINER) {
      sel.components.push(node); // Add with a container selected: inside it
    } else if (sel && sPath) {
      var list = parentList(next, sPath);
      list.splice(sPath[sPath.length - 1] + 1, 0, node);
    } else {
      next.push(node);
    }
    var focus = kind === "image" ? node.items[0]
      : kind === "linkButton" ? node.components[0] : node;
    var r = finishTransform(def, next, focus, selectedPath);
    if (r.error === "Too many components (max 40)") return r;
    return r;
  }

  function deleteNode(def, path) {
    if (!getNode(def, path))
      return { def: def, path: path, error: "Nothing selected" };
    var next = clone(def);
    var sPath = structuralAncestorPath(path);
    extractSource(next, path, {});
    // Selection: whatever now sits at/near the deleted structural slot.
    var list = sPath.length === 2
      ? (isObj(next[sPath[0]]) && Array.isArray(next[sPath[0]].components)
          ? next[sPath[0]].components : null)
      : next;
    var sel = null;
    if (list && list.length)
      sel = sPath.slice(0, -1).concat([Math.min(sPath[sPath.length - 1], list.length - 1)]);
    else if (next.length)
      sel = [Math.min(sPath[0], next.length - 1)];
    // Deleting down to an empty definition is allowed in the editor;
    // the Apply guard (validator) blocks committing it.
    return { def: next, path: sel };
  }

  function duplicateNode(def, path) {
    var cls = classifyPath(def, path);
    if (!cls) return { def: def, path: path, error: "Nothing selected" };
    var next = clone(def);
    var copy = null;
    if (cls.kind === "node") {
      var sPath = structuralAncestorPath(path);
      var list = parentList(next, sPath);
      copy = clone(getNode(next, sPath));
      list.splice(sPath[sPath.length - 1] + 1, 0, copy);
    } else if (cls.kind === "accessory") {
      // Duplicate an accessory as a standalone gallery/row after its section.
      var accPath = structuralAncestorPath(path);
      var accList = parentList(next, accPath);
      var acc = clone(getNode(next, path));
      copy = acc.type === T_THUMBNAIL
        ? { type: T_GALLERY, items: [thumbToItem(acc)] }
        : { type: T_ACTION_ROW, components: [acc] };
      accList.splice(accPath[accPath.length - 1] + 1, 0, copy);
      copy = copy.type === T_GALLERY ? copy.items[0] : copy.components[0];
    } else {
      var parent = getNode(next, structuralAncestorPath(path));
      var arr = cls.kind === "galleryItem" ? parent.items : parent.components;
      copy = clone(getNode(next, path));
      arr.splice(path[path.length - 1] + 1, 0, copy);
    }
    var r = finishTransform(def, next, copy, path);
    if (r.error && r.error !== "Nothing changed") {
      // Limits (40 components / 10 items / 5 buttons / 3 texts) all
      // surface as a validation message and a no-op.
      return { def: def, path: path, error: r.error };
    }
    return r;
  }

  function moveNode(def, path, dir) {
    var cls = classifyPath(def, path);
    if (!cls) return { def: def, path: path, error: "Nothing selected" };
    if (cls.kind === "accessory")
      return { def: def, path: path, error: "Drag it out of the section to move it" };
    var next = clone(def);
    var arr, idx;
    if (cls.kind === "node") {
      var sPath = structuralAncestorPath(path);
      arr = parentList(next, sPath);
      idx = sPath[sPath.length - 1];
    } else {
      var parent = getNode(next, structuralAncestorPath(path));
      arr = cls.kind === "galleryItem" ? parent.items : parent.components;
      idx = path[path.length - 1];
    }
    var to = idx + (dir < 0 ? -1 : 1);
    if (to < 0 || to >= arr.length)
      return { def: def, path: path, error: dir < 0 ? "Already at the top" : "Already at the bottom" };
    var tmp = arr[idx]; arr[idx] = arr[to]; arr[to] = tmp;
    return finishTransform(def, next, arr[to], path);
  }

  /* Empty-text auto-remove on blur. Returns null when the text is not
   * empty or removing it would empty the whole definition (the last
   * remaining component is always kept). */
  function removeEmptyText(def, path) {
    var cls = classifyPath(def, path);
    if (!cls || !isTextSource(cls)) return null;
    if (String(cls.node.content || "").trim() !== "") return null;
    var r = deleteNode(def, path);
    if (!r.def.length) return null;
    return r;
  }

  /* ---------------- drag-to-convert ----------------
   * Drop targets:
   *   { kind:"insert", listPath, index }  standalone form into a list
   *       (index in pre-removal coordinates, as seen before the drop)
   *   { kind:"mergeText", path }    image/button onto a TextDisplay
   *       -> Section with Thumbnail / link-button accessory
   *   { kind:"mergeGallery", path } image onto a MediaGallery
   *   { kind:"mergeRow", path }     button onto an ActionRow
   *   { kind:"joinSection", path }  text onto a Section (max 3 texts)
   */

  function applyDrop(def, sourcePath, target) {
    if (!Array.isArray(def) || !target || !classifyPath(def, sourcePath))
      return { def: def, path: sourcePath, error: "That component cannot go there" };
    var next = clone(def);
    var srcCls = classifyPath(next, sourcePath);
    // Resolve target object references BEFORE extraction shifts indices.
    var targetNode = null, targetList = null, anchor = null, anchorNext = null;
    if (target.kind === "insert") {
      targetList = !target.listPath || target.listPath.length === 0
        ? next
        : (isObj(next[target.listPath[0]]) &&
           next[target.listPath[0]].type === T_CONTAINER
            ? next[target.listPath[0]].components : null);
      if (!targetList || !isInt(target.index) ||
          target.index < 0 || target.index > targetList.length)
        return { def: def, path: sourcePath, error: "That component cannot go there" };
      // Sentinel marks the exact insertion point so extraction
      // cleanup (container removal, section dissolve) cannot shift it.
      anchor = { __cv2DropSentinel: true };
      targetList.splice(target.index, 0, anchor);
    } else {
      targetNode = getNode(next, target.path);
      if (!targetNode || !isStructuralPath(target.path))
        return { def: def, path: sourcePath, error: "That component cannot go there" };
    }
    // Source/target relationship guards.
    var sPath = structuralAncestorPath(sourcePath);
    if (target.kind !== "insert" && samePath(sPath, target.path))
      return { def: def, path: sourcePath, error: "That component cannot go there" };
    if (target.kind === "insert" && target.listPath && target.listPath.length === 1 &&
        sPath.length === 1 && target.listPath[0] === sPath[0] &&
        srcCls.kind === "node" && srcCls.type === T_CONTAINER)
      return { def: def, path: sourcePath, error: "That component cannot go there" };

    var keepEmpty = target.kind === "insert" && sPath.length === 2 &&
      target.listPath && target.listPath.length === 1 &&
      target.listPath[0] === sPath[0];
    // The sentinel may have shifted the source's own index.
    var effSourcePath = sourcePath.slice();
    if (target.kind === "insert") {
      var lp = target.listPath || [];
      if (lp.length === 0 && effSourcePath[0] >= target.index)
        effSourcePath[0] += 1;
      else if (lp.length === 1 && effSourcePath.length >= 2 &&
               effSourcePath[0] === lp[0] && effSourcePath[1] >= target.index)
        effSourcePath[1] += 1;
    }
    var extracted = extractSource(next, effSourcePath, { keepEmptyContainer: keepEmpty });
    if (!extracted) {
      if (anchor && targetList) {
        var si = targetList.indexOf(anchor);
        if (si >= 0) targetList.splice(si, 1);
      }
      return { def: def, path: sourcePath, error: "That component cannot go there" };
    }
    var focus = null;

    if (target.kind === "insert") {
      var node = extracted.standalone;
      if (!allowedInList(target.listPath || [], node.type))
        return { def: def, path: sourcePath, error: "That component cannot go there" };
      // The target list must still be part of the tree (its container
      // was not removed by extraction cleanup).
      var listAlive = targetList === next ||
        next.some(function (n) { return isObj(n) && n.components === targetList; });
      if (!listAlive)
        return { def: def, path: sourcePath, error: "That component cannot go there" };
      var at = targetList.indexOf(anchor);
      if (at < 0) at = targetList.length;
      else targetList.splice(at, 1);
      targetList.splice(at, 0, node);
      focus = extracted.cls.kind === "galleryItem" ? node.items[0]
        : extracted.cls.kind === "button" ? node.components[0]
        : extracted.cls.kind === "accessory"
          ? (node.type === T_GALLERY ? node.items[0] : node.components[0])
          : node;
    } else if (target.kind === "mergeText") {
      if (targetNode.type !== T_TEXT || findPath(next, targetNode) === null)
        return { def: def, path: sourcePath, error: "That component cannot go there" };
      var accessory = null;
      if (isImageSource(srcCls)) {
        // A multi-item gallery cannot become one thumbnail.
        if (srcCls.kind === "node" && extracted.standalone.items.length !== 1)
          return { def: def, path: sourcePath, error: "That component cannot go there" };
        accessory = extracted.thumbnail;
      } else if (isButtonSource(srcCls)) {
        if (srcCls.kind === "node" && extracted.standalone.components.length !== 1)
          return { def: def, path: sourcePath, error: "That component cannot go there" };
        accessory = extracted.button;
      }
      if (!accessory)
        return { def: def, path: sourcePath, error: "That component cannot go there" };
      var tPath = findPath(next, targetNode);
      var tList = parentList(next, tPath);
      var section = {
        type: T_SECTION,
        components: [targetNode],
        accessory: accessory,
      };
      tList.splice(tPath[tPath.length - 1], 1, section);
      focus = section;
    } else if (target.kind === "mergeGallery") {
      if (targetNode.type !== T_GALLERY || !isImageSource(srcCls) ||
          findPath(next, targetNode) === null)
        return { def: def, path: sourcePath, error: "That component cannot go there" };
      var items = srcCls.kind === "node"
        ? extracted.standalone.items
        : [thumbToItem(extracted.thumbnail)];
      if (targetNode.items.length + items.length > 10)
        return { def: def, path: sourcePath, error: "Media gallery needs 1-10 items" };
      items.forEach(function (it) { targetNode.items.push(it); });
      focus = items[0];
    } else if (target.kind === "mergeRow") {
      if (targetNode.type !== T_ACTION_ROW || !isButtonSource(srcCls) ||
          findPath(next, targetNode) === null)
        return { def: def, path: sourcePath, error: "That component cannot go there" };
      var buttons = srcCls.kind === "node"
        ? extracted.standalone.components
        : [extracted.button];
      if (targetNode.components.length + buttons.length > 5)
        return { def: def, path: sourcePath, error: "Action row needs 1-5 buttons" };
      buttons.forEach(function (b) { targetNode.components.push(b); });
      focus = buttons[0];
    } else if (target.kind === "joinSection") {
      if (targetNode.type !== T_SECTION || !isTextSource(srcCls) ||
          findPath(next, targetNode) === null)
        return { def: def, path: sourcePath, error: "That component cannot go there" };
      if (targetNode.components.length >= 3)
        return { def: def, path: sourcePath, error: "Section needs 1-3 TextDisplays" };
      targetNode.components.push(extracted.standalone);
      focus = extracted.standalone;
    } else {
      return { def: def, path: sourcePath, error: "That component cannot go there" };
    }
    return finishTransform(def, next, focus, sourcePath);
  }
  function canApplyDrop(def, sourcePath, target) {
    return !applyDrop(def, sourcePath, target).error;
  }

  /* Pure drop-target geometry for the canvas. `rects` are the rendered
   * structural nodes in canvas coordinates:
   * { path, type, top, bottom, left, right }. Returns
   * { target, indicator } where indicator is
   * { kind:"h", y, left, right } (insertion line) or
   * { kind:"v", x, top, bottom } (merge line at the target's right),
   * or null when no valid drop is under the pointer. Candidates are
   * tried in intent order; the first that applyDrop accepts wins, so
   * invalid drops (limits, nesting, no-ops) show no indicator. */
  function dropTargetForCanvas(def, sourcePath, rects, pointer) {
    if (!rects || !rects.length || !pointer) return null;
    var srcCls = classifyPath(def, sourcePath);
    if (!srcCls) return null;
    function rectFor(path) {
      for (var i = 0; i < rects.length; i++)
        if (samePath(rects[i].path, path)) return rects[i];
      return null;
    }
    var maxRight = Math.max.apply(null, rects.map(function (r) { return r.right; }));
    function insertIndicator(listPath, index) {
      var list = !listPath.length ? def
        : (isObj(def[listPath[0]]) ? def[listPath[0]].components : []);
      var y, left = 0;
      if (index < (list || []).length) {
        var r = rectFor(listPath.concat([index]));
        if (r) { y = r.top - 3; left = r.left; }
      }
      if (y === undefined && list && list.length) {
        var last = rectFor(listPath.concat([list.length - 1]));
        if (last) { y = last.bottom + 3; left = last.left; }
      }
      if (y === undefined) {
        var c = listPath.length ? rectFor(listPath) : null;
        y = c ? c.bottom - 8 : rects[rects.length - 1].bottom + 3;
        left = c ? c.left + 14 : 0;
      }
      return { kind: "h", y: y, left: left, right: maxRight };
    }
    function candidate(target) {
      if (!canApplyDrop(def, sourcePath, target)) return null;
      var indicator;
      if (target.kind === "insert")
        indicator = insertIndicator(target.listPath, target.index);
      else {
        var r = rectFor(target.path);
        indicator = { kind: "v", x: r.right - 2, top: r.top, bottom: r.bottom };
      }
      return { target: target, indicator: indicator };
    }
    function firstOf(targets) {
      for (var i = 0; i < targets.length; i++) {
        var c = candidate(targets[i]);
        if (c) return c;
      }
      return null;
    }

    var topRects = rects.filter(function (r) { return r.path.length === 1; });
    if (pointer.y < topRects[0].top)
      return firstOf([{ kind: "insert", listPath: [], index: 0 }]);
    if (pointer.y > topRects[topRects.length - 1].bottom)
      return firstOf([{ kind: "insert", listPath: [], index: def.length }]);

    // Deepest structural rect containing the pointer.
    var hovered = null;
    rects.forEach(function (r) {
      if (pointer.x >= r.left && pointer.x <= r.right &&
          pointer.y >= r.top && pointer.y <= r.bottom) {
        if (!hovered || r.path.length > hovered.path.length ||
            (r.path.length === hovered.path.length &&
             (r.bottom - r.top) < (hovered.bottom - hovered.top)))
          hovered = r;
      }
    });
    if (!hovered) {
      // In a vertical gap: insert at the nearest top-level boundary.
      for (var i = 0; i < topRects.length - 1; i++) {
        if (pointer.y > topRects[i].bottom && pointer.y < topRects[i + 1].top)
          return firstOf([{ kind: "insert", listPath: [], index: i + 1 }]);
      }
      return null;
    }
    var h = Math.max(1, hovered.bottom - hovered.top);
    var f = (pointer.y - hovered.top) / h;
    var mergeZone = pointer.x > hovered.left + (hovered.right - hovered.left) * 0.4 &&
      f > 0.12 && f < 0.88;
    var mergeTargets = [];
    if (hovered.type === T_TEXT && (isImageSource(srcCls) || isButtonSource(srcCls)))
      mergeTargets.push({ kind: "mergeText", path: hovered.path });
    if (hovered.type === T_GALLERY && isImageSource(srcCls))
      mergeTargets.push({ kind: "mergeGallery", path: hovered.path });
    if (hovered.type === T_ACTION_ROW && isButtonSource(srcCls))
      mergeTargets.push({ kind: "mergeRow", path: hovered.path });
    if (hovered.type === T_SECTION && isTextSource(srcCls))
      mergeTargets.push({ kind: "joinSection", path: hovered.path });

    var insertTargets = [];
    if (hovered.type === T_CONTAINER && hovered.path.length === 1) {
      var ci = hovered.path[0];
      var children = def[ci].components || [];
      var inGutter = pointer.x < hovered.left + 10;
      if (f < 0.08 || inGutter && f < 0.5)
        insertTargets.push({ kind: "insert", listPath: [], index: ci });
      if (f > 0.92 || inGutter && f >= 0.5)
        insertTargets.push({ kind: "insert", listPath: [], index: ci + 1 });
      // Inside: index by child midpoints.
      var idx = children.length;
      for (var j = 0; j < children.length; j++) {
        var cr = rectFor([ci, j]);
        if (cr && pointer.y < (cr.top + cr.bottom) / 2) { idx = j; break; }
      }
      insertTargets.push({ kind: "insert", listPath: [ci], index: idx });
      insertTargets.push({ kind: "insert", listPath: [], index: f < 0.5 ? ci : ci + 1 });
    } else {
      var listPath = hovered.path.slice(0, -1);
      var at = hovered.path[hovered.path.length - 1];
      insertTargets.push({
        kind: "insert", listPath: listPath, index: f < 0.5 ? at : at + 1,
      });
      insertTargets.push({
        kind: "insert", listPath: listPath, index: f < 0.5 ? at + 1 : at,
      });
      if (listPath.length === 1) {
        // Also offer dropping out of the container at the top level.
        insertTargets.push({
          kind: "insert", listPath: [],
          index: f < 0.5 ? listPath[0] : listPath[0] + 1,
        });
      }
    }
    return firstOf(mergeZone
      ? mergeTargets.concat(insertTargets)
      : insertTargets.concat(mergeTargets));
  }

  /* ---------------- undo/redo history ----------------
   * Snapshots of { def, selected }; the editor pushes the pre-edit
   * state before each committed change (text edits coalesced by the
   * caller). Pure and unit-tested. */
  function createHistory(limit) {
    return { past: [], future: [], limit: limit || 100 };
  }
  function historyPush(hist, snapshot) {
    hist.past.push(clone(snapshot));
    if (hist.past.length > hist.limit) hist.past.shift();
    hist.future = [];
  }
  function historyUndo(hist, current) {
    if (!hist.past.length) return null;
    hist.future.push(clone(current));
    return hist.past.pop();
  }
  function historyRedo(hist, current) {
    if (!hist.future.length) return null;
    hist.past.push(clone(current));
    return hist.future.pop();
  }

  /* ---------------- placeholder autocomplete ---------------- */
  function placeholderTokens(placeholders) {
    var out = [];
    (placeholders || []).forEach(function (t) {
      if (out.indexOf(t) < 0) out.push(t);
    });
    if (out.indexOf(AVATAR_TOKEN) < 0) out.push(AVATAR_TOKEN);
    return out;
  }
  /* If the text before `caret` ends with an unclosed "{partial",
   * return { start, partial } (start = index of "{"), else null. */
  function placeholderTrigger(text, caret) {
    var before = String(text || "").slice(0, caret);
    var m = before.match(/\{([A-Za-z0-9_.]*)$/);
    if (!m) return null;
    return { start: before.length - m[0].length, partial: m[1] };
  }
  function placeholderMatches(placeholders, partial) {
    var p = String(partial || "").toLowerCase();
    return placeholderTokens(placeholders).filter(function (t) {
      return t.toLowerCase().indexOf("{" + p) === 0;
    });
  }
  function insertPlaceholder(text, caret, token) {
    var trig = placeholderTrigger(text, caret);
    var src = String(text || "");
    if (!trig) return { text: src, caret: caret };
    var next = src.slice(0, trig.start) + token + src.slice(caret);
    return { text: next, caret: trig.start + token.length };
  }

  /* Raw-markdown rendering for in-place text editing: the raw text
   * with formatting applied and markers kept visible but muted.
   * INVARIANT: the rendered HTML's textContent is exactly the raw
   * text (markers included, newlines as literal "\n" with pre-wrap),
   * so the contenteditable can be read back losslessly and caret
   * offsets map 1:1 to raw character offsets. */
  function renderRawMarkdownHtml(text) {
    var src = String(text == null ? "" : text);
    function marker(s) {
      return '<span class="cv2c-md-marker">' + escHtml(s) + "</span>";
    }
    function inline(raw) {
      var out = "";
      var i = 0;
      var patterns = [
        { re: /^\*\*\*([^*\n]+)\*\*\*/, wrap: function (m) {
            return marker("***") + "<strong><em>" + escHtml(m[1]) + "</em></strong>" + marker("***"); } },
        { re: /^\*\*([^*\n]+)\*\*/, wrap: function (m) {
            return marker("**") + "<strong>" + escHtml(m[1]) + "</strong>" + marker("**"); } },
        { re: /^__([^_\n]+)__/, wrap: function (m) {
            return marker("__") + "<u>" + escHtml(m[1]) + "</u>" + marker("__"); } },
        { re: /^~~([^~\n]+)~~/, wrap: function (m) {
            return marker("~~") + "<s>" + escHtml(m[1]) + "</s>" + marker("~~"); } },
        { re: /^\|\|([^|\n]+)\|\|/, wrap: function (m) {
            return marker("||") + '<span class="cv2c-md-spoiler">' + escHtml(m[1]) + "</span>" + marker("||"); } },
        { re: /^`([^`\n]+)`/, wrap: function (m) {
            return marker("`") + '<code class="cv2e-code">' + escHtml(m[1]) + "</code>" + marker("`"); } },
        { re: /^\*([^*\n]+)\*/, wrap: function (m) {
            return marker("*") + "<em>" + escHtml(m[1]) + "</em>" + marker("*"); } },
        { re: /^\[([^\]\n]+)\]\((https?:\/\/[^\s)]+)\)/, wrap: function (m) {
            return marker("[") + '<span class="cv2e-link">' + escHtml(m[1]) + "</span>" +
              marker("](" + m[2] + ")"); } },
        { re: /^\{[A-Za-z0-9_.]+\}/, wrap: function (m) {
            return '<span class="cv2c-ph-token">' + escHtml(m[0]) + "</span>"; } },
      ];
      while (i < raw.length) {
        var rest = raw.slice(i);
        var hit = null;
        for (var p = 0; p < patterns.length; p++) {
          var m = rest.match(patterns[p].re);
          if (m) { hit = { m: m, wrap: patterns[p].wrap }; break; }
        }
        if (hit) {
          out += hit.wrap(hit.m);
          i += hit.m[0].length;
        } else {
          out += escHtml(raw[i]);
          i += 1;
        }
      }
      return out;
    }
    return src.split("\n").map(function (line) {
      var m;
      if ((m = line.match(/^(#{1,3})(\s+)(.*)$/)))
        return marker(m[1] + m[2]) +
          '<span class="cv2c-md-h' + m[1].length + '">' + inline(m[3]) + "</span>";
      if ((m = line.match(/^(-#)(\s+)(.*)$/)))
        return marker(m[1] + m[2]) +
          '<span class="cv2c-md-subtext">' + inline(m[3]) + "</span>";
      if ((m = line.match(/^(>)(\s?)(.*)$/)))
        return marker(m[1] + m[2]) +
          '<span class="cv2c-md-quote">' + inline(m[3]) + "</span>";
      return inline(line);
    }).join("\n");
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
    "{user.avatar}": "https://cdn.discordapp.com/embed/avatars/0.png",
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
    if (url === "{user.avatar}")
      return "https://cdn.discordapp.com/embed/avatars/0.png";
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
          node.accent_color === "avatar"
            ? "#5865f2" /* sample avatar-average color */
            : isInt(node.accent_color) && node.accent_color >= 0 && node.accent_color <= 0xffffff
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

  /* ---------------- DOM canvas editor UI ---------------- */

  function el(tag, cls, text) {
    var e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text != null) e.textContent = text;
    return e;
  }
  function iconBtn(icon, title, onClick, actOnPointerDown) {
    var b = el("button", "cv2e-icon-btn");
    b.type = "button";
    b.title = title;
    b.setAttribute("aria-label", title);
    var s = el("span", "material-symbols-outlined", icon);
    s.setAttribute("aria-hidden", "true");
    b.appendChild(s);
    b.addEventListener("pointerdown", function (ev) {
      ev.stopPropagation();
      // Selection-toolbar buttons act on pointerdown: a click would
      // be lost when text-edit blur re-renders the canvas (removing
      // the button) between pointerdown and click.
      if (actOnPointerDown) {
        ev.preventDefault();
        b._cv2ActedAt = Date.now();
        onClick(ev);
      }
    });
    b.addEventListener("click", function (ev) {
      ev.stopPropagation();
      if (actOnPointerDown && b._cv2ActedAt &&
          Date.now() - b._cv2ActedAt < 500) return;
      onClick(ev);
    });
    return b;
  }
  function closestClass(node, cls) {
    var cur = node;
    while (cur && cur !== document.body) {
      if (cur.classList && cur.classList.contains(cls)) return cur;
      cur = cur.parentNode;
    }
    return null;
  }

  /* ---------------- animation helpers ----------------
   * All motion is transform/opacity (plus the toolbar/menu height
   * expand, which is what pushes following content smoothly).
   * Everything is enhancement-only: no WAAPI, a DOM shim, or
   * prefers-reduced-motion simply means no animation, never an
   * error. CSS keyframe animations are disabled under the same
   * media query in component-editor.css. */
  var ANIM_MS = 220;
  var ANIM_EASE = "cubic-bezier(.2,.8,.25,1)";
  function prefersReducedMotion() {
    try {
      var mm = global.matchMedia ||
        (typeof matchMedia === "function" ? matchMedia : null);
      return !!(mm &&
        mm.call(global, "(prefers-reduced-motion: reduce)").matches);
    } catch (e) { return false; }
  }
  function canAnimate(elm) {
    return !!elm && typeof elm.animate === "function" &&
      !prefersReducedMotion();
  }
  function animateEl(elm, frames, opts) {
    if (!canAnimate(elm)) return null;
    try {
      var o = { duration: ANIM_MS, easing: ANIM_EASE, fill: "backwards" };
      if (opts) for (var k in opts) o[k] = opts[k];
      return elm.animate(frames, o);
    } catch (e) { return null; }
  }
  /* Fade/slide an element out, then run done() (removal). State
   * bookkeeping is cleared by the caller BEFORE this runs, so a
   * rapid reopen creates a fresh element and the deferred removal
   * only ever removes this one. */
  function animateOut(elm, frames, duration, done) {
    var called = false;
    function finish() {
      if (called) return;
      called = true;
      done();
    }
    if (!canAnimate(elm)) { finish(); return; }
    elm.classList.add("cv2c-closing");
    var a = animateEl(elm, frames,
      { duration: duration || 160, fill: "forwards" });
    if (!a) { finish(); return; }
    a.onfinish = finish;
    setTimeout(finish, (duration || 160) + 90);
  }
  /* Insert elm directly after ref in normal flow (the selection
   * toolbar / add menu rows). Falls back to append in DOM shims
   * without insertBefore. */
  function insertAfter(parent, elm, ref) {
    if (!parent) return;
    if (typeof parent.insertBefore === "function")
      parent.insertBefore(elm, ref ? ref.nextSibling || null : null);
    else parent.appendChild(elm);
  }
  /* Content signature stamped on rendered nodes so FLIP can match
   * the same component across a re-render even though transforms
   * deep-clone the definition (new object identities). */
  function nodeSig(node) {
    try {
      var str = JSON.stringify(node);
      var h = 5381;
      for (var i = 0; i < str.length; i++)
        h = (((h << 5) + h) + str.charCodeAt(i)) >>> 0;
      return h.toString(36) + "." + str.length;
    } catch (e) { return ""; }
  }

  /**
   * Mount the canvas editor into rootEl (inside the message-field
   * modal). The Discord-style preview IS the editor: click text to
   * edit in place, click a component to select it (in-flow toolbar
   * row below it),
   * drag components to reorder / convert (image onto text becomes a
   * section thumbnail, etc.). Edits are staged in this instance and
   * reported through opts.onChange; nothing reaches the page until
   * the modal's Apply reads getValidation().
   *
   * opts: { textarea, kind: "streaks"|"level", defaultText,
   *         placeholders: [tokens], samples: {token: sampleValue},
   *         onChange(validation) }
   * Returns { setValue(str), getValue(), getValidation(),
   *           resetToDefault(), destroy() }.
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
      editing: null,       // path of text being edited in place
      history: createHistory(100),
      popover: null,       // { path, el, lastFixedUrl }
      addMenu: null,       // element or null
      autocomplete: null,  // { el, items, index, trigger }
      coalesceKey: null,
      textHistoryPushed: false,
    };
    var destroyed = false;
    var suppressClickUntil = 0;
    var lastTap = { key: "", at: 0 };

    rootEl.classList.add("cv2e");
    rootEl.innerHTML = "";

    /* toolbar: mode toggle, undo/redo, counter, status */
    var toolbar = el("div", "cv2e-toolbar");
    var modeWrap = el("div", "cv2e-mode");
    var modeThumb = el("span", "cv2e-mode-thumb");
    modeThumb.setAttribute("aria-hidden", "true");
    var btnVisual = el("button", "cv2e-mode-btn", "Visual");
    var btnJson = el("button", "cv2e-mode-btn", "JSON");
    btnVisual.type = "button";
    btnJson.type = "button";
    modeWrap.appendChild(modeThumb);
    modeWrap.appendChild(btnVisual);
    modeWrap.appendChild(btnJson);
    /* Sliding indicator behind the active mode button. Only takes
     * over the .on background once real layout is measurable, so
     * the plain highlighted button remains the fallback. */
    function syncModeThumb() {
      var active = state.mode === "visual" ? btnVisual : btnJson;
      if (typeof active.offsetLeft !== "number" || !active.offsetWidth)
        return;
      modeThumb.style.width = active.offsetWidth + "px";
      modeThumb.style.transform =
        "translateX(" + active.offsetLeft + "px)";
      modeWrap.classList.add("cv2e-mode-sliding");
    }
    var btnUndo = iconBtn("undo", "Undo (Ctrl+Z)", function () { doUndo(); });
    btnUndo.classList.add("cv2c-undo");
    var btnRedo = iconBtn("redo", "Redo (Ctrl+Shift+Z)", function () { doRedo(); });
    btnRedo.classList.add("cv2c-redo");
    var counter = el("span", "cv2e-counter");
    var status = el("span", "cv2e-status");
    toolbar.appendChild(modeWrap);
    toolbar.appendChild(btnUndo);
    toolbar.appendChild(btnRedo);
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
        "galleries and link buttons only (no interactive buttons). " +
        "Media url \"{user.avatar}\" uses the member's avatar; " +
        "container accent_color \"avatar\" uses its average color.")
    );
    rootEl.appendChild(jsonWrap);

    /* templates (always available; there is no Blank/cleared state) */
    var emptyBox = el("div", "cv2e-templates");
    var emptyText = el("p", "cv2e-empty-text",
      "The message can't be empty — pick a template, click below the " +
      "message to add text, or reset to default.");
    emptyBox.appendChild(emptyText);
    var tplRow = el("div", "cv2e-tpl-row");
    tplRow.appendChild(el("span", "cv2c-tpl-label", "Templates:"));
    templates.forEach(function (tpl) {
      var b = el("button", "cv2e-tpl-btn", tpl.label);
      b.type = "button";
      b.addEventListener("click", function () {
        pushHistory();
        state.def = clone(tpl.def);
        state.selected = state.def.length ? [0] : null;
        state.editing = null;
        closePopover();
        closeAddMenu();
        commit(true);
      });
      tplRow.appendChild(b);
    });
    emptyBox.appendChild(tplRow);
    rootEl.appendChild(emptyBox);

    /* canvas: Discord message shell whose body is the editor */
    var shell = previewShell(samples);
    var canvasWrap = shell.wrap;
    canvasWrap.classList.add("cv2c-canvas-wrap");
    var canvasBody = shell.body;
    canvasBody.classList.add("cv2c-canvas");
    var emptyZone = el("div", "cv2c-empty-zone");
    emptyZone.setAttribute("role", "button");
    emptyZone.setAttribute("aria-label", "Add text");
    emptyZone.appendChild(el("span", "cv2c-empty-zone-hint", "Click to add text"));
    shell.main.appendChild(emptyZone);
    rootEl.appendChild(canvasWrap);

    emptyZone.addEventListener("click", function (ev) {
      if (Date.now() < suppressClickUntil) return;
      ev.stopPropagation();
      finishEditing();
      var r = addPrimitive(state.def, null, "text");
      if (r.error) { showError(r.error); return; }
      pushHistory();
      state.def = r.def;
      state.selected = r.path;
      commit(true);
      startEditing(r.path, 0);
    });
    canvasBody.addEventListener("pointerdown", function (ev) {
      // Clicking canvas background (not a component) deselects.
      if (ev.target === canvasBody) {
        finishEditing();
        state.selected = null;
        closePopover();
        closeAddMenu();
        renderCanvas();
      }
    });

    /* ---------------- state helpers ---------------- */

    function snapshot() {
      return { def: state.def, selected: state.selected };
    }
    function pushHistory() {
      historyPush(state.history, snapshot());
      state.coalesceKey = null;
      renderHistoryButtons();
    }
    function renderHistoryButtons() {
      btnUndo.disabled = !state.history.past.length;
      btnRedo.disabled = !state.history.future.length;
    }
    function doUndo() {
      if (state.mode !== "visual") return;
      finishEditing();
      var prev = historyUndo(state.history, snapshot());
      if (!prev) return;
      state.def = prev.def;
      state.selected = prev.selected;
      state.editing = null;
      closePopover();
      closeAddMenu();
      commit(true);
    }
    function doRedo() {
      if (state.mode !== "visual") return;
      finishEditing();
      var next = historyRedo(state.history, snapshot());
      if (!next) return;
      state.def = next.def;
      state.selected = next.selected;
      state.editing = null;
      closePopover();
      closeAddMenu();
      commit(true);
    }

    function currentValidation() {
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
    function showError(msg) {
      status.textContent = "⚠ " + msg;
      status.className = "cv2e-status cv2e-status-err";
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
      syncModeThumb();
      if (typeof requestAnimationFrame === "function")
        requestAnimationFrame(syncModeThumb);
      btnVisual.setAttribute("aria-pressed", state.mode === "visual" ? "true" : "false");
      btnJson.setAttribute("aria-pressed", state.mode === "json" ? "true" : "false");
      var visual = state.mode === "visual";
      emptyBox.hidden = !visual;
      emptyText.hidden = state.def.length > 0;
      canvasWrap.hidden = !visual;
      jsonWrap.hidden = visual;
      renderHistoryButtons();
    }
    function syncTextarea() {
      var json = serializeDefinition(state.def);
      if (textarea.value !== json) textarea.value = json;
    }
    function commit(structural) {
      state.jsonError = null;
      syncTextarea();
      renderStatus();
      if (structural) renderCanvas();
      notifyChange();
    }
    function applyResult(result) {
      if (result.error) { showError(result.error); return false; }
      pushHistory();
      state.def = result.def;
      state.selected = result.path;
      state.editing = null;
      commit(true);
      return true;
    }
    /* Mutate a node in place (property popover). coalesceKey groups
     * keystrokes in one field into a single history entry. */
    function mutateNode(path, mutator, coalesceKey) {
      if (state.coalesceKey !== coalesceKey) {
        pushHistory();
        state.coalesceKey = coalesceKey;
      }
      var next = clone(state.def);
      var node = getNode(next, path);
      if (!node) return;
      mutator(node);
      state.def = next;
      syncTextarea();
      renderStatus();
      renderCanvas();
      notifyChange();
    }

    /* ---------------- FLIP layout animation ----------------
     * renderCanvas rebuilds the canvas DOM on every change. To
     * animate instead of jump, capture structural node rects before
     * the rebuild, then invert+play with WAAPI transforms after it.
     * Matching old->new, in order: per-object uid (WeakMap; hits on
     * selection-only renders and undo/redo, which reuse definition
     * objects), content signature (hits across the deep clones every
     * transform makes: move, drag-convert, duplicate), then same
     * path+type (content edited in place: no movement). Unmatched
     * new nodes fade+slide in; unmatched old nodes fade out as a
     * pointer-events-none ghost clone. The text node being edited
     * (and its ancestors) never animates, so caret/IME are safe;
     * typing itself never re-renders the canvas. Running animations
     * are finished before any geometry is measured (next render,
     * drag pickup, drop-target computation), so transforms never
     * contaminate layout measurements. */
    var nodeUids = typeof WeakMap === "function" ? new WeakMap() : null;
    var uidSeq = 0;
    function uidFor(node) {
      if (!nodeUids || !isObj(node)) return "";
      var u = nodeUids.get(node);
      if (!u) { u = "u" + (++uidSeq); nodeUids.set(node, u); }
      return u;
    }
    var flipAnims = [];
    var flipPrimed = false; // first render never animates in
    function trackAnim(a) {
      if (a) flipAnims.push(a);
      return a;
    }
    function settleAnimations() {
      var list = flipAnims;
      flipAnims = [];
      list.forEach(function (a) {
        try { if (a.finish) a.finish(); } catch (e) { /* settled */ }
      });
    }
    function flipEntries() {
      var els = canvasBody.querySelectorAll(".cv2c-node");
      var out = [];
      for (var i = 0; i < els.length; i++) {
        if (els[i].getAttribute("data-structural") !== "1") continue;
        if (closestClass(els[i], "cv2c-exit-ghost")) continue;
        if (closestClass(els[i], "cv2c-exit-ghost")) continue;
        out.push({
          el: els[i],
          uid: els[i].getAttribute("data-uid") || "",
          sig: els[i].getAttribute("data-sig") || "",
          path: els[i].getAttribute("data-path") || "",
          key: pathKey(JSON.parse(
            els[i].getAttribute("data-path") || "[]")),
          type: els[i].getAttribute("data-type") || "",
          rect: els[i].getBoundingClientRect
            ? els[i].getBoundingClientRect() : null,
          used: false,
        });
      }
      return out;
    }
    function rectUsable(r) {
      return !!r && (r.width > 0 || r.height > 0);
    }
    function editingRelated(pathKeyStr) {
      if (!state.editing) return false;
      var editKey = pathKey(state.editing);
      return pathKeyStr === editKey ||
        editKey.indexOf(pathKeyStr + ".") === 0 ||
        pathKeyStr.indexOf(editKey + ".") === 0;
    }
    function playFlip(oldEntries, oldBarKey, barInfo) {
      try {
        var newEntries = flipEntries();
        var bar = barInfo && barInfo.bar;
        /* The toolbar row expands by height when it appears or
         * moves (not when a re-render keeps it under the same
         * component, e.g. property-popover keystrokes). Nodes below
         * the new row are pushed by that growth, so their FLIP
         * invert is computed against the row-collapsed layout;
         * with the same duration/easing the two compose into one
         * smooth shift instead of double-counting the row height. */
        var barRect = null, barSpace = 0, barHeight = 0;
        var barMargins = null;
        if (bar && canAnimate(bar) && bar.offsetHeight > 0 &&
            barInfo.key !== oldBarKey) {
          barRect = bar.getBoundingClientRect
            ? bar.getBoundingClientRect() : null;
          if (rectUsable(barRect)) {
            barHeight = bar.offsetHeight;
            barMargins = { top: "8px", bottom: "4px",
                           padTop: "4px", padBottom: "4px" };
            if (typeof getComputedStyle === "function") {
              var cs = getComputedStyle(bar);
              if (cs) {
                barMargins.top = cs.marginTop || barMargins.top;
                barMargins.bottom = cs.marginBottom || barMargins.bottom;
                barMargins.padTop = cs.paddingTop || barMargins.padTop;
                barMargins.padBottom =
                  cs.paddingBottom || barMargins.padBottom;
              }
            }
            barSpace = barHeight +
              (parseFloat(barMargins.top) || 0) +
              (parseFloat(barMargins.bottom) || 0);
          } else {
            barRect = null;
          }
        }
        function matchPass(pred) {
          newEntries.forEach(function (ne) {
            if (ne.matched) return;
            for (var i = 0; i < oldEntries.length; i++) {
              var oe = oldEntries[i];
              if (!oe.used && pred(oe, ne)) {
                oe.used = true;
                ne.matched = oe;
                return;
              }
            }
          });
        }
        matchPass(function (oe, ne) {
          return !!ne.uid && oe.uid === ne.uid;
        });
        matchPass(function (oe, ne) {
          return !!ne.sig && oe.sig === ne.sig;
        });
        matchPass(function (oe, ne) {
          return oe.path === ne.path && oe.type === ne.type;
        });
        /* Same path, different type = converted in place (text ->
         * section, section -> gallery...): fade the new node in,
         * but do not ghost the old one over it. */
        newEntries.forEach(function (ne) {
          if (ne.matched) return;
          for (var i = 0; i < oldEntries.length; i++) {
            var oe = oldEntries[i];
            if (!oe.used && oe.path === ne.path) {
              oe.used = true;
              oe.converted = true;
              ne.converted = true;
              return;
            }
          }
        });
        /* Structural entries nest at most one level (container
         * children). A child's invert is relative to its container's
         * transform, which already carries it; likewise an entering
         * or exiting container covers its children, so they do not
         * animate again on top of it. */
        function ancestorOf(entries, key) {
          var dot = key.indexOf(".");
          if (dot < 0) return null;
          var parentKey = key.slice(0, dot);
          for (var i = 0; i < entries.length; i++)
            if (entries[i].key === parentKey) return entries[i];
          return null;
        }
        newEntries.forEach(function (ne) {
          if (!ne.matched || !rectUsable(ne.rect) ||
              !rectUsable(ne.matched.rect)) return;
          var oe = ne.matched;
          var startTop = ne.rect.top -
            (barSpace && ne.rect.top >= barRect.top ? barSpace : 0);
          ne.invert = {
            dx: oe.rect.left - ne.rect.left,
            dy: oe.rect.top - startTop,
          };
        });
        newEntries.forEach(function (ne) {
          if (editingRelated(ne.key) || !rectUsable(ne.rect)) return;
          if (ne.matched) {
            if (!ne.invert) return;
            var anc = ancestorOf(newEntries, ne.key);
            var base = anc && anc.invert && !editingRelated(anc.key)
              ? anc.invert : { dx: 0, dy: 0 };
            var dx = ne.invert.dx - base.dx;
            var dy = ne.invert.dy - base.dy;
            if (Math.abs(dx) > 0.5 || Math.abs(dy) > 0.5)
              trackAnim(animateEl(ne.el, [
                { transform: "translate(" + dx + "px," + dy + "px)" },
                { transform: "translate(0px,0px)" },
              ]));
          } else {
            var ancEnter = ancestorOf(newEntries, ne.key);
            if (ancEnter && !ancEnter.matched) return;
            trackAnim(animateEl(ne.el, [
              { opacity: "0", transform: "translateY(8px)" },
              { opacity: "1", transform: "translateY(0px)" },
            ], { duration: 200 }));
          }
        });
        /* Exit ghosts for removed components (capped; they are
         * excluded from node lookup and drop geometry). */
        var ghosts = 0;
        var base = canvasBody.getBoundingClientRect
          ? canvasBody.getBoundingClientRect() : null;
        oldEntries.forEach(function (oe) {
          if (oe.used || ghosts >= 8 || !base ||
              !rectUsable(oe.rect) || editingRelated(oe.key) ||
              !oe.el.cloneNode)
            return;
          var ancExit = ancestorOf(oldEntries, oe.key);
          if (ancExit && (!ancExit.used || ancExit.converted)) return;
          ghosts++;
          var ghost = oe.el.cloneNode(true);
          var junk = ghost.querySelectorAll
            ? ghost.querySelectorAll(
                ".cv2c-sel-toolbar,.cv2c-add-menu,.cv2c-autocomplete")
            : [];
          for (var i = 0; i < junk.length; i++)
            if (junk[i].parentNode)
              junk[i].parentNode.removeChild(junk[i]);
          ghost.classList.add("cv2c-exit-ghost");
          ghost.classList.remove("cv2c-selected");
          ghost.classList.remove("cv2c-drop-merge");
          ghost.setAttribute("aria-hidden", "true");
          ghost.style.left = (oe.rect.left - base.left) + "px";
          ghost.style.top = (oe.rect.top - base.top) + "px";
          ghost.style.width = oe.rect.width + "px";
          canvasBody.appendChild(ghost);
          var removed = false;
          function removeGhost() {
            if (removed) return;
            removed = true;
            if (ghost.parentNode)
              ghost.parentNode.removeChild(ghost);
          }
          var ga = trackAnim(animateEl(ghost, [
            { opacity: "1", transform: "translateY(0px) scale(1)" },
            { opacity: "0", transform: "translateY(-4px) scale(.98)" },
          ], { duration: 180, fill: "forwards" }));
          if (ga) {
            ga.onfinish = removeGhost;
            setTimeout(removeGhost, 280);
          } else removeGhost();
        });
        if (barSpace && bar) {
          bar.style.overflow = "hidden";
          var ba = trackAnim(animateEl(bar, [
            { height: "0px", marginTop: "0px", marginBottom: "0px",
              paddingTop: "0px", paddingBottom: "0px", opacity: "0" },
            { height: barHeight + "px",
              marginTop: barMargins.top, marginBottom: barMargins.bottom,
              paddingTop: barMargins.padTop,
              paddingBottom: barMargins.padBottom, opacity: "1" },
          ]));
          var clearOverflow = function () { bar.style.overflow = ""; };
          if (ba) {
            ba.onfinish = clearOverflow;
            setTimeout(clearOverflow, ANIM_MS + 120);
          } else clearOverflow();
        }
      } catch (e) { /* animation is enhancement only */ }
    }

    /* ---------------- canvas rendering ---------------- */

    function nodeEl(path, cls, label, nodeObj) {
      var e = el("div", "cv2c-node " + (cls || ""));
      e.setAttribute("data-path", JSON.stringify(path));
      e.setAttribute("data-structural", isStructuralPath(path) ? "1" : "0");
      if (isObj(nodeObj)) {
        e.setAttribute("data-uid", uidFor(nodeObj));
        e.setAttribute("data-sig", nodeSig(nodeObj));
        if (nodeObj.type != null)
          e.setAttribute("data-type", String(nodeObj.type));
      }
      e.setAttribute("aria-label", label || "Component");
      if (samePath(state.selected, path)) e.classList.add("cv2c-selected");
      attachNodePointer(e, path);
      return e;
    }
    function mediaImg(url, cls, alt, spoiler) {
      var preview = previewMediaUrl(url);
      if (!preview) {
        var empty = el("div", cls + " cv2e-thumb-empty", "image");
        empty.title = alt || "";
        return empty;
      }
      var img = el("img", cls + (spoiler ? " cv2e-spoiler-img" : ""));
      img.src = preview;
      img.alt = alt || "";
      img.setAttribute("draggable", "false");
      return img;
    }
    function renderTextNode(node, path) {
      var wrap = nodeEl(path, "cv2c-text-node", "Text", node);
      var editing = samePath(state.editing, path);
      var body = el("div", "cv2e-text cv2c-text-body");
      body.setAttribute("data-text-path", JSON.stringify(path));
      if (editing) {
        body.classList.add("cv2c-editing");
        body.setAttribute("contenteditable", "true");
        body.contentEditable = "true";
        body.spellcheck = false;
        body.setAttribute("data-hint", "Type text… markdown and {placeholders} work");
        body.innerHTML = renderRawMarkdownHtml(node.content || "");
        attachTextEditing(body, path);
      } else if (String(node.content || "").trim() === "") {
        body.appendChild(el("div", "cv2c-empty-text-hint", "Empty text — click to edit"));
      } else {
        body.innerHTML = renderMarkdown(node.content || "", samples);
      }
      wrap.appendChild(body);
      return wrap;
    }
    function renderButton(node, path) {
      var wrap = nodeEl(path, "cv2c-button-node", "Link button", node);
      var btn = el("div", "cv2e-btn cv2c-btn");
      btn.setAttribute("role", "button");
      var emoji = emojiHtml(node.emoji);
      if (emoji) {
        var es = el("span", "cv2c-btn-emoji");
        es.innerHTML = emoji;
        btn.appendChild(es);
      }
      var label = substitutePlaceholders(node.label || "", samples);
      if (label) btn.appendChild(el("span", "", label));
      btn.appendChild(el("span", "cv2e-btn-ext", "↗"));
      wrap.appendChild(btn);
      return wrap;
    }
    function renderNode(node, path) {
      switch (node.type) {
        case T_TEXT:
          return renderTextNode(node, path);
        case T_SEPARATOR: {
          var sep = nodeEl(path, "cv2c-sep-node", "Separator", node);
          var inner = el("div", "cv2e-sep" + (node.spacing === 2 ? " cv2e-sep-large" : ""));
          if (node.divider !== false) inner.appendChild(el("div", "cv2e-sep-line"));
          sep.appendChild(inner);
          return sep;
        }
        case T_CONTAINER: {
          var accent = node.accent_color === AVATAR_ACCENT
            ? SAMPLE_AVATAR_ACCENT
            : isInt(node.accent_color) && node.accent_color >= 0 &&
              node.accent_color <= 0xffffff
              ? "#" + node.accent_color.toString(16).padStart(6, "0")
              : null;
          var box = nodeEl(path, "cv2e-container cv2c-container-node" +
            (node.spoiler ? " cv2e-spoiler-img" : ""), "Container", node);
          if (accent) box.style.borderLeftColor = accent;
          (node.components || []).forEach(function (child, j) {
            box.appendChild(renderNode(child, path.concat([j])));
          });
          return box;
        }
        case T_SECTION: {
          var sec = nodeEl(path, "cv2e-section cv2c-section-node", "Section", node);
          var texts = el("div", "cv2e-section-text");
          (node.components || []).forEach(function (child, k) {
            texts.appendChild(renderTextNode(child, path.concat(["t", k])));
          });
          sec.appendChild(texts);
          var accWrap = nodeEl(path.concat(["a"]),
            "cv2e-section-acc cv2c-accessory-node",
            node.accessory && node.accessory.type === T_BUTTON
              ? "Link button" : "Thumbnail", node.accessory);
          if (isObj(node.accessory) && node.accessory.type === T_THUMBNAIL) {
            accWrap.appendChild(mediaImg(node.accessory.media &&
              node.accessory.media.url, "cv2e-thumb",
              node.accessory.description, node.accessory.spoiler));
          } else if (isObj(node.accessory) && node.accessory.type === T_BUTTON) {
            var b = renderButton(node.accessory, path.concat(["a"]));
            // renderButton wraps in its own node el; unwrap visually by
            // moving its children into the accessory node.
            while (b.children.length) accWrap.appendChild(b.children[0]);
          }
          sec.appendChild(accWrap);
          return sec;
        }
        case T_GALLERY: {
          var gal = nodeEl(path, "cv2c-gallery-node", "Media gallery", node);
          var items = node.items || [];
          var grid = el("div", "cv2e-gallery");
          var cols = items.length <= 1 ? 1
            : items.length === 2 || items.length === 4 ? 2 : 3;
          grid.style.gridTemplateColumns = "repeat(" + cols + ",1fr)";
          items.forEach(function (it, k) {
            var cell = nodeEl(path.concat(["i", k]), "cv2c-gallery-item", "Image", it);
            cell.appendChild(mediaImg(it && it.media && it.media.url,
              "cv2e-gallery-cell", it && it.description, it && it.spoiler));
            grid.appendChild(cell);
          });
          gal.appendChild(grid);
          return gal;
        }
        case T_ACTION_ROW: {
          var row = nodeEl(path, "cv2c-row-node", "Link buttons", node);
          var rowInner = el("div", "cv2e-row");
          (node.components || []).forEach(function (child, k) {
            rowInner.appendChild(renderButton(child, path.concat(["b", k])));
          });
          row.appendChild(rowInner);
          return row;
        }
        default:
          return nodeEl(path, "", "Component", node);
      }
    }

    function renderCanvas() {
      settleAnimations();
      var animate = flipPrimed && !prefersReducedMotion();
      var oldEntries = animate ? flipEntries() : [];
      var oldBar = canvasBody.querySelector(".cv2c-sel-toolbar");
      var oldBarKey = oldBar
        ? oldBar.getAttribute("data-bar-key") : null;
      canvasBody.innerHTML = "";
      if (!state.def.length) {
        canvasBody.appendChild(el("div", "cv2e-preview-empty",
          "The message can't be empty — add a component, pick a template, or reset to default."));
      }
      state.def.forEach(function (node, i) {
        canvasBody.appendChild(renderNode(node, [i]));
      });
      var barInfo = renderSelectionToolbar();
      if (animate) playFlip(oldEntries, oldBarKey, barInfo);
      flipPrimed = true;
      if (state.autocomplete) positionAutocomplete();
    }
    function findNodeEl(path) {
      var els = canvasBody.querySelectorAll(".cv2c-node");
      var key = JSON.stringify(path);
      for (var i = 0; i < els.length; i++)
        if (els[i].getAttribute("data-path") === key &&
            !closestClass(els[i], "cv2c-exit-ghost")) return els[i];
      return null;
    }
    function findTextEl(path) {
      var els = canvasBody.querySelectorAll(".cv2c-text-body");
      var key = JSON.stringify(path);
      for (var i = 0; i < els.length; i++)
        if (els[i].getAttribute("data-text-path") === key) return els[i];
      return null;
    }

    /* In-flow selection toolbar row, inserted directly below the
     * selected component in normal flow (Discoflow-style): it pushes
     * following content down and never overlays any component, at
     * any viewport width. It is not a component: no effect on the
     * definition, count, or JSON. The green segment on its top edge
     * marks the selected component's horizontal extent.
     *
     * Insertion anchor: the selected node's own element when it is
     * a flow child (top-level / container child), or a section text
     * (inside the section's text column). Sub-nodes that live in a
     * row/grid (section accessory, gallery item, row button) anchor
     * to their structural ancestor element, so the row lands below
     * the whole section/gallery/row instead of squeezing into the
     * row or grid. Inside a container the row stays inside it. */
    function renderSelectionToolbar() {
      var old = canvasBody.querySelectorAll(".cv2c-sel-toolbar");
      for (var i = 0; i < old.length; i++)
        if (old[i].parentNode) old[i].parentNode.removeChild(old[i]);
      if (!state.selected || state.mode !== "visual") return null;
      var host = findNodeEl(state.selected);
      if (!host || !host.parentNode) return null;
      var anchor = host;
      var anchorPath = state.selected;
      var parent = host.parentNode;
      var inSectionText = parent.classList &&
        parent.classList.contains("cv2e-section-text");
      if (host.getAttribute("data-structural") !== "1" &&
          !inSectionText) {
        var cur = parent;
        while (cur && cur !== canvasBody) {
          if (cur.classList && cur.classList.contains("cv2c-node") &&
              cur.getAttribute("data-structural") === "1") {
            anchor = cur;
            try {
              anchorPath = JSON.parse(cur.getAttribute("data-path"));
            } catch (e) { anchorPath = state.selected; }
            break;
          }
          cur = cur.parentNode;
        }
      }
      var bar = el("div", "cv2c-sel-toolbar");
      bar.setAttribute("role", "toolbar");
      bar.setAttribute("data-bar-key",
        pathKey(state.selected) + "|" + pathKey(anchorPath));
      var extent = el("div", "cv2c-sel-toolbar-extent");
      extent.setAttribute("aria-hidden", "true");
      bar.appendChild(extent);
      var addBtn = iconBtn("add", "Add component", function () {
        toggleAddMenu(addBtn);
      }, true);
      addBtn.classList.add("cv2c-add-btn");
      bar.appendChild(addBtn);
      bar.appendChild(iconBtn("content_copy", "Duplicate", function () {
        closeAddMenu();
        applyResult(duplicateNode(state.def, state.selected));
      }, true));
      bar.appendChild(iconBtn("delete", "Delete", function () {
        closeAddMenu();
        closePopover();
        applyResult(deleteNode(state.def, state.selected));
      }, true));
      bar.appendChild(iconBtn("arrow_upward", "Move up", function () {
        applyResult(moveNode(state.def, state.selected, -1));
      }, true));
      bar.appendChild(iconBtn("arrow_downward", "Move down", function () {
        applyResult(moveNode(state.def, state.selected, 1));
      }, true));
      var propsBtn = iconBtn("tune", "Properties", function () {
        closeAddMenu();
        openPopover(state.selected);
      }, true);
      propsBtn.classList.add("cv2c-props-btn");
      bar.appendChild(propsBtn);
      insertAfter(anchor.parentNode, bar, anchor);
      /* Green extent segment: span the selected node's width within
       * the row (full width when layout is not measurable). */
      try {
        var hr = host.getBoundingClientRect
          ? host.getBoundingClientRect() : null;
        var br = bar.getBoundingClientRect
          ? bar.getBoundingClientRect() : null;
        if (rectUsable(hr) && rectUsable(br)) {
          var left = Math.max(0, hr.left - br.left);
          var width = Math.min(hr.width, br.width - left);
          if (width > 0) {
            extent.style.left = left + "px";
            extent.style.width = width + "px";
          }
        }
      } catch (e) { /* extent defaults to full width */ }
      return { bar: bar, key: bar.getAttribute("data-bar-key") };
    }

    /* ---------------- add menu ---------------- */
    function closeAddMenu(animateClose) {
      var menu = state.addMenu;
      state.addMenu = null;
      if (!menu) return;
      function remove() {
        if (menu.parentNode) menu.parentNode.removeChild(menu);
      }
      if (animateClose && menu.parentNode && menu.offsetHeight > 0) {
        menu.style.overflow = "hidden";
        animateOut(menu, [
          { height: menu.offsetHeight + "px", opacity: "1",
            marginTop: "6px", marginBottom: "8px",
            paddingTop: "5px", paddingBottom: "5px" },
          { height: "0px", opacity: "0",
            marginTop: "0px", marginBottom: "0px",
            paddingTop: "0px", paddingBottom: "0px" },
        ], 160, remove);
      } else remove();
    }
    function toggleAddMenu(anchorBtn) {
      if (state.addMenu) { closeAddMenu(true); return; }
      var stale = canvasBody.querySelectorAll(".cv2c-add-menu");
      for (var si = 0; si < stale.length; si++)
        if (stale[si].parentNode)
          stale[si].parentNode.removeChild(stale[si]);
      var menu = el("div", "cv2c-add-menu cv2c-anim-in");
      menu.setAttribute("role", "menu");
      var kinds = addMenuKinds(state.def, state.selected);
      ADD_KINDS.forEach(function (k) {
        if (kinds.indexOf(k.kind) < 0) return;
        var item = el("button", "cv2c-add-item", k.label);
        item.type = "button";
        item.setAttribute("data-add-kind", k.kind);
        item.addEventListener("pointerdown", function (ev) {
          ev.stopPropagation();
          ev.preventDefault();
          item._cv2ActedAt = Date.now();
          pickAddKind(k.kind);
        });
        item.addEventListener("click", function (ev) {
          ev.stopPropagation();
          if (item._cv2ActedAt && Date.now() - item._cv2ActedAt < 500) return;
          pickAddKind(k.kind);
        });
        function pickAddKind(kind) {
          closeAddMenu();
          finishEditing();
          var r = addPrimitive(state.def, state.selected, kind);
          if (!applyResult(r)) return;
          if (kind === "text") startEditing(r.path, 0);
          if (kind === "image" || kind === "linkButton")
            openPopover(r.path);
        }
        menu.appendChild(item);
      });
      /* In-flow row directly below the selection toolbar, so the
       * menu also pushes content instead of covering it. */
      var bar = canvasBody.querySelector(".cv2c-sel-toolbar");
      if (bar && bar.parentNode) insertAfter(bar.parentNode, menu, bar);
      else canvasBody.appendChild(menu);
      state.addMenu = menu;
      if (canAnimate(menu) && menu.offsetHeight > 0) {
        var menuHeight = menu.offsetHeight;
        menu.style.overflow = "hidden";
        var ma = animateEl(menu, [
          { height: "0px", opacity: "0", marginTop: "0px",
            marginBottom: "0px", paddingTop: "0px",
            paddingBottom: "0px" },
          { height: menuHeight + "px", opacity: "1",
            marginTop: "6px", marginBottom: "8px",
            paddingTop: "5px", paddingBottom: "5px" },
        ], { duration: 180 });
        var clearMenuOverflow = function () {
          menu.style.overflow = "";
        };
        if (ma) {
          ma.onfinish = clearMenuOverflow;
          setTimeout(clearMenuOverflow, 320);
        } else clearMenuOverflow();
      }
    }

    /* ---------------- properties popover ---------------- */
    function closePopover(animateClose) {
      var pop = state.popover;
      state.popover = null;
      state.coalesceKey = null;
      if (!pop || !pop.el.parentNode) return;
      var box = pop.el;
      function remove() {
        if (box.parentNode) box.parentNode.removeChild(box);
      }
      if (!animateClose) { remove(); return; }
      var sheet = false;
      try {
        var mm = global.matchMedia ||
          (typeof matchMedia === "function" ? matchMedia : null);
        sheet = !!(mm && mm.call(global, "(max-width: 640px)").matches);
      } catch (e) { sheet = false; }
      animateOut(box, sheet
        ? [{ opacity: "1", transform: "translateY(0px)" },
           { opacity: "0", transform: "translateY(28px)" }]
        : [{ opacity: "1", transform: "translateY(0px) scale(1)" },
           { opacity: "0", transform: "translateY(-4px) scale(.96)" }],
        160, remove);
    }
    function fieldRow(labelText, control) {
      var wrap = el("div", "cv2e-field");
      wrap.appendChild(el("label", "cv2e-field-label", labelText));
      wrap.appendChild(control);
      return wrap;
    }
    function textInput(value, onInput) {
      var input = el("input", "cv2e-input");
      input.type = "text";
      input.value = value == null ? "" : String(value);
      input.addEventListener("input", function () { onInput(input.value); });
      input.addEventListener("pointerdown", function (ev) { ev.stopPropagation(); });
      return input;
    }
    function toggleGroup(options, current, onPick) {
      var wrap = el("div", "cv2c-toggle-group");
      options.forEach(function (opt) {
        var b = el("button", "cv2c-toggle-btn" +
          (opt.value === current ? " on" : ""), opt.label);
        b.type = "button";
        b.setAttribute("data-toggle-value", opt.value);
        b.addEventListener("pointerdown", function (ev) { ev.stopPropagation(); });
        b.addEventListener("click", function (ev) {
          ev.stopPropagation();
          onPick(opt.value);
        });
        wrap.appendChild(b);
      });
      return wrap;
    }
    function checkRow(labelText, checked, onChange) {
      var wrap = el("label", "cv2e-check");
      var input = el("input");
      input.type = "checkbox";
      input.checked = !!checked;
      input.addEventListener("change", function () { onChange(!!input.checked); });
      wrap.appendChild(input);
      wrap.appendChild(el("span", "", labelText));
      return wrap;
    }
    function mediaFields(path, node, pop) {
      var frag = el("div", "cv2c-prop-fields");
      var url = node.media && node.media.url;
      var isAvatar = url === AVATAR_TOKEN;
      if (!isAvatar && url) pop.lastFixedUrl = url;
      frag.appendChild(fieldRow("Image source", toggleGroup(
        [
          { value: "fixed", label: "固定 URL" },
          { value: "avatar", label: "User avatar" },
        ],
        isAvatar ? "avatar" : "fixed",
        function (v) {
          mutateNode(path, function (n) {
            n.media = n.media || {};
            n.media.url = v === "avatar"
              ? AVATAR_TOKEN
              : pop.lastFixedUrl || "https://67.bot.cd/67-logo.png";
          }, null);
          openPopover(path, true);
        }
      )));
      if (!isAvatar) {
        frag.appendChild(fieldRow("Image URL", textInput(url, function (v) {
          pop.lastFixedUrl = v;
          mutateNode(path, function (n) {
            n.media = n.media || {};
            n.media.url = v;
          }, "url:" + pathKey(path));
        })));
      } else {
        frag.appendChild(el("p", "cv2e-hint",
          "Uses the member's avatar ({user.avatar})."));
      }
      frag.appendChild(fieldRow("Description (alt text)",
        textInput(node.description || "", function (v) {
          mutateNode(path, function (n) {
            if (v) n.description = v; else delete n.description;
          }, "desc:" + pathKey(path));
        })));
      frag.appendChild(checkRow("Spoiler", node.spoiler, function (v) {
        mutateNode(path, function (n) {
          if (v) n.spoiler = true; else delete n.spoiler;
        }, null);
      }));
      return frag;
    }
    function openPopover(path, keepPosition) {
      var cls = classifyPath(state.def, path);
      if (!cls) return;
      var prev = state.popover;
      closePopover();
      var stalePops = canvasWrap.querySelectorAll(".cv2c-popover");
      for (var spi = 0; spi < stalePops.length; spi++)
        if (stalePops[spi].parentNode)
          stalePops[spi].parentNode.removeChild(stalePops[spi]);
      settleAnimations();
      var pop = { path: path.slice(), lastFixedUrl: prev && prev.lastFixedUrl };
      var box = el("div", "cv2c-popover cv2c-anim-in");
      box.setAttribute("role", "dialog");
      box.setAttribute("aria-label", "Properties");
      var head = el("div", "cv2c-popover-head");
      head.appendChild(el("span", "cv2c-popover-title",
        (TYPE_NAMES[cls.type] || "Component") + " properties"));
      var closeBtn = iconBtn("close", "Close properties", function () {
        closePopover(true);
      });
      head.appendChild(closeBtn);
      box.appendChild(head);
      var node = cls.node;
      if (cls.kind === "galleryItem" ||
          (cls.kind === "accessory" && cls.type === T_THUMBNAIL)) {
        box.appendChild(mediaFields(path, node, pop));
      } else if (cls.kind === "button" ||
          (cls.kind === "accessory" && cls.type === T_BUTTON)) {
        var fields = el("div", "cv2c-prop-fields");
        fields.appendChild(fieldRow("Label", textInput(node.label || "", function (v) {
          mutateNode(path, function (n) { n.label = v; }, "label:" + pathKey(path));
        })));
        fields.appendChild(fieldRow("URL", textInput(node.url || "", function (v) {
          mutateNode(path, function (n) { n.url = v; }, "burl:" + pathKey(path));
        })));
        fields.appendChild(fieldRow("Emoji name",
          textInput(node.emoji && node.emoji.name || "", function (v) {
            mutateNode(path, function (n) {
              if (!v) { delete n.emoji; return; }
              n.emoji = n.emoji || {};
              n.emoji.name = v;
            }, "emoji:" + pathKey(path));
          })));
        fields.appendChild(fieldRow("Emoji id (custom emoji)",
          textInput(node.emoji && node.emoji.id || "", function (v) {
            mutateNode(path, function (n) {
              if (!v) { if (n.emoji) delete n.emoji.id; return; }
              n.emoji = n.emoji || { name: "" };
              n.emoji.id = v;
            }, "emojiid:" + pathKey(path));
          })));
        box.appendChild(fields);
      } else if (cls.kind === "node" && cls.type === T_CONTAINER) {
        var cfields = el("div", "cv2c-prop-fields");
        var accentMode = node.accent_color === AVATAR_ACCENT ? "avatar"
          : node.accent_color === undefined || node.accent_color === null
            ? "none" : "specified";
        cfields.appendChild(fieldRow("Accent color", toggleGroup(
          [
            { value: "specified", label: "指定顏色" },
            { value: "none", label: "無" },
            { value: "avatar", label: "Avatar 顏色" },
          ],
          accentMode,
          function (v) {
            mutateNode(path, function (n) {
              if (v === "avatar") n.accent_color = AVATAR_ACCENT;
              else if (v === "none") delete n.accent_color;
              else if (!isInt(n.accent_color)) n.accent_color = 0xf7b0b8;
            }, null);
            openPopover(path, true);
          }
        )));
        if (accentMode === "specified") {
          var hex = "#" + (node.accent_color >>> 0).toString(16).padStart(6, "0");
          var colorRow = el("div", "cv2e-color-row");
          var picker = el("input", "cv2e-color-picker");
          picker.type = "color";
          picker.value = hex;
          picker.addEventListener("input", function () {
            mutateNode(path, function (n) {
              n.accent_color = parseInt(picker.value.slice(1), 16);
            }, "accent:" + pathKey(path));
          });
          var hexInput = textInput(hex, function (v) {
            var m = v.trim().match(/^#?([0-9a-fA-F]{6})$/);
            if (!m) return;
            mutateNode(path, function (n) {
              n.accent_color = parseInt(m[1], 16);
            }, "accent:" + pathKey(path));
          });
          colorRow.appendChild(picker);
          colorRow.appendChild(hexInput);
          cfields.appendChild(colorRow);
        } else if (accentMode === "avatar") {
          cfields.appendChild(el("p", "cv2e-hint",
            "Uses the average color of the member's avatar."));
        }
        cfields.appendChild(checkRow("Spoiler", node.spoiler, function (v) {
          mutateNode(path, function (n) {
            if (v) n.spoiler = true; else delete n.spoiler;
          }, null);
        }));
        box.appendChild(cfields);
      } else if (cls.kind === "node" && cls.type === T_SEPARATOR) {
        var sfields = el("div", "cv2c-prop-fields");
        sfields.appendChild(fieldRow("Spacing", toggleGroup(
          [
            { value: "1", label: "Small" },
            { value: "2", label: "Large" },
          ],
          String(node.spacing === 2 ? 2 : 1),
          function (v) {
            mutateNode(path, function (n) { n.spacing = Number(v); }, null);
            openPopover(path, true);
          }
        )));
        sfields.appendChild(checkRow("Divider line", node.divider !== false,
          function (v) {
            mutateNode(path, function (n) { n.divider = v; }, null);
          }));
        box.appendChild(sfields);
      } else if (cls.kind === "node" && cls.type === T_SECTION) {
        // Sections have no properties of their own; the popover offers
        // the structural actions (toolbar covers them too).
        box.appendChild(el("p", "cv2e-hint",
          "A section is its texts plus the accessory on the right. " +
          "Drag the accessory away to dissolve it, or drag text onto " +
          "the section to add a line (max 3)."));
      } else if (isTextSource(cls)) {
        box.appendChild(el("p", "cv2e-hint",
          "Click the text to edit it. Type { for placeholders, " +
          "including {user.avatar}."));
      } else {
        box.appendChild(el("p", "cv2e-hint",
          "Drag items to reorder or merge them; select an item for " +
          "its own properties."));
      }
      var foot = el("div", "cv2c-popover-foot");
      var dupBtn = el("button", "cv2e-small-btn", "Duplicate");
      dupBtn.type = "button";
      dupBtn.addEventListener("click", function () {
        closePopover();
        applyResult(duplicateNode(state.def, path));
      });
      var delBtn = el("button", "cv2e-small-btn cv2e-danger", "Delete");
      delBtn.type = "button";
      delBtn.addEventListener("click", function () {
        closePopover();
        applyResult(deleteNode(state.def, path));
      });
      foot.appendChild(dupBtn);
      foot.appendChild(delBtn);
      box.appendChild(foot);
      box.addEventListener("pointerdown", function (ev) { ev.stopPropagation(); });
      canvasWrap.appendChild(box);
      pop.el = box;
      state.popover = pop;
      positionPopover(path);
    }
    function positionPopover(path) {
      if (!state.popover) return;
      var box = state.popover.el;
      var host = findNodeEl(path);
      if (!host || !host.getBoundingClientRect || !canvasWrap.getBoundingClientRect)
        return;
      var hr = host.getBoundingClientRect();
      var wr = canvasWrap.getBoundingClientRect();
      box.style.top = hr.bottom - wr.top + 8 + "px";
      var leftPx = Math.max(0, Math.min(hr.left - wr.left,
        wr.width - 300));
      box.style.left = leftPx + "px";
      /* Enter animation grows from the anchor component. */
      var originX = Math.max(12, Math.min(308,
        hr.left - wr.left - leftPx + hr.width / 2));
      box.style.transformOrigin = originX + "px 0px";
    }

    /* ---------------- inline text editing ---------------- */

    function caretOffsetIn(body) {
      try {
        var sel = document.getSelection && document.getSelection();
        if (sel && sel.anchorNode && body.contains && body.contains(sel.anchorNode)) {
          var offset = sel.anchorOffset;
          var walker = document.createTreeWalker
            ? document.createTreeWalker(body, 4 /* NodeFilter.SHOW_TEXT */)
            : null;
          if (walker) {
            var n;
            while ((n = walker.nextNode())) {
              if (n === sel.anchorNode) break;
              offset += n.textContent.length;
            }
          }
          return offset;
        }
      } catch (e) { /* fall through */ }
      return typeof body._caretOffset === "number"
        ? body._caretOffset
        : body.textContent.length;
    }
    function setCaretOffset(body, offset) {
      body._caretOffset = offset;
      try {
        var sel = document.getSelection && document.getSelection();
        if (!sel || !document.createRange || !document.createTreeWalker) return;
        var walker = document.createTreeWalker(body, 4);
        var remaining = offset;
        var n, last = null;
        while ((n = walker.nextNode())) {
          last = n;
          if (remaining <= n.textContent.length) {
            var range = document.createRange();
            range.setStart(n, remaining);
            range.collapse(true);
            sel.removeAllRanges();
            sel.addRange(range);
            return;
          }
          remaining -= n.textContent.length;
        }
        if (last) {
          var r2 = document.createRange();
          r2.setStart(last, last.textContent.length);
          r2.collapse(true);
          sel.removeAllRanges();
          sel.addRange(r2);
        }
      } catch (e) { /* caret restore is best-effort */ }
    }
    function startEditing(path, caret) {
      state.selected = path.slice();
      state.editing = path.slice();
      state.textHistoryPushed = false;
      renderCanvas();
      var body = findTextEl(path);
      if (body) {
        body.focus();
        var node = getNode(state.def, path);
        var len = node ? String(node.content || "").length : 0;
        setCaretOffset(body, caret == null ? len : Math.min(caret, len));
      }
    }
    function finishEditing() {
      if (!state.editing) return;
      var path = state.editing;
      state.editing = null;
      closeAutocomplete();
      var removed = removeEmptyText(state.def, path);
      if (removed) {
        state.def = removed.def;
        state.selected = removed.path;
      }
      commit(true);
    }
    function rawOf(body) {
      return typeof body._rawText === "string" ? body._rawText : body.textContent;
    }
    function attachTextEditing(body, path) {
      var node0 = getNode(state.def, path);
      body._rawText = node0 ? String(node0.content || "") : "";
      var composing = false;
      body.addEventListener("compositionstart", function () { composing = true; });
      body.addEventListener("compositionend", function () {
        composing = false;
        onTextInput();
      });
      function onTextInput() {
        if (composing) return;
        var raw = body.textContent.replace(/\u00a0/g, " ");
        body._rawText = raw;
        var caret = caretOffsetIn(body);
        if (!state.textHistoryPushed) {
          pushHistory();
          state.textHistoryPushed = true;
        }
        var next = clone(state.def);
        var node = getNode(next, path);
        if (!node) return;
        node.content = raw;
        state.def = next;
        syncTextarea();
        renderStatus();
        notifyChange();
        // Re-render raw markdown, preserving caret by character offset.
        body.innerHTML = renderRawMarkdownHtml(raw);
        setCaretOffset(body, caret);
        updateAutocomplete(body, path, raw, caret);
      }
      body.addEventListener("input", onTextInput);
      body.addEventListener("keydown", function (ev) {
        if (state.autocomplete) {
          if (ev.key === "ArrowDown" || ev.key === "ArrowUp") {
            ev.preventDefault();
            moveAutocomplete(ev.key === "ArrowDown" ? 1 : -1);
            return;
          }
          if (ev.key === "Enter" || ev.key === "Tab") {
            ev.preventDefault();
            pickAutocomplete();
            return;
          }
          if (ev.key === "Escape") {
            ev.preventDefault();
            ev.stopPropagation();
            closeAutocomplete();
            return;
          }
        }
        if (ev.key === "Enter") {
          // Insert a literal newline (contenteditable would otherwise
          // create block elements that break the raw-text invariant).
          ev.preventDefault();
          insertTextAtCaret(body, path, "\n");
        }
      });
      body.addEventListener("paste", function (ev) {
        ev.preventDefault();
        var text = "";
        if (ev.clipboardData && ev.clipboardData.getData)
          text = ev.clipboardData.getData("text/plain") || "";
        if (text) insertTextAtCaret(body, path, text.replace(/\r\n?/g, "\n"));
      });
      body.addEventListener("focusout", function (ev) {
        // Blur commits; autocomplete clicks preventDefault on
        // pointerdown so they never blur the editor.
        if (state.autocomplete && ev.relatedTarget &&
            state.autocomplete.el.contains &&
            state.autocomplete.el.contains(ev.relatedTarget)) return;
        if (samePath(state.editing, path)) finishEditing();
      });
    }
    function insertTextAtCaret(body, path, text) {
      var raw = rawOf(body);
      var caret = caretOffsetIn(body);
      var nextRaw = raw.slice(0, caret) + text + raw.slice(caret);
      if (!state.textHistoryPushed) {
        pushHistory();
        state.textHistoryPushed = true;
      }
      var next = clone(state.def);
      var node = getNode(next, path);
      if (!node) return;
      node.content = nextRaw;
      body._rawText = nextRaw;
      state.def = next;
      syncTextarea();
      renderStatus();
      notifyChange();
      body.innerHTML = renderRawMarkdownHtml(nextRaw);
      setCaretOffset(body, caret + text.length);
      updateAutocomplete(body, path, nextRaw, caret + text.length);
    }

    /* placeholder autocomplete */
    function closeAutocomplete() {
      if (state.autocomplete && state.autocomplete.el.parentNode)
        state.autocomplete.el.parentNode.removeChild(state.autocomplete.el);
      state.autocomplete = null;
    }
    function updateAutocomplete(body, path, raw, caret) {
      var trig = placeholderTrigger(raw, caret);
      var items = trig ? placeholderMatches(placeholders, trig.partial) : [];
      if (!trig || !items.length) { closeAutocomplete(); return; }
      closeAutocomplete();
      var menu = el("div", "cv2c-autocomplete cv2c-anim-in");
      menu.setAttribute("role", "listbox");
      items.forEach(function (token, i) {
        var item = el("button", "cv2c-autocomplete-item" +
          (i === 0 ? " on" : ""), token);
        item.type = "button";
        item.setAttribute("data-token", token);
        item.addEventListener("pointerdown", function (ev) {
          ev.preventDefault();
          ev.stopPropagation();
        });
        item.addEventListener("click", function (ev) {
          ev.stopPropagation();
          insertAutocompleteToken(body, path, token);
        });
        menu.appendChild(item);
      });
      var host = findNodeEl(path) || canvasBody;
      host.appendChild(menu);
      state.autocomplete = {
        el: menu, items: items, index: 0, body: body, path: path,
      };
    }
    function positionAutocomplete() { /* CSS anchors it under the text node */ }
    function moveAutocomplete(dir) {
      var ac = state.autocomplete;
      if (!ac) return;
      ac.index = (ac.index + dir + ac.items.length) % ac.items.length;
      var els = ac.el.querySelectorAll(".cv2c-autocomplete-item");
      for (var i = 0; i < els.length; i++)
        els[i].classList.toggle("on", i === ac.index);
    }
    function pickAutocomplete() {
      var ac = state.autocomplete;
      if (!ac) return;
      insertAutocompleteToken(ac.body, ac.path, ac.items[ac.index]);
    }
    function insertAutocompleteToken(body, path, token) {
      var raw = rawOf(body);
      var caret = caretOffsetIn(body);
      var r = insertPlaceholder(raw, caret, token);
      closeAutocomplete();
      var next = clone(state.def);
      var node = getNode(next, path);
      if (!node) return;
      node.content = r.text;
      body._rawText = r.text;
      state.def = next;
      syncTextarea();
      renderStatus();
      notifyChange();
      body.innerHTML = renderRawMarkdownHtml(r.text);
      body.focus();
      setCaretOffset(body, r.caret);
    }

    /* ---------------- pointer: select / edit / drag ----------------
     * Tap/click selects; tap on text edits in place. Mouse drags after
     * a 5px threshold; touch drags after a 400ms long-press (so taps
     * and scroll swipes still work). While a text is being edited,
     * mouse drag selects text natively and no drag pickup happens —
     * drag-to-move applies when the text is not in edit focus (or via
     * touch long-press on a non-editing text). Grab the component
     * body; there are no drag handles. */
    var drag = null;

    function attachNodePointer(nodeElement, path) {
      nodeElement.addEventListener("pointerdown", function (ev) {
        if (ev._cv2Handled) return;
        if (closestClass(ev.target, "cv2c-sel-toolbar") ||
            closestClass(ev.target, "cv2c-add-menu") ||
            closestClass(ev.target, "cv2c-autocomplete") ||
            closestClass(ev.target, "cv2c-popover")) return;
        ev._cv2Handled = true;
        if (drag) return;
        if (ev.button !== undefined && ev.button !== null && ev.button !== 0)
          return;
        var cls = classifyPath(state.def, path);
        var isText = isTextSource(cls);
        var editingThis = isText && samePath(state.editing, path);
        if (editingThis) return; // native text selection / caret
        if (state.editing && !samePath(state.editing, path)) finishEditing();
        state.selected = path.slice();
        closeAddMenu();
        if (state.popover && !samePath(state.popover.path, path)) closePopover();
        renderCanvas();
        var host = findNodeEl(path) || nodeElement;
        var isTouch = !!ev.pointerType && ev.pointerType !== "mouse";
        drag = {
          pointerId: ev.pointerId,
          path: path.slice(),
          el: host,
          isText: isText,
          isTouch: isTouch,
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
        if (isTouch) {
          drag.timer = setTimeout(function () {
            if (drag && !drag.active) activateDrag();
          }, 400);
        }
      });
      nodeElement.addEventListener("contextmenu", function (ev) {
        if (drag && drag.active) ev.preventDefault();
      });
      nodeElement.addEventListener("dblclick", function (ev) {
        if (ev._cv2Dbl) return;
        ev._cv2Dbl = true;
        var cls = classifyPath(state.def, path);
        if (cls && (cls.kind === "galleryItem" || cls.kind === "button" ||
            cls.kind === "accessory" ||
            (cls.kind === "node" && (cls.type === T_GALLERY ||
              cls.type === T_ACTION_ROW || cls.type === T_CONTAINER ||
              cls.type === T_SEPARATOR))))
          openPopover(path);
      });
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
    function activateDrag() {
      if (!drag || drag.active) return;
      drag.active = true;
      if (drag.timer) { clearTimeout(drag.timer); drag.timer = null; }
      if (state.editing) finishEditing();
      closeAddMenu();
      closePopover();
      settleAnimations(); // true layout before ghost/drop geometry
      var host = findNodeEl(drag.path) || drag.el;
      drag.el = host;
      host.classList.add("cv2c-drag-source");
      canvasBody.classList.add("cv2c-dragging");
      var rect = host.getBoundingClientRect ? host.getBoundingClientRect() : null;
      var ghost = host.cloneNode
        ? host.cloneNode(true)
        : el("div", "cv2c-node", nodeLabel(getNode(state.def, drag.path)));
      ghost.classList.add("cv2c-drag-ghost");
      ghost.classList.remove("cv2c-selected");
      ghost.classList.remove("cv2c-drag-source");
      var bars = ghost.querySelectorAll
        ? ghost.querySelectorAll(
            ".cv2c-sel-toolbar,.cv2c-add-menu,.cv2c-autocomplete")
        : [];
      for (var i = 0; i < bars.length; i++)
        if (bars[i].parentNode) bars[i].parentNode.removeChild(bars[i]);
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
      drag.indicator = el("div", "cv2c-drop-indicator");
      drag.indicator.hidden = true;
      canvasBody.appendChild(drag.indicator);
      document.addEventListener("keydown", onDragKey, true);
      document.addEventListener("touchmove", onDragTouchMove, { passive: false });
      drag.scrollEl = findScrollParent(canvasBody);
      positionGhost();
      updateDropTarget();
      startAutoScroll();
    }
    function positionGhost() {
      if (!drag || !drag.ghost) return;
      drag.ghost.style.left = drag.lastX - (drag.grabDX || 0) + "px";
      drag.ghost.style.top = drag.lastY - (drag.grabDY || 0) + "px";
    }
    function canvasRects() {
      settleAnimations();
      var base = canvasBody.getBoundingClientRect
        ? canvasBody.getBoundingClientRect()
        : { top: 0, left: 0 };
      var els = canvasBody.querySelectorAll(".cv2c-node");
      var rects = [];
      for (var i = 0; i < els.length; i++) {
        if (els[i].getAttribute("data-structural") !== "1") continue;
        var path = JSON.parse(els[i].getAttribute("data-path"));
        var node = getNode(state.def, path);
        if (!node) continue;
        var r = els[i].getBoundingClientRect
          ? els[i].getBoundingClientRect()
          : { top: 0, bottom: 0, left: 0, right: 0 };
        rects.push({
          path: path,
          type: node.type,
          top: r.top - base.top,
          bottom: r.bottom - base.top,
          left: r.left - base.left,
          right: r.right - base.left,
        });
      }
      return {
        rects: rects,
        pointer: { x: drag.lastX - base.left, y: drag.lastY - base.top },
      };
    }
    function updateDropTarget() {
      if (!drag || !drag.active) return;
      var geo = canvasRects();
      var result = dropTargetForCanvas(state.def, drag.path, geo.rects, geo.pointer);
      drag.target = result ? result.target : null;
      var ind = drag.indicator;
      var highlighted = canvasBody.querySelectorAll(".cv2c-drop-merge");
      for (var i = 0; i < highlighted.length; i++)
        highlighted[i].classList.remove("cv2c-drop-merge");
      if (!result || !ind) {
        if (ind) ind.hidden = true;
        return;
      }
      ind.hidden = false;
      var g = result.indicator;
      var indCls = "cv2c-drop-indicator " +
        (g.kind === "h" ? "cv2c-drop-h" : "cv2c-drop-v");
      if (ind.className !== indCls) ind.className = indCls;
      if (g.kind === "h") {
        ind.style.top = g.y + "px";
        ind.style.left = g.left + "px";
        ind.style.width = Math.max(0, g.right - g.left) + "px";
        ind.style.height = "";
      } else {
        ind.style.left = g.x + "px";
        ind.style.top = g.top + "px";
        ind.style.height = Math.max(0, g.bottom - g.top) + "px";
        ind.style.width = "";
        var host = findNodeEl(result.target.path);
        if (host) host.classList.add("cv2c-drop-merge");
      }
    }
    function startAutoScroll() {
      if (typeof requestAnimationFrame !== "function") return;
      var step = function () {
        if (!drag || !drag.active) return;
        var sc = drag.scrollEl;
        if (sc && sc.getBoundingClientRect) {
          var r = sc.getBoundingClientRect();
          var edge = 48;
          if (drag.lastY < r.top + edge) sc.scrollTop -= 10;
          else if (drag.lastY > r.bottom - edge) sc.scrollTop += 10;
        }
        drag.raf = requestAnimationFrame(step);
      };
      drag.raf = requestAnimationFrame(step);
    }
    function onDragMove(ev) {
      if (!drag || (drag.pointerId !== undefined &&
          ev.pointerId !== undefined && ev.pointerId !== drag.pointerId))
        return;
      drag.lastX = ev.clientX || 0;
      drag.lastY = ev.clientY || 0;
      if (!drag.active) {
        var dx = drag.lastX - drag.startX;
        var dy = drag.lastY - drag.startY;
        var dist = Math.sqrt(dx * dx + dy * dy);
        if (drag.isTouch) {
          // Movement before the long-press fires = scroll swipe.
          if (dist > 10 && drag.timer) {
            clearTimeout(drag.timer);
            drag.timer = null;
            cleanupDragListeners();
            drag = null;
          }
          return;
        }
        if (dist < 5) return;
        activateDrag();
      }
      if (ev.preventDefault) ev.preventDefault();
      positionGhost();
      updateDropTarget();
    }
    function onDragTouchMove(ev) {
      if (drag && drag.active) ev.preventDefault();
    }
    function onDragKey(ev) {
      if (ev.key === "Escape" && drag && drag.active) {
        ev.preventDefault();
        ev.stopPropagation();
        endDrag(false);
      }
    }
    function cleanupDragListeners() {
      document.removeEventListener("pointermove", onDragMove);
      document.removeEventListener("pointerup", onDragUp);
      document.removeEventListener("pointercancel", onDragCancel);
      document.removeEventListener("keydown", onDragKey, true);
      document.removeEventListener("touchmove", onDragTouchMove);
    }
    function endDrag(commitDrop) {
      if (!drag) return;
      var wasActive = drag.active;
      var target = drag.target;
      var path = drag.path;
      if (drag.timer) clearTimeout(drag.timer);
      if (drag.raf && typeof cancelAnimationFrame === "function")
        cancelAnimationFrame(drag.raf);
      if (drag.ghost && drag.ghost.parentNode)
        drag.ghost.parentNode.removeChild(drag.ghost);
      if (drag.indicator && drag.indicator.parentNode)
        drag.indicator.parentNode.removeChild(drag.indicator);
      if (drag.el && drag.el.classList)
        drag.el.classList.remove("cv2c-drag-source");
      canvasBody.classList.remove("cv2c-dragging");
      cleanupDragListeners();
      drag = null;
      if (wasActive) {
        suppressClickUntil = Date.now() + 350;
        if (commitDrop && target) {
          var r = applyDrop(state.def, path, target);
          if (!r.error) {
            pushHistory();
            state.def = r.def;
            state.selected = r.path;
            commit(true);
            return;
          }
        }
        renderCanvas();
      }
    }
    function onDragUp(ev) {
      if (!drag) return;
      if (drag.pointerId !== undefined && ev.pointerId !== undefined &&
          ev.pointerId !== drag.pointerId) return;
      var wasActive = drag.active;
      var path = drag.path;
      var isText = drag.isText;
      var isTouch = drag.isTouch;
      endDrag(true);
      if (wasActive) return;
      // Tap: text enters edit mode; image/button double-tap opens
      // properties (mouse double-click handled separately).
      if (isText) {
        startEditing(path, null);
        return;
      }
      {
        var now = Date.now();
        var key = pathKey(path);
        if (lastTap.key === key && now - lastTap.at < 400) {
          var cls = classifyPath(state.def, path);
          if (cls && (cls.kind === "galleryItem" || cls.kind === "button" ||
              cls.kind === "accessory" ||
              (cls.kind === "node" && cls.type !== T_TEXT)))
            openPopover(path);
          lastTap = { key: "", at: 0 };
        } else {
          lastTap = { key: key, at: now };
        }
      }
    }
    function onDragCancel() { endDrag(false); }

    /* ---------------- mode / JSON ---------------- */

    function setMode(mode) {
      if (mode === state.mode) return;
      if (mode === "visual") {
        var parsed = parseDefinition(textarea.value);
        if (!parsed.ok) {
          state.jsonError = parsed.error;
          renderStatus();
          notifyChange();
          return; // stay in JSON mode with the text intact
        }
        pushHistory();
        state.def = parsed.def;
        state.selected = state.def.length ? [0] : null;
        state.editing = null;
        state.jsonError = null;
        state.mode = "visual";
        renderStatus();
        renderCanvas();
        notifyChange();
      } else {
        finishEditing();
        state.mode = "json";
        state.jsonError = null;
        closePopover();
        closeAddMenu();
        textarea.value = JSON.stringify(state.def, null, 2);
        renderStatus();
        notifyChange();
      }
    }
    btnVisual.addEventListener("click", function () { setMode("visual"); });
    btnJson.addEventListener("click", function () { setMode("json"); });
    textarea.addEventListener("input", function () {
      if (state.mode !== "json") return;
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
      notifyChange();
    });

    /* Keyboard: undo/redo + Esc closes menus/popover before the modal.
     * Registered in capture phase at mount time, i.e. before the
     * modal's own Esc handler, so stopPropagation wins. */
    function onEditorKey(ev) {
      if (destroyed || state.mode !== "visual") return;
      var mod = ev.ctrlKey || ev.metaKey;
      if (mod && (ev.key === "z" || ev.key === "Z")) {
        ev.preventDefault();
        if (ev.shiftKey) doRedo(); else doUndo();
        return;
      }
      if (mod && ev.key === "y") {
        ev.preventDefault();
        doRedo();
        return;
      }
      if (ev.key === "Escape") {
        if (state.autocomplete) {
          ev.preventDefault();
          ev.stopPropagation();
          closeAutocomplete();
        } else if (state.addMenu) {
          ev.preventDefault();
          ev.stopPropagation();
          closeAddMenu(true);
        } else if (state.popover) {
          ev.preventDefault();
          ev.stopPropagation();
          closePopover(true);
        } else if (state.editing) {
          ev.preventDefault();
          ev.stopPropagation();
          finishEditing();
        }
      }
    }
    document.addEventListener("keydown", onEditorKey, true);
    function onDocPointerDown(ev) {
      if (destroyed) return;
      if (state.popover && !closestClass(ev.target, "cv2c-popover") &&
          !closestClass(ev.target, "cv2c-sel-toolbar"))
        closePopover(true);
      if (state.addMenu && !closestClass(ev.target, "cv2c-add-menu") &&
          !closestClass(ev.target, "cv2c-sel-toolbar"))
        closeAddMenu(true);
    }
    document.addEventListener("pointerdown", onDocPointerDown, true);

    renderStatus();
    renderCanvas();

    return {
      setValue: function (str) {
        var parsed = parseDefinition(str || "");
        state.history = createHistory(100);
        state.editing = null;
        closePopover();
        closeAddMenu();
        if (parsed.ok) {
          state.def = parsed.def;
          state.jsonError = null;
          state.selected = state.def.length ? [0] : null;
          state.mode = "visual";
          textarea.value = serializeDefinition(state.def);
        } else {
          state.def = [];
          state.selected = null;
          state.jsonError = parsed.error;
          state.mode = "json";
          textarea.value = str || "";
        }
        renderStatus();
        renderCanvas();
        notifyChange();
      },
      getValue: function () {
        var v = currentValidation();
        return v.ok ? v.value : serializeDefinition(state.def);
      },
      getValidation: currentValidation,
      resetToDefault: function () {
        pushHistory();
        state.def = defaultDefinition(defaultText);
        state.selected = [0];
        state.editing = null;
        state.mode = "visual";
        closePopover();
        closeAddMenu();
        commit(true);
      },
      destroy: function () {
        destroyed = true;
        if (drag) endDrag(false);
        document.removeEventListener("keydown", onEditorKey, true);
        document.removeEventListener("pointerdown", onDocPointerDown, true);
      },
      // Exposed for tests / debugging.
      _state: state,
      _settleAnimations: settleAnimations,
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
    return { wrap: wrap, body: body, main: main };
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
    var pendingClose = null; // { editor, timer } while fading out

    function finalizeClose() {
      if (!pendingClose) return;
      var pc = pendingClose;
      pendingClose = null;
      if (pc.timer) clearTimeout(pc.timer);
      backdrop.hidden = true;
      backdrop.classList.remove("cv2m-closing");
      if (pc.editor && pc.editor.destroy) pc.editor.destroy();
      editorRoot.innerHTML = "";
    }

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
      finalizeClose(); // reopening mid fade-out: settle instantly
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
      backdrop.classList.remove("cv2m-closing");
      backdrop.hidden = false; // CSS fade+slide-in runs on unhide
      prevBodyOverflow = document.body.style.overflow || "";
      document.body.style.overflow = "hidden";
      document.addEventListener("keydown", onKeydown, true);
      closeBtn.focus();
    }

    function close() {
      if (!open) return;
      open = false;
      document.body.style.overflow = prevBodyOverflow;
      document.removeEventListener("keydown", onKeydown, true);
      editBtn.focus();
      /* Fade+slide out, then hide/destroy. isOpen() is already
       * false and reopening finalizes this instantly, so the
       * deferred teardown is invisible to callers. */
      pendingClose = { editor: editor, timer: null };
      editor = null;
      if (prefersReducedMotion()) { finalizeClose(); return; }
      backdrop.classList.add("cv2m-closing");
      pendingClose.timer = setTimeout(finalizeClose, 190);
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
    AVATAR_TOKEN: AVATAR_TOKEN,
    AVATAR_ACCENT: AVATAR_ACCENT,
    SAMPLE_AVATAR_URL: SAMPLE_AVATAR_URL,
    SAMPLE_AVATAR_ACCENT: SAMPLE_AVATAR_ACCENT,
    createComponent: createComponent,
    createButton: createButton,
    createThumbnail: createThumbnail,
    createPrimitive: createPrimitive,
    countComponents: countComponents,
    validateDefinition: validateDefinition,
    parseDefinition: parseDefinition,
    serializeDefinition: serializeDefinition,
    getNode: getNode,
    isStructuralPath: isStructuralPath,
    structuralAncestorPath: structuralAncestorPath,
    classifyPath: classifyPath,
    findPath: findPath,
    allowedInList: allowedInList,
    ADD_KINDS: ADD_KINDS,
    addMenuKinds: addMenuKinds,
    addPrimitive: addPrimitive,
    deleteNode: deleteNode,
    duplicateNode: duplicateNode,
    moveNode: moveNode,
    removeEmptyText: removeEmptyText,
    applyDrop: applyDrop,
    canApplyDrop: canApplyDrop,
    dropTargetForCanvas: dropTargetForCanvas,
    createHistory: createHistory,
    historyPush: historyPush,
    historyUndo: historyUndo,
    historyRedo: historyRedo,
    placeholderTokens: placeholderTokens,
    placeholderTrigger: placeholderTrigger,
    placeholderMatches: placeholderMatches,
    insertPlaceholder: insertPlaceholder,
    renderRawMarkdownHtml: renderRawMarkdownHtml,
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
    _anim: {
      prefersReducedMotion: prefersReducedMotion,
      canAnimate: canAnimate,
      animateEl: animateEl,
      ANIM_MS: ANIM_MS,
    },
  };

  if (typeof module !== "undefined" && module.exports) module.exports = api;
  global.ComponentEditor67 = api;
})(typeof window !== "undefined" ? window : globalThis);
