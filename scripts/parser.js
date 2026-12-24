import { LINK_TYPES, PROVENANCE_KEYS, SKIP_KEYS } from "./constants.js";

/**
 * The one place that knows how links and file paths look inside document data. The scan (what does the adventure use?),
 * packing in linked entries (what does it link to?) and the export (replace links and paths) all go through here, so
 * whatever one of them finds, the others find too.
 */

/* -------------------------------------------- */
/*  Walking document data                       */
/* -------------------------------------------- */

/**
 * @typedef {object} StringContext
 * @property {string|null} key  The property the string is stored under (for arrays: the property of the array)
 * @property {boolean} trace    The field only records where the document came from, see isTraceKey
 */

/**
 * Fields that record where a document came from, but that the game system still reads: an effect's `origin`, and
 * `flags.<scope>.sourceId`. A UUID in them is no link to follow, or an effect a player character once cast on an NPC
 * would pull that character into the export. It is still changed when its target is packed in for another reason.
 * @param {string[]} path  Property names from the document down to the string
 * @returns {boolean}
 */
function isTraceKey(path) {
  const key = path.at(-1);
  return (key === "origin") || ((key === "sourceId") && (path.at(-3) === "flags"));
}

/**
 * Call a function for every string in a value, except under provenance keys (`_stats`, `compendiumSource`…).
 * @param {any} value
 * @param {function(string, StringContext): void} fn
 * @param {string[]} [path]
 */
export function visitStrings(value, fn, path = []) {
  if ( typeof value === "string" ) fn(value, { key: path.at(-1) ?? null, trace: isTraceKey(path) });
  else if ( Array.isArray(value) ) {
    for ( const v of value ) visitStrings(v, fn, path);
  }
  else if ( value && (typeof value === "object") ) {
    for ( const [k, v] of Object.entries(value) ) {
      if ( PROVENANCE_KEYS.has(k) ) continue;
      path.push(k);
      visitStrings(v, fn, path);
      path.pop();
    }
  }
}

/**
 * A copy of a value with every string replaced, except under provenance keys, which are kept as they are.
 * @param {any} value
 * @param {function(string, string|null): string} fn  Gets the string and its key
 * @param {string|null} [key]
 * @returns {any}
 */
export function mapStrings(value, fn, key = null) {
  if ( typeof value === "string" ) return fn(value, key);
  if ( Array.isArray(value) ) return value.map(v => mapStrings(v, fn, key));
  if ( value && (typeof value === "object") ) {
    const out = {};
    for ( const [k, v] of Object.entries(value) ) out[k] = PROVENANCE_KEYS.has(k) ? v : mapStrings(v, fn, k);
    return out;
  }
  return value;
}

/* -------------------------------------------- */
/*  Links                                       */
/* -------------------------------------------- */

/**
 * @typedef {object} Link
 * @property {string|null} collection  Compendium collection id, or null for a document of the world
 * @property {string|null} type        Document type; null in old compendium links without one
 * @property {string} id
 * @property {string} uuid             UUID of the linked document (for embedded documents: of the one they are in)
 */

const TYPES = LINK_TYPES.join("|");
const ID = "[a-zA-Z0-9]{16}(?![a-zA-Z0-9(])"; // Not followed by "(": `Actor.getDocumentClass()` in macro code
const PACK = "([\\w-]+)\\.([^\\s.\"'`<>|[\\](){}]+)";

/**
 * Every form of link, wherever it is: `@UUID[…]`, `@Embed[…]`, other enrichers, data attributes, macro code, UUID
 * fields. The old `@Type[id]` and `@Compendium[…]` come first, because they are replaced as a whole.
 */
const LINK = new RegExp([
  `@Compendium\\[${PACK}\\.(?:(${TYPES})\\.)?(${ID})`,
  `@(${TYPES})\\[(${ID})`,
  `(?<![\\w.])Compendium\\.${PACK}\\.(?:([A-Z]\\w*)\\.)?(${ID})`,
  `(?<![\\w.])(${TYPES})\\.(${ID})`
].join("|"), "g");

const WHOLE_UUID = /^(?:Compendium\.|[A-Z][a-zA-Z]+\.)\S+$/;

/**
 * @param {RegExpExecArray|RegExpMatchArray} m  A match of LINK
 * @returns {Link}
 */
function toLink(m) {
  const packageId = m[1] ?? m[7];
  const id = m[4] ?? m[6] ?? m[10] ?? m[12];
  const type = m[3] ?? m[5] ?? m[9] ?? m[11] ?? null;
  const collection = packageId ? `${packageId}.${m[2] ?? m[8]}` : null;
  return { collection, type, id, uuid: [collection && `Compendium.${collection}`, type, id].filter(Boolean).join(".") };
}

/**
 * The documents a string links to. Links relative to their own document (`.Item.<id>`) are left out.
 * @param {string} str
 * @param {boolean} [trace]  From a field that records where the document came from: a string that is nothing but a UUID
 *                           is no link then
 * @returns {Link[]}
 */
export function findLinks(str, trace = false) {
  if ( str.length < 22 ) return []; // "Actor." + 16 characters
  if ( trace && WHOLE_UUID.test(str) ) return [];
  return Array.from(str.matchAll(LINK), toLink);
}

/**
 * Point links to other documents.
 * @param {string} str
 * @param {function(Link): string|null} resolve  The new UUID, or null to keep the link
 * @returns {string}
 */
export function replaceLinks(str, resolve) {
  if ( str.length < 22 ) return str;
  return str.replace(LINK, (...m) => {
    const target = resolve(toLink(m));
    if ( !target ) return m[0];
    // The closing bracket of the old syntax follows the match and stays
    return m[0].startsWith("@") ? `@UUID[${target}` : target;
  });
}

/* -------------------------------------------- */
/*  Fonts                                       */
/* -------------------------------------------- */

const FAMILY = "(?:\"[^\"<>\\n]+\"|'[^'<>\\n]+'|`[^`<>\\n]+`|[^\\s,\"'`<>;:{}()][^,\"'`<>;:{}()\\n]*)";
/** `font-family: "A", B` in styles, `fontFamily: "A"` in macro code. */
const FONT_FAMILY = new RegExp(`font-?family["']?\\s*[:=]\\s*(${FAMILY}(?:\\s*,\\s*${FAMILY})*)`, "gi");
/** `font: italic 12px/1.5 "A", B` in styles, `font = "12px A"` in macro code. The size comes right before the families. */
const FONT_SHORTHAND = new RegExp("(?<![\\w-])font[\"']?\\s*[:=]\\s*[\"'`]?(?:[\\w.%+-]+\\s+)*?"
  + "(?:[\\d.]+(?:[a-z]+|%)|(?:x{1,3}-)?(?:small|large)|medium|smaller|larger)(?:\\s*/\\s*[\\w.%]+)?\\s+"
  + `(${FAMILY}(?:\\s*,\\s*${FAMILY})*)`, "gi");

/**
 * The font families a string names, as in CSS.
 * @param {string} str
 * @param {string|null} [key]  The property the string is stored under: `fontFamily` for drawings and notes
 * @returns {string[]}
 */
export function findFonts(str, key = null) {
  let lists = [];
  if ( key === "fontFamily" ) lists = [str];
  else if ( /font/i.test(str) ) {
    const text = decodeEntities(str);
    lists = [FONT_FAMILY, FONT_SHORTHAND].flatMap(pattern => Array.from(text.matchAll(pattern), m => m[1]));
  }
  return lists.flatMap(list => list.split(",")).map(name => name.trim().replace(/^["'`]|["'`]$/g, "").trim())
    .filter(Boolean);
}

/* -------------------------------------------- */
/*  File paths                                  */
/* -------------------------------------------- */

/**
 * @typedef {object} PathMatch
 * @property {number} start  Where the path starts in the string
 * @property {string} raw    The path as written, without what comes after a local path ("?123" to bypass caches)
 * @property {string} key    Normalized: see normalizePath
 * @property {boolean} html  Written with HTML entities (`&amp;`)
 * @property {boolean} wildcard  A token image pattern
 */

/** Keys of image fields, where a pattern without a file extension (`tokens/goblin/*`) is a token wildcard. */
const IMAGE_KEYS = new Set(["src", "img"]);
const WILDCARD_FOLDER = /^(?!data:)[^\s"'<>|*][^\n\r"<>|*]*\/[^\n\r"<>|/]*\*[^\n\r"<>|/]*$/;

const REMOTE = /^https?:\/\//i;

let patterns;

/**
 * Regular expressions for file paths with a media extension. Built on first use from core's extension lists, so new
 * formats Foundry accepts are found too.
 * @returns {{whole: RegExp, embedded: RegExp, extension: RegExp}}
 */
function getPatterns() {
  if ( patterns ) return patterns;
  const exts = new Set(["pdf"]);
  for ( const list of ["IMAGE_FILE_EXTENSIONS", "AUDIO_FILE_EXTENSIONS", "VIDEO_FILE_EXTENSIONS", "FONT_FILE_EXTENSIONS",
    "TEXTURE_FILE_EXTENSIONS", "GRAPHICS_FILE_EXTENSIONS"] ) {
    for ( const ext of Object.keys(CONST[list] ?? {}) ) exts.add(ext.toLowerCase());
  }
  const oneOf = list => `\\.(?:${[...list].sort((a, b) => b.length - a.length).join("|")})`;
  const media = oneOf(exts);
  const ext = oneOf([...exts, "json"]); // Sprite sheets, data for macros

  // A path between delimiters. Each kind of delimiter only excludes itself: "Dragon's Lair (night).webp" is one path.
  const between = (open, close, not, query) =>
    `${open}((?!data:|&quot;|&#39;|[\\s'"(\`])(?:${not})*?${ext})([?#](?:${query})*)?(?=${close})`;
  patterns = {
    // A string that is nothing but a path (file path fields, flags). Group 1: path, group 2: query or hash.
    whole: new RegExp(`^(?!data:)([^\\s"'<>|][^\\n\\r"<>|]*?${ext})([?#][^\\s"<>]*)?$`, "i"),
    // Groups in pairs: path, query. A backslash before the closing quote: JSON stored as text.
    embedded: new RegExp([
      between("&quot;", "&quot;", "(?!&quot;)[^\"<>\\n\\r\\\\]", "(?!&quot;)[^\"<>\\s\\\\]"),
      between("&(?:#39|#x27|apos);", "&(?:#39|#x27|apos);", "(?!&(?:#39|#x27|apos);)[^\"'<>\\n\\r\\\\]",
        "(?!&(?:#39|#x27|apos);)[^\"'<>\\s\\\\]"),
      between("\"", "\\\\?\"", "[^\"<>\\n\\r\\\\]", "[^\"<>\\s\\\\]"),
      between("'", "\\\\?'", "[^'\"<>\\n\\r\\\\]", "[^'\"<>\\s\\\\]"),
      between("`", "`", "[^`\"'<>\\n\\r\\\\]", "[^`\"'<>\\s\\\\]"),
      between("\\(", "\\)", "[^()\"'`<>\\n\\r\\\\]", "[^()\"'`<>\\s\\\\]") // url(…), Markdown images
    ].join("|"), "gi"),
    extension: new RegExp(`${media}$`, "i")
  };
  return patterns;
}

/** `srcset="a.webp 1x, b.webp 2x"`, also in JSON stored as text. */
const SRCSET = /\bsrcset\s*=\s*(?:\\?"([^"<>\\]*)|'([^'<>]*))/gi;

/**
 * The addresses in a srcset attribute.
 * @param {string} list
 * @returns {{start: number, path: string}[]}
 */
function splitSrcset(list) {
  const out = [];
  for ( let at = 0; at < list.length; ) {
    const m = /^[\s,]*(\S+)/.exec(list.slice(at));
    if ( !m ) break;
    const path = m[1].replace(/,+$/, "");
    if ( path ) out.push({ start: at + m[0].length - m[1].length, path });
    at += m[0].length;
    if ( path !== m[1] ) continue; // A comma at the end: no size follows
    const comma = list.indexOf(",", at);
    if ( comma < 0 ) break;
    at = comma + 1;
  }
  return out;
}

/**
 * Find file paths in a string.
 * @param {string} str
 * @param {string|null} [key]  The property the string is stored under
 * @returns {PathMatch[]}
 */
export function findPaths(str, key = null) {
  if ( (str.length < 5) || SKIP_KEYS.has(key) ) return [];
  const { whole, embedded } = getPatterns();
  const found = [];
  const add = (start, path, query = "", html = false) => {
    if ( path.includes("${") ) return; // Template literal
    if ( /^[^/\\]*\.json$/i.test(path) ) return; // Only a name: more likely something a macro saves
    const text = html ? decodeEntities(path + query) : path + query;
    // The query is part of a web address (signed links, image.php?file=…), but not of a local file's path
    const remote = REMOTE.test(text) || text.startsWith("//");
    const raw = remote ? path + query.replace(/(?<!&)#.*$/, "") : path; // Without the hash, but keep "&#39;"
    const normalized = normalizePath(html ? decodeEntities(raw) : raw);
    if ( normalized ) found.push({ start, raw, key: normalized, html, wildcard: isWildcard(raw) });
  };
  const match = whole.exec(str);
  if ( match ) add(0, match[1], match[2]);
  else if ( IMAGE_KEYS.has(key) && WILDCARD_FOLDER.test(str) ) add(0, str);
  else if ( /["'`(;]/.test(str) ) {
    const sets = /srcset/i.test(str) ? [...str.matchAll(SRCSET)] : [];
    for ( const m of sets ) {
      const list = m[1] ?? m[2];
      for ( const { start, path: address } of splitSrcset(list) ) {
        const [, path, query] = /^([^?#]*)(.*)$/.exec(address);
        if ( whole.test(path) ) add(m.index + m[0].length - list.length + start, path, query, ENTITY.test(address));
      }
    }
    for ( const m of str.matchAll(embedded) ) {
      const i = m.findIndex((group, n) => (n > 0) && (group !== undefined));
      const start = m.index + m[0].indexOf(m[i]);
      if ( sets.some(s => (start >= s.index) && (start < s.index + s[0].length)) ) continue;
      add(start, m[i], m[i + 1], ENTITY.test(m[i] + (m[i + 1] ?? "")));
    }
    if ( sets.length ) found.sort((a, b) => a.start - b.start);
  }
  return found;
}

/**
 * Replace file paths in a string.
 * @param {string} str
 * @param {string|null} key         The property the string is stored under
 * @param {Map<string, string>} map  Normalized path → new path (unencoded)
 * @returns {string}
 */
export function replacePaths(str, key, map) {
  let out = "";
  let last = 0;
  for ( const { start, raw, key: path, html } of findPaths(str, key) ) {
    const next = map.get(path);
    if ( !next ) continue;
    // Keep the way the path was written: encoded as the file picker does it, or plain.
    let text = next;
    if ( /%[0-9a-f]{2}/i.test(raw) || /[%#]/.test(next) ) text = encodePath(next);
    else if ( html ) text = next.replaceAll("&", "&amp;").replaceAll("'", "&#39;");
    out += str.slice(last, start) + text;
    last = start + raw.length;
  }
  return last ? out + str.slice(last) : str;
}

/* -------------------------------------------- */

const ENTITY = /&(?:amp|quot|apos|#39|#x27);/i;
const ENTITIES = { amp: "&", quot: "\"", apos: "'", "#39": "'", "#x27": "'" };

/**
 * @param {string} str
 * @returns {string}
 */
function decodeEntities(str) {
  return str.replace(/&(amp|quot|apos|#39|#x27);/gi, (m, name) => ENTITIES[name.toLowerCase()]);
}

/**
 * Encode a path for use in a document, as Foundry's file picker does. Parentheses are encoded too, so that the result
 * is safe inside `url(…)`. The "*" of a wildcard stays.
 * @param {string} path
 * @returns {string}
 */
export function encodePath(path) {
  return path.split("/").map(part => encodeURIComponent(part)
    .replace(/['()]/g, c => `%${c.charCodeAt(0).toString(16)}`)).join("/");
}

/**
 * Turn a path as written in a document into a lookup key. For local files that is the real path in the user data
 * folder: decoded, without the leading slash or route prefix. Web addresses stay encoded and keep their query.
 * @param {string} raw
 * @returns {string|null}  The key, or null for things that cannot be copied (blob:, file:, "..")
 */
export function normalizePath(raw) {
  let path = raw.trim();
  const origin = window.location.origin;
  if ( path.startsWith("//") ) path = `${window.location.protocol}${path}`;
  if ( path.startsWith(`${origin}/`) ) path = path.slice(origin.length).replace(/[?#].*$/, "");
  if ( REMOTE.test(path) ) {
    try {
      const url = new URL(path);
      url.hash = "";
      return url.href;
    } catch { return null; }
  }
  if ( /^[a-z][a-z0-9+.-]*:/i.test(path) ) return null;
  const absolute = path.startsWith("/");
  const parts = [];
  for ( const part of path.split(/[/\\]/) ) {
    let name = part;
    try { name = decodeURIComponent(part); } catch { /* A plain "%" in the file name */ }
    if ( !name || (name === ".") ) continue;
    if ( (name === "..") || /[/\\\0]/.test(name) ) return null;
    parts.push(name);
  }
  path = parts.join("/");
  const prefix = globalThis.ROUTE_PREFIX;
  if ( absolute && prefix && path.startsWith(`${prefix}/`) ) path = path.slice(prefix.length + 1);
  return path || null;
}

/* -------------------------------------------- */

/**
 * Is a normalized path a web address?
 * @param {string} key
 * @returns {boolean}
 */
export function isRemote(key) {
  return REMOTE.test(key);
}

/**
 * Is a path a token image pattern? `*`, `?` and `{a,b}` in the file name, as the server matches them. A web address
 * uses "?" for its query, so only `*` counts there.
 * @param {string} raw  The path as written: the file picker encodes these characters when they are part of a name
 * @returns {boolean}
 */
function isWildcard(raw) {
  if ( isRemote(raw) ) return raw.replace(/\?.*$/, "").includes("*");
  return /[*?]|\{[^{}]*,[^{}]*\}/.test(raw.split("/").pop());
}

/**
 * The media extension at the end of a path or web address, with its dot.
 * @param {string} str
 * @returns {string}  Empty if there is none
 */
export function mediaExtension(str) {
  return getPatterns().extension.exec(str)?.[0] ?? "";
}

/* -------------------------------------------- */
/*  Files that need other files                 */
/* -------------------------------------------- */

/**
 * Does a file name others that are loaded with it? 3D models (glTF, OBJ and its materials, FBX) and sprite sheets do.
 * USDZ is a package that holds its textures, STL has none.
 * @param {string} key  Normalized path
 * @returns {string|null}  Its type
 */
export function referenceType(key) {
  return /\.(gltf|glb|obj|mtl|json|fbx)(?:\?.*)?$/i.exec(key)?.[1].toLowerCase() ?? null;
}

const OBJ_MATERIALS = /^[ \t]*mtllib[ \t]+(\S.*)$/gim;
const MTL_MAP = /^[ \t]*(?:map_\w+|bump|disp|decal|refl|norm)[ \t]+(?:-\w+(?:[ \t]+(?:[-\d.]+|on|off|[rgbmlz]|sphere|cube_\w+)(?=[ \t]))+[ \t]+)*(\S.*)$/gim;

/** File names in FBX files. Binary: the name of the field, "S", the length (4 bytes), the text. */
const FBX_BINARY = /[Ff]ile[Nn]ameS([\s\S]{4})/g;
const FBX_TEXT = /[Ff]ile[Nn]ame:\s*"([^"\r\n]*)"/g;

const GLB_MAGIC = 0x46546C67;
const GLB_JSON = 0x4E4F534A;

/**
 * Go through the file names in a model or sprite sheet, and change them.
 * @param {Uint8Array} bytes
 * @param {string} type                         See referenceType
 * @param {function(string): string|null} change  Gets a name as written. Returns the new one, or null to keep it
 * @returns {Uint8Array|null}  The changed file, or null if nothing changed
 */
function changeReferences(bytes, type, change) {
  let changed = false;
  const replace = ref => {
    const next = (typeof ref === "string") ? change(ref) : null;
    if ( next === null ) return ref;
    changed = true;
    return next;
  };

  if ( type === "fbx" ) {
    // Positions in the text are positions in the file: this encoding has one character for each byte
    const text = new TextDecoder("latin1").decode(bytes);
    const out = bytes.slice();
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const visit = (start, length) => {
      if ( start + length > bytes.length ) return;
      const next = new TextEncoder().encode(replace(new TextDecoder().decode(bytes.subarray(start, start + length))));
      // The file is full of positions, so a name can only be replaced by one of the same length
      if ( next.length === length ) out.set(next, start);
    };
    for ( const m of text.matchAll(FBX_BINARY) ) {
      const length = view.getUint32(m.index + 9, true);
      if ( length <= 4096 ) visit(m.index + 13, length);
    }
    for ( const m of text.matchAll(FBX_TEXT) ) visit(m.index + m[0].length - 1 - m[1].length, m[1].length);
    return changed ? out : null;
  }

  if ( (type === "obj") || (type === "mtl") ) {
    const text = new TextDecoder().decode(bytes).replace(type === "obj" ? OBJ_MATERIALS : MTL_MAP, (line, rest) => {
      const ref = rest.trimEnd();
      return line.slice(0, line.length - rest.length) + replace(ref) + rest.slice(ref.length);
    });
    return changed ? new TextEncoder().encode(text) : null;
  }

  let json = bytes;
  if ( type === "glb" ) {
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    if ( (bytes.length < 20) || (view.getUint32(0, true) !== GLB_MAGIC) || (view.getUint32(16, true) !== GLB_JSON) ) return null;
    json = bytes.subarray(20, 20 + view.getUint32(12, true));
  }
  let data;
  try { data = JSON.parse(new TextDecoder().decode(json)); } catch { return null; }
  const list = value => Array.isArray(value) ? value : [];
  if ( type === "json" ) {
    if ( typeof data?.meta?.image === "string" ) data.meta.image = replace(data.meta.image);
    list(data?.meta?.related_multi_packs).forEach((ref, i, packs) => { packs[i] = replace(ref); });
  }
  else {
    for ( const part of [...list(data?.buffers), ...list(data?.images)] ) {
      if ( typeof part?.uri === "string" ) part.uri = replace(part.uri);
    }
  }
  if ( !changed ) return null;
  let text = new TextEncoder().encode(JSON.stringify(data));
  if ( type !== "glb" ) return text;
  const padded = new Uint8Array(Math.ceil(text.length / 4) * 4).fill(0x20);
  padded.set(text);
  text = padded;
  const rest = bytes.subarray(20 + json.length);
  const out = new Uint8Array(20 + text.length + rest.length);
  out.set(bytes.subarray(0, 20));
  out.set(text, 20);
  out.set(rest, 20 + text.length);
  const view = new DataView(out.buffer);
  view.setUint32(8, out.length, true);
  view.setUint32(12, text.length, true);
  return out;
}

/**
 * Where a file name in a model or sprite sheet leads.
 * @param {string} ref  As written
 * @param {string} key  Normalized path of the file it is in
 * @returns {string[]}  Normalized paths. Two for FBX files: loaders also look for textures next to the model, because the
 *   path is often one on the computer of whoever made it
 */
function resolveReference(ref, key) {
  const type = referenceType(key);
  let refs = [ref.trim().replaceAll("\\", "/")];
  if ( type === "fbx" ) refs.push(refs[0].split("/").pop());
  refs = refs.filter(r => r && !/^(?:[a-z][a-z0-9+.-]*:|\/)/i.test(r)); // data:, other websites, absolute paths
  const base = isRemote(key) ? key : `http://local/${encodePath(key)}`;
  const uri = (type === "gltf") || (type === "glb"); // Encoded already
  return [...new Set(refs.map(r => {
    let url;
    try { url = new URL(uri ? r : encodePath(r), base); } catch { return null; }
    return normalizePath(isRemote(key) ? url.href : url.pathname.slice(1));
  }))].filter(path => path && (path !== key));
}

/**
 * The files that a model or sprite sheet loads itself.
 * @param {Uint8Array} bytes  Its content, or the beginning of it
 * @param {string} key        Its normalized path
 * @returns {{ref: string, path: string}[]}  The name as written, and the normalized path it leads to
 */
export function findReferences(bytes, key) {
  const found = new Map();
  changeReferences(bytes, referenceType(key), ref => {
    for ( const path of resolveReference(ref, key) ) found.set(`${ref}|${path}`, { ref, path });
    return null;
  });
  return [...found.values()];
}

/**
 * The name to write into a model or sprite sheet, if the one in it doesn't lead to a file at its new place anymore.
 * @param {string} ref   As written
 * @param {string} from  New path of the model
 * @param {string} to    New path of the file it loads
 * @returns {string|null}  Null if the name still fits
 */
export function moveReference(ref, from, to) {
  if ( resolveReference(ref, from).includes(to) ) return null;
  const type = referenceType(from);
  const source = from.split("/").slice(0, -1);
  const target = to.split("/");
  if ( type === "fbx" ) return ref.trimEnd().replace(/[^/\\]*$/, () => target.at(-1));
  let same = 0;
  while ( (same < source.length) && (same < target.length - 1) && (source[same] === target[same]) ) same++;
  const path = [...source.slice(same).map(() => ".."), ...target.slice(same)].join("/");
  return ["gltf", "glb"].includes(type) ? encodePath(path) : path;
}

/**
 * Change file names in a model or sprite sheet.
 * @param {Uint8Array} bytes
 * @param {string} key                Path of the file
 * @param {Map<string, string>} names  Name as written → new name
 * @returns {Uint8Array}
 */
export function replaceReferences(bytes, key, names) {
  return changeReferences(bytes, referenceType(key), ref => names.get(ref) ?? null) ?? bytes;
}
