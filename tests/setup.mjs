/* global Buffer, Response */
import { crc32, inflateRawSync } from "node:zlib";

/**
 * Just enough of Foundry to run the module's scan, packing and export in Node. Import this first.
 */

const cls = documentName => ({ documentName, metadata: { label: `DOCUMENT.${documentName}` } });
const contentFields = {
  actors: cls("Actor"), combats: cls("Combat"), items: cls("Item"), journal: cls("JournalEntry"), scenes: cls("Scene"),
  tables: cls("RollTable"), macros: cls("Macro"), cards: cls("Cards"), playlists: cls("Playlist"),
  folders: cls("Folder")
};
const exts = list => Object.fromEntries(list.split(" ").map(e => [e, `x/${e}`]));

globalThis.window = { location: { origin: "https://gm.example", protocol: "https:" } };
globalThis.CONST = {
  IMAGE_FILE_EXTENSIONS: exts("apng avif bmp gif jpeg jpg png svg tiff webp"), AUDIO_FILE_EXTENSIONS: exts("mp3 ogg"),
  VIDEO_FILE_EXTENSIONS: exts("mp4 webm"), FONT_FILE_EXTENSIONS: exts("ttf"), TEXTURE_FILE_EXTENSIONS: exts("basis"),
  GRAPHICS_FILE_EXTENSIONS: exts("fbx glb gltf mtl obj")
};
globalThis.CONFIG = { Adventure: { documentClass: { contentFields } }, fontDefinitions: {} };

const settings = { "core.fonts": {} };

/** Replace the fonts from Foundry's font settings. */
export function setFonts(fonts) {
  settings["core.fonts"] = fonts;
}

/** What the fake server holds. `user` and `core` are file paths, `web` maps URLs to a status. */
export const server = { user: new Set(), core: new Set(), web: new Map(), s3: [], requests: [], responses: new Map() };

const inFolder = (files, folder) => [...files].filter(f => f.slice(0, Math.max(f.lastIndexOf("/"), 0)) === folder);

const FilePicker = {
  matchS3URL: url => /^https:\/\/(?<bucket>[^.]+)\.s3\.example\/(?<key>.*)/.exec(url),
  async browse(source, target, { wildcard = false } = {}) {
    target = decodeURIComponent(target);
    if ( source === "s3" ) return { files: server.s3 };
    const files = source === "public" ? server.core : server.user;
    const i = target.lastIndexOf("/");
    const folder = wildcard ? target.slice(0, i) : target;
    if ( ![...files].some(f => f.startsWith(`${folder}/`)) ) throw new Error(`Directory ${folder} does not exist`);
    const glob = wildcard && new RegExp(`^${target.slice(i + 1).replace(/[.+^$()|[\]\\]/g, "\\$&").replaceAll("*", ".*")
      .replaceAll("?", ".").replace(/\{([^}]*)\}/g, (m, list) => `(?:${list.replaceAll(",", "|")})`)}$`);
    return { files: inFolder(files, folder).filter(f => !glob || glob.test(f.split("/").pop()))
      .map(f => f.split("/").map(encodeURIComponent).join("/")) };
  }
};

globalThis.fetch = async (url, { signal, method } = {}) => {
  signal?.throwIfAborted();
  server.requests.push(url);
  let status = server.web.get(url);
  if ( !status ) {
    const path = decodeURIComponent(url.slice(1));
    status = (server.user.has(path) || server.core.has(path)) ? 200 : 404;
  }
  // A response of its own for large files: () => Response
  const custom = server.responses.get(decodeURIComponent(url.slice(1)));
  if ( custom && (method !== "HEAD") ) return custom();
  const body = new TextEncoder().encode(`content of ${url}`);
  return new Response(status === 200 ? body : null, { status, headers: { "content-length": String(body.length) } });
};

globalThis.foundry = {
  utils: {
    getRoute: path => `/${path}`,
    isNewerVersion: (a, b) => String(a).localeCompare(String(b), "en", { numeric: true }) > 0,
    fromUuidSync: () => null
  },
  applications: { apps: { FilePicker: { implementation: FilePicker } } }
};

const module = (title, more) => ({ title, active: true, ...more });
globalThis.game = {
  i18n: { localize: key => key, format: key => key },
  modules: new Map([["premium", module("Premium")], ["submod", module("Submod")], ["niks-adv-to-mod", module("Packer")]]),
  settings: {
    get: (scope, key) => settings[`${scope}.${key}`],
    set: async (scope, key, value) => { settings[`${scope}.${key}`] = JSON.parse(JSON.stringify(value)); }
  },
  packs: new Map(), collections: new Map(), system: { id: "dnd5e", title: "D&D", version: "6.1.2" }, version: "14.371",
  world: { title: "World" }
};

/** A 16 character id. */
export const id = name => name.padEnd(16, "0");

const toDocument = (data, uuid, pack) => ({
  id: data._id, name: data.name, uuid, pack, _source: data, toCompendium: () => structuredClone(data)
});

const toFolders = list => new Map(list.map(f => [f._id, { id: f._id, _source: f }]));

/** Replace the documents of the world, and its folders. */
export function setWorld(documents, folders = []) {
  game.folders = toFolders(folders);
  game.collections = new Map(Object.entries(documents).map(([type, list]) =>
    [type, new Map(list.map(d => [d._id, toDocument(d, `${type}.${d._id}`, null)]))]));
}

/** Replace the compendiums: collection → {type, owner, entries, folders}. */
export function setPacks(packs) {
  game.packs = new Map(Object.entries(packs).map(([collection, { type, owner, entries, folders = [] }]) => {
    const documents = new Map(entries.map(d =>
      [d._id, toDocument(d, `Compendium.${collection}.${type}.${d._id}`, collection)]));
    return [collection, {
      documentName: type, title: collection, index: documents, folders: toFolders(folders),
      metadata: { packageType: owner, packageName: collection.split(".")[0] },
      getDocuments: async ({ _id__in }) => _id__in.map(i => documents.get(i)).filter(Boolean)
    }];
  }));
}

export function setFiles({ user = [], core = [], web = {}, s3 = [], responses = {} } = {}) {
  Object.assign(server, { user: new Set(user), core: new Set(core), web: new Map(Object.entries(web)), s3,
    requests: [], responses: new Map(Object.entries(responses)) });
}

/** A save target that keeps the ZIP, and the files in it. `seekable`: it can go back, as a file on disk can. */
export function memorySink({ seekable = true } = {}) {
  let zip = Buffer.alloc(0);
  let length = 0;
  return {
    streamed: true, closed: false, largestWrite: 0,
    async write(bytes) {
      if ( length + bytes.length > zip.length ) {
        const larger = Buffer.alloc((length + bytes.length) * 2);
        zip.copy(larger);
        zip = larger;
      }
      zip.set(bytes, length);
      length += bytes.length;
      this.largestWrite = Math.max(this.largestWrite, bytes.length);
    },
    ...(seekable ? {
      async patch(position, bytes) { zip.set(bytes, position); },
      async truncate(size) { length = size; }
    } : {}),
    async close() { this.closed = true; },
    bytes: () => zip.subarray(0, length),
    /** The files, as buffers. Checks that the headers in front of the files agree with the directory. */
    buffers() {
      const data = this.bytes();
      const end = data.lastIndexOf(Buffer.from([0x50, 0x4b, 5, 6]));
      const files = {};
      for ( let i = 0, at = data.readUInt32LE(end + 16); i < data.readUInt16LE(end + 10); i++ ) {
        const [method, crc, size, name, extra, offset] = [data.readUInt16LE(at + 10), data.readUInt32LE(at + 16),
          data.readUInt32LE(at + 20), data.readUInt16LE(at + 28), data.readUInt16LE(at + 30), data.readUInt32LE(at + 42)];
        const path = data.toString("utf8", at + 46, at + 46 + name);
        const localExtra = data.readUInt16LE(offset + 28);
        const start = offset + 30 + data.readUInt16LE(offset + 26) + localExtra;
        const localSize = localExtra ? Number(data.readBigUInt64LE(start - 8)) : data.readUInt32LE(offset + 18);
        if ( (data.readUInt32LE(offset + 14) !== crc) || (localSize !== size) ) throw new Error(`Header of ${path}`);
        const content = data.subarray(start, start + size);
        files[path] = method ? inflateRawSync(content) : content;
        if ( crc32(files[path]) !== crc ) throw new Error(`CRC of ${path}`);
        at += 46 + name + extra;
      }
      return files;
    },
    files() {
      return Object.fromEntries(Object.entries(this.buffers()).map(([path, data]) => [path, data.toString("utf8")]));
    }
  };
}
