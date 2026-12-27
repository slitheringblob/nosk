import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CoreLayout, CoreVault, NODE, decodeGraph } from '../../js/vault/core.js';
import { fitCamera, toWorld, zoomAt } from '../../js/vault/graph-canvas.js';
import { LayoutRun } from '../../js/vault/graph-layout.js';
import {
    GROUPS,
    carryPositions,
    findNodes,
    graphCommands,
    makeModel,
    mixColors,
    neighbours,
    parseColor,
    sameShape,
    themeColors,
} from '../../js/vault/graph-model.js';
import { VaultGraph } from '../../js/vault/graph.js';
import { VaultSearch } from '../../js/vault/search.js';
import { Emitter } from '../../js/utils.js';

const sample = () => [
    { path: 'Home.md', kind: 'note', text: 'Start at [[Plan]] and [[Idea]]. Also [[Nowhere]].' },
    {
        path: 'Projects/Plan.md',
        kind: 'note',
        text: '---\ntags: [work]\n---\nThe plan for #launch. ![[diagram.png]] Back [[Home]].',
    },
    { path: 'Projects/Ideas/Idea.md', kind: 'note', text: 'An idea for #work. See [the plan](../Plan.md).' },
    { path: 'Projects/diagram.png', kind: 'image' },
    { path: 'Lonely.md', kind: 'note', text: 'No links here.' },
    { path: '.obsidian/app.json', kind: 'config', text: '{}' },
];

const vaultOf = (files = sample()) => {
    const v = new CoreVault();
    v.load(files);
    return v;
};

/** Edges as sorted "a -> b" pairs of keys, order-free. */
const edges = (g) =>
    Array.from({ length: g.edgeCount }, (_, e) => [g.keys[g.src[e]], g.keys[g.dst[e]]].sort().join(' - ')).sort();

describe('the core graph (nosk_graph)', () => {
    it('has a node per note and an edge per linked pair, once', () => {
        const g = vaultOf().graph();
        expect(g.keys).toEqual(['Home.md', 'Lonely.md', 'Projects/Ideas/Idea.md', 'Projects/Plan.md']);
        expect([...g.kinds]).toEqual([NODE.note, NODE.note, NODE.note, NODE.note]);
        expect(edges(g)).toEqual([
            'Home.md - Projects/Ideas/Idea.md',
            'Home.md - Projects/Plan.md',
            'Projects/Ideas/Idea.md - Projects/Plan.md',
        ]);
        expect(g.focus).toBe(-1);
    });

    it('adds attachments, tags and unresolved links when asked', () => {
        const g = vaultOf().graph({ attachments: true, tags: true, missing: true });
        const kind = (key) => g.kinds[g.keys.indexOf(key)];
        expect(kind('Projects/diagram.png')).toBe(NODE.attachment);
        expect(kind('work')).toBe(NODE.tag);
        expect(kind('launch')).toBe(NODE.tag);
        expect(kind('Nowhere')).toBe(NODE.missing);
        expect(edges(g)).toContain('Projects/Plan.md - Projects/diagram.png');
        expect(edges(g)).toContain('Projects/Ideas/Idea.md - work');
        expect(edges(g)).toContain('Home.md - Nowhere');
    });

    it('can leave out orphans', () => {
        expect(vaultOf().graph({ orphans: false }).keys).not.toContain('Lonely.md');
    });

    it('groups notes by top folder and by their most used tag', () => {
        const g = vaultOf().graph();
        const at = (key) => g.keys.indexOf(key);
        expect(g.folders[g.folder[at('Projects/Ideas/Idea.md')]]).toBe('Projects');
        // Notes at the root are a group of their own ("/" in the legend).
        expect(g.folders[g.folder[at('Home.md')]]).toBe('');
        expect(g.tags[g.tag[at('Projects/Plan.md')]]).toBe('work');
        expect(g.tag[at('Lonely.md')]).toBe(0xffffffff);
    });

    it('gives the neighbourhood of a note for the local graph', () => {
        const v = vaultOf([...sample(), { path: 'Far.md', kind: 'note', text: '[[Lonely]] [[Idea]]' }]);
        const one = v.graph({ focus: 'Lonely.md', depth: 1 });
        expect(one.keys).toEqual(['Far.md', 'Lonely.md']);
        expect(one.keys[one.focus]).toBe('Lonely.md');
        const two = v.graph({ focus: 'Lonely.md', depth: 2 });
        expect(two.keys).toContain('Projects/Ideas/Idea.md');
        expect(two.keys).not.toContain('Home.md');
        expect(v.graph({ focus: 'Missing.md' }).count).toBe(0);
    });

    it('follows edits and removals note by note', () => {
        const v = vaultOf();
        v.set('Lonely.md', 'note', 'Now with [[Home]].');
        expect(edges(v.graph())).toContain('Home.md - Lonely.md');
        v.set('New.md', 'note', '[[Lonely]]');
        expect(v.graph().keys).toContain('New.md');
        v.remove('Projects/Plan.md');
        const g = v.graph({ missing: true });
        expect(g.keys).not.toContain('Projects/Plan.md');
        expect(g.kinds[g.keys.indexOf('Plan')]).toBe(NODE.missing);
    });

    it('decodes an empty graph', () => {
        const bytes = new Uint8Array(20);
        new DataView(bytes.buffer).setUint32(16, 0xffffffff, true);
        const g = decodeGraph(bytes);
        expect(g.count).toBe(0);
        expect(g.focus).toBe(-1);
    });
});

describe('the core layout', () => {
    // Two groups of six, all linked within, one link between them.
    const clusters = () => {
        const src = [];
        const dst = [];
        for (const base of [0, 6])
            for (let a = 0; a < 6; a++)
                for (let b = a + 1; b < 6; b++) {
                    src.push(base + a);
                    dst.push(base + b);
                }
        src.push(0);
        dst.push(6);
        return { count: 12, src, dst };
    };
    const gap = (p, a, b) => Math.hypot(p[a * 2] - p[b * 2], p[a * 2 + 1] - p[b * 2 + 1]);

    it('settles with linked nodes close and groups apart', () => {
        const layout = new CoreLayout(clusters());
        let ticks = 0;
        while (!layout.tick(10) && ticks < 1000) ticks += 10;
        expect(layout.settled).toBe(true);
        const p = layout.positions();
        expect(p).toHaveLength(24);
        expect([...p].every(Number.isFinite)).toBe(true);
        expect(gap(p, 1, 2)).toBeLessThan(gap(p, 1, 8));
        layout.free();
    });

    it('holds a pinned node where it is put, and its neighbours follow', () => {
        const layout = new CoreLayout(clusters());
        layout.tick(300);
        layout.pin(3, 500, -200);
        const away = gap(layout.positions(), 3, 4);
        layout.heat(0.5, 0);
        layout.tick(100);
        const p = layout.positions();
        expect(p[6]).toBeCloseTo(500);
        expect(p[7]).toBeCloseTo(-200);
        expect(gap(p, 3, 4)).toBeLessThan(away / 2);
        layout.unpin(3);
        layout.heat(0.5, 0);
        layout.tick(100);
        expect(layout.positions()[6]).not.toBeCloseTo(500);
        layout.free();
    });

    it('starts unplaced nodes next to placed neighbours', () => {
        const x = [0, 400, NaN];
        const y = [0, 400, NaN];
        const layout = new CoreLayout({ count: 3, src: [0], dst: [2], x, y, alpha: 0.1 });
        const p = layout.positions();
        expect(Math.hypot(p[4], p[5])).toBeLessThan(Math.hypot(p[4] - 400, p[5] - 400));
        layout.free();
    });

    it('runs on the page when there are no workers, and reports as it goes', async () => {
        const updates = [];
        const run = await new Promise((resolve) => {
            const r = new LayoutRun(clusters(), (run) => {
                updates.push(run.ticks);
                if (run.settled) resolve(run);
            });
            expect(r.mode).toBe('inline');
            expect(r.pos).toHaveLength(24);
        });
        expect(run.settled).toBe(true);
        expect(run.ticks).toBeGreaterThan(50);
        expect(updates.length).toBeGreaterThan(0);
        run.stop();
    });
});

describe('the graph model', () => {
    const model = (opts) => makeModel(vaultOf().graph({ tags: true, missing: true }), opts);

    it('labels nodes, counts links and sizes nodes by them', () => {
        const m = model();
        const at = (key) => m.keys.indexOf(key);
        expect(m.labels[at('Projects/Plan.md')]).toBe('Plan');
        expect(m.labels[at('work')]).toBe('#work');
        expect(m.labels[at('Nowhere')]).toBe('Nowhere');
        expect(m.degree[at('Lonely.md')]).toBe(0);
        expect(m.radius[at('Projects/Plan.md')]).toBeGreaterThan(m.radius[at('Lonely.md')]);
        expect([...neighbours(m, at('Lonely.md'))]).toEqual([at('Lonely.md')]);
        expect(neighbours(m, at('Home.md')).has(at('Projects/Plan.md'))).toBe(true);
        // Adjacency both ways.
        expect(m.offsets[m.count]).toBe(m.edgeCount * 2);
    });

    it('colours by folder or tag, with a legend', () => {
        const byFolder = model({ colorBy: 'folder' });
        expect(byFolder.legend).toEqual([
            { label: '/', count: 2, group: 0 },
            { label: 'Projects', count: 2, group: 1 },
        ]);
        expect(byFolder.group[byFolder.keys.indexOf('Home.md')]).toBe(0);
        expect(byFolder.group[byFolder.keys.indexOf('work')]).toBe(-1);
        const byTag = model({ colorBy: 'tag' });
        expect(byTag.legend.map((l) => l.label)).toEqual(['#work']);
        expect(model({ colorBy: 'none' }).legend).toEqual([]);
    });

    it('puts groups past the eighth into "other"', () => {
        const files = Array.from({ length: GROUPS + 2 }, (_, i) => ({ path: `F${i}/n.md`, kind: 'note', text: '' }));
        const m = makeModel(vaultOf(files).graph(), { colorBy: 'folder' });
        expect(m.legend).toHaveLength(GROUPS + 1);
        expect(m.legend.at(-1)).toMatchObject({ label: 'other', count: 2, group: GROUPS });
    });

    it('carries positions over by key, and knows an unchanged graph', () => {
        const a = model();
        const pos = new Float32Array(a.count * 2).map((_, i) => i);
        const keys = ['Home.md', 'Brand new.md'];
        const { x, y, known } = carryPositions(a.keys, pos, keys);
        expect(known).toBe(1);
        expect([x[0], y[0]]).toEqual([pos[a.keys.indexOf('Home.md') * 2], pos[a.keys.indexOf('Home.md') * 2 + 1]]);
        expect(Number.isNaN(x[1])).toBe(true);
        expect(carryPositions(undefined, undefined, keys).known).toBe(0);
        expect(sameShape(a, model())).toBe(true);
        const v = vaultOf();
        v.set('Lonely.md', 'note', '[[Home]]');
        expect(sameShape(a, makeModel(v.graph({ tags: true, missing: true })))).toBe(false);
    });

    it('finds nodes by name or path, closest names first', () => {
        const m = makeModel(
            vaultOf([
                { path: 'Plan.md', kind: 'note', text: '[[Plans]] [[Big Plan]]' },
                { path: 'Plans.md', kind: 'note', text: '' },
                { path: 'Big Plan.md', kind: 'note', text: '[[Plans]]' },
                { path: 'Planning/x.md', kind: 'note', text: '' },
            ]).graph(),
        );
        expect(findNodes(m, 'plan').map((i) => m.keys[i])).toEqual([
            'Plan.md',
            'Plans.md',
            'Big Plan.md',
            'Planning/x.md',
        ]);
        expect(findNodes(m, 'big plan').map((i) => m.keys[i])).toEqual(['Big Plan.md']);
        expect(findNodes(m, '  ')).toEqual([]);
    });
});

describe('graph commands', () => {
    const actions = { openGraph: () => 'open', toggleLocal: () => 'toggle' };

    it('offers the graph view, and the local graph on a note', () => {
        expect(graphCommands('g', actions)).toEqual([]);
        expect(graphCommands('graph', actions).map((c) => c.label)).toEqual(['graph view']);
        expect(graphCommands('graph', { ...actions, canLocal: true }).map((c) => c.label)).toEqual([
            'graph view',
            'local graph',
        ]);
        expect(graphCommands('loc gr', { ...actions, canLocal: true, localOpen: true }).map((c) => c.label)).toEqual([
            'hide local graph',
        ]);
        const [item] = graphCommands('gra vi', actions);
        expect(item).toMatchObject({ kind: 'command', hint: 'Alt+G' });
        expect(item.run()).toBe('open');
    });
});

describe('graph colours and camera', () => {
    it('reads colours from the theme', () => {
        expect(parseColor('#fff')).toEqual([255, 255, 255, 1]);
        expect(parseColor('#11223380')).toEqual([17, 34, 51, 128 / 255]);
        expect(parseColor('rgb(1, 2, 3)')).toEqual([1, 2, 3, 1]);
        expect(parseColor('rgba(1 2 3 / 0.5)')).toEqual([1, 2, 3, 0.5]);
        expect(parseColor('tomato')).toBe(null);
        expect(mixColors('#000000', '#ffffff')).toBe('rgb(128, 128, 128)');
        const vars = { '--bg': '#f5f5f5', '--blue': '#0000ff', '--amber': '#aa5500' };
        const colors = themeColors((name) => vars[name] ?? '');
        expect(colors.light).toBe(true);
        expect(colors.groups[0]).toBe('#0000ff');
        expect(colors.accent).toBe('#aa5500');
        expect(colors.groups).toHaveLength(GROUPS);
        expect(themeColors(() => '').light).toBe(false);
    });

    it('zooms around the pointer and fits the graph', () => {
        const cam = { x: 10, y: -5, k: 2 };
        const before = toWorld(cam, 800, 600, 100, 50);
        const after = zoomAt(cam, 800, 600, 100, 50, 1.5);
        expect(after.k).toBe(3);
        const still = toWorld(after, 800, 600, 100, 50);
        expect(still.x).toBeCloseTo(before.x);
        expect(still.y).toBeCloseTo(before.y);
        expect(zoomAt(cam, 800, 600, 0, 0, 1e9).k).toBe(8);
        const fit = fitCamera(new Float32Array([-100, -50, 100, 50, NaN, NaN]), 3, 440, 240, 20);
        expect(fit).toEqual({ x: 0, y: 0, k: 2 });
        expect(fitCamera(new Float32Array([NaN, NaN]), 1, 100, 100)).toEqual({ x: 0, y: 0, k: 1 });
    });
});

describe('VaultGraph', () => {
    let files;
    let sync;
    let graph;
    const location = { hash: '' };

    beforeEach(() => {
        localStorage.clear();
        files = new Map(sample().map((f) => [f.path, { ...f }]));
        sync = new Emitter();
        sync.files = async () => [...files.values()];
        sync.text = async (path) => files.get(path)?.text ?? null;
        sync.entry = async (path) => ({ file: files.get(path) ?? null, edit: null });
        // jsdom has no canvas: the view still builds, it just doesn't paint.
        vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null);
        graph = new VaultGraph({
            sync,
            search: new VaultSearch({ allFiles: () => sync.files() }),
            navigate: (hash) => (location.hash = hash),
        });
    });

    afterEach(() => {
        graph.stop();
        vi.restoreAllMocks();
        document.body.replaceChildren();
    });

    it('patches the core note by note as the vault changes', async () => {
        expect((await graph.data(graph.options())).count).toBe(4);
        files.get('Lonely.md').text = 'Linked to [[Home]] now.';
        files.set('Fresh.md', { path: 'Fresh.md', kind: 'note', text: '[[Lonely]]' });
        files.delete('Projects/Ideas/Idea.md');
        sync.emit('local', { paths: ['Lonely.md'] });
        sync.emit('changed', { changed: ['Fresh.md'], removed: ['Projects/Ideas/Idea.md'] });
        const g = await graph.data(graph.options());
        expect(g.keys).toEqual(['Fresh.md', 'Home.md', 'Lonely.md', 'Projects/Plan.md']);
        expect(edges(g)).toContain('Home.md - Lonely.md');
        expect(edges(g)).toContain('Fresh.md - Lonely.md');
    });

    it('reloads the whole vault after a big change', async () => {
        await graph.data(graph.options());
        const load = vi.spyOn(graph.search.vault, 'load');
        const changed = Array.from({ length: 300 }, (_, i) => `N${i}.md`);
        for (const path of changed) files.set(path, { path, kind: 'note', text: '[[Home]]' });
        sync.emit('changed', { changed });
        expect((await graph.data(graph.options())).count).toBe(304);
        expect(load).toHaveBeenCalledTimes(1);
    });

    it('shows the whole graph with its controls, and saves the toggles', async () => {
        const view = document.createElement('div');
        document.body.append(view);
        await graph.showGlobal(view, { current: 'Home.md' });
        expect(view.querySelector('canvas.graph-canvas')).not.toBe(null);
        expect(view.querySelector('.graph-counts').textContent).toBe('4 notes · 3 links');
        expect([...view.querySelectorAll('.graph-legend__label')].map((e) => e.textContent)).toEqual(['/', 'Projects']);
        const pane = graph.global;
        expect(pane.model.keys[pane.canvas.current]).toBe('Home.md');
        view.querySelector('[data-toggle="tags"]').click();
        await vi.waitFor(() => expect(pane.model.kinds).toContain(NODE.tag));
        expect(JSON.parse(localStorage.getItem('nosk.graph')).tags).toBe(true);
        // Searching highlights; clicking a node opens it.
        const search = view.querySelector('.graph-search');
        search.value = 'plan';
        search.dispatchEvent(new Event('input'));
        expect(pane.model.keys[pane.matches[0]]).toBe('Projects/Plan.md');
        pane.canvas.onOpen(pane.matches[0]);
        expect(location.hash).toBe('#/n/Projects%2FPlan.md');
        pane.canvas.onOpen(pane.model.keys.indexOf('work'));
        expect(location.hash).toBe('#/tag/work');
        graph.leave();
        expect(view.querySelector('canvas')).toBe(null);
        expect(graph.places.keys).toContain('Home.md');
    });

    it('opens the local graph beside a note and follows it', async () => {
        graph.noteOpened('Lonely.md', 'note');
        expect(document.querySelector('.graph-local')).toBe(null);
        expect(graph.commands('local').map((c) => c.label)).toEqual(['local graph']);
        const button = graph.localButton();
        button.click();
        expect(button.classList.contains('is-active') || graph.settings.local).toBe(true);
        const panel = document.querySelector('.graph-local');
        expect(panel).not.toBe(null);
        await vi.waitFor(() => expect(graph.local.model?.keys).toEqual(['Lonely.md']));
        graph.leave();
        expect(panel.hidden).toBe(true);
        graph.noteOpened('Home.md', 'note');
        expect(panel.hidden).toBe(false);
        await vi.waitFor(() => expect(graph.local.model?.keys).toContain('Projects/Plan.md'));
        expect(graph.local.model.keys[graph.local.model.focus]).toBe('Home.md');
        graph.toggleLocal();
        expect(document.querySelector('.graph-local')).toBe(null);
        expect(JSON.parse(localStorage.getItem('nosk.graph')).local).toBe(false);
    });
});
