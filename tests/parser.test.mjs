/* global Buffer */
import "./setup.mjs";
import { id } from "./setup.mjs";
import assert from "node:assert/strict";
import test from "node:test";
import { findFonts, findLinks, findPaths, findReferences, moveReference, normalizePath, replaceLinks, replacePaths,
  replaceReferences, visitStrings } from "../scripts/parser.js";

const keys = (str, key) => findPaths(str, key).map(p => p.key);
const A = id("A");
const PACK = `Compendium.premium.content.Actor.${A}`;

test("file names with special characters are found, decoded", () => {
  const cases = {
    "maps/A%2C%20B%20%26%20C%2B.webp": "maps/A, B & C+.webp", // As the file picker writes it
    "maps/Tavern%20(night).webp": "maps/Tavern (night).webp",
    "maps/Dragon's Lair.webp": "maps/Dragon's Lair.webp",
    "maps/Room%20%231.webp": "maps/Room #1.webp",
    "maps/100%.webp": "maps/100%.webp",
    "/maps/a.webp?123": "maps/a.webp",
    "https://gm.example/maps/a.webp": "maps/a.webp"
  };
  for ( const [written, key] of Object.entries(cases) ) {
    assert.deepEqual(keys(written, "src"), [key]);
    assert.deepEqual(keys(`<p>x</p><img alt="x" src="${written}">`), [key], "in HTML");
  }
});

test("paths in HTML, CSS, code and JSON", () => {
  assert.deepEqual(keys(`<img src="maps/A &amp; B.webp">`), ["maps/A & B.webp"]);
  assert.deepEqual(keys(`<div style="background: url(&quot;maps/a.webp&quot;)">`), ["maps/a.webp"]);
  assert.deepEqual(keys(`<div style="background: url('maps/a (1).webp')">`), ["maps/a (1).webp"]);
  assert.deepEqual(keys(`<div style="background: url(maps/a.webp)">`), ["maps/a.webp"]);
  assert.deepEqual(keys("![Map](maps/a.webp) text"), ["maps/a.webp"]);
  assert.deepEqual(keys(`play("a.ogg", 'b.ogg');\nplay(\`c.ogg\`); play(\`\${dir}/d.ogg\`);`), ["a.ogg", "b.ogg", "c.ogg"]);
  assert.deepEqual(keys(`{\\"src\\": \\"maps/a.webp\\"} x`), ["maps/a.webp"]);
});

test("things that are no file paths", () => {
  for ( const str of ["1d6/2*3", "@abilities.str.mod/2*3", "data:image/png;base64,AAAA.png", "blob:x.webp", "../a.webp",
    "a%2F..%2Fb.webp", "Hello world"] ) assert.deepEqual(keys(str, "src").filter(k => !k.includes("*")), [], str);
  assert.deepEqual(keys("1d6/2*3", "formula"), []);
  assert.deepEqual(keys("map.webp", "name"), []);
});

test("token wildcards", () => {
  const wildcard = (str, key) => findPaths(str, key)[0]?.wildcard;
  for ( const p of ["tokens/gob/*", "tokens/gob/*.webp", "tokens/gob/g?.webp", "tokens/gob/{a,b}.webp"] ) {
    assert.equal(wildcard(p, "src"), true, p);
  }
  assert.equal(wildcard("tokens/gob/who%3F.webp", "src"), false, "an encoded ? is part of the name");
  assert.equal(wildcard("https://x.example/a.webp?v=*", "src"), false);
});

test("web addresses keep their query, not their hash", () => {
  assert.equal(normalizePath("https://x.example/a b.webp?sig=1#top"), "https://x.example/a%20b.webp?sig=1");
  assert.deepEqual(keys(`<img src="https://x.example/a.webp?s=1&amp;t=2">`), ["https://x.example/a.webp?s=1&t=2"]);
});

test("replacing keeps the way a path was written", () => {
  const map = new Map([["maps/A, B (1).webp", "modules/m/assets/maps/A, B (1).webp"], ["maps/A & B.webp", "m/A & B.webp"],
    ["https://x.example/a.webp?s=1", "m/a.webp"]]);
  assert.equal(replacePaths("maps/A, B (1).webp?5", "src", map), "modules/m/assets/maps/A, B (1).webp?5");
  assert.equal(replacePaths(`<img src="maps/A%2C%20B%20(1).webp">`, null, map),
    `<img src="modules/m/assets/maps/A%2C%20B%20%281%29.webp">`);
  assert.equal(replacePaths(`<img src="maps/A &amp; B.webp"> <img src="b.webp">`, null, map),
    `<img src="m/A &amp; B.webp"> <img src="b.webp">`);
  assert.equal(replacePaths("https://x.example/a.webp?s=1", "src", map), "m/a.webp");
});

test("links in every form", () => {
  for ( const str of [`@UUID[${PACK}]{X}`, `@Embed[${PACK} inline]`, `await fromUuid("${PACK}")`, PACK,
    `<a data-uuid="${PACK}">`, `&Reference[${PACK}]`, `${PACK}.Item.${id("B")}`, `@Compendium[premium.content.Actor.${A}]`] ) {
    assert.deepEqual(findLinks(str).map(l => l.uuid), [PACK], str);
  }
  assert.deepEqual(findLinks(`@Compendium[premium.content.${A}]{X}`).map(l => [l.collection, l.type, l.id]),
    [["premium.content", null, A]]);
  assert.deepEqual(findLinks(`@UUID[Actor.${A}.Item.${id("B")}] @Actor[${A}]`).map(l => l.uuid), [`Actor.${A}`, `Actor.${A}`]);
  assert.deepEqual(findLinks(`@UUID[.Item.${A}] and more text; Actor.getDocumentClass()`), []);
});

test("replacing links", () => {
  const resolve = l => l.collection ? `Actor.${l.id}` : null;
  assert.equal(replaceLinks(`@Embed[${PACK}.Item.${id("B")} inline]`, resolve), `@Embed[Actor.${A}.Item.${id("B")} inline]`);
  assert.equal(replaceLinks(`@Compendium[premium.content.${A}]{X}`, resolve), `@UUID[Actor.${A}]{X}`);
  assert.equal(replaceLinks(`@UUID[Actor.${A}]`, resolve), `@UUID[Actor.${A}]`);
});

test("fields that record where a document came from are no links", () => {
  const data = { effects: [{ origin: `Actor.${A}` }], flags: { dnd5e: { sourceId: PACK }, x: { link: PACK } },
    _stats: { compendiumSource: PACK }, sourceId: PACK };
  const found = [];
  visitStrings(data, (str, { key, trace }) => { for ( const l of findLinks(str, trace) ) found.push([key, l.uuid]); });
  assert.deepEqual(found, [["link", PACK], ["sourceId", PACK]]);
  assert.equal(findLinks(`<p>@UUID[${PACK}]</p>`, true).length, 1, "but text in them is searched");
});

test("font families in styles, code and font fields", () => {
  assert.deepEqual(findFonts("My Font", "fontFamily"), ["My Font"]);
  assert.deepEqual(findFonts(`<span style="font-family: 'My Font'" class="x">`), ["My Font"]);
  assert.deepEqual(findFonts(`<span style="color: red; font-family: &quot;A, not B&quot;, Other Font; x: y">`).at(-1), "Other Font");
  assert.deepEqual(findFonts(`<span style="font-family: My Font" class="x">`), ["My Font"]);
  assert.equal(findFonts(`new PIXI.Text("x", {fontFamily: "My Font", fontSize: 12})`)[0], "My Font");
  assert.deepEqual(findFonts("The font family is nice."), []);
});

test("the font shorthand", () => {
  assert.deepEqual(findFonts(`<span style="font: 12px 'My Font'">`), ["My Font"]);
  assert.deepEqual(findFonts(`<p style="font: italic bold 1.2em/30px My Font, serif;">`), ["My Font", "serif"]);
  assert.deepEqual(findFonts(`ctx.font = "12px My Font"`), ["My Font"]);
  assert.deepEqual(findFonts(`<p style="font: x-large &quot;My Font&quot;">`), ["My Font"]);
  assert.deepEqual(findFonts("<p>Pick a font: there are 12 nice ones.</p> font-size: 12px"), []);
});

test("every image in a srcset", () => {
  const html = `<img src="maps/a.webp" srcset="maps/a.webp 1x, maps/b%20c.webp 2x,maps/d.webp, https://x.example/e.webp?w=1&amp;h=2 3x">`;
  assert.deepEqual(findPaths(html).map(p => p.key),
    ["maps/a.webp", "maps/a.webp", "maps/b c.webp", "maps/d.webp", "https://x.example/e.webp?w=1&h=2"]);
  assert.equal(replacePaths(html, null, new Map([["maps/a.webp", "m/1.webp"], ["maps/b c.webp", "m/b c.webp"], ["maps/d.webp", "m/4.webp"]])),
    `<img src="m/1.webp" srcset="m/1.webp 1x, m/b%20c.webp 2x,m/4.webp, https://x.example/e.webp?w=1&amp;h=2 3x">`);
  assert.deepEqual(findPaths(`<img srcset="maps/a.webp">`).map(p => p.key), ["maps/a.webp"]);
});

test("JSON files count if they are in a folder", () => {
  assert.deepEqual(findPaths(`fetch("worlds/w/data.json"); save("export.json")`).map(p => p.key), ["worlds/w/data.json"]);
});

const bytes = value => new TextEncoder().encode(typeof value === "string" ? value : JSON.stringify(value));
const pathsIn = (data, key) => findReferences(data instanceof Uint8Array ? data : bytes(data), key).map(r => r.path);

/** A binary GLB: header, JSON part, binary part. */
function glb(json) {
  const text = Buffer.from(JSON.stringify(json).padEnd(Math.ceil(JSON.stringify(json).length / 4) * 4));
  const out = Buffer.alloc(20 + text.length + 12);
  out.write("glTF");
  [2, out.length, text.length].forEach((n, i) => out.writeUInt32LE(n, 4 + (i * 4)));
  out.write("JSON", 16);
  text.copy(out, 20);
  out.writeUInt32LE(4, 20 + text.length);
  out.write("BIN\0abcd", 24 + text.length);
  return new Uint8Array(out);
}

/** A part of a binary FBX with file names. */
const fbx = (...names) => new Uint8Array(Buffer.concat([Buffer.from([0xC3, 0xFF, 0]), ...names.flatMap(name => {
  const text = Buffer.from(name);
  const length = Buffer.alloc(4);
  length.writeUInt32LE(text.length);
  return [Buffer.from("\x10RelativeFilenameS"), length, text, Buffer.from([0x41, 0x99, 0, 1])];
})]));

test("files that models and sprite sheets load", () => {
  const gltf = { buffers: [{ uri: "a%20b.bin" }, { uri: "data:x;base64,AA" }],
    images: [{ uri: "tex/c.png" }, { uri: "../d.png" }, { uri: "https://x.example/e.png" }, { bufferView: 1 }] };
  assert.deepEqual(pathsIn(gltf, "m/x/y.gltf"), ["m/x/a b.bin", "m/x/tex/c.png", "m/d.png"]);
  assert.deepEqual(pathsIn(glb(gltf), "m/x/y.glb"), ["m/x/a b.bin", "m/x/tex/c.png", "m/d.png"]);
  assert.deepEqual(pathsIn("# x\r\nmtllib My Model.mtl\r\nv 1 2 3", "m/y.obj"), ["m/My Model.mtl"]);
  assert.deepEqual(pathsIn("newmtl a\nmap_Kd tex\\a 1.png\n  map_Bump -bm 0.5 -s 1 1 1 b.png\nKd 1 1 1", "m/y.mtl"), ["m/tex/a 1.png", "m/b.png"]);
  assert.deepEqual(pathsIn({ frames: {}, meta: { image: "s.webp", related_multi_packs: ["s-1.json"] } }, "m/s.json"), ["m/s.webp", "m/s-1.json"]);
  assert.deepEqual(pathsIn(fbx("..\\tex\\ü.png", "C:\\art\\b.png"), "m/x/y.fbx"), ["m/tex/ü.png", "m/x/ü.png", "m/x/b.png"]);
  assert.deepEqual(pathsIn('RelativeFilename: "tex/a.png"', "m/y.fbx"), ["m/tex/a.png", "m/a.png"]);
  for ( const text of ["null", "[]", "{", '{"meta":1}', '{"buffers":{}}', "glTF", "", "FilenameS\xff\xff\xff\xff"] ) {
    for ( const type of ["json", "gltf", "glb", "obj", "mtl", "fbx"] ) assert.deepEqual(pathsIn(text, `a/b.${type}`), []);
  }
});

test("names in models are changed, the rest stays", () => {
  const decode = data => new TextDecoder().decode(data);
  assert.equal(moveReference("tex/a.png", "n/m.gltf", "n/tex/a.png"), null);
  assert.equal(moveReference("a%231.png", "n/m.gltf", "n/a_1.png"), "a_1.png");
  assert.equal(moveReference("../a.png", "n/x/m.gltf", "o/a b.png"), "../../o/a%20b.png");
  assert.equal(moveReference("..\\a.png", "n/x/m.obj", "o/a b.png"), "../../o/a b.png");
  assert.equal(moveReference("C:\\t\\a#1.png", "n/m.fbx", "n/a_1.png"), "C:\\t\\a_1.png");
  assert.equal(moveReference("C:\\t\\a.png", "n/m.fbx", "n/a.png"), null);

  const names = new Map([["a#1.png", "a_1.png"]]);
  assert.equal(decode(replaceReferences(bytes("map_Kd -s 1 1 1 a#1.png \r\nmap_Ks b.png\r\n"), "x.mtl", names)), "map_Kd -s 1 1 1 a_1.png \r\nmap_Ks b.png\r\n");
  const model = glb({ images: [{ uri: "a.png" }, { uri: "b.png" }] });
  const moved = replaceReferences(model, "x.glb", new Map([["a.png", "folder/longer name.png"]]));
  assert.deepEqual(moved, glb({ images: [{ uri: "folder/longer name.png" }, { uri: "b.png" }] }));
  assert.equal(replaceReferences(model, "x.glb", new Map()), model);
  assert.deepEqual(replaceReferences(fbx("a#1.png", "b.png"), "x.fbx", names), fbx("a_1.png", "b.png"));
  assert.deepEqual(replaceReferences(fbx("a#1.png"), "x.fbx", new Map([["a#1.png", "longer.png!"]])), fbx("a#1.png"));
});
