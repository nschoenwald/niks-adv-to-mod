import { createPauser, documentsOf, factsOf } from "./scan.js";

/**
 * Packing linked compendium entries into the adventure.
 *
 * Entries the adventure links to in the chosen compendiums are added to the adventure as documents of their own. On
 * export, the links are changed from `Compendium.<pack>.<Type>.<id>` to `<Type>.<id>`. Adventure imports keep document
 * ids (`Adventure#importContent` uses `keepId: true`), so the changed links point to the imported copies.
 *
 * Documents of this world that the adventure links to but doesn't contain can be added too. Their links need no
 * change: world documents keep their ids.
 *
 * Links are followed all the way down: entries that added entries link to in the chosen compendiums are added too,
 * round after round, until no new ones turn up. Every entry is added once, so loops end. Links into compendiums that
 * were not chosen stay as they are; the scan of the result lists those compendiums, so the GM can choose them too.
 */

/** Safety limit for entries added in total, against links that pull in a whole compendium chain by chain. */
export const MAX_ENTRIES = 5000;

/** Entries loaded per request. */
const BATCH = 100;

/** Key for world documents in the maps of linked ids. Their ids are stored as `<Type>.<id>`. */
export const WORLD = "@world";

/**
 * Folders from their compendium that packed-in entries keep. Foundry allows 4 levels, and refuses to import more; one is
 * the folder all entries of a compendium are in. Entries further down go into the last folder allowed.
 */
const MAX_FOLDERS = 3;

/** Data options as core's adventure exporter uses them: keep ids, folders and flags; clear ownership and state. */
const DATA_OPTIONS = {
  clearSort: false, clearFolder: false, clearFlags: false, clearSource: false, clearOwnership: true, clearState: true,
  keepId: true
};

/**
 * Document types an adventure can hold, except folders.
 * @returns {string[]}
 */
function contentTypes() {
  return Object.values(CONFIG.Adventure.documentClass.contentFields).map(cls => cls.documentName)
    .filter(t => t !== "Folder");
}

/* -------------------------------------------- */

/**
 * Can entries of this compendium be packed in? Only document types an Adventure can hold, and never compendiums of the
 * game system (SRD content): every GM using the module has the system, so those links keep working, and SRD content
 * is not redistributed.
 * @param {CompendiumCollection} pack
 * @returns {boolean}
 */
export function canPackIn(pack) {
  if ( !pack || (pack.metadata?.packageType === "system") ) return false;
  return contentTypes().includes(pack.documentName);
}

/* -------------------------------------------- */

/**
 * An id that is the same on every export. The folders of packed-in entries need one: with a random id, importing an
 * updated module would create the folders again.
 * @param {string} text
 * @returns {string}  16 letters and digits
 */
export function stableId(text) {
  const chars = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";
  let id = "";
  for ( let part = 0; part < 4; part++ ) {
    let hash = 0x811C9DC5; // FNV-1a
    for ( const c of `${part}|${text}` ) hash = Math.imul(hash ^ c.codePointAt(0), 0x01000193) >>> 0;
    for ( let i = 0; i < 4; i++ ) {
      id += chars[hash % 62];
      hash = Math.floor(hash / 62);
    }
  }
  return id;
}

/* -------------------------------------------- */

/**
 * @typedef {object} PackedEntry
 * @property {string} key        `<collection>.<id>`, or `@world.<Type>.<id>`: what `exclude` takes
 * @property {string} type       Document type
 * @property {string} name
 * @property {boolean} excluded  Linked, but left out as asked
 */

/**
 * @typedef {object} PackInStats
 * @property {number} packed          Entries added
 * @property {number} missing         Linked ids that were not found
 * @property {PackedEntry[]} entries  What was added or left out
 */

/**
 * @typedef {object} PackInResult
 * @property {object} source                    Adventure source with the entries added. Its links are not changed yet
 * @property {Map<string, string>} links        Links to change: `<collection>.<id>` → UUID in the adventure. Pass it to
 *   `new AdventureScan(source, {links})`; the export then changes them
 * @property {Map<string, PackInStats>} stats   Per compendium (WORLD for the world)
 * @property {number} depth                     Rounds of links followed
 * @property {boolean} limited                  Stopped at MAX_ENTRIES; some links were not followed
 */

/**
 * Add the linked entries of the chosen compendiums, and optionally the linked world documents, to the adventure.
 * @param {object} baseSource           Adventure source; not changed. Its documents are shared with the result
 * @param {Set<string>} selected        Compendium collection ids to pack in
 * @param {object} [options]
 * @param {boolean} [options.world=false]      Also add world documents the adventure links to
 * @param {string} [options.worldFolder]       Folder name for added world documents
 * @param {Set<string>} [options.exclude]      Keys of entries to leave out (see PackedEntry). Their links aren't followed
 * @param {function(number, number): void} [options.onProgress]  Sources done, total
 * @param {AbortSignal} [options.signal]
 * @returns {Promise<PackInResult>}
 */
export async function packInLinks(baseSource, selected,
  { world = false, worldFolder = "", exclude = new Set(), onProgress, signal } = {}) {
  const source = { ...baseSource };
  const fields = {};
  const ids = {};
  for ( const [field, cls] of Object.entries(CONFIG.Adventure.documentClass.contentFields) ) {
    fields[cls.documentName] = field;
    source[field] = [...(source[field] ?? [])];
    ids[cls.documentName] = new Set(source[field].map(d => d._id));
  }
  const packable = new Set(contentTypes());
  const packs = new Map([...selected].map(c => [c, game.packs.get(c)]).filter(([, pack]) => canPackIn(pack)));
  const stats = new Map();
  const linked = new Map(); // Every link into the chosen compendiums: `<collection>.<id>` → link
  const tried = new Set();
  const pause = createPauser();
  let done = 0;
  let total = 0;
  let count = 0;
  let depth = 0;
  let limited = false;

  const addFolder = (key, data) => {
    const _id = stableId(`${baseSource._id}|${key}`);
    if ( !ids.Folder.has(_id) ) {
      source.folders.push({ folder: null, sorting: "a", sort: 0, color: null, description: "", ...data, _id, flags: {} });
      ids.Folder.add(_id);
    }
    return _id;
  };

  /**
   * One folder per compendium (and per type for world documents), so added entries are easy to find. In it, entries keep
   * the folders they are in.
   * @param {string} key
   * @param {string} name
   * @param {string} type
   * @param {Document} document
   * @param {Collection<string, Folder>} [folders]  Where the folders of the document are
   * @returns {string}
   */
  const folderFor = (key, name, type, document, folders) => {
    const path = [];
    for ( let id = document._source?.folder; id; ) {
      const folder = folders?.get(id);
      if ( !folder || path.includes(folder) ) break;
      path.unshift(folder);
      id = folder._source.folder;
    }
    let parent = addFolder(key, { name, type });
    for ( const { id, _source: { name, sorting = "a", sort = 0, color = null, description = "" } } of path.slice(0, MAX_FOLDERS) ) {
      parent = addFolder(`${key}|${id}`, { name, type, folder: parent, sorting, sort, color, description });
    }
    return parent;
  };

  const statFor = collection => {
    if ( !stats.has(collection) ) stats.set(collection, { packed: 0, missing: 0, entries: [] });
    return stats.get(collection);
  };

  /**
   * The new links of some documents, by where they lead.
   * @param {{documentName: string, data: object}[]} documents
   * @returns {Promise<Map<string, {key: string, type: string, id: string}[]>>}
   */
  const collect = async documents => {
    const queue = new Map();
    for ( const { documentName, data } of documents ) {
      for ( const { collection, type: linkType, id } of factsOf(data, documentName).links.values() ) {
        const type = collection ? packs.get(collection)?.documentName : linkType;
        if ( collection ? (!type || (linkType && (linkType !== type))) : (!world || !packable.has(type)) ) continue;
        const key = collection ? `${collection}.${id}` : `${WORLD}.${type}.${id}`;
        if ( collection ) linked.set(key, `${type}.${id}`);
        if ( tried.has(key) || ids[type].has(id) ) continue;
        tried.add(key);
        const from = collection ?? WORLD;
        if ( !queue.has(from) ) queue.set(from, []);
        queue.get(from).push({ key, type, id });
      }
      await pause();
      signal?.throwIfAborted();
    }
    return queue;
  };

  /**
   * Leave out what the GM doesn't want, and respect the entry limit.
   * @param {{key: string, type: string, id: string}[]} todo
   * @param {PackInStats} stat
   * @param {function(object): string|undefined} nameOf
   */
  const select = (todo, stat, nameOf) => {
    const rest = [];
    for ( const item of todo ) {
      if ( !exclude.has(item.key) ) rest.push(item);
      else stat.entries.push({ key: item.key, type: item.type, name: nameOf(item) ?? item.id, excluded: true });
    }
    if ( count + rest.length > MAX_ENTRIES ) {
      rest.length = Math.max(0, MAX_ENTRIES - count);
      limited = true;
    }
    count += rest.length;
    return rest;
  };

  let queue = await collect(documentsOf(source));
  while ( queue.size && !limited ) {
    depth++;
    const added = [];
    total += queue.size;
    const add = (stat, { key, type, id }, document, folder) => {
      if ( ids[type].has(id) ) return; // The same id from two sources
      const data = document.toCompendium(null, DATA_OPTIONS);
      data.folder = folder;
      if ( document.pack ) data._stats = { ...data._stats, compendiumSource: document.uuid };
      source[fields[type]].push(data);
      ids[type].add(id);
      added.push({ documentName: type, data });
      stat.packed++;
      stat.entries.push({ key, type, name: document.name, excluded: false });
    };
    for ( const [collection, items] of queue ) {
      const stat = statFor(collection);
      if ( collection === WORLD ) {
        const get = ({ type, id }) => game.collections.get(type)?.get(id);
        for ( const item of select(items, stat, item => get(item)?.name) ) {
          const document = get(item);
          if ( document ) {
            add(stat, item, document,
              folderFor(`${WORLD}.${item.type}`, worldFolder || game.world.title, item.type, document, game.folders));
          }
          else stat.missing++;
          await pause();
        }
      }
      else {
        const pack = packs.get(collection);
        const todo = select(items, stat, item => pack.index?.get(item.id)?.name);
        for ( let i = 0; i < todo.length; i += BATCH ) {
          signal?.throwIfAborted();
          const batch = todo.slice(i, i + BATCH);
          const documents = new Map((await pack.getDocuments({ _id__in: batch.map(b => b.id) })).map(d => [d.id, d]));
          for ( const item of batch ) {
            const document = documents.get(item.id);
            if ( document ) add(stat, item, document, folderFor(collection, pack.title, item.type, document,
              pack.folders));
            else stat.missing++;
            await pause();
          }
        }
      }
      onProgress?.(++done, total);
    }
    queue = await collect(added);
  }

  // Links whose target is now part of the adventure
  const links = new Map();
  for ( const [key, uuid] of linked ) {
    const [type, id] = uuid.split(".");
    if ( ids[type].has(id) ) links.set(key, uuid);
  }
  return { source, links, stats, depth, limited };
}
