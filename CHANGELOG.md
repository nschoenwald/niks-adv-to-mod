# Changelog

All notable changes to Nik's Adventure to Module are documented in this file.

## [14.3.0] - 2026-12-24
### Added
- **Remembered choices**: When you export an adventure again, the module details and your choices from the last export are filled in, with the next version number. *Reset to defaults* starts over.
- **Choose what is packed in**: The Dependencies & Links tab lists the linked documents by name. Untick the ones you don't want to share.
- **More links are found**: Embedded documents (`@Embed`), links in macro code and links from other text enrichers now count too, so their modules are listed as dependencies and their entries can be packed in.
- **Document types from modules**: Modules that provide a document type the adventure uses, such as a special journal page, are now listed as required.
- **Custom fonts**: Fonts from Foundry's font settings that the adventure uses in texts, drawings or map notes are copied and set up by the new module.
- **3D models and sprite sheets**: The files they load themselves, such as textures, are copied with them.
- **JSON files and image sets**: JSON files used by macros or module data, and all images of a `srcset`, are now found.

### Changed
- **Folders of packed-in entries**: Packed-in documents keep the folders they are in, up to Foundry's limit of 4 levels.
- **Foundry 14.371**: This is now the minimum version.
- **Large files**: Videos and other large files are written to the ZIP while they download, instead of being loaded into memory first.
- **Closing the window during an export**: You are asked first, and the export is cancelled. Before, it kept running with no way to stop it. Closing it while files are being checked stops the check.
- **Faster**: Packing in linked documents no longer freezes the window with large adventures.

### Fixed
- **Files with special characters**: Files with commas, `&`, `+`, `#`, `%`, apostrophes or parentheses in their name were left out in many cases. They are now copied.
- **Your own files in folders like `sounds` or `icons`**: Files you put into a folder that Foundry also has were treated as Foundry's and not copied.
- **Wrong images**: Two files with the same name from different folders could overwrite each other in the module.
- **Updating a module**: Extracting a new version over the old one kept showing the old adventure.
- **Duplicate folders**: Importing an updated adventure no longer creates the folders for linked documents again. Modules exported with an older version still get new folders once.
- **Too much packed in**: A spell effect cast by a player character no longer pulls that character into the export.
- **Too many required modules**: Modules are no longer required just because an item was once copied from them.
- **Failed downloads**: If a file from another module can't be copied, that module is listed as required again. If a whole set of random token images fails, its path stays unchanged.
- **Random token images**: Patterns without a file extension, such as `tokens/goblin/*`, are now found.
- **Web and S3 files**: Links that need a signature are copied correctly, and files are no longer marked as missing because the storage refused the check.
- **Forge**: Files of modules and systems from the Forge's Bazaar were treated as your own and copied by default. They now count as files of that module or system.
- **Links to the adventure itself**: They now lead to the adventure in the new module instead of breaking.
- **Export button without a reaction**: If a module detail isn't valid, its tab now opens and shows the problem.

## [14.2.1] - 2026-11-30
### Changed
- **Foundry 14.371**: Verified with Foundry 14.371. Nothing else changes.

## [14.2.0] - 2026-11-30
### Added
- **French translation**: The module is now available in French, reviewed by Kameleau. Thank you!

## [14.1.0] - 2026-11-07
### Added
- **Packing in world documents**: Actors, journals, playlists and other documents of your world that the adventure links to, but that you didn't put into the adventure, are packed in automatically. This includes token actors and scene journals and playlists. Their links keep working for other GMs. You can turn this off in the Dependencies & Links tab.
- **Cancel export**: A running export can be cancelled. The window is locked while it runs.
- **Large exports in Firefox and Safari**: These browsers keep the whole ZIP in memory. Exports over 1 GB now ask first.
- **Packing in compendium content**: The Dependencies & Links tab lists the compendiums the adventure links to. Tick one to pack its linked entries into the adventure: they are imported with it, links point to the imported copies, and the module behind the compendium is no longer needed for them. Entries those entries link to are packed in too, however many levels deep. Links into compendiums of your world are packed in by default, so they no longer break for other GMs. Game system content such as the SRD is never packed in.
- **Packing in files from other modules**: When you copy all files the adventure uses from a module, that module is no longer listed as a dependency, and the Dependencies tab says so. Untick a file and it becomes required again. Modules the adventure also needs for compendium links or module data stay listed, and dependencies you set by hand are kept.

### Fixed
- **Inactive modules**: Dependencies that are installed but not active in this world are now marked too. Before, only modules that weren't installed at all were marked.

## [14.0.0] - 2026-11-07
### Added
- **Export as Module**: Right-click an adventure in a compendium, or open the menu of the adventure window, to export it as a stand-alone module ZIP that other GMs can install.
- **Files are packed in**: Maps, tokens (wildcards included), portraits, handouts, sounds and pictures in journals are copied into the module, and the adventure is updated to use the copies.
- **File report**: See every file the adventure uses, where it is stored, how big it is and which documents use it. Choose what to copy. Files from other modules are left out by default and their modules become dependencies.
- **Dependencies & broken links**: Choose which modules the new module requires or recommends, and see links to documents that are not part of the adventure before you share it.
- **Large adventures**: The export window opens right away and shows its progress while the adventure loads and its files are checked. In Chrome, Edge and the Foundry app the ZIP is written straight to disk while it is built.
