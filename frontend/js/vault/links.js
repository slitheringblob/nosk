// Resolving links the way Obsidian does, in nosk's Blood core (core/links.blood): [[Name]] finds a
// note by file name anywhere in the vault (case-insensitive), [[Folder/Name]] matches the end of a
// path, and ordinary markdown links are relative to the note they're in. Ties go to the closest
// file, then the shortest path.
import { CoreVault } from './core.js';

export { outgoingLinks } from './core.js';

// The two helpers below stay in JavaScript while the tree and the renderer (which call them once
// per comparison or per link) are still JavaScript; they move into Blood with them.

/** Display name of a file: notes without ".md", everything else with its extension. */
export const displayName = (path) => path.slice(path.lastIndexOf('/') + 1).replace(/\.md$/i, '');

/** Split "Note#Heading|Alias" into its parts. */
export function parseLinkTarget(raw) {
    let target = String(raw ?? '');
    let alias = null;
    const bar = target.indexOf('|');
    if (bar >= 0) {
        alias = target.slice(bar + 1).trim();
        target = target.slice(0, bar);
    }
    let fragment = null;
    const hash = target.indexOf('#');
    if (hash >= 0) {
        fragment = target.slice(hash + 1).trim();
        target = target.slice(0, hash);
    }
    return { target: target.trim(), fragment, alias };
}

const WIKI = 0;
const HREF = 1;
const STRICT_WIKI = 2;
const STRICT_HREF = 3;

/** Every path in the vault, held by the core, for link lookups. */
export class LinkIndex {
    constructor(paths = []) {
        this.vault = new CoreVault();
        this.update(paths);
    }

    update(paths) {
        this.paths = [...paths];
        this.vault.loadPaths(this.paths);
    }

    /** Wikilink target ([[...]], without #fragment or |alias) to a vault path, or null. */
    resolveWikilink(target, fromPath) {
        return this.vault.resolve(WIKI, target, fromPath);
    }

    /**
     * Like resolveWikilink / resolveHref, but a link with a folder in it only counts when it names
     * the file exactly (no matching on the end of a path). Used to decide if a link needs fixing.
     */
    resolveStrict(target, fromPath, { markdown = false } = {}) {
        return this.vault.resolve(markdown ? STRICT_HREF : STRICT_WIKI, target, fromPath);
    }

    /** Markdown link href ([text](href)) to a vault path, or null for external links. */
    resolveHref(href, fromPath) {
        return this.vault.resolve(HREF, href, fromPath);
    }
}
