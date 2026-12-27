// The Papers view (#/papers): every PDF in the vault as a library, with what nosk read from it
// (title, authors, year), its literature note and reading status, and how many highlights it
// has. Also the Papers section of Settings.

import { toast } from '../ui.js';
import { el } from '../utils.js';
import { displayName } from './links.js';
import { sidecarPath } from './pdf-annotations.js';
import { noteHref, splitFrontmatter } from './render.js';

const SORTS = {
    title: (a, b) => a.title.localeCompare(b.title, undefined, { sensitivity: 'base' }),
    year: (a, b) => b.year - a.year || SORTS.title(a, b),
    status: (a, b) => a.status.localeCompare(b.status) || SORTS.title(a, b),
};

/** One row's facts, from a library entry and the vault's text. */
async function describe(entry, sync) {
    let paper = entry.record?.paper || {};
    let status = entry.note ? 'unread' : '';
    let citekey = '';
    if (entry.note) {
        const { data } = splitFrontmatter((await sync.text(entry.note).catch(() => '')) || '');
        status = String(data.status || '');
        citekey = String(data.citekey || '').replace(/^@/, '');
        // A reference without a PDF: what nosk knows is in its note.
        if (entry.ref) {
            const names = Array.isArray(data.authors) ? data.authors : data.authors ? [data.authors] : [];
            paper = {
                title: data.title,
                authors: names.map(String),
                year: Number(data.year) || 0,
                doi: data.doi,
                arxiv: data.arxiv,
            };
        }
    }
    const title = paper.title || displayName(entry.path).replace(/\.(pdf|md)$/i, '');
    const sidecar = entry.ref ? null : await sync.text(sidecarPath(entry.path)).catch(() => null);
    const highlights = sidecar ? (sidecar.match(/^>\s*\[!PDF/gim) || []).length : 0;
    const authors = paper.authors || [];
    return {
        ...entry,
        title,
        authors,
        year: paper.year || 0,
        status,
        citekey,
        highlights,
        byline: authors.length > 2 ? `${authors[0]} et al.` : authors.join(', '),
        search: [title, ...authors, entry.path, citekey, paper.year || '', paper.doi || '', paper.arxiv || '']
            .join(' ')
            .toLowerCase(),
    };
}

/** Render the library into `view` and keep it current while it's on screen. */
export async function showPapers(view, { library, sync, local }) {
    let query = '';
    let sort = 'title';
    let rows = [];
    const status = el('div', { className: 'page-meta' });
    const list = el('div', { className: 'papers' });
    const filter = el('input', {
        type: 'search',
        className: 'papers__filter',
        placeholder: 'filter by title, author, year, DOI…',
        ariaLabel: 'Filter papers',
    });
    const sortSelect = el(
        'select',
        { className: 'papers__sort', ariaLabel: 'Sort papers' },
        ...Object.keys(SORTS).map((key) => el('option', { value: key }, `sort: ${key}`)),
    );
    const createAll = el('button', { type: 'button', className: 'btn btn-ghost btn-sm' });
    const readAll = el('button', { type: 'button', className: 'btn btn-ghost btn-sm' });
    const importBib = el(
        'button',
        {
            type: 'button',
            className: 'btn btn-ghost btn-sm',
            title: 'Add references from a BibTeX file (Zotero, Google Scholar…)',
        },
        'import .bib',
    );
    const exportBib = el(
        'button',
        {
            type: 'button',
            className: 'btn btn-ghost btn-sm',
            title: 'Write every literature note to references.bib in the vault',
        },
        'export .bib',
    );
    const bibInput = el('input', { type: 'file', accept: '.bib,.bibtex,text/x-bibtex,text/plain', hidden: true });
    const root = el(
        'article',
        { className: 'editor note papers-page' },
        el('header', { className: 'page-header' }, el('h1', { className: 'page-title' }, 'Papers'), status),
        el('div', { className: 'papers__bar' }, filter, sortSelect, readAll, createAll, importBib, exportBib, bibInput),
        list,
    );
    view.append(root);

    const row = (r) => {
        const open = el(
            'a',
            { className: 'papers__title', href: noteHref(r.note || r.path), title: r.note || r.path },
            r.title,
        );
        const actions = el('div', { className: 'papers__actions' });
        if (r.citekey) {
            const cite = el(
                'button',
                { type: 'button', className: 'btn btn-ghost btn-sm', title: `Copy [@${r.citekey}]` },
                'cite',
            );
            cite.addEventListener('click', async () => {
                await navigator.clipboard?.writeText(`[@${r.citekey}]`).catch(() => {});
                toast(`Copied [@${r.citekey}]`, { type: 'success' });
            });
            actions.append(cite);
        }
        if (r.ref) {
            // A reference without a PDF: its note is all there is.
        } else if (r.note)
            actions.append(el('a', { className: 'btn btn-ghost btn-sm', href: noteHref(r.path) }, 'pdf'));
        else {
            const make = el('button', { type: 'button', className: 'btn btn-ghost btn-sm' }, 'create note');
            make.addEventListener('click', async () => {
                make.disabled = true;
                make.textContent = 'writing…';
                try {
                    location.hash = noteHref(await library.createNote(r.path));
                } catch (error) {
                    toast(`Couldn't write the note: ${error.message}`, { type: 'error' });
                    make.disabled = false;
                    make.textContent = 'create note';
                }
            });
            actions.append(make);
        }
        const state = r.ref
            ? 'no PDF'
            : r.record?.error
              ? r.record.error === 'password'
                  ? 'locked with a password'
                  : "couldn't read it"
              : r.record
                ? ''
                : r.reading
                  ? 'reading…'
                  : 'not read yet';
        return el(
            'div',
            { className: 'papers__row', dataset: { path: r.path } },
            el(
                'div',
                { className: 'papers__main' },
                open,
                el(
                    'div',
                    { className: 'papers__meta muted' },
                    [r.byline, r.year || '', state].filter(Boolean).join(' · ') || r.path,
                ),
            ),
            el(
                'div',
                { className: 'papers__facts muted' },
                r.highlights ? el('span', { title: 'highlights' }, `${r.highlights} ✎`) : null,
                r.status ? el('span', { className: `papers__status papers__status--${r.status}` }, r.status) : null,
            ),
            actions,
        );
    };

    const draw = () => {
        const shown = rows.filter((r) => !query || query.split(/\s+/).every((t) => r.search.includes(t)));
        shown.sort(SORTS[sort]);
        list.replaceChildren(
            ...(shown.length
                ? shown.map(row)
                : [
                      el(
                          'p',
                          { className: 'muted' },
                          rows.length
                              ? 'No paper matches.'
                              : 'No papers yet. Put PDFs in any folder, or import a .bib file, and they show up here.',
                      ),
                  ]),
        );
        const noted = rows.filter((r) => r.note).length;
        const unread = rows.filter((r) => !r.record && !r.ref).length;
        const p = library.progress;
        status.textContent = [
            `${rows.length} paper${rows.length === 1 ? '' : 's'}`,
            `${noted} with notes`,
            p.total ? `reading ${Math.min(p.done + 1, p.total)} of ${p.total}…` : '',
        ]
            .filter(Boolean)
            .join(' · ');
        const missing = rows.length - noted;
        createAll.hidden = missing === 0;
        createAll.textContent = `create notes for ${missing} paper${missing === 1 ? '' : 's'}`;
        // On the desktop every PDF is read anyway; in the browser reading means downloading.
        readAll.hidden = local || unread === 0 || p.total > 0;
        readAll.textContent = `read ${unread} paper${unread === 1 ? '' : 's'}`;
    };

    const reload = async () => {
        if (!root.isConnected) return;
        const entries = await library.entries();
        rows = await Promise.all(entries.map((entry) => describe(entry, sync)));
        if (root.isConnected) draw();
    };

    filter.addEventListener('input', () => {
        query = filter.value.trim().toLowerCase();
        draw();
    });
    sortSelect.addEventListener('change', () => {
        sort = sortSelect.value;
        draw();
    });
    readAll.addEventListener('click', () => library.readAll());
    importBib.addEventListener('click', () => bibInput.click());
    bibInput.addEventListener('change', async () => {
        const file = bibInput.files?.[0];
        bibInput.value = '';
        if (!file) return;
        importBib.disabled = true;
        importBib.textContent = 'importing…';
        try {
            const { written, skipped } = await library.importBibtex(await file.text());
            const already = skipped ? ` (${skipped} already in the vault)` : '';
            toast(`Imported ${written.length} reference${written.length === 1 ? '' : 's'}${already}`, {
                type: 'success',
            });
        } catch (error) {
            toast(`Couldn't import ${file.name}: ${error.message}`, { type: 'error' });
        } finally {
            importBib.disabled = false;
            importBib.textContent = 'import .bib';
            reload();
        }
    });
    exportBib.addEventListener('click', async () => {
        try {
            const { path, entries } = await library.exportBibtex();
            toast(`Wrote ${entries} entr${entries === 1 ? 'y' : 'ies'} to ${path}`, { type: 'success' });
        } catch (error) {
            toast(`Couldn't write references.bib: ${error.message}`, { type: 'error' });
        }
    });
    createAll.addEventListener('click', async () => {
        createAll.disabled = true;
        const todo = rows.filter((r) => !r.note);
        let done = 0;
        for (const r of todo) {
            createAll.textContent = `writing ${done + 1} of ${todo.length}…`;
            try {
                await library.createNote(r.path);
            } catch (error) {
                console.warn(`nosk: no note for ${r.path}`, error);
            }
            done += 1;
        }
        createAll.disabled = false;
        toast(`Wrote ${done} note${done === 1 ? '' : 's'}`, { type: 'success' });
        reload();
    });

    // Live while on screen: new reads, new notes, progress.
    let pending = null;
    const soon = () => {
        if (!root.isConnected) return off();
        clearTimeout(pending);
        pending = setTimeout(reload, 150);
    };
    const offs = [
        library.on('update', soon),
        library.on('progress', () => (root.isConnected ? draw() : off())),
        sync.on('local', soon),
    ];
    const off = () => offs.forEach((o) => o());
    await reload();
    filter.focus();
}

/** The Papers section of Settings: where notes go, automatic notes, online lookups. */
export async function papersSettings({ store, local }) {
    const saved = (await store.getMeta('settings')) || {};
    const folder = el('input', {
        value: saved.papersFolder || '',
        placeholder: '(next to each PDF)',
        spellcheck: false,
    });
    const auto = el('input', { type: 'checkbox', checked: saved.papersAutoNote !== false });
    const lookup = el('input', { type: 'checkbox', checked: Boolean(saved.papersLookup) });
    const save = el('button', { type: 'button', className: 'btn btn-ghost btn-sm' }, 'save');
    save.addEventListener('click', async () => {
        const settings = (await store.getMeta('settings')) || {};
        await store.setMeta('settings', {
            ...settings,
            papersFolder: folder.value.trim().replace(/^\/+|\/+$/g, ''),
            papersAutoNote: auto.checked,
            papersLookup: lookup.checked,
        });
        toast('Paper settings saved', { type: 'success' });
    });
    return [
        el('div', { className: 'section-label eyebrow' }, 'papers'),
        el('label', { className: 'field' }, el('span', { className: 'eyebrow' }, 'literature notes folder'), folder),
        local
            ? el(
                  'label',
                  { className: 'check-row' },
                  auto,
                  el('span', {}, 'Write a literature note for each PDF added to the vault'),
              )
            : null,
        el(
            'label',
            { className: 'check-row' },
            lookup,
            el(
                'span',
                {},
                'Look up clean titles, authors and abstracts online. This sends each paper’s DOI to Crossref or DataCite when its note is written.',
            ),
        ),
        el('div', { className: 'modal__actions modal__actions--start' }, save),
    ];
}

/** Settings as the library reads them. */
export async function readPapersSettings(store) {
    const saved = (await store.getMeta('settings')) || {};
    return {
        papersFolder: saved.papersFolder || '',
        papersAutoNote: saved.papersAutoNote !== false,
        papersLookup: Boolean(saved.papersLookup),
    };
}
