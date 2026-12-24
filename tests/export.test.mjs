/* global Buffer, ReadableStream, Response */
import { id, memorySink, server, setFiles, setFonts, setPacks, setWorld } from "./setup.mjs";
import assert from "node:assert/strict";
import test, { beforeEach } from "node:test";
import AdventureScan, { destFor } from "../scripts/scan.js";
import { exportModule, planAssets } from "../scripts/export.js";
import { WORLD, packInLinks } from "../scripts/link-pack.js";
import { nextVersion, recall, remember } from "../scripts/memory.js";

const A = id("A");
const B = id("B");
const ADV = id("Adventure");

beforeEach(() => {
  setFiles();
  setPacks({});
  setWorld({});
  setFonts({});
  CONFIG.fontDefinitions = {};
});

async function scanOf(source, options) {
  const scan = new AdventureScan({ _id: ADV, name: "Test", ...source }, options);
  await scan.collect();
  await scan.check();
  return scan;
}

async function exportOf(scan, dependencies = [], sink = memorySink()) {
  const result = await exportModule(scan, { id: "mod", title: "Mod", version: "1.0.0", dependencies }, sink);
  const files = sink.files();
  const manifest = JSON.parse(files["mod/module.json"]);
  return { sink, result, files, manifest, adventure: JSON.parse(files[`mod/${manifest.packs[0].path}.db`]) };
}

/** Every path in the adventure that leads into the new module must be a file in the ZIP. */
function assertPathExists(files, path) {
  const name = decodeURIComponent(path).replace(/^modules\//, "");
  assert.ok(name in files, `${name} is not in the ZIP: ${Object.keys(files).join(", ")}`);
}

test("files with special characters are copied and still found afterwards", async () => {
  const names = ["A, B & C.webp", "Tavern (night).webp", "Dragon's Lair.webp", "Room #1.webp", "100% done.webp", "Why?.webp"];
  setFiles({ user: names.map(n => `worlds/w/maps/${n}`) });
  const written = names.map(n => `worlds/w/maps/${encodeURIComponent(n).replaceAll("'", "%27")}`);
  const scan = await scanOf({ scenes: written.map((src, i) => ({ _id: id(`S${i}`), background: { src } })),
    journal: [{ _id: A, pages: [{ text: { content: written.map(w => `<img src="${w}">`).join("") } }] }] });
  assert.deepEqual(scan.entries.map(e => e.status), names.map(() => "ok"));
  const { files, adventure, result } = await exportOf(scan);
  assert.equal(result.files, names.length);
  for ( const s of adventure.scenes ) assertPathExists(files, s.background.src);
  const images = [...adventure.journal[0].pages[0].text.content.matchAll(/src="([^"]+)"/g)];
  assert.equal(images.length, names.length);
  for ( const [, src] of images ) assertPathExists(files, src);
});

test("own files in folders named like Foundry's are copied, Foundry's are not", async () => {
  setFiles({ user: ["sounds/battle.ogg", "icons/own/x.webp"], core: ["sounds/lock.wav", "sounds/dice.ogg", "icons/svg/a.svg"] });
  const scan = await scanOf({ playlists: [{ _id: A, sounds: ["sounds/battle.ogg", "sounds/dice.ogg", "icons/own/x.webp",
    "icons/svg/a.svg", "icons/gone.webp"].map(path => ({ path })) }] });
  assert.deepEqual(scan.entries.map(e => [e.kind, e.include, e.status]), [["data", true, "ok"], ["core", false, "ok"],
    ["data", true, "ok"], ["core", false, "ok"], ["core", false, "missing"]]);
});

test("if the host doesn't list Foundry's files, they count as Foundry's", async () => {
  setFiles({ user: ["icons/a.webp"] });
  const scan = await scanOf({ img: "icons/a.webp" });
  assert.equal(scan.entries[0].kind, "core");
});

test("files from different folders never share a path", async () => {
  setFiles({ user: ["worlds/w/tokens/gob/a.webp", "tokens/gob/a.webp", "tokens/gob/b.webp", "a.webp", "worlds/w/a.webp"] });
  const scan = await scanOf({ actors: [{ _id: A, prototypeToken: { texture: { src: "worlds/w/tokens/gob/*" } } },
    { _id: B, img: "tokens/gob/a.webp", x: "tokens/gob/b.webp", y: "a.webp", z: "worlds/w/a.webp" }] });
  const { files, plan } = planAssets(scan, "mod");
  assert.equal(new Set(files.map(f => f.path.toLowerCase())).size, 5);
  const folder = plan[0].target.replace("modules/mod/", "").replace("*", "");
  assert.deepEqual(files.filter(f => f.path.startsWith(folder)).map(f => f.src), ["worlds/w/tokens/gob/a.webp"]);
  const { adventure, files: zip } = await exportOf(scan);
  assert.equal(zip[adventure.actors[1].img.replace("modules/", "")], "content of /tokens/gob/a.webp");
});

test("files already in the module's own folder keep their path", async () => {
  setFiles({ user: ["modules/mod/assets/maps/a.webp", "worlds/w/maps/a.webp"] });
  const scan = await scanOf({ img: "worlds/w/maps/a.webp", x: "modules/mod/assets/maps/a.webp" });
  const { adventure } = await exportOf(scan);
  assert.equal(adventure.x, "modules/mod/assets/maps/a.webp");
  assert.equal(adventure.img, "modules/mod/assets/maps-1/a.webp");
});

test("failed downloads keep their path and make the module required again", async () => {
  setFiles({ user: ["modules/premium/a.webp", "tokens/z/a.webp"] });
  const scan = await scanOf({ img: "modules/premium/a.webp", actors: [{ _id: A, texture: { src: "tokens/z/*.webp" } }] });
  for ( const e of scan.entries ) e.include = true;
  setFiles();
  const { adventure, result, manifest } = await exportOf(scan, [{ id: "premium", level: "none" }]);
  assert.equal(adventure.img, "modules/premium/a.webp");
  assert.equal(adventure.actors[0].texture.src, "tokens/z/*.webp");
  assert.equal(result.failures.length, 2);
  assert.deepEqual(result.required, ["premium"]);
  assert.deepEqual(manifest.relationships.requires.map(r => r.id), ["premium"]);
});

test("web files: refused checks, signed links, names", async () => {
  const signed = "https://b.s3.example/a.webp?sig=1";
  setFiles({ web: { [signed]: 403, "https://b.s3.example/gone.webp": 404 } });
  const scan = await scanOf({ img: signed, x: "https://b.s3.example/gone.webp" });
  assert.deepEqual(scan.entries.map(e => e.status), ["unchecked", "missing"]);
  server.web.set(signed, 200);
  const { adventure } = await exportOf(scan);
  assert.equal(server.requests.at(-1), signed);
  assert.equal(adventure.img, "modules/mod/assets/remote/b.s3.example/a.webp");
  assert.equal(destFor("https://e.example/..%2f..%2fx.webp"), "remote/e.example/x.webp");
  assert.equal(destFor("https://e.example/img.php?f=a.webp"), "remote/e.example/img.php.webp");
});

test("dependencies: embeds, document types, flags, provenance", async () => {
  const link = `Compendium.premium.content.Actor.${A}`;
  setPacks({ "premium.content": { type: "Actor", owner: "module", entries: [] } });
  const reasons = async source => Object.fromEntries([...(await scanOf(source)).dependencies].map(([k, d]) => [k, [...d.reasons]]));
  assert.deepEqual(await reasons({ description: `<p>@Embed[${link} inline]</p>` }), { premium: ["compendium"] });
  assert.deepEqual(await reasons({ journal: [{ _id: A, pages: [{ _id: B, type: "submod.quest" }] }] }), { submod: ["types"] });
  assert.deepEqual(await reasons({ actors: [{ _id: A, items: [{ flags: { dnd5e: { sourceId: link } } }] }] }), {});
  assert.deepEqual(await reasons({ actors: [{ _id: A, flags: { submod: { a: 1 }, unknown: {} } }] }), { submod: ["flags"] });
});

test("packing in follows links, ends loops, and changes links on export", async () => {
  const J = n => `Compendium.world.lore.JournalEntry.${id(n)}`;
  setPacks({ "world.lore": { type: "JournalEntry", owner: "world", entries: [
    { _id: id("J1"), name: "One", text: `@UUID[${J("J2")}] @UUID[Actor.${A}]` }, { _id: id("J2"), name: "Two", text: `@Embed[${J("J1")}]` },
    { _id: id("J3"), name: "Not linked" }] } });
  setWorld({ Actor: [{ _id: A, name: "Boss" }, { _id: B, name: "Player Character" }] });
  const source = { _id: ADV, name: "Test", description: `@UUID[${J("J1")}.JournalEntryPage.${id("P")}] @UUID[${J("Gone")}]`,
    scenes: [{ _id: id("S"), tokens: [{ actorId: A, delta: { effects: [{ origin: `Actor.${B}` }] } }] }] };
  const before = structuredClone(source);
  const packed = await packInLinks(source, new Set(["world.lore"]), { world: true, worldFolder: "Linked" });
  assert.deepEqual(source, before, "the adventure isn't changed");
  assert.deepEqual(packed.source.journal.map(j => j.name), ["One", "Two"]);
  assert.deepEqual(packed.source.actors.map(a => a.name), ["Boss"], "an effect's origin isn't followed");
  assert.equal(packed.stats.get("world.lore").missing, 1);

  const scan = await scanOf(packed.source, { links: packed.links });
  assert.deepEqual([...scan.issues.values()].map(i => i.uuid), [J("Gone")]);
  const { adventure } = await exportOf(scan);
  assert.equal(adventure.description, `@UUID[JournalEntry.${id("J1")}.JournalEntryPage.${id("P")}] @UUID[${J("Gone")}]`);
  assert.equal(adventure.journal[1].text, `@Embed[JournalEntry.${id("J1")}]`);
  assert.equal(adventure.journal[0]._stats.compendiumSource, J("J1"), "where it came from is kept");

  const again = await packInLinks(source, new Set(["world.lore"]), { world: true });
  assert.deepEqual(again.source.folders.map(f => f._id), packed.source.folders.map(f => f._id), "same folders every time");
  assert.equal(new Set(packed.source.folders.map(f => f._id)).size, 2);
  for ( const f of packed.source.folders ) assert.match(f._id, /^[a-zA-Z0-9]{16}$/);
});

test("entries can be left out", async () => {
  setWorld({ Actor: [{ _id: A, name: "Boss", bio: `@UUID[Actor.${B}]` }, { _id: B, name: "Minion" }] });
  const source = { _id: ADV, name: "Test", description: `@UUID[Actor.${A}]` };
  const { source: out, stats } = await packInLinks(source, new Set(), { world: true, exclude: new Set([`${WORLD}.Actor.${A}`]) });
  assert.deepEqual(out.actors, []);
  assert.deepEqual(stats.get(WORLD).entries, [{ key: `${WORLD}.Actor.${A}`, type: "Actor", name: "Boss", excluded: true }]);
  assert.equal((await scanOf(out)).issues.size, 1);
});

test("system compendiums are never packed in", async () => {
  const link = `Compendium.dnd5e.monsters.Actor.${A}`;
  setPacks({ "dnd5e.monsters": { type: "Actor", owner: "system", entries: [{ _id: A, name: "Goblin" }] } });
  const { source, links } = await packInLinks({ _id: ADV, name: "T", description: link }, new Set(["dnd5e.monsters"]));
  assert.deepEqual([source.actors, links.size], [[], 0]);
});

test("every export gets its own database folder, under the same name", async () => {
  const { manifest, files } = await exportOf(await scanOf({}));
  assert.equal(manifest.packs[0].name, "adventure");
  assert.match(manifest.packs[0].path, /^packs\/adventure-\d{14}$/);
  assert.match(files["mod/README.md"], /delete the old `mod` folder/);
});

test("a cancelled export rejects and leaves the file open for the caller to discard", async () => {
  setFiles({ user: ["a.webp"] });
  const sink = memorySink();
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(exportModule(await scanOf({ img: "a.webp" }), { id: "mod", title: "M", version: "1", dependencies: [] },
    sink, null, { signal: controller.signal }), { name: "AbortError" });
  assert.equal(sink.closed, false);
});

const MB = 1024 ** 2;

/** A response with random-looking content, sent in chunks. `failAfter`: the connection breaks after so many bytes. */
function largeResponse(size, { headers = { "content-length": String(size) }, failAfter = Infinity, seed = 1 } = {}) {
  let sent = 0;
  return new Response(new ReadableStream({
    pull(controller) {
      if ( sent >= failAfter ) return controller.error(new Error("connection lost"));
      if ( sent >= size ) return controller.close();
      const chunk = new Uint8Array(Math.min(300_001, size - sent));
      for ( let i = 0; i < chunk.length; i += 97 ) chunk[i] = (sent + i) * seed;
      sent += chunk.length;
      controller.enqueue(chunk);
    }
  }), { headers });
}

const contentOf = async (size, options) => Buffer.from(await largeResponse(size, options).arrayBuffer());

test("large files are streamed: right content, never whole in memory", async () => {
  const responses = {};
  for ( let i = 1; i <= 3; i++ ) responses[`v/big${i}.webm`] = () => largeResponse(20 * MB + i, { seed: i });
  responses["v/unknown.webm"] = () => largeResponse(12 * MB, { headers: {}, seed: 4 });
  responses["v/encoded.webm"] = () => largeResponse(12 * MB, { headers: { "content-length": "5", "content-encoding": "x" }, seed: 5 });
  setFiles({ user: [...Object.keys(responses), "v/small.webp"], responses });
  const scan = await scanOf({ list: server.user.values().toArray() });
  for ( const seekable of [true, false] ) {
    const { sink, result } = await exportOf(scan, [], memorySink({ seekable }));
    assert.equal(result.failures.length, 0);
    const files = sink.buffers();
    for ( let i = 1; i <= 3; i++ ) assert.ok(files[`mod/assets/v/big${i}.webm`].equals(await contentOf(20 * MB + i, { seed: i })));
    assert.ok(files["mod/assets/v/unknown.webm"].equals(await contentOf(12 * MB, { seed: 4 })));
    assert.ok(files["mod/assets/v/encoded.webm"].equals(await contentOf(12 * MB, { seed: 5 })));
    assert.equal(files["mod/assets/v/small.webp"].toString(), "content of /v/small.webp");
    assert.equal(result.bytes, 84 * MB + 6 + files["mod/assets/v/small.webp"].length);
    if ( seekable ) assert.ok(sink.largestWrite < 10 * MB, "written in chunks");
    else assert.ok(sink.largestWrite > 20 * MB, "a target that can't go back gets files whole");
  }
});

test("a download that breaks off leaves no trace in the ZIP", async () => {
  setFiles({ user: ["v/a.webm", "v/b.webm"], responses: {
    "v/a.webm": () => largeResponse(30 * MB, { failAfter: 20 * MB }), "v/b.webm": () => largeResponse(10 * MB)
  } });
  const { sink, result, files, adventure } = await exportOf(await scanOf({ a: "v/a.webm", b: "v/b.webm" }));
  assert.deepEqual(result.failures, [{ src: "v/a.webm", error: "connection lost" }]);
  assert.ok(!("mod/assets/v/a.webm" in files));
  assert.ok(sink.bytes().length < 11 * MB);
  assert.deepEqual([adventure.a, adventure.b], ["v/a.webm", "modules/mod/assets/v/b.webm"]);
});

test("cancelling during a large file, and a full disk, end the export", async () => {
  setFiles({ user: ["v/a.webm"], responses: { "v/a.webm": () => largeResponse(40 * MB) } });
  const scan = await scanOf({ a: "v/a.webm" });
  const run = (sink, signal) => exportModule(scan, { id: "mod", title: "M", version: "1", dependencies: [] }, sink, null, { signal });
  const failing = after => {
    const sink = memorySink();
    const write = sink.write;
    sink.write = async function(bytes) {
      if ( sink.bytes().length > 10 * MB ) after();
      return write.call(sink, bytes);
    };
    return sink;
  };
  await assert.rejects(run(failing(() => { throw new Error("disk full"); })), /disk full/);
  const controller = new AbortController();
  const sink = failing(() => controller.abort());
  await assert.rejects(run(sink, controller.signal), { name: "AbortError" });
  assert.equal(sink.closed, false);
});

test("custom fonts the adventure uses come along", async () => {
  setFiles({ user: ["fonts/My Font.ttf", "fonts/my-bold.ttf", "fonts/unused.ttf", "modules/premium/p.ttf"],
    core: ["fonts/signika.woff2"] });
  setFonts({ "My Font": { editor: true, fonts: [{ urls: ["fonts/My%20Font.ttf"], weight: "400" }, { urls: ["fonts/my-bold.ttf"], weight: "700" }] },
    Unused: { editor: true, fonts: [{ urls: ["fonts/unused.ttf"] }] } });
  CONFIG.fontDefinitions = { Signika: { editor: true, fonts: [{ urls: ["fonts/signika.woff2"] }] },
    Premium: { editor: true, fonts: [{ urls: ["modules/premium/p.ttf"] }] } };
  const scan = await scanOf({ scenes: [{ _id: A, drawings: [{ fontFamily: "Signika" }, { fontFamily: "Premium" }] }],
    journal: [{ _id: B, pages: [{ text: { content: `<span style="font-family: 'my font'">x</span>` } }] }] });
  assert.deepEqual(scan.entries.map(e => [e.key, e.kind, e.include]), [["fonts/My Font.ttf", "data", true],
    ["fonts/my-bold.ttf", "data", true], ["modules/premium/p.ttf", "module", false]]);
  assert.deepEqual([...scan.dependencies.get("premium").reasons], ["assets"]);

  const { files, manifest } = await exportOf(scan);
  assert.deepEqual(manifest.esmodules, ["scripts/fonts.js"]);
  const hooks = [];
  new Function("Hooks", files["mod/scripts/fonts.js"])({ once: (name, fn) => hooks.push(fn) });
  CONFIG.fontDefinitions = { Premium: { editor: true, fonts: [] } };
  hooks[0]();
  assert.deepEqual(CONFIG.fontDefinitions["My Font"], { editor: true, fonts: [
    { urls: ["modules/mod/assets/fonts/My%20Font.ttf"], weight: "400" }, { urls: ["modules/mod/assets/fonts/my-bold.ttf"], weight: "700" }] });
  assert.deepEqual(CONFIG.fontDefinitions.Premium.fonts, [{ urls: ["modules/premium/p.ttf"] }]);
  assertPathExists(files, "modules/mod/assets/fonts/My%20Font.ttf");

  for ( const e of scan.entries ) e.include = false;
  assert.deepEqual(Object.keys(scan.exportFonts(planAssets(scan, "mod").map)), ["Premium"], "files only this server has are left out");
});

test("without custom fonts, the module has no script", async () => {
  assert.equal((await exportOf(await scanOf({ x: "font-family: Arial" }))).manifest.esmodules, undefined);
});

test("Forge: own files are copied, those of the Bazaar are not", async () => {
  const forge = path => `https://assets.forge-vtt.com/${path}`;
  const paths = ["5f0a/maps/a.webp", "bazaar/modules/premium/assets/b.webp", "bazaar/systems/dnd5e/assets/c.webp",
    "bazaar/core/icons/d.webp", "bazaar/worlds/bought/assets/e.webp"].map(forge);
  setFiles({ web: Object.fromEntries(paths.map(p => [p, 200])) });
  const scan = await scanOf({ list: paths });
  assert.deepEqual(scan.entries.map(e => [e.kind, e.include, e.status]), [["storage", true, "ok"], ["module", false, "ok"],
    ["system", false, "ok"], ["core", false, "ok"], ["external", false, "unchecked"]]);
  assert.deepEqual([...scan.dependencies.keys()], ["premium"]);
  scan.entries[1].include = true; // Even if the new module has the same id, these aren't its files
  assert.deepEqual(planAssets(scan, "premium").files.map(f => f.path),
    ["assets/remote/assets.forge-vtt.com/5f0a/maps/a.webp", "assets/remote/assets.forge-vtt.com/bazaar/modules/premium/assets/b.webp"]);
});

test("models and sprite sheets bring their files, which stay next to them", async () => {
  const text = value => () => new Response(typeof value === "string" ? value : JSON.stringify(value));
  const gltf = text({ buffers: [{ uri: "m.bin" }], images: [{ uri: "tex/t.png" }, { uri: "tex/gone.png" }, { uri: "../../modules/premium/x.png" }] });
  setFiles({ user: ["tokens/m.gltf", "tokens/m.bin", "tokens/tex/t.png", "worlds/w/tokens/m.gltf", "worlds/w/tokens/m.bin",
    "worlds/w/tokens/tex/t.png", "modules/premium/x.png", "o/a.obj", "o/a.mtl", "o/a.png", "s/s.json", "s/s.webp"],
  responses: { "tokens/m.gltf": gltf, "worlds/w/tokens/m.gltf": gltf, "o/a.obj": text("mtllib a.mtl"),
    "o/a.mtl": text("map_Kd a.png"), "s/s.json": text({ meta: { image: "s.webp" } }) } });
  const scan = await scanOf({ list: ["tokens/m.gltf", "worlds/w/tokens/m.gltf", "o/a.obj", "s/s.json"] });
  assert.deepEqual(scan.entries.map(e => e.companions), [["tokens/m.bin", "tokens/tex/t.png"],
    ["worlds/w/tokens/m.bin", "worlds/w/tokens/tex/t.png"], ["o/a.mtl", "o/a.png"], ["s/s.webp"]]);
  const { files, adventure } = await exportOf(scan);
  for ( const path of adventure.list ) assertPathExists(files, path);
  for ( const path of adventure.list.slice(0, 2) ) {
    const folder = path.replace("modules/", "").replace("/m.gltf", "");
    assert.ok(files[`${folder}/m.bin`] && files[`${folder}/tex/t.png`], folder);
  }
  assert.ok(files["mod/assets/o/a.mtl"] && files["mod/assets/o/a.png"] && files["mod/assets/s/s.webp"]);
  scan.entries[3].include = false;
  assert.ok(!planAssets(scan, "mod").files.some(f => f.src === "s/s.webp"), "not without the sprite sheet");
});

test("links to the adventure itself lead to the new module", async () => {
  setPacks({ "world.adv": { type: "Adventure", owner: "world", entries: [] } });
  const scan = await scanOf({ a: `@UUID[Compendium.world.adv.Adventure.${ADV}]{Start}`, b: `@UUID[Compendium.world.adv.Adventure.${B}]` },
    { pack: "world.adv" });
  assert.deepEqual([...scan.issues.values()].map(i => i.type), ["sourcePack"]);
  assert.ok(![...scan.issues.values()][0].uuid.includes(ADV));
  const { adventure, manifest } = await exportOf(scan);
  assert.equal(adventure.a, `@UUID[Compendium.mod.${manifest.packs[0].name}.Adventure.${ADV}]{Start}`);
  assert.equal(adventure.b, `@UUID[Compendium.world.adv.Adventure.${B}]`);
});

test("packed-in entries keep their folders, never deeper than Foundry allows", async () => {
  const chain = (type, n) => Array.from({ length: n }, (_, i) =>
    ({ _id: id(`${type}F${i}`), name: `${type} ${i}`, type, folder: i ? id(`${type}F${i - 1}`) : null, sort: i, color: "#ff0000" }));
  setPacks({ "premium.actors": { type: "Actor", owner: "module", folders: chain("Actor", 2),
    entries: [{ _id: A, name: "Deep", folder: id("ActorF1") }, { _id: B, name: "Loose", folder: null }] } });
  setWorld({ JournalEntry: [{ _id: A, name: "Note", folder: id("JournalEntryF3") }] }, chain("JournalEntry", 4));
  const base = { _id: ADV, name: "T", x: `Compendium.premium.actors.Actor.${A} Compendium.premium.actors.Actor.${B} JournalEntry.${A}` };
  const run = () => packInLinks(base, new Set(["premium.actors"]), { world: true, worldFolder: "Linked" });
  const { source } = await run();
  const folders = new Map(source.folders.map(f => [f._id, f]));
  const pathOf = data => {
    const path = [];
    for ( let f = folders.get(data.folder); f; f = folders.get(f.folder) ) path.unshift(f.name);
    return path;
  };
  assert.deepEqual(source.actors.map(pathOf), [["premium.actors", "Actor 0", "Actor 1"], ["premium.actors"]]);
  assert.deepEqual(source.journal.map(pathOf), [["Linked", "JournalEntry 0", "JournalEntry 1", "JournalEntry 2"]]);
  assert.equal(source.folders.find(f => f.name === "Actor 1").color, "#ff0000");
  assert.deepEqual((await run()).source.folders, source.folders, "the same on every export");
});

test("closing the window stops scanning, packing and checking", async () => {
  setFiles({ user: Array.from({ length: 50 }, (_, i) => `m/${i}.webp`) });
  const scan = new AdventureScan({ _id: ADV, list: [...server.user] });
  await scan.collect();
  const controller = new AbortController();
  const { signal } = controller;
  await assert.rejects(scan.check(done => { if ( done === 5 ) controller.abort(); }, { signal }), { name: "AbortError" });
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.ok(server.requests.length < 20, `${server.requests.length} requests`);
  assert.ok(!scan.entries.some(e => e.status === "missing"));
  await assert.rejects(scan.collect(null, { signal }), { name: "AbortError" });
  await assert.rejects(packInLinks({ _id: ADV }, new Set(), { signal }), { name: "AbortError" });
});

test("choices from the last export", async () => {
  const adventure = { pack: "world.adv", id: ADV };
  assert.equal(recall(adventure), null);
  await remember(adventure, { id: "x", files: [["sounds/a.ogg", false], ["m/b.webp", false]] });
  await remember({ pack: "world.adv", id: B }, { id: "y" });
  assert.equal(recall(adventure).id, "x");
  assert.deepEqual(recall({ pack: "world.adv", id: B }), { id: "y", files: [], levels: [], packIn: [], exclude: [] });

  // Also for files that only turn out to be the GM's own during the check
  setFiles({ user: ["sounds/a.ogg", "m/b.webp", "m/c.webp"], core: ["sounds/x.ogg"] });
  const scan = await scanOf({ list: ["sounds/a.ogg", "m/b.webp", "m/c.webp"] }, { choices: new Map(recall(adventure).files) });
  assert.deepEqual(scan.entries.map(e => [e.kind, e.include]), [["data", false], ["data", false], ["data", true]]);
  assert.deepEqual(["1.0.0", "2.9", "14.3.9", "1.0-beta", "v3"].map(nextVersion), ["1.0.1", "2.10", "14.3.10", "1.0-beta", "v4"]);
});

test("models find their files again when those get another name", async () => {
  const text = value => () => new Response(typeof value === "string" ? value : JSON.stringify(value));
  setFiles({ user: ["m/a#1.gltf", "m/t#1.png", "m/100%.png", "m/ok.png", "o/a.obj", "o/a#.mtl", "o/what?.png", "s/s.json", "s/s#.webp"],
    responses: { "m/a#1.gltf": text({ images: [{ uri: "t%231.png" }, { uri: "100%25.png" }, { uri: "ok.png" }] }),
      "o/a.obj": text("mtllib a#.mtl\nv 1 2 3"), "o/a#.mtl": text("map_Kd what?.png"), "s/s.json": text({ meta: { image: "s#.webp" } }) } });
  const { files, adventure, result } = await exportOf(await scanOf({ list: ["m/a%231.gltf", "o/a.obj", "s/s.json"] }));
  assert.equal(result.failures.length, 0);
  for ( const path of adventure.list ) assertPathExists(files, path);
  const names = [...files["mod/assets/m/a_1.gltf"].matchAll(/"uri":"([^"]+)"/g)].map(m => m[1]);
  assert.equal(names.length, 3);
  for ( const name of names ) assertPathExists(files, `modules/mod/assets/m/${name}`);
  assertPathExists(files, `modules/mod/assets/o/${/mtllib (.+)/.exec(files["mod/assets/o/a.obj"])[1]}`);
  assertPathExists(files, `modules/mod/assets/o/${/map_Kd (.+)/.exec(files["mod/assets/o/a_.mtl"])[1]}`);
  assertPathExists(files, `modules/mod/assets/s/${JSON.parse(files["mod/assets/s/s.json"]).meta.image}`);
});
