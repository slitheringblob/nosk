// Search over the device's copy of the vault, in nosk's Blood core (core/search.blood). The core
// keeps its own copy of every file, refreshed from the store after a change, so a query never
// rebuilds anything in JavaScript.
import { CoreVault } from './core.js';

export class VaultSearch {
    constructor(store) {
        this.store = store;
        this.vault = new CoreVault();
        this.version = 0;
        this.loaded = -1;
        this.byPath = new Map();
    }

    invalidate() {
        this.version += 1;
    }

    /** Copy the store into the core if anything changed since the last copy. */
    async load() {
        while (this.loaded !== this.version) {
            const version = this.version;
            const files = await this.store.allFiles();
            this.vault.load(files);
            this.byPath = new Map(files.map((f) => [f.path, f]));
            this.loaded = version;
        }
    }

    /** Files whose name or path matches, best first (quick switcher). */
    async files(query, limit = 12) {
        await this.load();
        return this.vault.files(query, limit).map((path) => this.byPath.get(path));
    }

    /**
     * Notes containing every term (title, path, body or tag). `#tag` terms match tags only.
     * Returns [{ path, name, snippet }] with the first hit highlighted.
     */
    async fullText(query, limit = 40) {
        await this.load();
        return this.vault.fullText(query, limit);
    }

    /** Every tag with its note count. */
    async tags() {
        await this.load();
        return this.vault.tags();
    }

    /** Notes that link to `path` (backlinks). */
    async backlinks(path) {
        await this.load();
        return this.vault.backlinks(path);
    }
}
