import { MODULE_ID, SETTINGS } from "./constants.js";

/**
 * What the GM chose for the last export of an adventure, so that the next version starts from it. Kept per user, in one
 * setting for all adventures. Only choices that differ from the defaults are stored: new files and links in the
 * adventure get the defaults.
 */

/**
 * @typedef {object} RememberedExport
 * @property {string} id
 * @property {string} title
 * @property {string} version
 * @property {string} author
 * @property {string} url
 * @property {string|null} description         Null if it is the text taken from the adventure
 * @property {[string, boolean][]} files       Files to copy or not, by normalized path
 * @property {[string, string][]} levels       Dependency levels set by hand, by module id
 * @property {[string, boolean][]} packIn      Sources to pack in or not, by compendium (or WORLD)
 * @property {string[]} exclude                Linked entries to leave out (keys of PackedEntry)
 * @property {number} time                     When it was exported
 */

/** @param {{pack: string|null, id: string}} adventure */
const keyOf = ({ pack, id }) => `${pack ?? "world"}.${id}`;

/**
 * The choices of the last export.
 * @param {{pack: string|null, id: string}} adventure
 * @returns {RememberedExport|null}
 */
export function recall(adventure) {
  const saved = game.settings.get(MODULE_ID, SETTINGS.exports)?.[keyOf(adventure)];
  return saved ? { files: [], levels: [], packIn: [], exclude: [], ...saved } : null;
}

/**
 * @param {{pack: string|null, id: string}} adventure
 * @param {RememberedExport} choices
 */
export async function remember(adventure, choices) {
  const all = game.settings.get(MODULE_ID, SETTINGS.exports) ?? {};
  await game.settings.set(MODULE_ID, SETTINGS.exports, { ...all, [keyOf(adventure)]: choices });
}

/**
 * A suggestion for the next version: the last number goes up by one.
 * @param {string} version
 * @returns {string}
 */
export function nextVersion(version) {
  return version.replace(/\d+$/, n => String(Number(n) + 1));
}
