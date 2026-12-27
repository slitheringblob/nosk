// nosk's core, written in Blood (`core/`) and compiled to WebAssembly (`nosk.wasm`). This file
// only moves bytes: strings go in as UTF-8, results come back the same way. Every decision about
// links, merging, daily notes, search, highlighting, the graph and its layout is made in Blood.
//
// Calling convention (see core/abi.blood): a `[u8]` parameter is (pointer, length); a call that
// returns data writes into an output buffer and returns its full length, so when that is more than
// the buffer holds we grow it and call again. Lists come back as fields: u32 length, then bytes.

const encoder = new TextEncoder();
const decoder = new TextDecoder();

const NONE = -1;
const BAD_HANDLE = -2;
const BAD_UTF8 = -3;

// A variable, not a literal: bundlers (Vite, under vitest) rewrite `new URL('literal', import.meta.url)`.
const WASM = '../../nosk.wasm';

async function instantiate() {
    const url = new URL(WASM, import.meta.url);
    if (url.protocol === 'file:') {
        // Tests (Node) read the file directly.
        const { readFile } = await import('node:fs/promises');
        return WebAssembly.instantiate(await readFile(url));
    }
    if (WebAssembly.instantiateStreaming) {
        try {
            return await WebAssembly.instantiateStreaming(fetch(url));
        } catch {
            // Served without application/wasm: fall through to the buffered path.
        }
    }
    const response = await fetch(url);
    return WebAssembly.instantiate(await response.arrayBuffer());
}

class Core {
    constructor(exports) {
        this.x = exports;
        this.x.__wasm_call_ctors?.();
        this.outCap = 64 * 1024;
        this.outPtr = this.alloc(this.outCap);
    }

    alloc(size) {
        const ptr = this.x.blood_alloc(Math.max(size, 1), 16) >>> 0;
        if (!ptr) throw new Error('nosk core: out of memory');
        return ptr;
    }

    /** Copy strings (UTF-8) and byte arrays into wasm memory; call `fn` with (ptr, len) pairs. */
    withArgs(values, fn) {
        let cap = 0;
        for (const v of values) cap += typeof v === 'string' ? v.length * 3 : v.length;
        const base = cap ? this.alloc(cap) : 0;
        try {
            const spans = [];
            let at = base;
            for (const v of values) {
                const memory = new Uint8Array(this.x.memory.buffer);
                let len;
                if (typeof v === 'string') len = encoder.encodeInto(v, memory.subarray(at, at + v.length * 3)).written;
                else {
                    memory.set(v, at);
                    len = v.length;
                }
                spans.push(len ? at : 0, len);
                at += len;
            }
            return fn(...spans);
        } finally {
            if (cap) this.x.blood_free(base, Math.max(cap, 1));
        }
    }

    /** Call `fn(outPtr, outCap)`, growing the output buffer until the result fits. Bytes or null. */
    withOut(fn) {
        for (;;) {
            const n = Number(fn(this.outPtr, this.outCap));
            if (n === NONE) return null;
            if (n < 0) throw new Error(n === BAD_HANDLE ? 'nosk core: lost the vault' : 'nosk core: bad input');
            if (n <= this.outCap) return new Uint8Array(this.x.memory.buffer, this.outPtr, n).slice();
            this.x.blood_free(this.outPtr, this.outCap);
            this.outCap = Math.max(n, this.outCap * 2);
            this.outPtr = this.alloc(this.outCap);
        }
    }

    /** A call with string arguments that returns a string (or null for "none"). */
    text(name, before, strings, after = []) {
        const bytes = this.withArgs(strings, (...spans) =>
            this.withOut((p, c) => this.x[name](...before, ...spans, ...after, p, c)),
        );
        return bytes && decoder.decode(bytes);
    }

    /** A call with string arguments that returns fields. */
    fields(name, before, strings, after = []) {
        const bytes = this.withArgs(strings, (...spans) =>
            this.withOut((p, c) => this.x[name](...before, ...spans, ...after, p, c)),
        );
        return bytes ? readFields(bytes) : [];
    }

    /** A call with string arguments that returns a number. */
    number(name, before, strings) {
        const n = Number(this.withArgs(strings, (...spans) => this.x[name](...before, ...spans)));
        if (n === BAD_HANDLE) throw new Error('nosk core: lost the vault');
        if (n === BAD_UTF8) throw new Error('nosk core: bad input');
        return n;
    }
}

/** Fields (u32 length, then UTF-8 bytes) as strings. */
export function readFields(bytes) {
    const out = [];
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    let at = 0;
    while (at < bytes.length) {
        const n = view.getUint32(at, true);
        at += 4;
        out.push(decoder.decode(bytes.subarray(at, at + n)));
        at += n;
    }
    return out;
}

/** Strings as fields, for calls that take a list. */
export function writeFields(strings) {
    const parts = strings.map((s) => encoder.encode(String(s)));
    const bytes = new Uint8Array(parts.reduce((n, p) => n + 4 + p.length, 0));
    const view = new DataView(bytes.buffer);
    let at = 0;
    for (const p of parts) {
        view.setUint32(at, p.length, true);
        bytes.set(p, at + 4);
        at += 4 + p.length;
    }
    return bytes;
}

const { instance } = await instantiate();
export const core = new Core(instance.exports);

const dateArgs = (date) => [
    date.getFullYear(),
    date.getMonth() + 1,
    date.getDate(),
    date.getDay(),
    date.getHours(),
    date.getMinutes(),
];

const KIND = { note: '0', config: '2' };
const handles = new FinalizationRegistry((handle) => core.x.nosk_vault_free(handle));

/** The core's copy of the vault: files in, links, search, tags and backlinks out. */
export class CoreVault {
    constructor() {
        this.handle = core.x.nosk_vault_new();
        if (!this.handle) throw new Error('nosk core: out of memory');
        handles.register(this, this.handle);
    }

    /** Replace every file: [{ path, kind, text }]. */
    load(files) {
        const fields = [];
        for (const f of files) fields.push(f.path, KIND[f.kind] ?? '1', f.text ?? '');
        return core.number('nosk_vault_load', [this.handle], [writeFields(fields)]);
    }

    /** Replace every file with bare paths (enough for link resolution). */
    loadPaths(paths) {
        const fields = [];
        for (const path of paths) fields.push(path, '1', '');
        return core.number('nosk_vault_load', [this.handle], [writeFields(fields)]);
    }

    /** `mode`: 0 wikilink, 1 markdown href, 2 strict wikilink, 3 strict markdown link. */
    resolve(mode, target, fromPath) {
        return core.text('nosk_resolve', [this.handle, mode], [String(target ?? ''), String(fromPath ?? '')]);
    }

    files(query, limit) {
        return core.fields('nosk_files', [this.handle], [query], [limit]);
    }

    /** Notes and papers containing every term: [{ path, name, snippet, page }] (page 0 for a note). */
    fullText(query, limit) {
        const f = core.fields('nosk_full_text', [this.handle], [query], [limit]);
        const out = [];
        for (let i = 0; i < f.length; i += 4)
            out.push({ path: f[i], name: f[i + 1], snippet: f[i + 2], page: Number(f[i + 3]) });
        return out;
    }

    /** Keep a paper's text for search: one string per page. */
    setPaper(path, pages) {
        return core.number('nosk_paper_set', [this.handle], [String(path), pages.join('\f')]);
    }

    /** Drop a paper's text. */
    removePaper(path) {
        return core.number('nosk_paper_remove', [this.handle], [String(path)]) === 1;
    }

    /** Notes whose `pdf` property links to a PDF in the vault: [{ note, pdf }]. */
    paperNotes() {
        const f = core.fields('nosk_paper_notes', [this.handle], []);
        const out = [];
        for (let i = 0; i < f.length; i += 2) out.push({ note: f[i], pdf: f[i + 1] });
        return out;
    }

    /**
     * The citation at the start of `src` ([@key], [see @a, p. 3; @b], or @key when a note has that
     * citekey), formatted author-date: { length, pieces: [{ text, path, tip, missing }] }, or null.
     */
    citeAt(src) {
        const f = core.fields('nosk_cite_render', [this.handle], [src]);
        if (!f.length) return null;
        const pieces = [];
        for (let i = 1; i < f.length; i += 4)
            pieces.push({ text: f[i], path: f[i + 1], tip: f[i + 2], missing: f[i + 3] === '1' });
        return { length: Number(f[0]), pieces };
    }

    /** The reference list for a note's body: [{ key, path, text }], sorted; unknown keys last. */
    citeRefs(body) {
        const f = core.fields('nosk_cite_refs', [this.handle], [body]);
        const out = [];
        for (let i = 0; i < f.length; i += 3) out.push({ key: f[i], path: f[i + 1], text: f[i + 2] });
        return out;
    }

    /** Literature notes for the @ menu: [{ key, title, byline, path }]. */
    citeSuggest(query, limit = 8) {
        const f = core.fields('nosk_cite_suggest', [this.handle], [query], [limit]);
        const out = [];
        for (let i = 0; i < f.length; i += 4)
            out.push({ key: f[i], title: f[i + 1], byline: f[i + 2], path: f[i + 3] });
        return out;
    }

    /** Every literature note as BibTeX. */
    bibtex() {
        return core.fields('nosk_bibtex_export', [this.handle], [])[0] ?? '';
    }

    /** Notes for a .bib file's new entries: { skipped, notes: [{ path, text }] }. */
    importBibtex(bib, { folder = '', added = '' } = {}) {
        const f = core.fields('nosk_bibtex_import', [this.handle], [writeFields([bib, folder, added])]);
        const notes = [];
        for (let i = 1; i < f.length; i += 2) notes.push({ path: f[i], text: f[i + 1] });
        return { skipped: Number(f[0] ?? 0), notes };
    }

    /**
     * Run a query (Dataview's language) written in the note at `from`: { kind, error, headers,
     * rows: [{ path, cells }] }. TASK rows' cells are [line, status, text].
     */
    query(source, { from = '', today = '' } = {}) {
        const f = core.fields('nosk_query', [this.handle], [writeFields([source, from, today])]);
        if (!f.length) return { kind: '', error: 'nosk core: no answer', headers: [], rows: [] };
        const [kind, error] = f;
        const width = Number(f[2]);
        const headers = kind === 'table' ? f.slice(3, 3 + width) : [];
        const rows = [];
        for (let i = 3 + headers.length; i + width < f.length + 1; i += width + 1)
            rows.push({ path: f[i], cells: f.slice(i + 1, i + 1 + width) });
        return { kind, error, headers, rows };
    }

    tags() {
        const f = core.fields('nosk_tags', [this.handle], []);
        const out = [];
        for (let i = 0; i < f.length; i += 2) out.push([f[i], Number(f[i + 1])]);
        return out;
    }

    backlinks(path) {
        const f = core.fields('nosk_backlinks', [this.handle], [path]);
        const out = [];
        for (let i = 0; i < f.length; i += 2) out.push({ path: f[i], name: f[i + 1] });
        return out;
    }

    /** Add or replace one file: { path, kind, text }. Only that note is prepared again. */
    set(path, kind, text = '') {
        const n = Number(
            core.withArgs([String(path), String(text ?? '')], (pp, pl, tp, tl) =>
                core.x.nosk_vault_set(this.handle, pp, pl, Number(KIND[kind] ?? '1'), tp, tl),
            ),
        );
        if (n === BAD_HANDLE) throw new Error('nosk core: lost the vault');
        if (n === BAD_UTF8) throw new Error('nosk core: bad input');
        return n;
    }

    /** Forget one file; true if it was there. */
    remove(path) {
        return core.number('nosk_vault_remove', [this.handle], [String(path)]) === 1;
    }

    /**
     * The vault's graph, in one call: notes (and, if asked, attachments, tags and missing link
     * targets) as nodes, resolved links as edges. With `focus` (a path), only the nodes within
     * `depth` links of it. See `decodeGraph` for the shape.
     */
    graph({ missing = false, attachments = false, tags = false, orphans = true, focus = '', depth = 1 } = {}) {
        const flags = (missing ? 1 : 0) | (attachments ? 2 : 0) | (tags ? 4 : 0) | (orphans ? 8 : 0);
        const bytes = core.withArgs([String(focus || '')], (fp, fl) =>
            core.withOut((p, c) => core.x.nosk_graph(this.handle, flags, fp, fl, depth, p, c)),
        );
        return decodeGraph(bytes);
    }
}

const layouts = new FinalizationRegistry((handle) => core.x.nosk_layout_free(handle));
const f64Bytes = (values) => new Uint8Array(Float64Array.from(values).buffer);
const u32Bytes = (values) => new Uint8Array(Uint32Array.from(values).buffer);

/**
 * A force-directed layout held by the core (core/layout.blood): springs along edges, Barnes–Hut
 * repulsion, a weak pull to the centre. `x`/`y` are starting positions (NaN: place it next to
 * its neighbours) and `alpha` how hot it starts (1 from scratch, less to adjust a settled one).
 * `tick(n)` runs up to n steps; `positions()` is a Float32Array of x, y pairs.
 */
export class CoreLayout {
    constructor({ count, src, dst, x = [], y = [], alpha = 1 }) {
        this.count = count;
        this.handle = core.withArgs(
            [u32Bytes(src), u32Bytes(dst), f64Bytes(x), f64Bytes(y)],
            (sp, sl, dp, dl, xp, xl, yp, yl) => core.x.nosk_layout_new(count, sp, sl, dp, dl, xp, xl, yp, yl, alpha),
        );
        if (!this.handle) throw new Error('nosk core: out of memory');
        layouts.register(this, this.handle, this);
        this.settled = false;
    }

    /** Run up to `n` steps; true once the layout has settled. */
    tick(n = 1) {
        this.settled = Number(core.x.nosk_layout_tick(this.handle, n)) === 1;
        return this.settled;
    }

    positions() {
        const bytes = core.withOut((p, c) => core.x.nosk_layout_positions(this.handle, p, c));
        return new Float32Array(bytes.buffer, bytes.byteOffset, bytes.byteLength / 4);
    }

    pin(i, x, y) {
        core.x.nosk_layout_pin(this.handle, i, x, y);
    }

    unpin(i) {
        core.x.nosk_layout_unpin(this.handle, i);
    }

    /** Warm up to at least `alpha`, cooling towards `target` (kept above 0 while dragging). */
    heat(alpha, target = 0) {
        core.x.nosk_layout_heat(this.handle, alpha, target);
        this.settled = false;
    }

    free() {
        if (!this.handle) return;
        layouts.unregister(this);
        core.x.nosk_layout_free(this.handle);
        this.handle = 0;
    }
}

/** Node kinds in a decoded graph. */
export const NODE = { note: 0, attachment: 1, tag: 2, missing: 3 };
const NO_INDEX = 0xffffffff;

/**
 * The bytes of `nosk_graph` (core/abi.blood) as typed arrays: `kinds` (Uint8Array, see `NODE`),
 * `folder` and `tag` (Uint32Array group indices into `folders` / `tags`, 0xffffffff for none),
 * `src` and `dst` (Uint32Array, one edge per index), `keys` (path, tag or link target per node)
 * and `focus` (node index or -1).
 */
export function decodeGraph(bytes) {
    if (!bytes || bytes.length < 20) {
        const none = new Uint32Array(0);
        return {
            count: 0,
            edgeCount: 0,
            kinds: new Uint8Array(0),
            folder: none,
            tag: none,
            src: none,
            dst: none,
            keys: [],
            folders: [],
            tags: [],
            focus: -1,
        };
    }
    // Typed views need 4-byte alignment.
    if (bytes.byteOffset % 4) bytes = bytes.slice();
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const count = view.getUint32(0, true);
    const edgeCount = view.getUint32(4, true);
    const folderCount = view.getUint32(8, true);
    const tagCount = view.getUint32(12, true);
    const focus = view.getUint32(16, true);
    let at = 20;
    const kinds = bytes.subarray(at, at + count);
    at += count + ((4 - (count % 4)) % 4);
    const words = (n) => {
        const out = new Uint32Array(bytes.buffer, bytes.byteOffset + at, n);
        at += n * 4;
        return out;
    };
    const folder = words(count);
    const tag = words(count);
    const src = words(edgeCount);
    const dst = words(edgeCount);
    const strings = (n) => {
        const out = new Array(n);
        for (let i = 0; i < n; i++) {
            const len = view.getUint32(at, true);
            out[i] = decoder.decode(bytes.subarray(at + 4, at + 4 + len));
            at += 4 + len;
        }
        return out;
    };
    const keys = strings(count);
    const folders = strings(folderCount);
    const tags = strings(tagCount);
    return {
        count,
        edgeCount,
        kinds,
        folder,
        tag,
        src,
        dst,
        keys,
        folders,
        tags,
        focus: focus === NO_INDEX ? -1 : focus,
    };
}

export const merge3 = (base, ours, theirs) => {
    const [conflicts, text] = core.fields('nosk_merge3', [], [base, ours, theirs]);
    return { text, conflicts: Number(conflicts) };
};

export const matchLines = (a, b) => core.fields('nosk_match_lines', [], [writeFields(a), writeFields(b)]).map(Number);

export const blobSha = (bytes) => core.text('nosk_blob_sha', [], [bytes]);

export function outgoingLinks(text) {
    const f = core.fields('nosk_outgoing', [], [String(text ?? '')]);
    const out = [];
    for (let i = 0; i < f.length; i += 2) out.push({ kind: f[i], target: f[i + 1] });
    return out;
}

export const highlightMarkdown = (text) => core.text('nosk_highlight', [], [String(text)]);
export const highlightInline = (text) => core.text('nosk_highlight_inline', [], [String(text)]);

export const formatDate = (date, pattern) => core.text('nosk_format_date', dateArgs(date), [pattern]);
export const matchesPattern = (pattern, name) => core.number('nosk_matches_pattern', [], [pattern, name]) === 1;
export function detectDaily(paths, { folder = '', format = '', template = '' } = {}) {
    const [f, fmt, t] = core.fields(
        'nosk_daily_detect',
        [],
        [writeFields(paths), folder || '', format || '', template || ''],
    );
    return { folder: f, format: fmt, template: t || null };
}
export const dailyPath = (date, { folder = '', format }) =>
    core.text('nosk_daily_path', dateArgs(date), [folder || '', format || 'YYYY-MM-DD']);
/** A new note from a template: variables filled in, `nosk-template` linking `link` (if given). */
export function templateNote(template, { date = new Date(), title = '', format = '', link = '' } = {}) {
    return (
        core.text('nosk_template_new', [], [writeFields([template, title, format, link])], dateArgs(date)) ?? template
    );
}

/**
 * Inserting a template into a note: the note's header (its first `headerBytes` UTF-8 bytes)
 * becomes `header` (with the template's properties it lacked); `body` goes in at the cursor.
 */
export function templateInsert(note, template, { date = new Date(), title = '', format = '' } = {}) {
    const f = core.fields('nosk_template_insert', [], [writeFields([note, template, title, format])], dateArgs(date));
    return { headerBytes: Number(f[0] ?? 0), header: f[1] ?? '', body: f[2] ?? '' };
}

/** Templates nosk can add to an empty templates folder: [{ name, text }]. */
export function templateStarters() {
    const f = core.fields('nosk_template_starters', [], []);
    const out = [];
    for (let i = 0; i < f.length; i += 2) out.push({ name: f[i], text: f[i + 1] });
    return out;
}

const utf8 = new TextEncoder();

/** What Enter does at the end of `line`: { insert }, { replace }, or null for a plain newline. */
export function continuation(line) {
    const [kind = '', text = ''] = core.fields('nosk_continuation', [], [line]);
    return kind ? { [kind]: text } : null;
}

/** A line transform over every line of `block`: 'task', 'heading', 'list', 'indent', 'outdent'. */
export const mapLines = (block, op) => core.fields('nosk_map_lines', [], [writeFields([block, op])])[0] ?? block;

/** The link under UTF-16 offset `at` of `line`: { wikilink } or { href }, or null. */
export function linkAtLine(line, at) {
    const bytes = utf8.encode(line.slice(0, at)).length;
    const [kind = '', target = ''] = core.fields('nosk_link_at', [], [line], [bytes]);
    return kind ? { [kind]: target } : null;
}

/** Indices of `paths` in the tree's order: folders first, each level sorted naturally. */
export const treeOrder = (paths) => core.fields('nosk_tree_order', [], [writeFields(paths)]).map(Number);

/** Indices of `paths` matching the tree's filter, best first, at most `limit`. */
export const treeFilter = (paths, query, limit = 200) =>
    core.fields('nosk_tree_filter', [], [writeFields([query, ...paths])], [limit]).map(Number);

/**
 * A note body's markdown as safe HTML: { html, cited }. `links` is the CoreVault links resolve
 * against; `data` the CoreVault of notes for citations and queries (either may be null).
 */
export function renderMarkdown(
    body,
    { links = null, data = null, path = '', today = '', references = true, inline = false } = {},
) {
    const flags = `${references ? 'r' : ''}${inline ? 'i' : ''}`;
    const f = core.fields(
        'nosk_render',
        [links?.handle ?? 0n, data?.handle ?? 0n],
        [writeFields([String(body ?? ''), path, today, flags])],
    );
    return { html: f[0] ?? '', cited: f[1] === '1' };
}

// ---------------------------------------------------------------- sync decisions

/** note | text | image | pdf | config | file */
export const kindOf = (path) => core.text('nosk_kind_of', [], [String(path ?? '')]);

/** Files a device syncs: everything outside dot-folders, plus the settings nosk reads. */
export const isTracked = (path) => core.number('nosk_is_tracked', [], [String(path ?? '')]) === 1;

/**
 * What a pull downloads: remote [{ path, sha, size }] against local rows [{ path, sha, text }].
 * Returns { tracked: [{ index, kind, fetch: 'keep' | 'text' | 'list' }], removed: [path] }.
 */
export function planPull(remote, local, eagerLimit) {
    const fields = [String(eagerLimit), String(remote.length)];
    for (const f of remote) fields.push(f.path, f.sha, String(f.size ?? 0));
    for (const f of local) fields.push(f.path, f.sha ?? '', f.text !== undefined && f.text !== null ? '1' : '');
    const f = core.fields('nosk_plan_pull', [], [writeFields(fields)]);
    const n = Number(f[0] ?? 0);
    const fetch = { k: 'keep', t: 'text', l: 'list' };
    const tracked = [];
    for (let i = 0; i < n; i++)
        tracked.push({ index: Number(f[1 + i * 3]), kind: f[2 + i * 3], fetch: fetch[f[3 + i * 3]] });
    return { tracked, removed: f.slice(1 + n * 3) };
}

/**
 * A pending edit moved onto GitHub's version (`theirsSha` null when the file is gone). Returns
 * { step: 'same' | 'drop' | 'put' | 'rebase', text, baseSha, baseText, merged, conflict, copy,
 * copyText }.
 */
export function rebaseEdit(edit, theirsSha, theirsText, stamp) {
    const f = core.fields(
        'nosk_rebase',
        [],
        [
            writeFields([
                edit.path,
                edit.text ?? '',
                edit.text === null ? '1' : '',
                edit.baseSha ?? '',
                edit.baseText ?? '',
                edit.blobSha ?? '',
                theirsSha ?? '',
                theirsText ?? '',
                stamp,
            ]),
        ],
    );
    const [step, text, baseSha, baseText, merged, conflict, copy, copyText] = f;
    return { step, text, baseSha: baseSha || null, baseText, merged: merged === '1', conflict, copy, copyText };
}

/** "Folder/Note (conflict 2026-11-21 14.05).md" for a stamp like "2026-11-21 14.05". */
export const conflictPathAt = (path, stamp) => core.text('nosk_conflict_path', [], [path, stamp]);

/** Commit message for [{ path, movedFrom, exists }] additions and deleted paths. */
export function commitMessageOf(additions, deletions) {
    const fields = [String(additions.length)];
    for (const a of additions) fields.push(a.path, a.movedFrom ?? '', a.exists ? '1' : '');
    fields.push(...deletions);
    return core.text('nosk_commit_message', [], [writeFields(fields)]);
}

/**
 * A note's text with links fixed after files moved (core/moves.blood), or null when nothing
 * changed. `before`/`after`: CoreVaults with the paths before and after; `moves`: Map old → new.
 */
export function rewriteMovedLinks(text, notePath, newPath, before, after, moves) {
    const fields = [text, notePath, newPath];
    for (const [from, to] of moves) fields.push(from, to);
    const f = core.fields('nosk_rewrite_links', [before.handle, after.handle], [writeFields(fields)]);
    return f.length ? f[0] : null;
}

/** `text` as an SVG QR code (dark on white, quiet zone included); '' when it's too long. */
export const qrSvg = (text) => core.text('nosk_qr_svg', [], [String(text)]);

/** A web page as a note: { title, fileName, text, words }. */
export function capturePage(html, url, today) {
    const [title = '', fileName = '', text = '', words = '0'] = core.fields(
        'nosk_capture',
        [],
        [writeFields([html, url, today])],
    );
    return { title, fileName, text, words: Number(words) };
}

/** What changed from `before` to `after`: [{ op: ' ' | '-' | '+' | '~', text, skipped }]. */
export function lineDiff(before, after, { context = 3 } = {}) {
    const f = core.fields('nosk_line_diff', [], [writeFields([before, after])], [context]);
    const lines = [];
    for (let i = 0; i + 2 < f.length; i += 3) lines.push({ op: f[i], text: f[i + 1], skipped: Number(f[i + 2]) });
    return lines;
}

/**
 * A CSV/TSV file as a table: { error, headers, numeric: [bool], rows: [[cell]] }. At most
 * `maxRows` rows (0: all).
 */
export function csvTable(text, { path = '', maxRows = 0 } = {}) {
    const f = core.fields('nosk_csv_table', [], [writeFields([text, path])], [maxRows]);
    const error = f[0] ?? 'nosk core: no answer';
    const width = Number(f[1] ?? 0);
    const headers = f.slice(2, 2 + width);
    const numeric = f.slice(2 + width, 2 + 2 * width).map((flag) => flag === '1');
    const rows = [];
    for (let i = 2 + 2 * width; i + width <= f.length && width > 0; i += width) rows.push(f.slice(i, i + width));
    return { error, headers, numeric, rows };
}

/** The file a ```chart block draws from, or '' for inline data. */
export const chartFile = (block) => core.fields('nosk_chart_file', [], [block])[0] ?? '';

/** A ```chart block as SVG: { svg, error }. `csv` is the file's text ('' for inline data). */
export function chartSvg(block, { csv = '', path = '', width = 640, height = 320 } = {}) {
    const [svg = '', error = ''] = core.fields('nosk_chart', [], [writeFields([block, csv, path])], [width, height]);
    return { svg, error };
}

export const applyTemplate = (text, { date, title, format = 'YYYY-MM-DD' }) =>
    decoder.decode(
        core.withArgs([String(text || ''), String(title ?? ''), format || 'YYYY-MM-DD'], (tp, tl, ip, il, fp, fl) =>
            core.withOut((p, c) => core.x.nosk_apply_template(tp, tl, ...dateArgs(date), ip, il, fp, fl, p, c)),
        ),
    );

/**
 * What a paper is, from what pdf.js read: its metadata (`title`, `author`, `date`, any may be
 * empty), the first page's `lines` ([{ size, text }], size in points, top to bottom) and the text
 * of its first pages. Returns { title, year, doi, arxiv, summary, authors }.
 */
export function readPaper({
    title = '',
    author = '',
    date = '',
    lines = [],
    text = '',
    thisYear = new Date().getFullYear(),
}) {
    const rows = lines
        .map((l) => `${Math.round((l.size || 0) * 10)}\t${String(l.text).replace(/[\t\n]/g, ' ')}`)
        .join('\n');
    const blob = writeFields([title, author, date, rows, text, String(thisYear)]);
    const f = core.fields('nosk_paper_read', [], [blob]);
    return { title: f[0], year: Number(f[1]), doi: f[2], arxiv: f[3], summary: f[4], authors: f.slice(5) };
}

/**
 * A paper's literature note: { citekey, name, text }. `name` is a file name from the title (no
 * folder or ".md"), or "" when the title gives none; `taken` lists citekeys already in use.
 */
export function paperNote(paper, { pdf, highlights, added = '', taken = [] }) {
    const blob = writeFields([
        paper.title || '',
        String(paper.year || 0),
        paper.doi || '',
        paper.arxiv || '',
        paper.summary || '',
        pdf,
        highlights,
        added,
        taken.join('\n'),
        ...(paper.authors || []),
    ]);
    const [citekey, name, text] = core.fields('nosk_paper_note', [], [blob]);
    return { citekey, name, text };
}
