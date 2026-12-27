// Loads pdf.js (lib/pdfjs/, vendored by scripts/vendor.mjs) the first time a PDF is shown, so it
// costs nothing at startup. One pdf.js worker parses every PDF, and stays for the next one.
const LIB = new URL('../../lib/pdfjs/', import.meta.url);
const lib = (name) => new URL(name, LIB).href;

let core = null;
let viewer = null;
let worker = null;

/** pdf.js itself (`pdfjsLib`). */
export function loadPdfjs() {
    core ||= import(lib('pdf.min.mjs')).then((pdfjs) => {
        pdfjs.GlobalWorkerOptions.workerSrc = lib('pdf.worker.min.mjs');
        return pdfjs;
    });
    core.catch(() => {
        core = null;
    });
    return core;
}

/** pdf.js plus its viewer component (and the viewer's stylesheet). */
export function loadViewer() {
    viewer ||= (async () => {
        const pdfjs = await loadPdfjs();
        const [components] = await Promise.all([import(lib('pdf_viewer.min.mjs')), loadStylesheet()]);
        return { pdfjs, components };
    })();
    viewer.catch(() => {
        viewer = null;
    });
    return viewer;
}

function loadStylesheet() {
    const href = lib('pdf_viewer.css');
    if (document.querySelector(`link[data-pdfjs]`)) return Promise.resolve();
    return new Promise((resolve) => {
        const link = Object.assign(document.createElement('link'), { rel: 'stylesheet', href });
        link.dataset.pdfjs = '';
        link.addEventListener('load', () => resolve(), { once: true });
        link.addEventListener('error', () => resolve(), { once: true });
        // Before nosk's own pdf.css, so nosk's rules win where they overlap.
        const ours = document.querySelector('link[href$="css/pdf.css"]');
        if (ours) ours.before(link);
        else document.head.append(link);
    });
}

/** A PDF's bytes from what `sync.blobUrl` gives (a blob: URL, or the desktop app's raw file URL). */
export async function fetchPdf(url) {
    const response = await fetch(url, { credentials: 'same-origin' });
    if (!response.ok) throw new Error(`${response.status} ${response.statusText}`);
    return new Uint8Array(await response.arrayBuffer());
}

/**
 * Open a PDF with pdf.js. `onPassword(retry)` is asked for a password (a string, or null to
 * give up) when the file needs one. Returns { pdfjs, task, doc }.
 */
export async function openPdf(data, { onPassword = null } = {}) {
    const pdfjs = await loadPdfjs();
    worker ||= new pdfjs.PDFWorker({ name: 'nosk-pdf' });
    const task = pdfjs.getDocument({
        data,
        worker,
        cMapUrl: lib('cmaps/'),
        cMapPacked: true,
        standardFontDataUrl: lib('standard_fonts/'),
        wasmUrl: lib('wasm/'),
        iccUrl: lib('iccs/'),
        enableXfa: false,
    });
    if (onPassword) {
        task.onPassword = async (update, reason) => {
            const password = await onPassword(reason === pdfjs.PasswordResponses.INCORRECT_PASSWORD);
            if (password == null) task.destroy();
            else update(password);
        };
    }
    const doc = await task.promise;
    return { pdfjs, task, doc };
}
