// ![[paper.pdf#page=3]] in a note: that page of the PDF, drawn once the embed scrolls into view
// (pdf.js is only loaded then). A few PDFs stay open, so several pages of one paper share it.
import { parseSubpath } from './pdf-annotations.js';
import { fetchPdf, openPdf } from './pdf-lib.js';

const MAX_OPEN = 4;
const open = new Map();

function documentFor(url) {
    if (!open.has(url)) {
        const promise = fetchPdf(url).then((data) => openPdf(data));
        promise.catch(() => open.delete(url));
        open.set(url, promise);
        while (open.size > MAX_OPEN) {
            const [oldest, task] = open.entries().next().value;
            open.delete(oldest);
            task.then(({ task: loading }) => loading.destroy()).catch(() => {});
        }
    }
    return open.get(url);
}

async function drawPage(holder, { sync, path, page, width }) {
    const url = await sync.blobUrl(path);
    if (!url) throw new Error('not downloaded');
    const { doc } = await documentFor(url);
    const number = Math.min(doc.numPages, Math.max(1, page));
    const pdfPage = await doc.getPage(number);
    const base = pdfPage.getViewport({ scale: 1 });
    const cssWidth = Math.min(width || Math.min(Math.max(holder.clientWidth - 20, 240), 640), 1200);
    const ratio = globalThis.devicePixelRatio || 1;
    const viewport = pdfPage.getViewport({ scale: (cssWidth / base.width) * ratio });
    const canvas = document.createElement('canvas');
    canvas.width = Math.floor(viewport.width);
    canvas.height = Math.floor(viewport.height);
    canvas.style.width = `${Math.floor(viewport.width / ratio)}px`;
    canvas.setAttribute('role', 'img');
    canvas.setAttribute('aria-label', `Page ${number} of ${path.split('/').pop()}`);
    await pdfPage.render({ canvasContext: canvas.getContext('2d'), viewport }).promise;
    pdfPage.cleanup();
    holder.replaceChildren(canvas);
}

/** Fill a `.pdf-embed` box (from render.js): a title link and the page itself. */
export function hydratePdfEmbed(box, { sync, noteHref }) {
    const path = box.dataset.pdf;
    const fragment = box.dataset.fragment || null;
    const page = parseSubpath(fragment).page || 1;
    const name = path.split('/').pop();
    const href = noteHref(path, fragment || `page=${page}`);
    const title = Object.assign(document.createElement('a'), {
        className: 'pdf-embed__title',
        href,
        textContent: `⧉ ${name} › p. ${page}`,
    });
    const holder = Object.assign(document.createElement('a'), {
        className: 'pdf-embed__page',
        href,
        textContent: `page ${page}…`,
    });
    holder.setAttribute('aria-label', `Open ${name} at page ${page}`);
    box.replaceChildren(title, holder);
    if (!sync) return;
    const draw = () =>
        drawPage(holder, { sync, path, page, width: Number(box.dataset.width) || 0 }).catch(() => {
            holder.classList.add('is-missing');
            holder.textContent = "Couldn't show this page. It loads when the PDF is downloaded.";
        });
    if (typeof IntersectionObserver !== 'function') {
        draw();
        return;
    }
    const observer = new IntersectionObserver(
        (entries) => {
            if (!entries.some((entry) => entry.isIntersecting)) return;
            observer.disconnect();
            draw();
        },
        { rootMargin: '400px' },
    );
    observer.observe(box);
}
