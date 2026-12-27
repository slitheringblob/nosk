// Papers. nosk reads each PDF in the vault once, with pdf.js in its worker, and the Blood core
// works out what paper it is: title, authors, year, DOI or arXiv id, and abstract
// (core/papers.blood). The text of every page goes into search, so a search finds the page a
// phrase is on. A paper can get a literature note: a plain note whose `pdf` property links its
// PDF, so it syncs, links and shows in the graph like any other note.
//
// What was read is kept in IndexedDB, one record per file, so each PDF is read once per device.
// On the desktop every PDF is read in the background, and a PDF that appears in the folder gets
// its note at once. In the browser, a PDF is read when it's opened (its bytes are downloaded then
// anyway), or all together from the Papers view, so a phone doesn't download a whole library.

import { Emitter } from '../utils.js';
import { formatDate, paperNote, readPaper } from './core.js';
import { displayName } from './links.js';
import { sidecarPath } from './pdf-annotations.js';
import { loadPdfjs } from './pdf-lib.js';

/** Bump to read every PDF again after the reading itself improves. */
export const READER = 1;
const MAX_PAGES = 600;
const MAX_TEXT = 8 * 1024 * 1024;

export const isPdf = (path) => /\.pdf$/i.test(path);

/**
 * The cache key for a file: its content hash when the sync has one (GitHub's blob sha, so a
 * renamed or copied PDF isn't read again), otherwise its path, size and modified time.
 */
export const readKey = (file) => (/^[0-9a-f]{40}$/.test(file.sha || '') ? file.sha : `${file.path}|${file.sha || ''}`);

const folderOf = (path) => (path.includes('/') ? path.slice(0, path.lastIndexOf('/') + 1) : '');

/** A page's text from pdf.js text items: lines end where pdf.js says they do. */
export function pageText(items) {
    let out = '';
    for (const item of items) {
        if (typeof item.str !== 'string') continue;
        out += item.str;
        if (item.hasEOL) out += '\n';
    }
    return out;
}

/**
 * The first page's lines, top to bottom, each with its biggest font size: how the core finds a
 * title when the PDF doesn't name one. Rotated text (arXiv's margin stamp) is left out.
 */
export function firstPageLines(items, limit = 60) {
    const rows = new Map();
    for (const item of items) {
        if (typeof item.str !== 'string' || !item.str.trim() || !item.transform) continue;
        const [, b, c, d, x, y] = item.transform;
        if (Math.abs(b) > 0.01 || Math.abs(c) > 0.01) continue;
        const size = Math.abs(d) || item.height || 0;
        const key = Math.round(y);
        const row = rows.get(key) || { y: key, size: 0, parts: [] };
        row.size = Math.max(row.size, size);
        row.parts.push({ x, width: item.width || 0, str: item.str });
        rows.set(key, row);
    }
    return [...rows.values()]
        .sort((a, b) => b.y - a.y)
        .slice(0, limit)
        .map((row) => {
            row.parts.sort((p, q) => p.x - q.x);
            let text = '';
            let end = null;
            for (const part of row.parts) {
                // A gap between two runs is a space pdf.js didn't write; a wide one (author
                // columns) is two, which the core splits names at.
                const gap = end === null ? 0 : part.x - end;
                if (gap > row.size * 0.6 && !/\s$/.test(text)) text += '  ';
                else if (gap > row.size * 0.15 && !/\s$/.test(text)) text += ' ';
                text += part.str;
                end = part.x + part.width;
            }
            return {
                size: row.size,
                text: text
                    .replace(/\s{2,}/g, '  ')
                    .replace(/[^\S ]/g, ' ')
                    .trim(),
            };
        });
}

/** Read records in IndexedDB, by key. */
export class ReadCache {
    constructor(name = 'nosk-papers') {
        this.name = name;
        this.db = null;
    }

    open() {
        this.db ||= new Promise((resolve, reject) => {
            const request = indexedDB.open(this.name, 1);
            request.onupgradeneeded = () => request.result.createObjectStore('reads', { keyPath: 'key' });
            request.onsuccess = () => resolve(request.result);
            request.onerror = () => reject(request.error);
        });
        return this.db;
    }

    async run(mode, fn) {
        const db = await this.open();
        return new Promise((resolve, reject) => {
            const tx = db.transaction('reads', mode);
            const request = fn(tx.objectStore('reads'));
            tx.oncomplete = () => resolve(request?.result);
            tx.onerror = () => reject(tx.error);
        });
    }

    get(key) {
        return this.run('readonly', (store) => store.get(key));
    }

    put(record) {
        return this.run('readwrite', (store) => store.put(record));
    }

    /** Forget everything read (on disconnect: it's the vault's content). */
    clear() {
        return this.run('readwrite', (store) => store.clear());
    }
}

/** Every PDF in the vault: what nosk read from it, and its literature note. */
export class PaperLibrary extends Emitter {
    /**
     * @param {object} o
     * @param {object} o.sync - LocalSync or VaultSync (files, blobUrl, saveLocal, events)
     * @param {object} o.search - VaultSearch: its core vault keeps the papers' text
     * @param {boolean} o.local - the desktop app: read every PDF in the background
     * @param {() => Promise<object>} o.settings - { papersFolder, papersAutoNote, papersLookup }
     * @param {(path: string) => string} o.freePath - a path no file has yet
     */
    constructor({
        sync,
        search,
        local = false,
        settings = async () => ({}),
        freePath = (path) => path,
        cache = new ReadCache(),
        pdfjs = loadPdfjs,
        fetch: fetchImpl = (...args) => fetch(...args),
        today = () => new Date(),
    }) {
        super();
        this.sync = sync;
        this.search = search;
        this.local = local;
        this.settings = settings;
        this.freePath = freePath;
        this.cache = cache;
        this.pdfjs = pdfjs;
        this.fetch = fetchImpl;
        this.today = today;
        this.records = new Map();
        this.known = new Set();
        this.queue = [];
        this.reading = new Map();
        this.progress = { done: 0, total: 0, path: null };
        this.offs = [];
        this.stopped = false;
    }

    /** Load what was read before, then read the rest in the background (desktop). */
    start() {
        this.ready ||= this.load();
        return this.ready;
    }

    async load() {
        for (const file of await this.pdfs()) {
            this.known.add(file.path);
            const record = await this.cache.get(readKey(file)).catch(() => null);
            if (record?.reader === READER) this.adopt(file.path, record);
            else if (this.local) this.enqueue(file.path, false);
        }
        this.offs.push(
            this.sync.on('changed', (result) => this.onChanged(result)),
            // Saving a note while typing isn't news here; a PDF added, moved or deleted is.
            this.sync.on('local', (event) => {
                if (!event?.paths || event.paths.some(isPdf)) this.refresh();
            }),
        );
        this.emit('update');
        this.pump();
    }

    stop() {
        this.stopped = true;
        this.offs.forEach((off) => off());
        this.offs = [];
        this.queue = [];
    }

    async pdfs() {
        return (await this.sync.files()).filter((f) => isPdf(f.path));
    }

    adopt(path, record) {
        this.records.set(path, record);
        if (record.pages?.length) this.search.vault.setPaper(path, record.pages);
    }

    forget(path) {
        this.records.delete(path);
        this.search.vault.removePaper(path);
    }

    /** Match the PDFs in the vault: drop the gone ones, pick up moved or new ones. */
    async refresh() {
        const files = await this.pdfs();
        const now = new Set(files.map((f) => f.path));
        for (const path of [...this.records.keys()]) if (!now.has(path)) this.forget(path);
        const added = [];
        for (const file of files) {
            const record = this.records.get(file.path);
            if (record && record.key === readKey(file)) continue;
            const cached = await this.cache.get(readKey(file)).catch(() => null);
            if (cached?.reader === READER) this.adopt(file.path, { ...cached, path: file.path });
            else {
                if (record) this.forget(file.path);
                if (this.local) this.enqueue(file.path, false);
            }
            if (!this.known.has(file.path)) added.push(file.path);
            this.known.add(file.path);
        }
        this.emit('update');
        this.pump();
        return added;
    }

    /** New PDFs from outside nosk (dropped into the folder, or pulled): read them, and note them. */
    async onChanged(result) {
        const fresh = new Set([...(result?.changed || [])].filter((path) => isPdf(path) && !this.known.has(path)));
        await this.refresh();
        if (!fresh.size) return;
        const { papersAutoNote = true } = await this.settings();
        if (!papersAutoNote || !this.local) return;
        for (const path of fresh) this.enqueue(path, true);
        this.pump();
    }

    enqueue(path, note) {
        const queued = this.queue.find((item) => item.path === path);
        if (queued) queued.note ||= note;
        else {
            this.queue.push({ path, note });
            this.progress.total += 1;
        }
    }

    /** Read queued PDFs one at a time, so the app stays responsive. */
    async pump() {
        if (this.pumping || this.stopped) return;
        this.pumping = true;
        try {
            while (this.queue.length && !this.stopped) {
                const { path, note } = this.queue.shift();
                this.progress.path = path;
                this.emit('progress', { ...this.progress });
                try {
                    await this.ensureRead(path);
                    if (note && !(await this.noteFor(path))) await this.createNote(path);
                } catch (error) {
                    console.warn(`nosk: couldn't read ${path}`, error);
                }
                this.progress.done += 1;
                this.emit('progress', { ...this.progress });
                this.emit('update');
                await new Promise((resolve) => setTimeout(resolve, 0));
            }
        } finally {
            this.pumping = false;
            this.progress = { done: 0, total: 0, path: null };
            this.emit('progress', { ...this.progress });
        }
    }

    /** Read `path` now if it hasn't been (deduplicated while it's in progress). */
    async ensureRead(path) {
        const have = this.records.get(path);
        if (have) return have;
        if (!this.reading.has(path)) {
            this.reading.set(
                path,
                this.read(path).finally(() => this.reading.delete(path)),
            );
        }
        return this.reading.get(path);
    }

    async read(path) {
        const file = (await this.pdfs()).find((f) => f.path === path);
        if (!file) throw new Error(`${path} isn't in the vault`);
        const key = readKey(file);
        let record;
        try {
            record = { key, path, reader: READER, at: Date.now(), ...(await this.extract(path)) };
        } catch (error) {
            console.warn(`nosk: couldn't read ${path}`, error);
            // Remembered, so a PDF that can't be read isn't tried on every start.
            const reason = error?.name === 'PasswordException' ? 'password' : 'unreadable';
            record = { key, path, reader: READER, at: Date.now(), error: reason, pages: [], paper: {} };
        }
        await this.cache.put(record).catch(() => {});
        if (!this.stopped) {
            this.adopt(path, record);
            this.emit('update');
        }
        return record;
    }

    /** pdf.js over the PDF's bytes: metadata, the first page's lines, every page's text. */
    async extract(path) {
        const response = await this.fetch(await this.sync.blobUrl(path));
        if (!response.ok) throw new Error(`couldn't load ${path}`);
        const data = new Uint8Array(await response.arrayBuffer());
        const pdfjs = await this.pdfjs();
        // The loading task owns the document: destroying it frees the document in the worker.
        const task = pdfjs.getDocument({ data, isEvalSupported: false, verbosity: 0 });
        const doc = await task.promise;
        try {
            const meta = await doc.getMetadata().catch(() => null);
            const info = meta?.info || {};
            const pages = [];
            let lines = [];
            let size = 0;
            const count = Math.min(doc.numPages, MAX_PAGES);
            for (let n = 1; n <= count && size < MAX_TEXT && !this.stopped; n += 1) {
                const page = await doc.getPage(n);
                const content = await page.getTextContent();
                if (n === 1) lines = firstPageLines(content.items);
                const text = pageText(content.items);
                pages.push(text);
                size += text.length;
                page.cleanup();
            }
            const paper = readPaper({
                title: String(info.Title || meta?.metadata?.get?.('dc:title') || ''),
                author: String(info.Author || ''),
                date: String(info.CreationDate || ''),
                lines,
                text: pages.slice(0, 2).join('\n'),
                thisYear: this.today().getFullYear(),
            });
            return { pages, pageCount: doc.numPages, paper };
        } finally {
            task.destroy();
        }
    }

    /** The literature note for `path`, or null. */
    async noteFor(path) {
        await this.search.load();
        return this.search.vault.paperNotes().find((pair) => pair.pdf === path)?.note ?? null;
    }

    /** The paper's title, when nosk has read it. */
    titleOf(path) {
        return this.records.get(path)?.paper?.title || null;
    }

    /**
     * The library: every PDF, with what was read from it and its note, then every literature note
     * without a PDF (a reference imported from BibTeX): [{ path, size, record, note, ref }].
     */
    async entries() {
        await this.search.load();
        const notes = new Map(this.search.vault.paperNotes().map((pair) => [pair.pdf, pair.note]));
        const rows = (await this.pdfs()).map((file) => ({
            path: file.path,
            size: file.size || 0,
            record: this.records.get(file.path) || null,
            reading: this.reading.has(file.path) || this.queue.some((item) => item.path === file.path),
            note: notes.get(file.path) || null,
            ref: false,
        }));
        const withPdf = new Set(notes.values());
        for (const r of this.search.vault.citeSuggest('', 100000)) {
            if (!withPdf.has(r.path))
                rows.push({ path: r.path, size: 0, record: null, reading: false, note: r.path, ref: true });
        }
        return rows;
    }

    /** Literature notes for a .bib file's new entries: { written: [path], skipped }. */
    async importBibtex(text) {
        await this.search.load();
        const settings = await this.settings();
        const folder = (settings.papersFolder || 'Papers').replace(/^\/+|\/+$/g, '');
        const added = formatDate(this.today(), 'YYYY-MM-DD');
        const { notes, skipped } = this.search.vault.importBibtex(text, { folder, added });
        const written = [];
        for (const note of notes) {
            const path = this.freePath(note.path);
            await this.sync.saveLocal(path, note.text);
            written.push(path);
        }
        this.emit('update');
        return { written, skipped };
    }

    /** Every literature note as BibTeX, saved in the vault at `path`: { path, entries }. */
    async exportBibtex(path = 'references.bib') {
        await this.search.load();
        const text = this.search.vault.bibtex();
        await this.sync.saveLocal(path, text);
        return { path, entries: (text.match(/^@/gm) || []).length };
    }

    /** Read every PDF nosk hasn't read yet (in the browser this downloads them). */
    readAll() {
        return this.pdfs().then((files) => {
            for (const file of files) if (!this.records.has(file.path)) this.enqueue(file.path, false);
            this.pump();
        });
    }

    /** Write the paper's literature note (unless it has one) and return its path. */
    async createNote(path) {
        const existing = await this.noteFor(path);
        if (existing) return existing;
        const record = await this.ensureRead(path);
        const settings = await this.settings();
        let paper = { ...(record.paper || {}) };
        if (settings.papersLookup) paper = await this.lookup(paper).catch(() => paper);
        const taken = [];
        for (const file of await this.sync.files()) {
            const key = file.kind === 'note' && /^---/.test(file.text || '') && file.text.match(/^citekey:\s*(\S+)/m);
            if (key) taken.push(key[1]);
        }
        const folder = settings.papersFolder ? `${settings.papersFolder.replace(/^\/+|\/+$/g, '')}/` : folderOf(path);
        const note = paperNote(paper, {
            pdf: path,
            highlights: sidecarPath(path).replace(/\.md$/i, ''),
            added: formatDate(this.today(), 'YYYY-MM-DD'),
            taken,
        });
        const name = note.name || displayName(path).replace(/\.pdf$/i, '');
        const notePath = this.freePath(`${folder}${name}.md`);
        await this.sync.saveLocal(notePath, note.text);
        this.emit('update');
        return notePath;
    }

    /**
     * Clean metadata from Crossref (DOIs) or DataCite (arXiv), only when the user turned lookups on:
     * this sends the paper's DOI to that service. The PDF's own values fill any gaps.
     */
    async lookup(paper) {
        const doi = paper.doi || (paper.arxiv && /^\d{4}\./.test(paper.arxiv) ? `10.48550/arXiv.${paper.arxiv}` : '');
        if (!doi) return paper;
        const found = (await this.crossref(doi).catch(() => null)) || (await this.datacite(doi).catch(() => null));
        if (!found) return paper;
        return {
            ...paper,
            title: found.title || paper.title,
            authors: found.authors?.length ? found.authors : paper.authors,
            year: found.year || paper.year,
            summary: paper.summary || found.summary || '',
        };
    }

    async crossref(doi) {
        const response = await this.fetch(`https://api.crossref.org/works/${encodeURIComponent(doi)}`);
        if (!response.ok) return null;
        const m = (await response.json()).message || {};
        return {
            title: (m.title || [])[0] || '',
            authors: (m.author || [])
                .map((a) => [a.given, a.family].filter(Boolean).join(' ') || a.name)
                .filter(Boolean),
            year: m.issued?.['date-parts']?.[0]?.[0] || m.published?.['date-parts']?.[0]?.[0] || 0,
            summary: stripTags(m.abstract || ''),
        };
    }

    async datacite(doi) {
        const response = await this.fetch(`https://api.datacite.org/dois/${encodeURIComponent(doi)}`);
        if (!response.ok) return null;
        const a = (await response.json()).data?.attributes || {};
        const abstract = (a.descriptions || []).find((d) => d.descriptionType === 'Abstract');
        return {
            title: (a.titles || [])[0]?.title || '',
            authors: (a.creators || [])
                .map((c) => [c.givenName, c.familyName].filter(Boolean).join(' ') || c.name)
                .filter(Boolean),
            year: Number(a.publicationYear) || 0,
            summary: stripTags(abstract?.description || ''),
        };
    }
}

/** Crossref abstracts are JATS XML: keep the words. */
function stripTags(text) {
    return String(text)
        .replace(/<jats:title>[^<]*<\/jats:title>/g, ' ')
        .replace(/<[^>]+>/g, ' ')
        .replace(/\s+/g, ' ')
        .trim();
}
