// Runs a graph layout (CoreLayout, core/layout.blood) and reports positions as they change. It
// runs in a worker (graph-worker.js) when it can, so the page keeps drawing at full speed while
// the layout settles; otherwise (no workers, or the worker failed) a slice of ticks per frame.
import { CoreLayout } from './core.js';

// A variable, not a literal: bundlers (Vite, under vitest) rewrite `new URL('literal', import.meta.url)`.
const WORKER = './graph-worker.js';
/** Ticking time per frame when running on the page, ms. */
const SLICE = 8;
/** How long to wait for the worker's first positions before running on the page instead, ms. */
const WORKER_PATIENCE = 5000;

let worker = null;
let nextId = 1;
const runs = new Map();

/** The shared layout worker, or false when there isn't one. */
function layoutWorker() {
    if (worker !== null) return worker;
    if (typeof Worker === 'undefined') return (worker = false);
    try {
        worker = new Worker(new URL(WORKER, import.meta.url), { type: 'module' });
    } catch {
        return (worker = false);
    }
    worker.onmessage = ({ data }) => {
        if (data.type === 'positions') runs.get(data.id)?.receive(data);
        else if (data.type === 'failed') giveUp();
    };
    worker.onerror = (event) => {
        event.preventDefault?.();
        giveUp();
    };
    return worker;
}

/** The worker can't run layouts here: carry on with every layout on the page. */
function giveUp() {
    if (!worker) return;
    const failed = worker;
    worker = false;
    failed.terminate();
    for (const run of [...runs.values()]) run.inline();
}

const frame = (fn) => (typeof requestAnimationFrame === 'undefined' ? setTimeout(fn, 16) : requestAnimationFrame(fn));
const cancelFrame = (id) => (typeof cancelAnimationFrame === 'undefined' ? clearTimeout(id) : cancelAnimationFrame(id));

/**
 * One running layout. `pos` (Float32Array of x, y pairs) is the latest positions; `onUpdate(run)`
 * runs each time they change. Starting places come from `x`/`y` (NaN: next to its neighbours).
 */
export class LayoutRun {
    constructor({ count, src, dst, x = [], y = [], alpha = 1 }, onUpdate = () => {}) {
        this.count = count;
        this.src = src;
        this.dst = dst;
        this.alpha = alpha;
        this.onUpdate = onUpdate;
        this.settled = false;
        this.ticks = 0;
        this.tickMs = 0;
        this.settledMs = 0;
        this.started = performance.now();
        // The starting picture at once (placing is quick), while the worker warms up.
        const local = new CoreLayout({ count, src, dst, x, y, alpha });
        this.pos = local.positions();
        const w = layoutWorker();
        if (w) {
            local.free();
            this.mode = 'worker';
            this.id = nextId++;
            runs.set(this.id, this);
            w.postMessage({ type: 'start', id: this.id, count, src, dst, x, y, alpha });
            // A worker that never answers is as good as none.
            this.watchdog = setTimeout(() => !this.ticks && !this.stopped && giveUp(), WORKER_PATIENCE);
        } else this.inline(local);
    }

    receive({ pos, settled, ticks, tickMs }) {
        if (this.stopped) return;
        clearTimeout(this.watchdog);
        this.pos = pos;
        this.settled = settled;
        this.ticks = ticks;
        this.tickMs = tickMs;
        if (settled && !this.settledMs) this.settledMs = performance.now() - this.started;
        this.onUpdate(this);
    }

    /** Carry on in this thread, from where the layout is now. */
    inline(layout = null) {
        if (this.stopped || this.local) return;
        runs.delete(this.id);
        if (!layout) {
            const x = new Float64Array(this.count);
            const y = new Float64Array(this.count);
            for (let i = 0; i < this.count; i++) {
                x[i] = this.pos[i * 2];
                y[i] = this.pos[i * 2 + 1];
            }
            layout = new CoreLayout({
                count: this.count,
                src: this.src,
                dst: this.dst,
                x,
                y,
                alpha: this.settled ? 0 : this.alpha,
            });
        }
        this.mode = 'inline';
        this.local = layout;
        this.loop();
    }

    loop() {
        if (this.raf || this.stopped || this.local.settled) return;
        this.raf = frame(() => {
            this.raf = 0;
            if (this.stopped) return;
            const start = performance.now();
            let n = 0;
            while (!this.local.settled && performance.now() - start < SLICE) {
                this.local.tick(1);
                n++;
            }
            const tickMs = n ? (performance.now() - start) / n : this.tickMs;
            this.receive({ pos: this.local.positions(), settled: this.local.settled, ticks: this.ticks + n, tickMs });
            this.loop();
        });
    }

    send(message, direct) {
        if (this.stopped) return;
        this.settled = false;
        this.settledMs = 0;
        if (this.local) {
            direct(this.local);
            this.loop();
        } else worker?.postMessage({ ...message, id: this.id });
    }

    /** Hold node `i` at (x, y), e.g. while it's dragged. */
    pin(i, x, y) {
        this.send({ type: 'pin', i, x, y }, (l) => l.pin(i, x, y));
    }

    unpin(i) {
        this.send({ type: 'unpin', i }, (l) => l.unpin(i));
    }

    /** Warm up to at least `alpha`, cooling towards `target` (above 0 keeps it moving). */
    heat(alpha, target = 0) {
        this.started = performance.now();
        this.send({ type: 'heat', alpha, target }, (l) => l.heat(alpha, target));
    }

    stop() {
        if (this.stopped) return;
        this.stopped = true;
        clearTimeout(this.watchdog);
        cancelFrame(this.raf);
        if (this.local) this.local.free();
        else worker?.postMessage({ type: 'stop', id: this.id });
        runs.delete(this.id);
    }
}
