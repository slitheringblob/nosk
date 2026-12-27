// The graph view (#/graph) and the local graph panel beside a note. The graph itself comes from
// the core in one call (`CoreVault.graph`, core/graph.blood) over the copy of the vault that
// VaultSearch keeps there; this module keeps that copy current note by note as sync events
// arrive (`set`/`remove`), so an edit costs one note's work rather than a reload of the vault.
// Drawing and interaction are in graph-canvas.js, labels/colours/search in graph-model.js.
import { el } from '../utils.js';
import { NODE } from './core.js';
import { GraphCanvas } from './graph-canvas.js';
import { GROUPS, findNodes, graphCommands, makeModel } from './graph-model.js';
import { noteHref } from './render.js';
import { kindOf } from './sync.js';

const KEY = 'nosk.graph';
const DEFAULTS = {
    missing: false,
    attachments: false,
    tags: false,
    orphans: true,
    colorBy: 'folder',
    depth: 1,
    local: false,
};
/** After this many changed files, copy the whole vault into the core again instead. */
const FULL_RELOAD = 200;
const REFRESH_MS = 250;

function loadSettings() {
    try {
        return { ...DEFAULTS, ...JSON.parse(localStorage.getItem(KEY) || '{}') };
    } catch {
        return { ...DEFAULTS };
    }
}

const TOGGLES = [
    ['missing', 'unresolved', 'Links to notes that don’t exist yet'],
    ['attachments', 'attachments', 'Images, PDFs and other files'],
    ['tags', 'tags', 'Tags as nodes'],
    ['orphans', 'orphans', 'Notes with no links'],
];

export class VaultGraph {
    /** `sync` and `search` are the app's; `navigate(hash)` opens a route. */
    constructor({ sync, search, navigate = (hash) => (location.hash = hash) }) {
        this.sync = sync;
        this.search = search;
        this.navigate = navigate;
        this.settings = loadSettings();
        this.dirty = new Set();
        this.full = false;
        this.loaded = false;
        this.global = null;
        this.local = null;
        this.notePath = null;
        this.offs = [sync.on('changed', (r) => this.onChanged(r)), sync.on('local', (r) => this.onLocal(r))];
        if (typeof MutationObserver !== 'undefined') {
            this.themeWatch = new MutationObserver(() => {
                this.global?.themeChanged();
                this.local?.themeChanged();
            });
            this.themeWatch.observe(document.documentElement, {
                attributes: true,
                attributeFilter: ['data-theme', 'data-palette'],
            });
        }
    }

    /** Stop listening (the app made a new sync). */
    stop() {
        this.offs.forEach((off) => off?.());
        this.themeWatch?.disconnect();
        this.leave();
        this.hideLocal();
    }

    save(changes) {
        Object.assign(this.settings, changes);
        try {
            localStorage.setItem(KEY, JSON.stringify(this.settings));
        } catch {
            // Settings just won't persist.
        }
    }

    // ------------------------------------------------------------ data

    /** What the core graph call takes, from the settings. */
    options(extra = {}) {
        const { missing, attachments, tags, orphans } = this.settings;
        return { missing, attachments, tags, orphans, ...extra };
    }

    /** The graph from the core, after bringing its copy of the vault up to date. */
    async data(options) {
        if (!this.loaded || this.full) {
            if (this.full) this.search.invalidate();
            this.full = false;
            this.dirty.clear();
            await this.search.load();
            this.loaded = true;
        }
        for (const path of [...this.dirty]) {
            this.dirty.delete(path);
            await this.patch(path);
        }
        const start = performance.now();
        const data = this.search.vault.graph(options);
        this.dataMs = performance.now() - start;
        return data;
    }

    /** Copy one path's current state into the core (or drop it). */
    async patch(path) {
        const vault = this.search.vault;
        const { file, edit } = await this.sync.entry(path);
        const exists = edit ? edit.text !== null : Boolean(file);
        if (!exists) {
            vault.remove(path);
            return;
        }
        const kind = edit?.kind || file?.kind || kindOf(path);
        const text = kind === 'note' || kind === 'config' ? ((await this.sync.text(path).catch(() => null)) ?? '') : '';
        vault.set(path, kind, text);
    }

    onChanged({ changed = [], removed = [], merged = [] } = {}) {
        const paths = [...changed, ...removed, ...merged];
        if (paths.length > FULL_RELOAD) this.full = true;
        else for (const path of paths) this.dirty.add(path);
        this.schedule();
    }

    onLocal({ paths = [] } = {}) {
        for (const path of paths) this.dirty.add(path);
        this.schedule();
    }

    /** Redraw what's open a moment after the last change. */
    schedule() {
        if (!this.global && !this.local) return;
        clearTimeout(this.timer);
        this.timer = setTimeout(() => this.refresh(), REFRESH_MS);
    }

    async refresh() {
        if (this.refreshing) {
            this.again = true;
            return;
        }
        this.refreshing = true;
        try {
            await this.global?.update();
            await this.local?.update();
        } finally {
            this.refreshing = false;
            if (this.again) {
                this.again = false;
                this.schedule();
            }
        }
    }

    open(model, i) {
        const kind = model.kinds[i];
        const key = model.keys[i];
        if (kind === NODE.tag) this.navigate(`#/tag/${encodeURIComponent(key)}`);
        else if (kind !== NODE.missing) this.navigate(noteHref(key));
    }

    // ------------------------------------------------------------ views

    /** The whole vault's graph in `view`; `current` (a path) is marked. */
    async showGlobal(view, { current = null } = {}) {
        this.leave();
        const pane = new GraphPane(this, { current });
        view.append(pane.root);
        this.global = pane;
        await pane.update();
        pane.canvas.canvas.focus({ preventScroll: true });
    }

    /** Leaving a view: the graph view goes; the local panel stays until a note says otherwise. */
    leave() {
        this.global?.destroy();
        this.global = null;
        this.notePath = null;
        if (this.local) this.local.root.hidden = true;
    }

    get canLocal() {
        return Boolean(this.notePath);
    }

    /** A note is on screen: show its local graph if the panel is on. */
    noteOpened(path, kind) {
        this.notePath = kind === 'note' ? path : null;
        if (this.settings.local && this.notePath) this.showLocal(this.notePath);
        else if (this.local) this.local.root.hidden = true;
    }

    showLocal(path) {
        if (!this.local) {
            this.local = new GraphPane(this, { local: true });
            document.body.append(this.local.root);
        }
        this.local.root.hidden = false;
        this.local.focus(path);
    }

    hideLocal() {
        this.local?.destroy();
        this.local = null;
    }

    toggleLocal() {
        const on = !this.settings.local;
        this.save({ local: on });
        if (on && this.notePath) this.showLocal(this.notePath);
        else this.hideLocal();
        document.querySelectorAll('[data-graph-local]').forEach((b) => b.classList.toggle('is-active', on));
    }

    /** The "graph" button for a note's action row. */
    localButton() {
        return el(
            'button',
            {
                type: 'button',
                className: `btn btn-ghost btn-sm${this.settings.local ? ' is-active' : ''}`,
                title: 'Local graph (Alt+L)',
                dataset: { graphLocal: '' },
                onclick: () => this.toggleLocal(),
            },
            'graph',
        );
    }

    /** Command-palette entries matching `query`. */
    commands(query) {
        return graphCommands(query, {
            openGraph: () => this.navigate('#/graph'),
            toggleLocal: () => this.toggleLocal(),
            localOpen: Boolean(this.settings.local),
            canLocal: this.canLocal,
        });
    }
}

/** One graph on screen, with its controls: the whole vault, or a note's neighbourhood. */
class GraphPane {
    constructor(graph, { local = false, current = null }) {
        this.graph = graph;
        this.local = local;
        this.current = current;
        this.path = null;
        this.query = '';
        this.model = null;
        this.root = el('section', {
            className: local ? 'graph-local' : 'graph-view',
            ariaLabel: local ? 'Local graph' : 'Graph',
        });
        const stage = el('div', { className: 'graph-stage' });
        this.root.append(local ? this.localBar() : this.toolbar(), stage);
        this.legend = el('div', { className: 'graph-legend' });
        if (!local) this.root.append(this.legend, (this.status = el('div', { className: 'graph-status muted' })));
        this.canvas = new GraphCanvas({
            parent: stage,
            compact: local,
            label: local ? 'Local graph of this note' : 'Graph of the vault',
            onOpen: (i) => this.model && this.graph.open(this.model, i),
        });
    }

    destroy() {
        // The whole-vault picture comes back where it was next time.
        if (!this.local && this.model && this.canvas.pos)
            this.graph.places = { keys: this.model.keys, pos: this.canvas.pos };
        this.canvas.destroy();
        this.root.remove();
        this.destroyed = true;
    }

    /** New theme colours: the canvas reads them again, and the legend's swatches follow. */
    themeChanged() {
        this.canvas.readColors();
        if (!this.local && this.model) this.drawLegend(this.model);
    }

    toolbar() {
        const s = this.graph.settings;
        const search = el('input', {
            type: 'search',
            className: 'graph-search',
            placeholder: 'find in graph…',
            ariaLabel: 'Find notes in the graph',
        });
        search.addEventListener('input', () => {
            this.query = search.value;
            this.applySearch();
        });
        search.addEventListener('keydown', (event) => {
            if (event.key === 'Enter' && this.matches?.length) {
                event.preventDefault();
                if (event.shiftKey || event.altKey) this.graph.open(this.model, this.matches[0]);
                else this.canvas.centerOn(this.matches[0]);
            } else if (event.key === 'Escape') {
                search.value = '';
                this.query = '';
                this.applySearch();
            }
        });
        const toggles = TOGGLES.map(([key, label, title]) => {
            const button = el(
                'button',
                {
                    type: 'button',
                    className: `graph-toggle${s[key] ? ' is-on' : ''}`,
                    title,
                    ariaPressed: String(Boolean(s[key])),
                    dataset: { toggle: key },
                },
                label,
            );
            button.addEventListener('click', () => {
                this.graph.save({ [key]: !this.graph.settings[key] });
                button.classList.toggle('is-on', this.graph.settings[key]);
                button.setAttribute('aria-pressed', String(this.graph.settings[key]));
                this.update();
            });
            return button;
        });
        const color = el(
            'select',
            { className: 'graph-color', ariaLabel: 'Colour nodes by' },
            el('option', { value: 'folder' }, 'colour: folder'),
            el('option', { value: 'tag' }, 'colour: tag'),
            el('option', { value: 'none' }, 'colour: none'),
        );
        color.value = s.colorBy;
        color.addEventListener('change', () => {
            this.graph.save({ colorBy: color.value });
            this.update();
        });
        const fit = el(
            'button',
            { type: 'button', className: 'icon-btn', title: 'Fit to screen (0)', ariaLabel: 'Fit to screen' },
            '⤢',
        );
        fit.addEventListener('click', () => {
            this.canvas.autoFit = true;
            this.canvas.fit(true);
        });
        this.counts = el('span', { className: 'graph-counts muted' });
        return el(
            'div',
            { className: 'graph-bar' },
            search,
            this.counts,
            el('div', { className: 'graph-toggles' }, ...toggles),
            color,
            fit,
        );
    }

    localBar() {
        const depth = el(
            'div',
            { className: 'segmented graph-depth', role: 'group', ariaLabel: 'Depth' },
            ...[1, 2, 3].map((d) => {
                const b = el(
                    'button',
                    { type: 'button', title: `Notes up to ${d} link${d > 1 ? 's' : ''} away` },
                    String(d),
                );
                b.classList.toggle('is-active', this.graph.settings.depth === d);
                b.addEventListener('click', () => {
                    this.graph.save({ depth: d });
                    depth.querySelectorAll('button').forEach((x) => x.classList.toggle('is-active', x === b));
                    this.update();
                });
                return b;
            }),
        );
        const whole = el(
            'button',
            { type: 'button', className: 'icon-btn', title: 'Graph view (Alt+G)', ariaLabel: 'Open graph view' },
            '⤢',
        );
        whole.addEventListener('click', () => this.graph.navigate('#/graph'));
        const close = el(
            'button',
            { type: 'button', className: 'icon-btn', title: 'Close (Alt+L)', ariaLabel: 'Close local graph' },
            '×',
        );
        close.addEventListener('click', () => this.graph.toggleLocal());
        this.counts = el('span', { className: 'graph-counts muted' });
        return el(
            'div',
            { className: 'graph-bar' },
            el('span', { className: 'eyebrow' }, 'local graph'),
            this.counts,
            depth,
            whole,
            close,
        );
    }

    /** Show the neighbourhood of `path` (local panel). */
    focus(path) {
        if (path === this.path) return;
        this.path = path;
        // A different note is a different graph: start its layout afresh.
        this.canvas.clear();
        this.update();
    }

    async update() {
        const g = this.graph;
        const seq = (this.seq = (this.seq ?? 0) + 1);
        const options = this.local
            ? g.options({ focus: this.path, depth: g.settings.depth, orphans: true })
            : g.options();
        const data = await g.data(options);
        if (this.destroyed || seq !== this.seq) return;
        const model = makeModel(data, { colorBy: g.settings.colorBy });
        this.model = model;
        this.canvas.setGraph(model, this.local ? null : this.graph.places);
        const current = this.local ? model.focus : model.keys.indexOf(this.current);
        this.canvas.setCurrent(current);
        let notes = 0;
        for (let i = 0; i < model.count; i++) if (model.kinds[i] === NODE.note) notes++;
        this.counts.textContent = `${notes.toLocaleString()} notes · ${model.edgeCount.toLocaleString()} links`;
        if (this.status) this.status.textContent = `graph in ${g.dataMs.toFixed(1)} ms`;
        if (!this.local) this.drawLegend(model);
        this.applySearch();
    }

    applySearch() {
        if (!this.model) return;
        this.matches = this.query.trim() ? findNodes(this.model, this.query) : null;
        this.canvas.setMatches(this.matches);
        if (this.counts && this.matches) this.counts.dataset.found = `${this.matches.length} found`;
        else if (this.counts) delete this.counts.dataset.found;
    }

    drawLegend(model) {
        const colors = this.canvas.colors;
        const rows = model.legend.map(({ label, count, group }) =>
            this.legendRow(
                group < GROUPS ? colors.groups[group] : colors.other,
                'dot',
                label,
                count,
                (i) => model.group[i] === group,
            ),
        );
        const kinds = [
            [NODE.attachment, colors.muted, 'square', 'attachments'],
            [NODE.tag, colors.accentSoft, 'diamond', 'tags'],
            [NODE.missing, colors.faint, 'dot', 'unresolved'],
        ];
        for (const [kind, color, shape, label] of kinds) {
            let n = 0;
            for (let i = 0; i < model.count; i++) if (model.kinds[i] === kind) n++;
            if (n) rows.push(this.legendRow(color, shape, label, n, (i) => model.kinds[i] === kind));
        }
        this.legend.replaceChildren(...rows);
        this.legend.hidden = !rows.length;
    }

    /** A legend entry; hovering it highlights its nodes. */
    legendRow(color, shape, label, count, test) {
        const row = el(
            'div',
            { className: 'graph-legend__row' },
            el('span', { className: `graph-swatch graph-swatch--${shape}`, style: { background: color } }),
            el('span', { className: 'graph-legend__label' }, label),
            el('span', { className: 'muted' }, count.toLocaleString()),
        );
        row.addEventListener('pointerenter', () => {
            const list = [];
            for (let i = 0; i < this.model.count; i++) if (test(i)) list.push(i);
            this.canvas.setMatches(list);
        });
        row.addEventListener('pointerleave', () => this.applySearch());
        return row;
    }
}
