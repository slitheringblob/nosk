// What the graph view draws, from the core's graph (`CoreVault.graph`, core/graph.blood): labels,
// colour groups and sizes per node, adjacency for highlighting, positions carried over between
// versions of the graph, and search. No DOM here, so it's all testable.
import { NODE } from './core.js';
import { displayName } from './links.js';

/** How many colour groups get their own colour; the rest share "other". */
export const GROUPS = 8;
const NONE = 0xffffffff;

/**
 * The model for `data` (a decoded `nosk_graph`). `colorBy` is "folder", "tag" or "none".
 * Returns typed arrays per node (`group`: legend index or -1, `radius`, `degree`), CSR adjacency
 * (`offsets`, `targets`), `labels`, and `legend` entries { label, count, group }.
 */
export function makeModel(data, { colorBy = 'folder' } = {}) {
    const { count, edgeCount, src, dst, kinds, keys } = data;
    const degree = new Uint32Array(count);
    for (let i = 0; i < edgeCount; i++) {
        degree[src[i]] += 1;
        degree[dst[i]] += 1;
    }
    const offsets = new Uint32Array(count + 1);
    for (let i = 0; i < count; i++) offsets[i + 1] = offsets[i] + degree[i];
    const fill = offsets.slice(0, count);
    const targets = new Uint32Array(edgeCount * 2);
    for (let i = 0; i < edgeCount; i++) {
        targets[fill[src[i]]++] = dst[i];
        targets[fill[dst[i]]++] = src[i];
    }
    const radius = new Float32Array(count);
    const labels = new Array(count);
    for (let i = 0; i < count; i++) {
        const kind = kinds[i];
        radius[i] = Math.min(18, (kind === NODE.note ? 3.5 : 2.5) + Math.sqrt(degree[i]) * 1.1);
        labels[i] = kind === NODE.tag ? `#${keys[i]}` : kind === NODE.missing ? keys[i] : displayName(keys[i]);
    }
    const { group, legend } = groups(data, colorBy);
    return {
        count,
        edgeCount,
        src,
        dst,
        kinds,
        keys,
        labels,
        degree,
        radius,
        offsets,
        targets,
        group,
        legend,
        focus: data.focus,
    };
}

/** Each note's colour group (legend index, or -1 for none) and the legend, biggest first. */
function groups(data, colorBy) {
    const { count, kinds } = data;
    const group = new Int16Array(count).fill(-1);
    if (colorBy !== 'folder' && colorBy !== 'tag') return { group, legend: [] };
    const index = colorBy === 'folder' ? data.folder : data.tag;
    const names = colorBy === 'folder' ? data.folders : data.tags;
    // Count only the nodes this graph shows (the core's order is vault-wide for tags).
    const counts = new Map();
    for (let i = 0; i < count; i++) {
        if (kinds[i] !== NODE.note || index[i] === NONE) continue;
        counts.set(index[i], (counts.get(index[i]) ?? 0) + 1);
    }
    const ranked = [...counts.entries()].sort((a, b) => b[1] - a[1] || a[0] - b[0]);
    const slot = new Map();
    const legend = [];
    ranked.forEach(([g, n], k) => {
        if (k < GROUPS) {
            slot.set(g, k);
            const name = names[g] ?? '';
            legend.push({ label: colorBy === 'tag' ? `#${name}` : name || '/', count: n, group: k });
        }
    });
    const rest = ranked.slice(GROUPS).reduce((n, [, c]) => n + c, 0);
    if (rest) legend.push({ label: 'other', count: rest, group: GROUPS });
    for (let i = 0; i < count; i++) {
        if (kinds[i] !== NODE.note || index[i] === NONE) continue;
        group[i] = slot.get(index[i]) ?? GROUPS;
    }
    return { group, legend };
}

/**
 * Starting positions for `keys`: where the same key was in the previous graph, NaN for new nodes
 * (the layout places them by their neighbours). `known` counts the carried ones.
 */
export function carryPositions(oldKeys, oldPositions, keys) {
    const x = new Float64Array(keys.length).fill(NaN);
    const y = new Float64Array(keys.length).fill(NaN);
    let known = 0;
    if (oldKeys && oldPositions) {
        const at = new Map();
        oldKeys.forEach((key, i) => at.set(key, i));
        keys.forEach((key, i) => {
            const j = at.get(key);
            if (j === undefined) return;
            x[i] = oldPositions[j * 2];
            y[i] = oldPositions[j * 2 + 1];
            known++;
        });
    }
    return { x, y, known };
}

/** True when two graphs have the same nodes and edges (so the layout can stay as it is). */
export function sameShape(a, b) {
    if (!a || !b || a.count !== b.count || a.edgeCount !== b.edgeCount) return false;
    for (let i = 0; i < a.count; i++) if (a.keys[i] !== b.keys[i]) return false;
    for (let i = 0; i < a.edgeCount; i++) if (a.src[i] !== b.src[i] || a.dst[i] !== b.dst[i]) return false;
    return true;
}

/** Nodes whose label or path contains every word of `query`: closest names first, then best connected. */
export function findNodes(model, query) {
    const words = String(query || '')
        .toLowerCase()
        .split(/\s+/)
        .filter(Boolean);
    if (!words.length) return [];
    const whole = words.join(' ');
    const out = [];
    const rank = new Map();
    for (let i = 0; i < model.count; i++) {
        const label = model.labels[i].toLowerCase();
        const hay = `${label}\n${model.keys[i].toLowerCase()}`;
        if (!words.every((w) => hay.includes(w))) continue;
        out.push(i);
        // The name itself, then names starting with it, then names with it, then paths.
        rank.set(i, label === whole ? 0 : label.startsWith(whole) ? 1 : words.every((w) => label.includes(w)) ? 2 : 3);
    }
    return out.sort((a, b) => rank.get(a) - rank.get(b) || model.degree[b] - model.degree[a] || a - b);
}

/** `i` and the nodes it is joined to. */
export function neighbours(model, i) {
    const out = new Set([i]);
    for (let k = model.offsets[i]; k < model.offsets[i + 1]; k++) out.add(model.targets[k]);
    return out;
}

/** Command-palette entries for the graph that match `query` (2+ letters of a word in them). */
export function graphCommands(query, { openGraph, toggleLocal, localOpen = false, canLocal = false }) {
    const q = String(query || '')
        .trim()
        .toLowerCase();
    if (q.length < 2) return [];
    const commands = [{ label: 'graph view', hint: 'Alt+G', run: openGraph }];
    if (canLocal)
        commands.push({ label: localOpen ? 'hide local graph' : 'local graph', hint: 'Alt+L', run: toggleLocal });
    const words = q.split(/\s+/);
    return commands
        .filter((c) => words.every((w) => c.label.split(' ').some((part) => part.startsWith(w))))
        .map((c) => ({ icon: '⌘', label: c.label, kind: 'command', hint: c.hint, run: c.run }));
}

// ------------------------------------------------------------------ colours

/** "#rgb", "#rrggbb", "#rrggbbaa" or "rgb(a)(...)" as [r, g, b, a] (0–255, a 0–1); null if not. */
export function parseColor(value) {
    const s = String(value || '').trim();
    let m = s.match(/^#([0-9a-f]{3,8})$/i);
    if (m) {
        let h = m[1];
        if (h.length === 3 || h.length === 4) h = [...h].map((c) => c + c).join('');
        if (h.length !== 6 && h.length !== 8) return null;
        const n = (k) => parseInt(h.slice(k, k + 2), 16);
        return [n(0), n(2), n(4), h.length === 8 ? n(6) / 255 : 1];
    }
    m = s.match(/^rgba?\(([^)]+)\)$/i);
    if (m) {
        const parts = m[1]
            .split(/[\s,/]+/)
            .filter(Boolean)
            .map(Number);
        if (parts.length < 3 || parts.some(Number.isNaN)) return null;
        return [parts[0], parts[1], parts[2], parts.length > 3 ? parts[3] : 1];
    }
    return null;
}

/** `a` mixed with `b` (t = share of b), as an rgb() string. */
export function mixColors(a, b, t = 0.5) {
    const ca = parseColor(a);
    const cb = parseColor(b);
    if (!ca || !cb) return a;
    const m = (k) => Math.round(ca[k] * (1 - t) + cb[k] * t);
    return `rgb(${m(0)}, ${m(1)}, ${m(2)})`;
}

/** The graph's colours from the theme's CSS variables (`read(name)` returns a variable). */
export function themeColors(read) {
    const v = (name, fallback) => read(name)?.trim() || fallback;
    const blue = v('--blue', '#7aa2f7');
    const green = v('--green', '#9ece6a');
    const violet = v('--violet', '#bb9af7');
    const orange = v('--orange', '#ff9e64');
    const cyan = v('--cyan', '#7dcfff');
    const rose = v('--rose', '#f7768e');
    const txt = v('--txt', '#e4e8f7');
    return {
        bg: v('--bg', '#06070b'),
        text: txt,
        label: v('--txt-2', '#9ba3c4'),
        muted: v('--txt-3', '#747b9e'),
        faint: v('--txt-4', '#3a4060'),
        edge: v('--bdr-hi', '#c0caf533'),
        accent: v('--amber', '#fbbf24'),
        accentSoft: v('--amber-soft', '#fcd34d'),
        groups: [blue, green, violet, orange, cyan, rose, mixColors(orange, rose), mixColors(green, cyan)],
        other: v('--txt-3', '#747b9e'),
        font: v('--mono', 'ui-monospace, monospace'),
        mix: (a, b, t) => mixColors(a, b, t),
        light:
            (parseColor(v('--bg', '#000'))
                ?.slice(0, 3)
                .reduce((s, c) => s + c, 0) ?? 0) > 382,
    };
}
