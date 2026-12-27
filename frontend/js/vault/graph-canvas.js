// The graph, drawn on a <canvas>: pan and zoom (wheel, pinch), drag nodes, hover to see a node's
// neighbours, click to open. The layout runs in the core, in a worker (graph-layout.js), and
// sends positions as it settles; this only draws. Nothing is drawn while nothing moves.
import { NODE } from './core.js';
import { LayoutRun } from './graph-layout.js';
import { GROUPS, carryPositions, neighbours, sameShape, themeColors } from './graph-model.js';

const MIN_ZOOM = 0.02;
const MAX_ZOOM = 8;
const MAX_LABELS = 300;
const CLICK_SLOP = 4;
/** Edges per stroked path. */
const EDGE_BATCH = 2000;
/** Edges above which a settling layout is drawn at half the frame rate. */
const BIG_GRAPH = 4000;

/** Screen point (px from the canvas' top left) to world coordinates. */
export function toWorld(cam, width, height, sx, sy) {
    return { x: cam.x + (sx - width / 2) / cam.k, y: cam.y + (sy - height / 2) / cam.k };
}

/** The camera after zooming by `factor` around screen point (sx, sy), which stays put. */
export function zoomAt(cam, width, height, sx, sy, factor) {
    const k = Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, cam.k * factor));
    const before = toWorld(cam, width, height, sx, sy);
    const next = { ...cam, k };
    const after = toWorld(next, width, height, sx, sy);
    return { x: cam.x + before.x - after.x, y: cam.y + before.y - after.y, k };
}

/** The camera that shows every position, with `pad` px of margin. */
export function fitCamera(pos, count, width, height, pad = 40) {
    if (!count || !pos) return { x: 0, y: 0, k: 1 };
    let x0 = Infinity;
    let y0 = Infinity;
    let x1 = -Infinity;
    let y1 = -Infinity;
    for (let i = 0; i < count; i++) {
        const x = pos[i * 2];
        const y = pos[i * 2 + 1];
        if (!Number.isFinite(x) || !Number.isFinite(y)) continue;
        if (x < x0) x0 = x;
        if (x > x1) x1 = x;
        if (y < y0) y0 = y;
        if (y > y1) y1 = y;
    }
    if (x0 === Infinity) return { x: 0, y: 0, k: 1 };
    const w = Math.max(x1 - x0, 1);
    const h = Math.max(y1 - y0, 1);
    const k = Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, Math.min((width - pad * 2) / w, (height - pad * 2) / h, 2)));
    return { x: (x0 + x1) / 2, y: (y0 + y1) / 2, k };
}

export class GraphCanvas {
    /**
     * `onOpen(i)` runs when a node is clicked; `compact` draws smaller labels (the local graph).
     */
    constructor({ parent, onOpen = () => {}, compact = false, label = 'Graph of the vault' }) {
        this.onOpen = onOpen;
        this.compact = compact;
        this.canvas = document.createElement('canvas');
        this.canvas.className = 'graph-canvas';
        this.canvas.tabIndex = 0;
        this.canvas.setAttribute('role', 'img');
        this.canvas.setAttribute('aria-label', label);
        // For debugging (and the browser check): the element knows its view.
        this.canvas.graph = this;
        parent.append(this.canvas);
        this.ctx = this.canvas.getContext?.('2d') ?? null;
        this.width = 0;
        this.height = 0;
        this.dpr = 1;
        this.cam = { x: 0, y: 0, k: 1 };
        this.autoFit = true;
        this.model = null;
        this.layout = null;
        this.pos = null;
        this.hover = -1;
        this.current = -1;
        this.matches = null;
        this.matchList = [];
        this.pointers = new Map();
        this.gesture = null;
        this.raf = 0;
        this.drawnAt = 0;
        this.stats = { frames: 0, frameMs: [] };
        this.widths = null;
        this.readColors();
        this.bind();
        this.resize();
    }

    readColors() {
        const style = getComputedStyle(document.documentElement);
        this.colors = themeColors((name) => style.getPropertyValue(name));
        this.widths = null;
        this.request();
    }

    bind() {
        const c = this.canvas;
        this.listeners = [
            [c, 'pointerdown', (e) => this.down(e)],
            [c, 'pointermove', (e) => this.move(e)],
            [c, 'pointerup', (e) => this.up(e)],
            [c, 'pointercancel', (e) => this.up(e, true)],
            [c, 'pointerleave', () => this.setHover(-1)],
            [c, 'wheel', (e) => this.wheel(e), { passive: false }],
            [c, 'keydown', (e) => this.key(e)],
        ];
        for (const [target, type, fn, opts] of this.listeners) target.addEventListener(type, fn, opts);
        if (typeof ResizeObserver !== 'undefined') {
            this.resizer = new ResizeObserver(() => this.resize());
            this.resizer.observe(c);
        }
    }

    destroy() {
        cancelAnimationFrame(this.raf);
        this.raf = 0;
        for (const [target, type, fn, opts] of this.listeners) target.removeEventListener(type, fn, opts);
        this.resizer?.disconnect();
        this.layout?.stop();
        this.layout = null;
        this.canvas.remove();
        this.destroyed = true;
    }

    resize() {
        const rect = this.canvas.getBoundingClientRect();
        const dpr = Math.min(window.devicePixelRatio || 1, 2);
        const w = Math.round(rect.width);
        const h = Math.round(rect.height);
        if (w === this.width && h === this.height && dpr === this.dpr) return;
        this.width = w;
        this.height = h;
        this.dpr = dpr;
        this.canvas.width = Math.max(1, Math.round(w * dpr));
        this.canvas.height = Math.max(1, Math.round(h * dpr));
        if (this.autoFit) this.fit();
        this.request();
    }

    // ------------------------------------------------------------ data

    /**
     * Show `model` (graph-model.js). Nodes that were already shown keep their places; new ones
     * start next to their neighbours, and the layout only warms up as much as the change needs.
     */
    setGraph(model, prior = null) {
        const old = this.model;
        this.model = model;
        this.hover = -1;
        this.widths = null;
        if (old && this.pos && sameShape(old, model)) {
            this.request();
            return;
        }
        // Places from the graph on screen, or from an earlier visit (`prior`: { keys, pos }).
        const from = old && this.pos ? { keys: old.keys, pos: this.pos } : prior;
        const { x, y, known } = carryPositions(from?.keys, from?.pos, model.keys);
        const fresh = model.count - known;
        // A few new nodes nudge the rest; a new graph starts hot.
        const alpha = !known ? 1 : Math.min(1, 0.05 + (fresh / Math.max(1, model.count)) * 2);
        this.layout?.stop();
        this.layout = new LayoutRun({ count: model.count, src: model.src, dst: model.dst, x, y, alpha }, (run) =>
            this.moved(run),
        );
        this.pos = this.layout.pos;
        this.stats.frameMs = [];
        this.canvas.dataset.layout = this.layout.mode;
        if (!known) this.autoFit = true;
        if (this.autoFit) this.fit();
        this.request();
    }

    /** Forget the graph: the next one starts its layout afresh. */
    clear() {
        this.layout?.stop();
        this.layout = null;
        this.model = null;
        this.pos = null;
        this.autoFit = true;
        this.request();
    }

    /** Mark node `i` (the note you're on), -1 for none. */
    setCurrent(i) {
        this.current = i;
        this.request();
    }

    /** Highlight these nodes (search), dimming the rest; null clears. */
    setMatches(list) {
        this.matchList = list || [];
        this.matches = list ? new Set(list) : null;
        this.request();
    }

    // ------------------------------------------------------------ camera

    fit(animate = false) {
        if (!this.model || !this.width) return;
        const pad = this.compact ? 16 : 48;
        const target = fitCamera(this.pos, this.model.count, this.width, this.height, pad);
        if (animate) this.animateTo(target);
        else this.cam = target;
        this.request();
    }

    /** Centre on node `i`, zoomed in enough to read its neighbours. */
    centerOn(i) {
        if (!this.pos || i < 0) return;
        this.autoFit = false;
        this.animateTo({ x: this.pos[i * 2], y: this.pos[i * 2 + 1], k: Math.max(this.cam.k, 1.6) });
    }

    animateTo(target) {
        const from = { ...this.cam };
        const start = performance.now();
        this.anim = (now) => {
            const t = Math.min(1, (now - start) / 280);
            const e = 1 - (1 - t) ** 3;
            this.cam = {
                x: from.x + (target.x - from.x) * e,
                y: from.y + (target.y - from.y) * e,
                k: from.k * (target.k / from.k) ** e,
            };
            if (t >= 1) this.anim = null;
        };
        this.request();
    }

    zoomBy(factor, sx = this.width / 2, sy = this.height / 2) {
        this.autoFit = false;
        this.anim = null;
        this.cam = zoomAt(this.cam, this.width, this.height, sx, sy, factor);
        this.request();
    }

    // ------------------------------------------------------------ frames

    request() {
        if (this.raf || this.destroyed || typeof requestAnimationFrame === 'undefined') return;
        this.raf = requestAnimationFrame((now) => this.frame(now));
    }

    /** New positions from the layout. */
    moved(run) {
        if (run !== this.layout) return;
        this.pos = run.pos;
        if (run.settled) this.report();
        if (this.autoFit) this.fit();
        this.request();
    }

    frame(now) {
        this.raf = 0;
        if (!this.canvas.isConnected) return;
        // While a big layout settles on its own, a picture every other frame is plenty and leaves
        // the GPU room (a slow one otherwise falls behind and stalls the page).
        const settling = this.layout && !this.layout.settled && !this.gesture && !this.anim;
        if (settling && this.model?.edgeCount > BIG_GRAPH && now - this.drawnAt < 30) {
            this.request();
            return;
        }
        this.drawnAt = now;
        const start = performance.now();
        if (this.anim) this.anim(now);
        this.draw();
        this.stats.frames += 1;
        if (this.stats.frameMs.length < 2000) this.stats.frameMs.push(performance.now() - start);
        if (this.anim) this.request();
    }

    /** Timings on the element, for the curious (and the browser check). */
    report() {
        const ms = [...this.stats.frameMs].sort((a, b) => a - b);
        const d = this.canvas.dataset;
        const run = this.layout;
        d.layoutMs = run.settledMs.toFixed(0);
        d.ticks = String(run.ticks);
        d.tickMs = run.tickMs.toFixed(2);
        d.frameMs = ms.length ? (ms.reduce((a, b) => a + b, 0) / ms.length).toFixed(2) : '0';
        d.frameP95 = ms.length ? ms[Math.floor(ms.length * 0.95)].toFixed(2) : '0';
    }

    /** The nodes to emphasise (hovered node and its neighbours, else search matches), or null. */
    lit() {
        if (this.hover >= 0 && this.model) return neighbours(this.model, this.hover);
        return this.matches;
    }

    draw() {
        const { ctx, model, pos, colors } = this;
        if (!ctx) return;
        const { width, height, dpr, cam } = this;
        ctx.setTransform(1, 0, 0, 1, 0, 0);
        ctx.clearRect(0, 0, this.canvas.width, this.canvas.height);
        if (!model || !pos || !model.count) return;
        const k = cam.k;
        ctx.setTransform(k * dpr, 0, 0, k * dpr, (width / 2 - cam.x * k) * dpr, (height / 2 - cam.y * k) * dpr);
        const margin = 20 / k;
        const vx0 = cam.x - width / 2 / k - margin;
        const vx1 = cam.x + width / 2 / k + margin;
        const vy0 = cam.y - height / 2 / k - margin;
        const vy1 = cam.y + height / 2 / k + margin;
        const lit = this.lit();
        const { src, dst, edgeCount, count, kinds, radius } = model;

        // Edges, in one path; those touching the hovered node again on top.
        ctx.lineWidth = 1 / k;
        ctx.strokeStyle = colors.edge;
        ctx.globalAlpha = lit ? 0.35 : 1;
        // In batches: one huge path is slow to rasterise on some canvases (no GPU, or a busy one).
        let batch = 0;
        ctx.beginPath();
        for (let e = 0; e < edgeCount; e++) {
            const a = src[e] * 2;
            const b = dst[e] * 2;
            const ax = pos[a];
            const ay = pos[a + 1];
            const bx = pos[b];
            const by = pos[b + 1];
            if ((ax < vx0 && bx < vx0) || (ax > vx1 && bx > vx1) || (ay < vy0 && by < vy0) || (ay > vy1 && by > vy1))
                continue;
            ctx.moveTo(ax, ay);
            ctx.lineTo(bx, by);
            if (++batch === EDGE_BATCH) {
                ctx.stroke();
                ctx.beginPath();
                batch = 0;
            }
        }
        ctx.stroke();
        if (this.hover >= 0) {
            const h = this.hover;
            ctx.globalAlpha = 0.9;
            ctx.strokeStyle = colors.accent;
            ctx.lineWidth = 1.5 / k;
            ctx.beginPath();
            for (let j = model.offsets[h]; j < model.offsets[h + 1]; j++) {
                const t = model.targets[j] * 2;
                ctx.moveTo(pos[h * 2], pos[h * 2 + 1]);
                ctx.lineTo(pos[t], pos[t + 1]);
            }
            ctx.stroke();
        }

        // Nodes, one path per colour; dimmed ones first.
        const minR = 1.2 / k;
        const styles = GROUPS + 5;
        const order = this.bucket(lit, vx0, vx1, vy0, vy1);
        for (const dim of lit ? [true, false] : [false]) {
            ctx.globalAlpha = dim ? (colors.light ? 0.25 : 0.18) : 1;
            for (let s = 0; s < styles; s++) {
                const list = order[dim ? 1 : 0][s];
                if (!list.length) continue;
                ctx.fillStyle = this.styleColor(s);
                ctx.beginPath();
                for (const i of list) {
                    const x = pos[i * 2];
                    const y = pos[i * 2 + 1];
                    const r = Math.max(radius[i], minR);
                    const kind = kinds[i];
                    if (r * k < 1.6 || kind === NODE.attachment) {
                        ctx.rect(x - r, y - r, r * 2, r * 2);
                    } else if (kind === NODE.tag) {
                        ctx.moveTo(x, y - r);
                        ctx.lineTo(x + r, y);
                        ctx.lineTo(x, y + r);
                        ctx.lineTo(x - r, y);
                        ctx.closePath();
                    } else {
                        ctx.moveTo(x + r, y);
                        ctx.arc(x, y, r, 0, Math.PI * 2);
                    }
                }
                ctx.fill();
            }
        }
        ctx.globalAlpha = 1;
        // Rings: the current note, and the hovered node.
        for (const [i, color, width] of [
            [this.current, colors.accent, 2],
            [this.hover, colors.text, 1.5],
        ]) {
            if (i < 0 || i >= count) continue;
            ctx.strokeStyle = color;
            ctx.lineWidth = width / k;
            ctx.beginPath();
            ctx.arc(pos[i * 2], pos[i * 2 + 1], radius[i] + 3 / k, 0, Math.PI * 2);
            ctx.stroke();
        }
        this.drawLabels(lit, vx0, vx1, vy0, vy1);
    }

    /** Node indices by [dimmed?][style], visible ones only. */
    bucket(lit, vx0, vx1, vy0, vy1) {
        const { model, pos } = this;
        const styles = GROUPS + 5;
        const order = [Array.from({ length: styles }, () => []), Array.from({ length: styles }, () => [])];
        for (let i = 0; i < model.count; i++) {
            const x = pos[i * 2];
            const y = pos[i * 2 + 1];
            if (x < vx0 || x > vx1 || y < vy0 || y > vy1) continue;
            order[lit && !lit.has(i) ? 1 : 0][this.styleOf(i)].push(i);
        }
        return order;
    }

    /** 0..GROUPS-1 group colours, GROUPS other notes, then attachment, tag, missing, ungrouped. */
    styleOf(i) {
        const { kinds, group } = this.model;
        const kind = kinds[i];
        if (kind === NODE.attachment) return GROUPS + 1;
        if (kind === NODE.tag) return GROUPS + 2;
        if (kind === NODE.missing) return GROUPS + 3;
        const g = group[i];
        return g < 0 ? GROUPS + 4 : Math.min(g, GROUPS);
    }

    styleColor(s) {
        const c = this.colors;
        if (s < GROUPS) return c.groups[s];
        if (s === GROUPS) return c.other;
        if (s === GROUPS + 1) return c.muted;
        if (s === GROUPS + 2) return c.accentSoft;
        if (s === GROUPS + 3) return c.faint;
        return c.label;
    }

    /**
     * Names under nodes, in screen space: big nodes first as you zoom in, always the hovered
     * node and its neighbours, the current note and the top search matches. Overlaps are skipped.
     */
    drawLabels(lit, vx0, vx1, vy0, vy1) {
        const { ctx, model, pos, cam, width, height, dpr, colors } = this;
        const k = cam.k;
        const size = this.compact ? 10 : 11;
        ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
        ctx.font = `${size}px ${colors.font}`;
        ctx.textAlign = 'center';
        ctx.textBaseline = 'top';
        if (!this.widths || this.widths.length !== model.count) this.widths = new Float32Array(model.count).fill(-1);
        const must = new Set();
        if (this.hover >= 0 && lit) for (const i of lit) must.add(i);
        if (this.current >= 0) must.add(this.current);
        for (const i of this.matchList.slice(0, 40)) must.add(i);
        // Candidates: big enough on screen, in view.
        const show = this.compact ? 4.5 : 6;
        const cand = [];
        for (let i = 0; i < model.count; i++) {
            if (must.has(i)) continue;
            const x = pos[i * 2];
            const y = pos[i * 2 + 1];
            if (x < vx0 || x > vx1 || y < vy0 || y > vy1) continue;
            if (model.radius[i] * k >= show - 1.5 && (!lit || lit.has(i))) cand.push(i);
        }
        cand.sort((a, b) => model.radius[b] - model.radius[a]);
        const list = [...must, ...cand.slice(0, MAX_LABELS)];
        // A coarse grid of taken screen space, 8 x 12 px cells.
        const cols = Math.ceil(width / 8) + 1;
        const rows = Math.ceil(height / 12) + 1;
        const taken = new Uint8Array(cols * rows);
        for (const i of list) {
            const sx = (pos[i * 2] - cam.x) * k + width / 2;
            const sy = (pos[i * 2 + 1] - cam.y) * k + height / 2 + model.radius[i] * k + 3;
            if (sx < -100 || sx > width + 100 || sy < -20 || sy > height + 20) continue;
            let w = this.widths[i];
            if (w < 0) w = this.widths[i] = ctx.measureText(model.labels[i]).width;
            const c0 = Math.max(0, Math.floor((sx - w / 2) / 8));
            const c1 = Math.min(cols - 1, Math.floor((sx + w / 2) / 8));
            const r0 = Math.max(0, Math.floor(sy / 12));
            const r1 = Math.min(rows - 1, Math.floor((sy + size) / 12));
            const forced = must.has(i);
            if (!forced) {
                let free = true;
                for (let r = r0; r <= r1 && free; r++)
                    for (let c = c0; c <= c1; c++) if (taken[r * cols + c]) free = false;
                if (!free) continue;
            }
            for (let r = r0; r <= r1; r++) for (let c = c0; c <= c1; c++) taken[r * cols + c] = 1;
            const fade = forced ? 1 : Math.min(1, Math.max(0, (model.radius[i] * k - (show - 1.5)) / 2));
            ctx.globalAlpha = fade;
            ctx.fillStyle = i === this.hover || i === this.current ? colors.text : colors.label;
            ctx.fillText(model.labels[i], sx, sy);
        }
        ctx.globalAlpha = 1;
    }

    // ------------------------------------------------------------ input

    point(e) {
        const rect = this.canvas.getBoundingClientRect();
        return { x: e.clientX - rect.left, y: e.clientY - rect.top };
    }

    /** The node under screen point p, or -1. Touch gets a bigger target. */
    hit(p, touch = false) {
        const { model, pos, cam } = this;
        if (!model || !pos) return -1;
        const w = toWorld(cam, this.width, this.height, p.x, p.y);
        const slop = (touch ? 14 : 5) / cam.k;
        let best = -1;
        let bestD = Infinity;
        for (let i = 0; i < model.count; i++) {
            const dx = pos[i * 2] - w.x;
            const dy = pos[i * 2 + 1] - w.y;
            const d = dx * dx + dy * dy;
            const r = model.radius[i] + slop;
            if (d < r * r && d < bestD) {
                best = i;
                bestD = d;
            }
        }
        return best;
    }

    setHover(i) {
        if (i === this.hover) return;
        this.hover = i;
        this.canvas.style.cursor = i >= 0 ? 'pointer' : '';
        this.request();
    }

    down(e) {
        if (e.button > 0) return;
        this.canvas.setPointerCapture?.(e.pointerId);
        const p = this.point(e);
        this.pointers.set(e.pointerId, p);
        this.anim = null;
        if (this.pointers.size === 2) {
            this.release();
            const [a, b] = [...this.pointers.values()];
            this.gesture = {
                type: 'pinch',
                dist: Math.hypot(a.x - b.x, a.y - b.y) || 1,
                k: this.cam.k,
                cam: { ...this.cam },
            };
            return;
        }
        if (this.pointers.size > 2) return;
        const node = this.hit(p, e.pointerType === 'touch');
        this.gesture = { type: node >= 0 ? 'drag' : 'pan', node, start: p, cam: { ...this.cam }, moved: false };
        if (node >= 0 && e.pointerType !== 'touch') this.setHover(node);
    }

    move(e) {
        const p = this.point(e);
        if (!this.pointers.has(e.pointerId)) {
            if (e.pointerType !== 'touch' && !this.gesture) this.setHover(this.hit(p));
            return;
        }
        this.pointers.set(e.pointerId, p);
        const g = this.gesture;
        if (!g) return;
        if (g.type === 'pinch') {
            const [a, b] = [...this.pointers.values()];
            if (!b) return;
            const mid = { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 };
            const factor = (Math.hypot(a.x - b.x, a.y - b.y) || 1) / g.dist;
            this.autoFit = false;
            this.cam = zoomAt(this.cam, this.width, this.height, mid.x, mid.y, (g.k * factor) / this.cam.k);
            if (g.mid) {
                this.cam.x -= (mid.x - g.mid.x) / this.cam.k;
                this.cam.y -= (mid.y - g.mid.y) / this.cam.k;
            }
            g.mid = mid;
            this.request();
            return;
        }
        if (!g.moved && Math.hypot(p.x - g.start.x, p.y - g.start.y) < CLICK_SLOP) return;
        g.moved = true;
        this.autoFit = false;
        if (g.type === 'pan') {
            this.cam = {
                ...this.cam,
                x: g.cam.x - (p.x - g.start.x) / this.cam.k,
                y: g.cam.y - (p.y - g.start.y) / this.cam.k,
            };
            this.request();
        } else if (this.layout) {
            const w = toWorld(this.cam, this.width, this.height, p.x, p.y);
            if (!g.pinned) {
                g.pinned = true;
                this.layout.heat(0.1, 0.3);
            }
            this.layout.pin(g.node, w.x, w.y);
            this.request();
        }
    }

    up(e, cancelled = false) {
        this.pointers.delete(e.pointerId);
        const g = this.gesture;
        if (!g) return;
        if (g.type === 'pinch') {
            if (!this.pointers.size) this.gesture = null;
            return;
        }
        this.gesture = null;
        if (g.type === 'drag') {
            this.release(g);
            if (!g.moved && !cancelled) this.onOpen(g.node);
        }
    }

    /** Let go of a dragged node; the layout cools down again. */
    release(g = this.gesture) {
        if (g?.type !== 'drag' || !g.pinned || !this.layout) return;
        g.pinned = false;
        this.layout.unpin(g.node);
        this.layout.heat(0, 0);
        this.request();
    }

    wheel(e) {
        e.preventDefault();
        const p = this.point(e);
        const unit = e.deltaMode === 1 ? 33 : e.deltaMode === 2 ? 400 : 1;
        // Trackpad pinches arrive as wheel events with ctrlKey and small deltas.
        const rate = e.ctrlKey ? 0.01 : 0.0015;
        this.zoomBy(Math.exp(-e.deltaY * unit * rate), p.x, p.y);
    }

    key(e) {
        if (e.key === '+' || e.key === '=') this.zoomBy(1.25);
        else if (e.key === '-') this.zoomBy(0.8);
        else if (e.key === '0') {
            this.autoFit = true;
            this.fit(true);
        } else return;
        e.preventDefault();
    }
}
