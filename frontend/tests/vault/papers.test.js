import { describe, expect, it, vi } from 'vitest';
import { PaperLibrary, ReadCache, firstPageLines, pageText, readKey } from '../../js/vault/papers.js';
import { VaultSearch } from '../../js/vault/search.js';
import { Emitter } from '../../js/utils.js';

/** pdf.js text items for lines of text: [{ str, transform, width, hasEOL }]. */
const items = (lines) =>
    lines.flatMap(({ text, size = 10, y = 700, x = 72, rotated = false }) => [
        {
            str: text,
            transform: rotated ? [0, size, -size, 0, x, y] : [size, 0, 0, size, x, y],
            width: text.length * size * 0.5,
            hasEOL: true,
        },
    ]);

/** A stand-in for pdf.js: each "PDF" is { info, pages: [[line, ...], ...] } looked up by its bytes. */
function fakePdfjs(docs) {
    const opened = [];
    return {
        opened,
        load: async () => ({
            getDocument({ data }) {
                const name = new TextDecoder().decode(data);
                opened.push(name);
                const doc = docs[name];
                if (!doc)
                    return {
                        promise: Promise.reject(Object.assign(new Error('bad'), { name: 'InvalidPDFException' })),
                    };
                if (doc.password)
                    return { promise: Promise.reject(Object.assign(new Error('pw'), { name: 'PasswordException' })) };
                return {
                    promise: Promise.resolve({
                        numPages: doc.pages.length,
                        getMetadata: async () => ({ info: doc.info || {} }),
                        getPage: async (n) => ({
                            getTextContent: async () => ({ items: items(doc.pages[n - 1]) }),
                            cleanup() {},
                        }),
                    }),
                    destroy() {},
                };
            },
        }),
    };
}

/** A vault in memory with the sync interface the library uses. */
function fakeSync(files) {
    const sync = new Emitter();
    sync.rows = new Map(
        files.map((f) => [
            f.path,
            { kind: f.path.endsWith('.md') ? 'note' : 'pdf', sha: 'x', size: 100, text: '', ...f },
        ]),
    );
    sync.files = async () => [...sync.rows.values()].map((f) => ({ ...f }));
    sync.blobUrl = async (path) => `blob:${path}`;
    sync.text = async (path) => sync.rows.get(path)?.text ?? null;
    sync.saveLocal = async (path, text) => {
        sync.rows.set(path, { path, kind: 'note', sha: `${text.length}`, size: text.length, text });
        sync.emit('local', { paths: [path] });
        return true;
    };
    return sync;
}

const memoryCache = () => {
    const map = new Map();
    return { map, get: async (key) => map.get(key) ?? null, put: async (record) => map.set(record.key, record) };
};

const fetchPdf = (url) =>
    Promise.resolve({ ok: true, arrayBuffer: async () => new TextEncoder().encode(url.slice(5)).buffer });

const ATTENTION = {
    info: {
        Title: 'Microsoft Word - final.docx',
        Author: 'Vaswani, Ashish; Shazeer, Noam',
        CreationDate: 'D:20170612',
    },
    pages: [
        [
            { text: 'arXiv:1706.03762v7 [cs.CL] 2 Aug 2023', size: 20, rotated: true, y: 400 },
            { text: 'Attention Is All You Need', size: 17, y: 700 },
            { text: 'Ashish Vaswani  Noam Shazeer', size: 11, y: 670 },
            { text: 'Abstract', size: 12, y: 640 },
            { text: 'The dominant sequence transduction models are based on recurrent networks.', y: 620 },
            { text: '1 Introduction', size: 12, y: 590 },
        ],
        [{ text: 'Multi-head attention lets the model attend to several positions.' }],
    ],
};

function library({ files, docs, local = true, settings = {}, cache = memoryCache(), fetch = fetchPdf }) {
    const sync = fakeSync(files);
    const search = new VaultSearch({ allFiles: () => sync.files() });
    sync.on('local', () => search.invalidate());
    const pdfjs = fakePdfjs(docs);
    const lib = new PaperLibrary({
        sync,
        search,
        local,
        settings: async () => ({ papersAutoNote: true, ...settings }),
        freePath: (path) => path,
        cache,
        pdfjs: pdfjs.load,
        fetch,
        today: () => new Date(2026, 11, 27),
    });
    return { lib, sync, search, pdfjs, cache };
}

const settled = async (lib) => {
    await lib.start();
    for (let i = 0; i < 50 && (lib.pumping || lib.queue.length); i += 1) await new Promise((r) => setTimeout(r, 0));
};

describe('reading text out of pdf.js', () => {
    it('keeps pdf.js line ends', () => {
        expect(pageText([{ str: 'one', hasEOL: true }, { str: 'two' }, { type: 'beginMarkedContent' }])).toBe(
            'one\ntwo',
        );
    });

    it('builds first-page lines top to bottom with their size, skipping rotated stamps', () => {
        const lines = firstPageLines(items(ATTENTION.pages[0]));
        expect(lines[0]).toEqual({ size: 17, text: 'Attention Is All You Need' });
        expect(lines.some((l) => l.text.startsWith('arXiv'))).toBe(false);
    });

    it('keeps wide gaps between runs as two spaces, so the core can split author columns', () => {
        const row = [
            { str: 'Ashish Vaswani', transform: [10, 0, 0, 10, 72, 600], width: 70 },
            { str: 'Noam Shazeer', transform: [10, 0, 0, 10, 200, 600], width: 60 },
            { str: 'ize', transform: [10, 0, 0, 10, 262, 600], width: 15 },
        ];
        expect(firstPageLines(row)[0].text).toBe('Ashish Vaswani  Noam Shazeer ize');
    });

    it('caches by content hash when there is one, else by path and version', () => {
        expect(readKey({ path: 'a.pdf', sha: 'a'.repeat(40) })).toBe('a'.repeat(40));
        expect(readKey({ path: 'a.pdf', sha: '100:5' })).toBe('a.pdf|100:5');
    });
});

describe('the read cache', () => {
    it('keeps records by key in IndexedDB, and clears them', async () => {
        const cache = new ReadCache(`nosk-papers-test-${Math.random()}`);
        await cache.put({ key: 'abc', pages: ['one'] });
        expect((await cache.get('abc')).pages).toEqual(['one']);
        await cache.clear();
        expect(await cache.get('abc')).toBeUndefined();
    });
});

describe('the paper library', () => {
    it('reads every PDF on the desktop, and search finds the page a phrase is on', async () => {
        const { lib, search } = library({
            files: [{ path: 'Papers/attention.pdf' }],
            docs: { 'Papers/attention.pdf': ATTENTION },
        });
        await settled(lib);
        const record = lib.records.get('Papers/attention.pdf');
        expect(record.paper).toMatchObject({
            title: 'Attention Is All You Need',
            authors: ['Ashish Vaswani', 'Noam Shazeer'],
            year: 2017,
            summary: 'The dominant sequence transduction models are based on recurrent networks.',
        });
        expect(lib.titleOf('Papers/attention.pdf')).toBe('Attention Is All You Need');
        const hits = await search.fullText('several positions');
        expect(hits).toHaveLength(1);
        expect(hits[0]).toMatchObject({ path: 'Papers/attention.pdf', page: 2 });
    });

    it('reads each file once: a second start uses the cache', async () => {
        const cache = memoryCache();
        const first = library({ files: [{ path: 'a.pdf' }], docs: { 'a.pdf': ATTENTION }, cache });
        await settled(first.lib);
        const second = library({ files: [{ path: 'a.pdf' }], docs: { 'a.pdf': ATTENTION }, cache });
        await settled(second.lib);
        expect(second.pdfjs.opened).toEqual([]);
        expect(second.lib.titleOf('a.pdf')).toBe('Attention Is All You Need');
    });

    it('in the browser, reads only what is opened or asked for', async () => {
        const { lib, pdfjs } = library({
            files: [{ path: 'a.pdf' }, { path: 'b.pdf' }],
            docs: { 'a.pdf': ATTENTION, 'b.pdf': ATTENTION },
            local: false,
        });
        await settled(lib);
        expect(pdfjs.opened).toEqual([]);
        await lib.ensureRead('a.pdf');
        expect(pdfjs.opened).toEqual(['a.pdf']);
        await lib.readAll();
        await settled(lib);
        expect(pdfjs.opened.sort()).toEqual(['a.pdf', 'b.pdf']);
    });

    it('writes a literature note next to the PDF, once, with unique citekeys', async () => {
        const { lib, sync } = library({
            files: [{ path: 'Papers/attention.pdf' }, { path: 'Papers/copy.pdf' }],
            docs: { 'Papers/attention.pdf': ATTENTION, 'Papers/copy.pdf': ATTENTION },
        });
        await settled(lib);
        const path = await lib.createNote('Papers/attention.pdf');
        expect(path).toBe('Papers/Attention Is All You Need.md');
        const text = sync.rows.get(path).text;
        expect(text).toContain('citekey: vaswani2017attention\n');
        expect(text).toContain('pdf: "[[Papers/attention.pdf]]"');
        expect(text).toContain('added: 2026-12-27');
        expect(text).toContain('Highlights: [[Papers/attention.pdf.annotations]]');
        expect(await lib.noteFor('Papers/attention.pdf')).toBe(path);
        expect(await lib.createNote('Papers/attention.pdf')).toBe(path);
        // The same paper again (a copy) gets the next citekey.
        lib.freePath = (p) => (sync.rows.has(p) ? p.replace(/\.md$/, ' 1.md') : p);
        const second = await lib.createNote('Papers/copy.pdf');
        expect(sync.rows.get(second).text).toContain('citekey: vaswani2017attentiona\n');
    });

    it('puts notes in the chosen folder', async () => {
        const { lib } = library({
            files: [{ path: 'Papers/a.pdf' }],
            docs: { 'Papers/a.pdf': ATTENTION },
            settings: { papersFolder: '/Literature/' },
        });
        await settled(lib);
        expect(await lib.createNote('Papers/a.pdf')).toBe('Literature/Attention Is All You Need.md');
    });

    it('on the desktop, a PDF dropped into the folder gets its note', async () => {
        const { lib, sync } = library({ files: [], docs: { 'Inbox/new.pdf': ATTENTION } });
        await settled(lib);
        sync.rows.set('Inbox/new.pdf', { path: 'Inbox/new.pdf', kind: 'pdf', sha: 'y', size: 5, text: '' });
        await lib.onChanged({ changed: ['Inbox/new.pdf'], removed: [] });
        await settled(lib);
        expect(await lib.noteFor('Inbox/new.pdf')).toBe('Inbox/Attention Is All You Need.md');
    });

    it('only looks again when a local change touches a PDF', async () => {
        const { lib, sync } = library({ files: [{ path: 'a.pdf' }], docs: { 'a.pdf': ATTENTION } });
        await settled(lib);
        const refresh = vi.spyOn(lib, 'refresh');
        await sync.saveLocal('Note.md', 'typing');
        expect(refresh).not.toHaveBeenCalled();
        sync.emit('local', { paths: ['a.pdf', 'Moved/a.pdf'] });
        expect(refresh).toHaveBeenCalledTimes(1);
    });

    it('a PDF that is gone leaves search', async () => {
        const { lib, sync, search } = library({ files: [{ path: 'a.pdf' }], docs: { 'a.pdf': ATTENTION } });
        await settled(lib);
        expect(await search.fullText('several positions')).toHaveLength(1);
        sync.rows.delete('a.pdf');
        search.invalidate();
        await lib.refresh();
        expect(await search.fullText('several positions')).toHaveLength(0);
        expect(lib.records.has('a.pdf')).toBe(false);
    });

    it('remembers a locked PDF instead of trying it every time', async () => {
        const cache = memoryCache();
        const { lib } = library({
            files: [{ path: 'locked.pdf' }],
            docs: { 'locked.pdf': { password: true, pages: [] } },
            cache,
        });
        await settled(lib);
        expect(lib.records.get('locked.pdf').error).toBe('password');
        expect([...cache.map.values()][0].error).toBe('password');
    });

    it('with lookups on, takes clean metadata from Crossref and keeps the PDF’s abstract', async () => {
        const doc = {
            ...ATTENTION,
            pages: [[...ATTENTION.pages[0], { text: 'DOI: 10.5555/12345678.' }], ATTENTION.pages[1]],
        };
        const fetch = vi.fn(async (url) => {
            if (url.startsWith('blob:')) return fetchPdf(url);
            expect(url).toBe('https://api.crossref.org/works/10.5555%2F12345678');
            return {
                ok: true,
                json: async () => ({
                    message: {
                        title: ['Attention Is All You Need (Clean)'],
                        author: [
                            { given: 'Ashish', family: 'Vaswani' },
                            { given: 'Niki', family: 'Parmar' },
                        ],
                        issued: { 'date-parts': [[2017, 12]] },
                        abstract: '<jats:p>From Crossref.</jats:p>',
                    },
                }),
            };
        });
        const { lib, sync } = library({
            files: [{ path: 'a.pdf' }],
            docs: { 'a.pdf': doc },
            settings: { papersLookup: true },
            fetch,
        });
        await settled(lib);
        const path = await lib.createNote('a.pdf');
        const text = sync.rows.get(path).text;
        expect(text).toContain('title: "Attention Is All You Need (Clean)"');
        expect(text).toContain('  - "Niki Parmar"');
        expect(text).toContain('> The dominant sequence transduction models');
        expect(text).toContain('doi: "10.5555/12345678"');
    });

    it('without lookups, never calls out', async () => {
        const fetch = vi.fn(fetchPdf);
        const { lib } = library({ files: [{ path: 'a.pdf' }], docs: { 'a.pdf': ATTENTION }, fetch });
        await settled(lib);
        await lib.createNote('a.pdf');
        expect(fetch.mock.calls.every(([url]) => url.startsWith('blob:'))).toBe(true);
    });
});
