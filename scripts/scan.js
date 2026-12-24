import { ASSET_KINDS, CONCURRENCY, CORE_DIRS, MODULE_ID } from "./constants.js";
import {
  encodePath, findFonts, findLinks, findPaths, findReferences, isRemote, mapStrings, mediaExtension, normalizePath,
  referenceType, replaceLinks, replacePaths, visitStrings
} from "./parser.js";
import { concatBytes } from "./zip.js";

/* -------------------------------------------- */
/*  Paths                                       */
/* -------------------------------------------- */

/**
 * Where a path points to.
 * @param {string} key  A normalized path
 * @returns {{kind: string, host?: string, packageId?: string}}
 */
export function classifyPath(key) {
  if ( /^https?:\/\//i.test(key) ) {
    let host = "";
    let path;
    try { ({ hostname: host, pathname: path } = new URL(key)); } catch { return { kind: "external", host }; }
    if ( host === "assets.forge-vtt.com" ) {
      // The GM's own files are at `/<user id>/…`. Those of installed packages, bought ones too, are in the Bazaar:
      // `/bazaar/modules/<id>/…`, `/bazaar/systems/<id>/…`, `/bazaar/core/…`
      const [first, type, packageId] = path.split("/").filter(Boolean);
      if ( first !== "bazaar" ) return { kind: "storage", host };
      const kind = { modules: "module", systems: "system", core: "core" }[type] ?? "external";
      return ["module", "system"].includes(kind) ? { kind, host, packageId } : { kind, host };
    }
    const FilePicker = foundry.applications.apps.FilePicker.implementation;
    return { kind: FilePicker.matchS3URL?.(key) ? "storage" : "external", host };
  }
  const [first, second] = key.split("/");
  if ( CORE_DIRS.has(first) ) return { kind: "core" };
  if ( first === "systems" ) return { kind: "system", packageId: second };
  if ( first === "modules" ) return { kind: "module", packageId: second };
  if ( first === "worlds" ) return { kind: "world", packageId: second };
  return { kind: "data" };
}

/**
 * The path of a copied file inside the new module's `assets/` folder, before collisions are resolved.
 * World files lose their `worlds/<world>/` prefix, remote files go to `remote/<host>/`.
 * @param {string} key              Normalized path or URL of the file, or a wildcard pattern
 * @param {object} [options]
 * @param {boolean} [options.wildcard]  Keep the special characters of a token image pattern in the file name
 * @returns {string}
 */
export function destFor(key, { wildcard = false } = {}) {
  let parts;
  if ( isRemote(key) ) {
    const url = new URL(key);
    let path = url.pathname;
    try { path = decodeURIComponent(path); } catch { /* keep encoded */ }
    // image.php?file=map.webp: Foundry needs the media extension at the end of the file name
    if ( !wildcard && !mediaExtension(path) ) path += mediaExtension(key);
    parts = ["remote", url.hostname, ...path.split(/[/\\]/)];
  }
  else {
    parts = key.split("/");
    if ( parts[0] === "worlds" ) parts = parts.slice(2);
  }
  parts = parts.filter(p => p && (p !== ".") && (p !== ".."));
  // Characters Windows doesn't allow in file names, and those with a special meaning in URLs. Neither does Windows
  // allow a dot or space at the end.
  return parts.map((part, i) => {
    const pattern = wildcard && (i === parts.length - 1);
    return part.replace(pattern ? /[:"<>|#%\x00-\x1f]/g : /[:"<>|#%*?\x00-\x1f]/g, "_").replace(/[. ]+$/, "_");
  }).join("/");
}

/**
 * The URL to fetch a normalized path from.
 * @param {string} key
 * @returns {string}
 */
export function toUrl(key) {
  return isRemote(key) ? key : foundry.utils.getRoute(encodePath(key));
}

/**
 * A normalized path for display: web addresses are decoded.
 * @param {string} key
 * @returns {string}
 */
export function displayPath(key) {
  if ( !isRemote(key) ) return key;
  try { return decodeURI(key); } catch { return key; }
}

/**
 * Lets the browser breathe during long loops: waits a tick whenever 30 ms have passed since the last one.
 * @returns {function(): Promise<boolean>}  Resolves to true if it waited
 */
export function createPauser() {
  let last = performance.now();
  return async () => {
    if ( performance.now() - last <= 30 ) return false;
    await new Promise(resolve => setTimeout(resolve, 0));
    last = performance.now();
    return true;
  };
}

/**
 * Run an async task for each item, at most `limit` at a time.
 * @param {any[]} items
 * @param {number} limit
 * @param {Function} task
 */
export async function runPool(items, limit, task) {
  let next = 0;
  const worker = async () => {
    while ( next < items.length ) await task(items[next++]);
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
}

/** Most files a model or sprite sheet can bring along, and how much of one is read to find them. */
const MAX_COMPANIONS = 500;
const MAX_READ = 128 * (1024 ** 2);
const MAX_READ_OBJ = 256 * 1024; // The material file is named at the beginning, geometry follows

/**
 * Read a file as far as needed to find the names of other files in it.
 * @param {string} key  Normalized path
 * @param {AbortSignal} [signal]
 * @returns {Promise<Uint8Array>}
 */
async function readForReferences(key, signal) {
  const response = await fetch(toUrl(key), { signal });
  if ( !response.ok ) return new Uint8Array();
  const type = referenceType(key);
  let limit = type === "obj" ? MAX_READ_OBJ : MAX_READ;
  const reader = response.body.getReader();
  const chunks = [];
  for ( let size = 0; size < limit; ) {
    const { done, value } = await reader.read();
    if ( done ) return chunks.length ? concatBytes(chunks) : new Uint8Array();
    chunks.push(value);
    size += value.length;
    if ( (type === "glb") && (limit === MAX_READ) && (size >= 20) ) {
      // The JSON part comes first and says how long it is
      const start = concatBytes(chunks);
      limit = Math.min(20 + new DataView(start.buffer, start.byteOffset).getUint32(12, true), MAX_READ - 1);
    }
  }
  reader.cancel().catch(() => {});
  return concatBytes(chunks);
}

/* -------------------------------------------- */
/*  Facts                                       */
/* -------------------------------------------- */

/**
 * @typedef {object} DocumentFacts
 * What one document of an adventure uses, whatever adventure it is in.
 * @property {Map<string, {count: number, wildcard: boolean}>} paths  Normalized file paths
 * @property {Map<string, import("./parser.js").Link>} links          Linked documents, by UUID
 * @property {Set<string>} fonts        Font families it names
 * @property {Set<string>} flags        Modules that stored flags on it
 * @property {Set<string>} types        Modules that provide its document type, or that of a document in it
 * @property {string|null} coreVersion  Newest core version in its `_stats`
 * @property {string|null} systemVersion
 */

/** Facts are read once per document data object, which is never changed afterwards. */
const factsCache = new WeakMap();

const newer = (a, b) => (a && (!b || foundry.utils.isNewerVersion(a, b))) ? a : b;

/**
 * Read a document's data: files, links, modules and versions.
 * @param {object} data
 * @param {string} documentName
 * @returns {DocumentFacts}
 */
export function factsOf(data, documentName) {
  let facts = factsCache.get(data);
  if ( facts ) return facts;
  facts = { paths: new Map(), links: new Map(), fonts: new Set(), flags: new Set(), types: new Set(), coreVersion: null,
    systemVersion: null };
  visitStrings(data, (str, { key, trace }) => {
    for ( const { key: path, wildcard } of findPaths(str, key) ) {
      const entry = facts.paths.get(path);
      if ( entry ) entry.count++;
      else facts.paths.set(path, { count: 1, wildcard });
    }
    for ( const family of findFonts(str, key) ) facts.fonts.add(family);
    for ( const link of findLinks(str, trace) ) facts.links.set(link.uuid, link);
  });
  if ( documentName === "Scene" ) addSceneLinks(data, facts.links);
  addMeta(data, facts);
  factsCache.set(data, facts);
  return facts;
}

/**
 * Scene fields that store a bare document id.
 * @param {object} scene  Scene source
 * @param {Map<string, import("./parser.js").Link>} links
 */
function addSceneLinks(scene, links) {
  const add = (type, id) => {
    if ( id ) links.set(`${type}.${id}`, { collection: null, type, id, uuid: `${type}.${id}` });
  };
  add("JournalEntry", scene.journal);
  add("Playlist", scene.playlist);
  for ( const token of scene.tokens ?? [] ) add("Actor", token.actorId);
  for ( const note of scene.notes ?? [] ) add("JournalEntry", note.entryId);
}

/**
 * Module flags, document types provided by modules (`<module>.<type>`), and the newest `_stats` versions.
 * @param {any} value
 * @param {DocumentFacts} facts
 */
function addMeta(value, facts) {
  if ( Array.isArray(value) ) {
    for ( const v of value ) addMeta(v, facts);
    return;
  }
  if ( !value || (typeof value !== "object") ) return;
  const { _id, type, flags, _stats: stats } = value;
  if ( flags && (typeof flags === "object") && !Array.isArray(flags) ) {
    for ( const scope of Object.keys(flags) ) if ( game.modules.has(scope) ) facts.flags.add(scope);
  }
  if ( _id && (typeof type === "string") ) {
    const provider = /^([\w-]+)\.[\w.-]+$/.exec(type)?.[1];
    if ( provider && (provider !== game.system.id) ) facts.types.add(provider);
  }
  if ( stats && (typeof stats === "object") ) {
    facts.coreVersion = newer(stats.coreVersion, facts.coreVersion);
    if ( stats.systemId === game.system.id ) facts.systemVersion = newer(stats.systemVersion, facts.systemVersion);
  }
  for ( const [k, v] of Object.entries(value) ) {
    if ( (k !== "_stats") && v && (typeof v === "object") ) addMeta(v, facts);
  }
}

/**
 * The adventure's own fields and each document in it.
 * @param {object} source  Adventure source
 * @returns {{documentName: string, data: object}[]}
 */
export function documentsOf(source) {
  const fields = CONFIG.Adventure.documentClass.contentFields;
  const documents = [{ documentName: "Adventure",
    data: Object.fromEntries(Object.entries(source).filter(([k]) => !(k in fields))) }];
  for ( const [field, cls] of Object.entries(fields) ) {
    for ( const data of source[field] ?? [] ) documents.push({ documentName: cls.documentName, data });
  }
  return documents;
}

/* -------------------------------------------- */
/*  Scan                                        */
/* -------------------------------------------- */

/**
 * @typedef {object} AssetEntry
 * @property {number} index         Position in the report, used as form field name
 * @property {string} key           Normalized path or URL
 * @property {string} kind          A key of ASSET_KINDS
 * @property {string} [host]        Host name of a URL
 * @property {string} [packageId]   Module, system or world folder the file lives in
 * @property {boolean} wildcard     A token image pattern such as `tokens/goblin/*.webp` or `tokens/goblin/*`
 * @property {boolean} include      Copy it into the module
 * @property {string} status        pending, ok, missing, unchecked
 * @property {number|null} size     Bytes, if the server said
 * @property {string[]|null} files  The files a wildcard matched
 * @property {string[]} companions  Files it loads itself (3D models, sprite sheets). Copied with it
 * @property {Map<string, {ref: string, path: string}[]>} references  The names of those files as written, by the file
 *   they are written in
 * @property {number} count         How often it is used
 * @property {Set<string>} docs     Labels of the documents using it
 */

/**
 * Everything the packer needs to know about an adventure: the assets it uses, links that will break, and modules
 * it depends on.
 */
export default class AdventureScan {
  /**
   * @param {object} source          Adventure source data (raw, as stored)
   * @param {object} [options]
   * @param {string} [options.pack]  The compendium the adventure is stored in
   * @param {Map<string, string>} [options.links]  Links to change on export, from packInLinks: `<collection>.<id>` →
   *   UUID of the document in the adventure
   * @param {Map<string, boolean>} [options.choices]  Files to copy or not, by normalized path. Others get the default
   *   of their kind
   */
  constructor(source, { pack = null, links = new Map(), choices = new Map() } = {}) {
    this.source = source;
    this.choices = choices;
    this.pack = pack;
    this.links = links;
    this.contentFields = CONFIG.Adventure.documentClass.contentFields;

    /** @type {Record<string, Set<string>>} Ids of the documents in the adventure, by document type. */
    this.contentIds = {};
    for ( const [field, cls] of Object.entries(this.contentFields) ) {
      this.contentIds[cls.documentName] = new Set((this.source[field] ?? []).map(d => d._id));
    }

    /** @type {Map<string, AssetEntry>} */
    this.assets = new Map();
    /** @type {Map<string, {type: string, uuid: string, name: string, docs: Set<string>}>} */
    this.issues = new Map();
    /** @type {Map<string, {id: string, title: string, installed: boolean, active: boolean, reasons: Set<string>}>} */
    this.dependencies = new Map();
    /** Newest core and system versions the documents were saved with. */
    this.coreVersion = null;
    /** @type {Map<string, Set<string>>} Ids of the compendium entries the adventure links to, by compendium. */
    this.compendiumLinks = new Map();
    this.systemVersion = null;
    /** @type {Map<string, {editor: boolean, fonts: object[]}>} Fonts it uses that Foundry and the system don't have. */
    this.fonts = new Map();
  }

  /* -------------------------------------------- */

  /**
   * Load the source data of an adventure in a compendium, without building documents.
   * An index request with every field reads the raw record on the server and sends it as is. Loading the Document
   * instead would construct and validate every actor, scene and journal of the adventure, on the server and the
   * client, which takes long for large adventures.
   * @param {string} pack  Compendium collection id
   * @param {string} id    Adventure id
   * @returns {Promise<object>}
   */
  static async load(pack, id) {
    const cls = CONFIG.Adventure.documentClass;
    const indexFields = Array.from(cls.schema.keys());
    try {
      const [data] = await cls.database.get(cls, { pack, query: { _id: id }, index: true, indexFields });
      if ( data ) return data;
    } catch(err) {
      console.warn(`${MODULE_ID} | Raw loading failed, loading the Adventure document instead`, err);
    }
    const document = await game.packs.get(pack)?.getDocument(id);
    if ( !document ) throw new Error(game.i18n.localize("NATM.Errors.NoAdventure"));
    return document.toObject();
  }

  /** Label of the document being scanned. */
  #context = "";

  /** @type {AssetEntry[]} */
  get entries() {
    return [...this.assets.values()];
  }

  /* -------------------------------------------- */

  /**
   * Scan the adventure. Pauses every few milliseconds so the window stays responsive on large adventures.
   * @param {function(number, number): void} [onProgress]  Documents scanned, total
   * @param {object} [options]
   * @param {AbortSignal} [options.signal]
   */
  async collect(onProgress, { signal } = {}) {
    const documents = documentsOf(this.source);
    const labels = { Adventure: game.i18n.localize("DOCUMENT.Adventure") };
    for ( const cls of Object.values(this.contentFields) ) {
      labels[cls.documentName] = game.i18n.localize(cls.metadata.label);
    }
    const pause = createPauser();
    for ( const [i, { documentName, data }] of documents.entries() ) {
      this.#context = `${labels[documentName]}: ${data.name ?? data._id}`;
      signal?.throwIfAborted();
      this.#add(factsOf(data, documentName));
      if ( await pause() ) onProgress?.(i + 1, documents.length);
    }
    this.#addFonts(documents);
    for ( const entry of this.assets.values() ) {
      if ( entry.kind === "module" ) this.#addDependency(entry.packageId, "assets");
    }
    onProgress?.(documents.length, documents.length);
  }

  /** @param {DocumentFacts} facts */
  #add(facts) {
    for ( const [path, { count, wildcard }] of facts.paths ) this.#addAsset(path, count, wildcard);
    for ( const link of facts.links.values() ) this.#addLink(link);
    for ( const id of facts.flags ) this.#addDependency(id, "flags");
    for ( const id of facts.types ) this.#addDependency(id, "types");
    this.coreVersion = newer(facts.coreVersion, this.coreVersion);
    this.systemVersion = newer(facts.systemVersion, this.systemVersion);
  }

  /* -------------------------------------------- */

  /**
   * Fonts from Foundry's font settings, or added by modules, that the documents use. Their files are listed and copied
   * like all others.
   * @param {{documentName: string, data: object}[]} documents
   */
  #addFonts(documents) {
    const defined = new Map(); // By lower-case name, as CSS compares
    const custom = game.settings.get("core", "fonts");
    for ( const definitions of [CONFIG.fontDefinitions, custom] ) {
      for ( const [family, { editor = true, fonts = [] }] of Object.entries(definitions ?? {}) ) {
        const own = fonts.map(font => ({ ...font, urls: (font.urls ?? []).filter(url => {
          const key = normalizePath(url);
          // A font of the GM's own can be in a "fonts" folder too: the file check finds out whose it is
          return key && ((definitions === custom) || !["core", "system"].includes(classifyPath(key).kind));
        }) })).filter(font => font.urls.length);
        if ( !own.length ) continue;
        const key = family.toLowerCase();
        if ( !defined.has(key) ) defined.set(key, { family, editor, fonts: [] });
        defined.get(key).fonts.push(...own);
      }
    }
    if ( !defined.size ) return;
    const used = new Set(documents.flatMap(({ documentName, data }) => [...factsOf(data, documentName).fonts]));
    for ( const name of new Set([...used].map(n => n.toLowerCase())) ) {
      if ( !defined.has(name) ) continue;
      const { family, editor, fonts } = defined.get(name);
      this.fonts.set(family, { editor, fonts });
      this.#context = game.i18n.format("NATM.Assets.Font", { family });
      for ( const url of fonts.flatMap(f => f.urls) ) this.#addAsset(normalizePath(url), 1, false);
    }
  }

  /**
   * The font definitions for the new module.
   * @param {Map<string, string>} map  Normalized path → new path
   * @returns {Record<string, {editor: boolean, fonts: object[]}>}  Without files that only this server has
   */
  exportFonts(map) {
    const out = {};
    for ( const [family, { editor, fonts }] of this.fonts ) {
      const faces = fonts.map(font => ({ ...font, urls: font.urls.map(url => {
        const key = normalizePath(url);
        if ( map.has(key) ) return encodePath(map.get(key));
        return ["world", "data"].includes(this.assets.get(key)?.kind) ? null : url;
      }).filter(Boolean) })).filter(font => font.urls.length);
      if ( faces.length ) out[family] = { editor, fonts: faces };
    }
    return out;
  }

  /* -------------------------------------------- */

  /**
   * Whether a file is copied: what the GM chose, or the default.
   * @param {string} key
   * @param {string} kind
   * @returns {boolean}
   */
  #included(key, kind) {
    const { copy, copyable } = ASSET_KINDS[kind];
    return copyable ? (this.choices.get(key) ?? copy) : copy;
  }

  /**
   * @param {string} key  Normalized path
   * @param {number} count
   * @param {boolean} wildcard
   */
  #addAsset(key, count, wildcard) {
    let entry = this.assets.get(key);
    if ( !entry ) {
      const { kind, host, packageId } = classifyPath(key);
      entry = {
        index: this.assets.size, key, kind, host, packageId, wildcard,
        include: this.#included(key, kind),
        status: "pending",
        size: null,
        files: null,
        companions: [],
        references: new Map(),
        count: 0,
        docs: new Set()
      };
      this.assets.set(key, entry);
    }
    entry.count += count;
    entry.docs.add(this.#context);
  }

  /* -------------------------------------------- */

  /** @param {import("./parser.js").Link} link */
  #addLink({ collection, type, id, uuid }) {
    if ( !collection ) {
      const ids = this.contentIds[type];
      if ( ids && !ids.has(id) ) this.#addIssue("missingDocument", uuid);
      return;
    }
    // Changed on export: to the document in the adventure, or to the adventure in the new module
    if ( this.links.has(`${collection}.${id}`) || this.#isSelf(collection, id) ) return;
    if ( !this.compendiumLinks.has(collection) ) this.compendiumLinks.set(collection, new Set());
    this.compendiumLinks.get(collection).add(id);
    if ( collection === this.pack ) return this.#addIssue("sourcePack", uuid);
    const pack = game.packs.get(collection);
    if ( !pack ) {
      this.#addIssue("unknownPack", uuid);
      const packageId = collection.split(".")[0];
      if ( game.modules.has(packageId) ) this.#addDependency(packageId, "compendium");
      return;
    }
    const { packageType, packageName } = pack.metadata;
    if ( packageType === "world" ) this.#addIssue("worldPack", uuid);
    else if ( packageType === "module" ) this.#addDependency(packageName, "compendium");
  }

  /* -------------------------------------------- */

  /**
   * Is this the adventure itself, in the compendium it is stored in?
   * @param {string|null} collection
   * @param {string} id
   * @returns {boolean}
   */
  #isSelf(collection, id) {
    return !!collection && (collection === this.pack) && (id === this.source._id);
  }

  /**
   * @param {string} type  missingDocument, sourcePack, worldPack, unknownPack
   * @param {string} uuid
   */
  #addIssue(type, uuid) {
    const key = `${type}|${uuid}`;
    let issue = this.issues.get(key);
    if ( !issue ) {
      let name = "";
      try { name = foundry.utils.fromUuidSync(uuid, { strict: false })?.name ?? ""; } catch { /* unresolvable */ }
      issue = { type, uuid, name, docs: new Set() };
      this.issues.set(key, issue);
    }
    issue.docs.add(this.#context);
  }

  /* -------------------------------------------- */

  /**
   * @param {string} id      Module id
   * @param {string} reason  assets, compendium, types, flags
   */
  #addDependency(id, reason) {
    if ( !id || (id === MODULE_ID) ) return;
    let dep = this.dependencies.get(id);
    if ( !dep ) {
      const module = game.modules.get(id);
      dep = { id, title: module?.title ?? id, installed: !!module, active: !!module?.active, reasons: new Set() };
      this.dependencies.set(id, dep);
    }
    dep.reasons.add(reason);
  }

  /* -------------------------------------------- */
  /*  Checking files                              */
  /* -------------------------------------------- */

  /**
   * Check which files exist, read their sizes and expand wildcards.
   * @param {function(number, number): void} [onProgress]
   * @param {object} [options]
   * @param {AbortSignal} [options.signal]  Stops the check; it then rejects with an AbortError
   */
  async check(onProgress, { signal } = {}) {
    const entries = this.entries.filter(e => e.status === "pending");
    let done = 0;
    await runPool(entries, CONCURRENCY, async entry => {
      signal?.throwIfAborted();
      await this.#checkEntry(entry, signal);
      onProgress?.(++done, entries.length);
    });
  }

  /**
   * Take over the GM's copy choices and the check results of an earlier scan, for files both scans found.
   * Only files that are new in this scan are checked again.
   * @param {AdventureScan} previous
   */
  adopt(previous) {
    for ( const entry of this.assets.values() ) {
      const old = previous.assets.get(entry.key);
      if ( !old ) continue;
      entry.include = old.include;
      entry.kind = old.kind; // "core" may have turned out to be user data
      if ( old.status === "pending" ) continue;
      Object.assign(entry, { status: old.status, size: old.size, files: old.files, companions: old.companions,
        references: old.references, error: old.error });
    }
  }

  /* -------------------------------------------- */

  /**
   * @param {AssetEntry} entry
   * @param {AbortSignal} [signal]
   */
  async #checkEntry(entry, signal) {
    const remote = isRemote(entry.key);
    if ( (entry.kind === "core") && !remote && !(await this.#checkCore(entry)) ) return;
    try {
      if ( entry.wildcard ) {
        entry.files = await this.#browseWildcard(entry);
        if ( entry.files === null ) entry.status = "unchecked";
        else entry.status = entry.files.length ? "ok" : "missing";
        return;
      }
      if ( entry.kind === "external" ) {
        entry.status = "unchecked";
        return;
      }
      Object.assign(entry, await this.#head(entry.key, signal));
      if ( (entry.status !== "missing") && !["core", "system"].includes(entry.kind) && referenceType(entry.key) ) {
        await this.#findCompanions(entry, signal);
      }
    } catch(err) {
      signal?.throwIfAborted();
      entry.status = remote ? "unchecked" : "missing";
      entry.error = err.message;
    }
  }

  /**
   * @param {string} key
   * @param {AbortSignal} [signal]
   * @returns {Promise<{status: string, size: number|null}>}
   */
  async #head(key, signal) {
    const response = await fetch(toUrl(key), { method: "HEAD", signal });
    if ( response.ok ) return { status: "ok", size: Number(response.headers.get("content-length")) || null };
    // Storages may refuse to be asked (403, 405…) and still allow the download. Only believe "not found".
    return { status: (isRemote(key) && ![404, 410].includes(response.status)) ? "unchecked" : "missing", size: null };
  }

  /**
   * Find the files that a 3D model or sprite sheet loads itself, and the ones those load. Only files from the same place:
   * a model must not bring along files of another module.
   * @param {AssetEntry} entry  Gets `companions` and `references`; its size includes them
   * @param {AbortSignal} [signal]
   */
  async #findCompanions(entry, signal) {
    const place = key => {
      const { kind, host, packageId } = classifyPath(key);
      return [kind, host, packageId].join("|");
    };
    const seen = new Set([entry.key]);
    const queue = [entry.key];
    const companions = [];
    const references = new Map();
    while ( queue.length ) {
      const key = queue.shift();
      const bytes = await readForReferences(key, signal).catch(() => new Uint8Array());
      signal?.throwIfAborted();
      const found = findReferences(bytes, key);
      if ( found.length ) references.set(key, found);
      for ( const { path } of found ) {
        if ( seen.has(path) || (place(path) !== place(entry.key)) || (companions.length >= MAX_COMPANIONS) ) continue;
        seen.add(path);
        const { status, size } = await this.#head(path, signal);
        if ( status === "missing" ) continue;
        companions.push(path);
        if ( size ) entry.size = (entry.size ?? 0) + size;
        if ( referenceType(path) ) queue.push(path);
      }
    }
    Object.assign(entry, { companions, references });
  }

  /* -------------------------------------------- */

  /**
   * Foundry's own folders (`icons/`, `sounds/`…) can exist in the user data folder too, and the server looks in both.
   * Files that Foundry doesn't have are the GM's own: treat them as user data.
   * @param {AssetEntry} entry
   * @returns {Promise<boolean>}  The entry is user data now and still has to be checked
   */
  async #checkCore(entry) {
    const folder = entry.key.split("/").slice(0, -1).join("/");
    const files = await this.#publicFiles(folder);
    // If even the top folder can't be listed, this host doesn't show Foundry's files: assume they are Foundry's.
    const known = files || (await this.#publicFiles(entry.key.split("/")[0]));
    let own = false;
    if ( known && entry.wildcard ) {
      const matches = path => this.#browse(path, entry.key).catch(() => []);
      own = !files || (!(await matches("public")).length && ((await matches("data")).length > 0));
    }
    else if ( known && !files?.has(entry.key.toLowerCase()) ) {
      own = await fetch(toUrl(entry.key), { method: "HEAD" }).then(r => r.ok, () => false);
      if ( !own ) {
        entry.status = "missing";
        return false;
      }
    }
    if ( own ) {
      entry.kind = "data";
      entry.include = this.#included(entry.key, "data");
      return true;
    }
    entry.status = "ok";
    return false;
  }

  /** @type {Map<string, Promise<Set<string>|null>>} */
  #publicFolders = new Map();

  /**
   * The files in a folder of Foundry itself.
   * @param {string} folder
   * @returns {Promise<Set<string>|null>}  Lower-case paths, or null if Foundry has no such folder
   */
  #publicFiles(folder) {
    if ( !this.#publicFolders.has(folder) ) {
      const files = this.#browse("public", folder, { wildcard: false })
        .then(paths => new Set(paths.map(p => p.toLowerCase())), () => null);
      this.#publicFolders.set(folder, files);
    }
    return this.#publicFolders.get(folder);
  }

  /* -------------------------------------------- */

  /**
   * List files through the server.
   * @param {string} source
   * @param {string} target     A folder, or a wildcard pattern
   * @param {object} [options]
   * @returns {Promise<string[]>}  Normalized paths
   */
  async #browse(source, target, options = {}) {
    const FilePicker = foundry.applications.apps.FilePicker.implementation;
    // The server decodes the target
    const result = await FilePicker.browse(source, target.includes("%") ? encodePath(target) : target,
      { wildcard: true, ...options });
    return (result?.files ?? []).map(f => normalizePath(f)).filter(Boolean);
  }

  /**
   * The files a token image wildcard matches.
   * @param {AssetEntry} entry
   * @returns {Promise<string[]|null>}  Normalized paths, or null if the storage cannot be searched
   */
  async #browseWildcard(entry) {
    if ( entry.kind === "external" ) return null;
    let files;
    if ( isRemote(entry.key) ) {
      const match = foundry.applications.apps.FilePicker.implementation.matchS3URL?.(entry.key);
      if ( !match ) return null;
      files = await this.#browse("s3", decodeURIComponent(match.groups.key), { bucket: match.groups.bucket });
    }
    else files = await this.#browse("data", entry.key);
    return files.filter(f => mediaExtension(f)); // `tokens/goblin/*` also matches text files
  }

  /* -------------------------------------------- */
  /*  Rewriting                                   */
  /* -------------------------------------------- */

  /**
   * A copy of the adventure source with paths and packed-in links replaced.
   * @param {Map<string, string>} map  Normalized path → new path
   * @param {object} [options]
   * @param {string|null} [options.self]  UUID of the adventure in the new module, for links to the adventure itself
   * @returns {Promise<object>}
   */
  async rewrite(map, { self = null } = {}) {
    const resolve = ({ collection, id }) => {
      if ( this.#isSelf(collection, id) ) return self;
      return (collection && this.links.get(`${collection}.${id}`)) || null;
    };
    const change = this.links.size || (this.pack && self);
    const replace = (str, key) => replacePaths(change ? replaceLinks(str, resolve) : str, key, map);
    const pause = createPauser();
    const out = {};
    for ( const [field, value] of Object.entries(this.source) ) {
      if ( !(field in this.contentFields) ) {
        Object.assign(out, mapStrings({ [field]: value }, replace));
        continue;
      }
      out[field] = [];
      for ( const data of value ?? [] ) {
        out[field].push(mapStrings(data, replace));
        await pause();
      }
    }
    return out;
  }
}
