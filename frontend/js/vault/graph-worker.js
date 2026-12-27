// Runs graph layouts (CoreLayout, core/layout.blood) off the main thread, so drawing and input
// never wait for the physics. graph-layout.js talks to it; several layouts can run at once.
//
// in:  { type: 'start', id, count, src, dst, x, y, alpha } | { type: 'pin', id, i, x, y }
//      | { type: 'unpin', id, i } | { type: 'heat', id, alpha, target } | { type: 'stop', id }
// out: { type: 'ready' } | { type: 'failed', message } | { type: 'positions', id, pos, settled,
//      ticks, tickMs } (pos transferred)
//
// core.js loads the wasm with a top-level await, and messages that arrive meanwhile would find
// no handler; so the handler is set first and holds them until the core is ready.
let CoreLayout = null;
const waiting = [];
self.onmessage = ({ data }) => (CoreLayout ? handle(data) : waiting.push(data));
import('./core.js').then(
    (core) => {
        CoreLayout = core.CoreLayout;
        for (const data of waiting.splice(0)) handle(data);
        self.postMessage({ type: 'ready' });
    },
    (error) => self.postMessage({ type: 'failed', message: String(error?.message || error) }),
);

/** Time spent ticking between two position updates, ms. */
const SLICE = 8;
const layouts = new Map();
const wake = new MessageChannel();
let running = false;

function step() {
    running = false;
    let busy = false;
    for (const [id, run] of layouts) {
        if (run.layout.settled) continue;
        const start = performance.now();
        let n = 0;
        while (!run.layout.settled && performance.now() - start < SLICE) {
            run.layout.tick(1);
            n++;
        }
        run.ticks += n;
        run.tickMs = (performance.now() - start) / n;
        const pos = run.layout.positions();
        self.postMessage(
            { type: 'positions', id, pos, settled: run.layout.settled, ticks: run.ticks, tickMs: run.tickMs },
            [pos.buffer],
        );
        if (!run.layout.settled) busy = true;
    }
    if (busy) schedule();
}

/** Run another slice after any messages that came in meanwhile (pins, stops). */
function schedule() {
    if (running) return;
    running = true;
    wake.port2.postMessage(0);
}
wake.port1.onmessage = step;

function handle(data) {
    const run = layouts.get(data.id);
    switch (data.type) {
        case 'start': {
            run?.layout.free();
            const layout = new CoreLayout(data);
            layouts.set(data.id, { layout, ticks: 0, tickMs: 0 });
            break;
        }
        case 'pin':
            run?.layout.pin(data.i, data.x, data.y);
            break;
        case 'unpin':
            run?.layout.unpin(data.i);
            break;
        case 'heat':
            run?.layout.heat(data.alpha, data.target);
            break;
        case 'stop':
            run?.layout.free();
            layouts.delete(data.id);
            return;
    }
    schedule();
}
