import { CONCURRENCY, MODULE_ID } from "./constants.js";
import { isRemote, moveReference, replaceReferences } from "./parser.js";
import { destFor, runPool, toUrl } from "./scan.js";
import ZipWriter, { SourceError, concatBytes } from "./zip.js";

/**
 * @typedef {object} ExportOptions
 * @property {string} id            Id of the new module
 * @property {string} title
 * @property {string} version
 * @property {string} [author]
 * @property {string} [url]
 * @property {string} [description]
 * @property {{id: string, level: "requires"|"recommends"|"none"}[]} dependencies
 */

/**
 * @typedef {object} ExportResult
 * @property {number} files       Asset files written
 * @property {number} bytes       Asset bytes written
 * @property {{src: string, error: string}[]} failures  Files that could not be downloaded; their paths stay unchanged
 * @property {string[]} required  Modules listed as required after all, because copying their files failed
 * @property {boolean} streamed   Written straight to disk (true) or downloaded at the end
 */

const encoder = new TextEncoder();

/* -------------------------------------------- */

/**
 * @typedef {object} PlannedFile
 * @property {string} src   Normalized path or URL
 * @property {string} path  Path in the new module
 * @property {Map<string, string>} [names]  Names of other files to change in it: as written → new
 */

/**
 * Decide which files go where, before anything is downloaded.
 * Every source folder gets a folder of its own in the module. So two files never end up at the same path, and a token
 * wildcard never matches files that came from another folder.
 * @param {AdventureScan} scan
 * @param {string} moduleId
 * @returns {{plan: {entry: object, target: string, files: PlannedFile[]}[], files: PlannedFile[],
 *   map: Map<string, string>}}  What happens to each asset, every file once, and the new path of each asset
 */
export function planAssets(scan, moduleId) {
  /** @type {Map<string, string>} Folder in the module (lower case, as macOS and Windows compare) → source folder */
  const owners = new Map();
  /** @type {Map<string, string>} Source folder → folder in the module */
  const folders = new Map();
  /** @type {Map<string, PlannedFile>} */
  const files = new Map();
  const used = new Set();

  const split = path => {
    const i = path.lastIndexOf("/");
    return [path.slice(0, Math.max(i, 0)), path.slice(i + 1)];
  };
  const folderFor = (from, folder) => {
    if ( folders.has(from) ) return folders.get(from);
    let candidate = folder;
    for ( let n = 1; owners.has(candidate.toLowerCase()); n++ ) {
      candidate = folder === "assets" ? `assets/files-${n}` : `${folder}-${n}`;
    }
    owners.set(candidate.toLowerCase(), from);
    folders.set(from, candidate);
    return candidate;
  };
  const sourceFolder = key => split(isRemote(key) ? key.replace(/\?.*$/, "") : key)[0];

  /** Files already in the new module's own folder (packing a module's adventure again) keep their path. */
  const isOwn = entry => (entry.kind === "module") && (entry.packageId === moduleId) && !isRemote(entry.key);
  const ownPath = key => key.split("/").slice(2).join("/");

  const add = (src, own, wantedFolder = null) => {
    if ( files.has(src) ) return files.get(src);
    let path = ownPath(src);
    if ( !own ) {
      const [folder, name] = split(`assets/${destFor(src)}`);
      path = uniquePath(`${folderFor(sourceFolder(src), wantedFolder ?? folder)}/${name}`, used);
    }
    used.add(path.toLowerCase());
    const file = { src, path };
    files.set(src, file);
    return file;
  };

  const entries = scan.entries.filter(entry => (isOwn(entry) || entry.include) && (entry.status !== "missing")
    && (!entry.wildcard || entry.files?.length));
  // The module's own folders are fixed, so they are taken first.
  for ( const entry of entries.filter(isOwn) ) {
    const from = sourceFolder(entry.key);
    folders.set(from, ownPath(from));
    owners.set(ownPath(from).toLowerCase(), from);
  }

  const plan = [];
  const map = new Map();
  // Then models and sprite sheets: the files they load have to stay in the same place next to them.
  const rank = entry => isOwn(entry) ? 2 : (entry.companions.length ? 1 : 0);
  for ( const entry of entries.sort((a, b) => rank(b) - rank(a)) ) {
    const own = isOwn(entry);
    const item = { entry, files: (entry.wildcard ? entry.files : [entry.key]).map(src => add(src, own)) };
    let path = item.files[0].path;
    const from = split(`assets/${destFor(entry.key)}`)[0];
    for ( const src of entry.companions ) {
      const folder = split(`assets/${destFor(src)}`)[0];
      const below = (folder === from) || folder.startsWith(`${from}/`);
      add(src, own, below ? split(path)[0] + folder.slice(from.length) : null);
    }
    if ( entry.wildcard ) {
      const pattern = own ? ownPath(entry.key) : destFor(entry.key, { wildcard: true });
      path = `${split(path)[0]}/${split(pattern)[1]}`;
    }
    item.target = `modules/${moduleId}/${path}`;
    map.set(entry.key, item.target);
    plan.push(item);
  }

  // Copied files can have a new name or folder. Models and sprite sheets that load them have to know.
  for ( const { entry } of plan ) {
    for ( const [key, references] of entry.references ) {
      const file = files.get(key);
      for ( const { ref, path } of file ? references : [] ) {
        const target = files.get(path);
        const name = target ? moveReference(ref, file.path, target.path) : null;
        if ( name !== null ) (file.names ??= new Map()).set(ref, name);
      }
    }
  }
  return { plan, files: [...files.values()], map };
}

/**
 * Add "-1", "-2"… before the extension until the path is unused. Compared case-insensitively, as on macOS and
 * Windows.
 * @param {string} path
 * @param {Set<string>} used
 * @returns {string}
 */
function uniquePath(path, used) {
  let candidate = path;
  for ( let n = 1; used.has(candidate.toLowerCase()); n++ ) {
    candidate = path.replace(/(\.[^./]+)?$/, ext => `-${n}${ext}`);
  }
  return candidate;
}

/* -------------------------------------------- */

/** Files up to this size are downloaded in parallel. Larger ones go to the ZIP while they are downloaded. */
const STREAM_FROM = 8 * (1024 ** 2);

/**
 * @param {string} src  Normalized path or URL
 * @param {AbortSignal} [signal]
 * @returns {Promise<{reader: ReadableStreamDefaultReader<Uint8Array>, size: number|null}>}
 */
async function openDownload(src, signal) {
  const response = await fetch(toUrl(src), { signal });
  if ( !response.ok ) throw new Error(`${response.status} ${response.statusText}`.trim());
  // With an encoding, Content-Length is the compressed size
  const length = response.headers.get("content-encoding") ? null : response.headers.get("content-length");
  return { reader: response.body.getReader(), size: length ? Number(length) : null };
}

/**
 * Downloads files into a ZIP: small ones in parallel, large ones one at a time and in chunks. Writes never overlap.
 * @param {ZipWriter} zip
 * @param {AbortSignal} [signal]
 * @returns {function(PlannedFile, string): Promise<number>}  Takes the file and its path in the ZIP, resolves to the
 *   size. Rejects with a SourceError if the download failed; any other error is the target's (disk full…)
 */
function createDownloader(zip, signal) {
  let queue = Promise.resolve();
  let waiting = 0;
  const locked = async task => {
    waiting++;
    const run = queue.then(() => {
      signal?.throwIfAborted();
      return task();
    });
    queue = run.catch(() => {});
    try { return await run; } finally { waiting--; }
  };

  return async ({ src, names }, path) => {
    let reader;
    let size;
    const chunks = [];
    let bytes = 0;
    let done = false;
    try {
      ({ reader, size } = await openDownload(src, signal));
      while ( !done && (names || !zip.canStream || (bytes <= STREAM_FROM)) ) {
        const result = await reader.read();
        done = result.done;
        if ( done ) break;
        chunks.push(result.value);
        bytes += result.value.length;
      }
    } catch(err) {
      throw new SourceError(err.message, { cause: err });
    }
    if ( done ) {
      let data = concatBytes(chunks);
      if ( names ) data = replaceReferences(data, path, names);
      await locked(() => zip.addFile(path, data));
      return data.length;
    }
    // Another file is being written: a server may give up on a download that isn't read, so start it again in its turn.
    const restart = waiting > 0;
    if ( restart ) {
      chunks.length = 0;
      reader.cancel().catch(() => {});
    }
    return locked(() => zip.addStream(path, (async function*() {
      if ( restart ) ({ reader } = await openDownload(src, signal));
      while ( chunks.length ) yield chunks.shift();
      for ( ;; ) {
        const result = await reader.read();
        if ( result.done ) return;
        yield result.value;
      }
    })(), { size }));
  };
}

/* -------------------------------------------- */

/**
 * Pack the adventure into a module ZIP.
 * @param {AdventureScan} scan
 * @param {ExportOptions} options
 * @param {import("./zip.js").ZipSink & {streamed: boolean}} sink
 * @param {function(number, number): void} [onProgress]
 * @param {object} [config]
 * @param {AbortSignal} [config.signal]  Cancels the export; it then rejects with an AbortError
 * @returns {Promise<ExportResult>}
 */
export async function exportModule(scan, options, sink, onProgress, { signal } = {}) {
  const zip = new ZipWriter(sink);
  const root = `${options.id}/`;
  const { plan, files: planned, map } = planAssets(scan, options.id);

  // Assets first: paths of files that fail to download stay as they were in the adventure.
  const failures = [];
  const failed = new Set();
  let done = 0;
  let bytes = 0;
  const download = createDownloader(zip, signal);
  await runPool(planned, CONCURRENCY, async file => {
    signal?.throwIfAborted();
    try {
      const size = await download(file, root + file.path);
      bytes += size; // Not `bytes += await …`: that would lose what other downloads added in the meantime
    } catch(err) {
      signal?.throwIfAborted();
      if ( !(err instanceof SourceError) ) throw err; // The target failed (disk full…): end the export
      failures.push({ src: file.src, error: err.message });
      failed.add(file);
    }
    onProgress?.(++done, planned.length);
  });
  signal?.throwIfAborted();

  // An asset without any file in the ZIP keeps its path. If that leads into a module, the module is needed after all.
  const levels = new Map(options.dependencies.map(d => [d.id, d.level]));
  const required = new Set();
  for ( const { entry, files } of plan ) {
    if ( files.some(f => !failed.has(f)) ) continue;
    map.delete(entry.key);
    if ( (entry.kind !== "module") || (entry.packageId === options.id) ) continue;
    if ( levels.get(entry.packageId) !== "requires" ) required.add(entry.packageId);
    levels.set(entry.packageId, "requires");
  }
  const dependencies = [...levels].map(([id, level]) => ({ id, level }));

  const packName = "adventure";
  const adventure = await scan.rewrite(map, { self: `Compendium.${options.id}.${packName}.Adventure.${scan.source._id}` });
  adventure.folder = null;
  adventure._stats = { ...adventure._stats, compendiumSource: null, duplicateSource: null };
  // A new folder for every export. If the module is extracted over an older version, Foundry would otherwise find the
  // database it made from the old file and ignore the new one. The pack name stays, so links to the adventure do too.
  const packPath = `packs/${packName}-${new Date().toISOString().slice(0, 19).replace(/\D/g, "")}`;
  const manifest = buildManifest(scan, { ...options, dependencies }, { name: packName, path: packPath }, adventure.img);
  const fonts = scan.exportFonts(map);
  const hasFonts = Object.keys(fonts).length > 0;
  if ( hasFonts ) manifest.esmodules = [FONTS_SCRIPT];

  signal?.throwIfAborted();
  if ( hasFonts ) {
    await zip.addFile(root + FONTS_SCRIPT, encoder.encode(buildFontsScript(fonts)), { compress: true });
  }
  await zip.addFile(`${root}${packPath}.db`, encoder.encode(`${JSON.stringify(adventure)}\n`), { compress: true });
  await zip.addFile(`${root}module.json`, encoder.encode(`${JSON.stringify(manifest, null, 2)}\n`), { compress: true });
  await zip.addFile(`${root}README.md`, encoder.encode(buildReadme(manifest, options)), { compress: true });
  signal?.throwIfAborted();
  await zip.finish();
  return { files: planned.length - failed.size, bytes, failures, required: [...required], streamed: sink.streamed };
}

/* -------------------------------------------- */

/**
 * The module.json of the new module.
 * The adventure is shipped as a NeDB file (`packs/<folder>.db`, one JSON line). Foundry converts it to LevelDB the
 * first time the pack is opened (`ServerDocumentMixin._migrateNEDBToLevelDB`), so no database has to be built in the
 * browser.
 * @param {AdventureScan} scan
 * @param {ExportOptions} options
 * @param {{name: string, path: string}} pack
 * @param {string} [cover]  The adventure image, already rewritten
 * @returns {object}
 */
function buildManifest(scan, options, pack, cover) {
  const requires = [];
  const recommends = [];
  for ( const { id, level } of options.dependencies ) {
    if ( (id === options.id) || (level === "none") ) continue;
    const module = game.modules.get(id);
    const relation = { id, type: "module" };
    if ( module?.manifest ) relation.manifest = module.manifest;
    (level === "requires" ? requires : recommends).push(relation);
  }

  // Documents saved by a newer Foundry or system version can't be loaded by an older one.
  const core = scan.coreVersion ?? game.version;
  const system = scan.systemVersion ?? game.system.version;

  const manifest = {
    id: options.id,
    title: options.title,
    description: options.description || "",
    version: options.version,
    compatibility: { minimum: core, verified: game.version },
    authors: options.author ? [{ name: options.author }] : [],
    relationships: {
      systems: [{ id: game.system.id, type: "system", compatibility: { minimum: system } }],
      requires,
      recommends
    },
    packs: [{
      name: pack.name,
      label: options.title,
      path: pack.path,
      type: "Adventure",
      system: game.system.id,
      ownership: { PLAYER: "OBSERVER", ASSISTANT: "OWNER" }
    }],
    flags: {
      [MODULE_ID]: { version: game.modules.get(MODULE_ID)?.version ?? null, packedAt: new Date().toISOString() }
    }
  };
  if ( options.url ) manifest.url = options.url;
  if ( cover && !isRemote(cover) ) manifest.media = [{ type: "cover", url: cover }];
  return manifest;
}

/* -------------------------------------------- */

const FONTS_SCRIPT = "scripts/fonts.js";

/**
 * The only code in the new module: Foundry learns about fonts from CONFIG, which a manifest can't change.
 * @param {Record<string, {editor: boolean, fonts: object[]}>} fonts
 * @returns {string}
 */
function buildFontsScript(fonts) {
  return `// Fonts the adventure uses
const fonts = ${JSON.stringify(fonts, null, 2)};

Hooks.once("init", () => {
  for ( const [family, definition] of Object.entries(fonts) ) {
    const target = CONFIG.fontDefinitions[family] ??= { editor: definition.editor, fonts: [] };
    target.fonts.push(...definition.fonts);
  }
});
`;
}

/* -------------------------------------------- */

/**
 * A README for the people who receive the module. English, since it goes to other GMs.
 * @param {object} manifest
 * @param {ExportOptions} options
 * @returns {string}
 */
function buildReadme(manifest, options) {
  const system = manifest.relationships.systems[0];
  const lines = [`# ${manifest.title}`, ""];
  if ( options.description ) lines.push(options.description, "");
  if ( options.author ) lines.push(`By ${options.author}. Version ${manifest.version}.`, "");
  lines.push(
    "## Installation", "",
    `1. Extract this ZIP into the \`modules\` folder of your Foundry VTT user data, so that you get \`Data/modules/${manifest.id}/module.json\`.`,
    "   On a hosting service, use its upload or import feature for modules.",
    "2. Restart Foundry or return to Setup, launch your world, and enable the module in **Manage Modules**.",
    `3. Open the compendium **${manifest.packs[0].label}** and import the adventure.`,
    "",
    `To update, delete the old \`${manifest.id}\` folder first, then follow the same steps. Importing the adventure again updates the documents it created.`,
    "",
    "## Requirements", "",
    `- Foundry VTT ${manifest.compatibility.minimum} or newer`,
    `- Game system: ${game.system.title} (\`${system.id}\`) ${system.compatibility.minimum} or newer`
  );
  for ( const rel of manifest.relationships.requires ) {
    lines.push(`- Module: ${game.modules.get(rel.id)?.title ?? rel.id} (\`${rel.id}\`)`);
  }
  if ( manifest.esmodules ) {
    lines.push("", "The module also brings the fonts of the adventure. Keep it enabled after the import, or they won't show.");
  }
  if ( manifest.relationships.recommends.length ) {
    lines.push("", "Recommended:", "");
    for ( const rel of manifest.relationships.recommends ) {
      lines.push(`- ${game.modules.get(rel.id)?.title ?? rel.id} (\`${rel.id}\`)`);
    }
  }
  lines.push("", "---", "", `Packed with Nik's Adventure to Module.`, "");
  return lines.join("\n");
}
