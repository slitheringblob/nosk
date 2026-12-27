// The PDF reader. pdf.js's viewer does the heavy lifting (continuous scrolling that renders only
// the pages in view plus a few around them, a text layer to select from, find); this adds nosk's
// toolbar, keyboard shortcuts, and highlights with comments. Highlights live in the PDF's sidecar
// note (pdf-annotations.js), read with sync.text and written with sync.saveLocal, so this works
// the same in the browser (GitHub) and in the desktop app (files on disk).
import { modal, toast } from '../ui.js';
import { el, isEditableTarget, modKey } from '../utils.js';
import { displayName } from './links.js';
import {
    COLORS,
    DEFAULT_COLOR,
    Sidecar,
    anchor,
    cleanQuote,
    highlightKey,
    parseSubpath,
    quoteWithLink,
    sidecarPath,
} from './pdf-annotations.js';
import { fetchPdf, loadViewer, openPdf } from './pdf-lib.js';
import { noteHref } from './render.js';

const ZOOM_KEY = 'nosk.pdf.zoom';
const DARK_KEY = 'nosk.pdf.dark';
const PANEL_KEY = 'nosk.pdf.panel';
const COLOR_KEY = 'nosk.pdf.color';
const PAGES_KEY = 'nosk.pdf.pages';
const ZOOM_PRESETS = [
    ['auto', 'auto'],
    ['page-width', 'fit width'],
    ['page-fit', 'fit page'],
    ['0.5', '50%'],
    ['0.75', '75%'],
    ['1', '100%'],
    ['1.25', '125%'],
    ['1.5', '150%'],
    ['2', '200%'],
    ['3', '300%'],
    ['4', '400%'],
];

const stored = (key, fallback) => {
    try {
        return localStorage.getItem(key) ?? fallback;
    } catch {
        return fallback;
    }
};
const store = (key, value) => {
    try {
        localStorage.setItem(key, value);
    } catch {
        // Private mode or full storage: settings just aren't remembered.
    }
};

/** The page each PDF was last read at (the last 100 PDFs). */
function rememberPage(path, page) {
    let pages = {};
    try {
        pages = JSON.parse(stored(PAGES_KEY, '{}')) || {};
    } catch {
        pages = {};
    }
    delete pages[path];
    pages[path] = page;
    const keys = Object.keys(pages);
    for (const key of keys.slice(0, Math.max(0, keys.length - 100))) delete pages[key];
    store(PAGES_KEY, JSON.stringify(pages));
}

function rememberedPage(path) {
    try {
        const page = JSON.parse(stored(PAGES_KEY, '{}'))?.[path];
        return Number.isInteger(page) && page > 0 ? page : null;
    } catch {
        return null;
    }
}

/** The CSS colour for a highlight colour name (`yellow`, a CSS name, or PDF++'s "r,g,b"). */
function cssColor(color) {
    if (COLORS.includes(color)) return null;
    const rgb = String(color || '').match(/^(\d{1,3}),(\d{1,3}),(\d{1,3})$/);
    if (rgb) return `rgb(${rgb[1]} ${rgb[2]} ${rgb[3]} / 0.4)`;
    return globalThis.CSS?.supports?.('color', color) ? color : null;
}

const swatchClass = (color) => `pdf-swatch pdf-swatch--${COLORS.includes(color) ? color : 'custom'}`;

// ------------------------------------------------------------ text layer helpers

/** Character offset of a DOM point inside one text item's span. */
function offsetIn(div, node, offset) {
    const range = document.createRange();
    range.setStart(div, 0);
    range.setEnd(node, offset);
    return range.toString().length;
}

/** The DOM point at a character offset inside one text item's span (find wraps parts of it). */
function pointAt(div, offset) {
    const walker = document.createTreeWalker(div, NodeFilter.SHOW_TEXT);
    let left = offset;
    let last = null;
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
        if (left <= node.length) return { node, offset: left };
        left -= node.length;
        last = node;
    }
    return last ? { node: last, offset: last.length } : null;
}

/** The quote a selection covers, with a line break wherever the text layer has one. */
function textOf(divs, strs, [bi, bo, ei, eo]) {
    let out = '';
    for (let i = bi; i <= ei; i++) {
        const str = strs[i] || '';
        out += str.slice(i === bi ? bo : 0, i === ei ? eo : str.length);
        if (i < ei && divs[i]?.nextSibling?.nodeName === 'BR') out += '\n';
    }
    return out;
}

/** Rectangles that cover a selection, merged per line, in % of the page. */
function rectsOf(divs, [bi, bo, ei, eo], box) {
    const range = document.createRange();
    const raw = [];
    for (let i = bi; i <= ei; i++) {
        const div = divs[i];
        if (!div?.isConnected) continue;
        const length = div.textContent.length;
        const start = i === bi ? bo : 0;
        const end = i === ei ? Math.min(eo, length) : length;
        if (start >= end) continue;
        const a = pointAt(div, start);
        const b = pointAt(div, end);
        if (!a || !b) continue;
        range.setStart(a.node, a.offset);
        range.setEnd(b.node, b.offset);
        for (const r of range.getClientRects()) {
            if (r.width > 0.5 && r.height > 0.5)
                raw.push({ left: r.left, top: r.top, right: r.right, bottom: r.bottom });
        }
    }
    raw.sort((a, b) => a.top - b.top || a.left - b.left);
    const lines = [];
    for (const r of raw) {
        const height = r.bottom - r.top;
        const line = lines.find((l) => {
            const overlap = Math.min(l.bottom, r.bottom) - Math.max(l.top, r.top);
            return (
                overlap > 0.5 * Math.min(height, l.bottom - l.top) &&
                r.left <= l.right + height &&
                r.right >= l.left - height
            );
        });
        if (line) {
            line.left = Math.min(line.left, r.left);
            line.right = Math.max(line.right, r.right);
            line.top = Math.min(line.top, r.top);
            line.bottom = Math.max(line.bottom, r.bottom);
        } else lines.push({ ...r });
    }
    return lines.map((r) => ({
        x: ((r.left - box.left) / box.width) * 100,
        y: ((r.top - box.top) / box.height) * 100,
        w: ((r.right - r.left) / box.width) * 100,
        h: ((r.bottom - r.top) / box.height) * 100,
    }));
}

async function copyText(text) {
    try {
        await navigator.clipboard.writeText(text);
        return true;
    } catch {
        const area = el('textarea', { value: text, style: { position: 'fixed', top: '0', opacity: '0' } });
        document.body.append(area);
        area.select();
        const ok = document.execCommand('copy');
        area.remove();
        return ok;
    }
}

function askPassword(wrong) {
    return new Promise((resolve) => {
        let answer = null;
        const { element } = modal(wrong ? 'Wrong password' : 'This PDF has a password', (body, close) => {
            const input = el('input', { type: 'password', autocomplete: 'off', ariaLabel: 'Password' });
            const form = el(
                'form',
                { className: 'form' },
                el('label', { className: 'field' }, el('span', { className: 'eyebrow' }, 'password'), input),
                el(
                    'div',
                    { className: 'modal__actions' },
                    el('button', { type: 'button', className: 'btn btn-ghost', onclick: () => close() }, 'Cancel'),
                    el('button', { type: 'submit', className: 'btn btn-primary' }, 'Open'),
                ),
            );
            form.addEventListener('submit', (event) => {
                event.preventDefault();
                answer = input.value;
                close();
            });
            body.append(form);
        });
        const observer = new MutationObserver(() => {
            if (!element.isConnected) {
                observer.disconnect();
                resolve(answer);
            }
        });
        observer.observe(document.body, { childList: true, subtree: true });
    });
}

// ------------------------------------------------------------ the viewer

export class PdfView {
    /** citekey(): the paper's citekey (from its literature note), or '' — copied quotes cite it. */
    constructor({ path, sha = null, sync, links = null, citekey = null }) {
        this.path = path;
        this.citekey = citekey;
        this.sha = sha;
        this.sync = sync;
        this.links = links;
        this.sidecar = sidecarPath(path);
        this.destroyed = false;
        this.ac = new AbortController();
        this.doc = null;
        this.savedText = null;
        this.readOnly = false;
        this.ops = [];
        this.saving = Promise.resolve();
        this.rects = new Map();
        this.placed = new Map();
        this.pageText = new Map();
        this.pendingJump = null;
        this.pendingFragment = null;
        this.popover = null;
        this.color = COLORS.includes(stored(COLOR_KEY, '')) ? stored(COLOR_KEY, '') : DEFAULT_COLOR;
    }

    /** Whether this view already shows this file (so a new #page= only scrolls). */
    showing(path, sha) {
        return !this.destroyed && this.path === path && (sha == null || this.sha == null || sha === this.sha);
    }

    on(target, type, handler, options = {}) {
        target.addEventListener(type, handler, { ...options, signal: this.ac.signal });
    }

    // ------------------------------------------------------------ building

    async mount({ view, article, header, actions, fragment = null }) {
        view.classList.add('view--pdf');
        article.classList.add('note--pdf');
        header.classList.add('page-header--compact');
        this.view = view;
        this.pendingFragment = fragment;
        this.downloadLink = el(
            'a',
            { className: 'btn btn-ghost btn-sm', download: this.path.split('/').pop() },
            'download',
        );
        this.openLink = el('a', { className: 'btn btn-ghost btn-sm', target: '_blank', rel: 'noopener' }, 'open');
        const more = actions.querySelector('.icon-btn');
        actions.insertBefore(this.downloadLink, more);
        actions.insertBefore(this.openLink, more);
        header.append(actions);

        this.root = el('div', { className: 'pdf-view' });
        this.scroller = el('div', { className: 'pdf-scroll', tabIndex: 0, ariaLabel: displayName(this.path) });
        this.pages = el('div', { className: 'pdfViewer' });
        this.notice = el('div', { className: 'pdf-notice muted' }, 'loading…');
        this.scroller.append(this.pages);
        this.panel = this.buildPanel();
        this.root.append(
            this.buildToolbar(),
            el(
                'div',
                { className: 'pdf-body' },
                el('div', { className: 'pdf-stage' }, this.scroller, this.notice),
                this.panel,
            ),
        );
        article.append(this.root);
        this.setDark(stored(DARK_KEY, '0') === '1');
        const wide = globalThis.matchMedia?.('(min-width: 1100px)').matches ?? true;
        this.setPanel(stored(PANEL_KEY, wide ? '1' : '0') === '1');
        if (globalThis.matchMedia?.('(pointer: fine)').matches) this.scroller.focus({ preventScroll: true });

        let data;
        let lib;
        try {
            const url = await this.sync.blobUrl(this.path);
            if (!url) throw new Error('missing');
            this.downloadLink.href = url;
            this.openLink.href = url;
            [lib, data] = await Promise.all([loadViewer(), fetchPdf(url)]);
        } catch {
            this.status("Couldn't download this PDF. It will load when you're online.");
            return;
        }
        if (this.destroyed) return;
        let opened;
        try {
            opened = await openPdf(data, { onPassword: askPassword });
        } catch (error) {
            if (!this.destroyed) {
                this.status(
                    error?.name === 'PasswordException'
                        ? 'This PDF needs a password to open.'
                        : `Couldn't open this PDF (${error?.message || 'unknown error'}).`,
                );
            }
            return;
        }
        if (this.destroyed) {
            opened.task.destroy();
            return;
        }
        this.task = opened.task;
        this.pdf = opened.doc;
        this.notice.hidden = true;
        this.setUpViewer(lib, opened.pdfjs);
        this.bindEvents();
        await this.loadSidecar();
    }

    status(message) {
        this.notice.hidden = false;
        this.notice.textContent = message;
    }

    button(label, title, onClick, className = 'icon-btn') {
        const button = el('button', { type: 'button', className, title, ariaLabel: title }, label);
        button.addEventListener('click', onClick);
        return button;
    }

    buildToolbar() {
        this.pageInput = el('input', {
            className: 'pdf-page-input',
            type: 'text',
            inputMode: 'numeric',
            value: '1',
            ariaLabel: 'Page number',
            title: 'Page (G)',
        });
        this.pageTotal = el('span', { className: 'pdf-page-total muted' }, '/ …');
        this.on(this.pageInput, 'change', () => this.goToPage(Number(this.pageInput.value)));
        this.on(this.pageInput, 'keydown', (event) => {
            if (event.key === 'Enter') {
                this.goToPage(Number(this.pageInput.value));
                this.scroller.focus({ preventScroll: true });
            } else if (event.key === 'Escape') {
                this.pageInput.value = String(this.viewer?.currentPageNumber || 1);
                this.scroller.focus({ preventScroll: true });
            }
        });
        this.on(this.pageInput, 'focus', () => this.pageInput.select());

        this.zoomSelect = el(
            'select',
            { className: 'pdf-zoom', ariaLabel: 'Zoom', title: 'Zoom (Ctrl/⌘ + and −, or Ctrl/⌘ + wheel)' },
            ...ZOOM_PRESETS.map(([value, label]) => el('option', { value }, label)),
            (this.zoomCustom = el('option', { value: 'custom', hidden: true }, '100%')),
        );
        this.on(this.zoomSelect, 'change', () => {
            if (this.zoomSelect.value !== 'custom') this.setZoom(this.zoomSelect.value);
        });

        this.findInput = el('input', {
            className: 'pdf-find-input',
            type: 'search',
            placeholder: 'find in PDF…',
            ariaLabel: 'Find in PDF',
            title: 'Find (Ctrl/⌘+F)',
        });
        this.findCount = el('span', { className: 'pdf-find-count muted', ariaLive: 'polite' });
        let findTimer = null;
        this.on(this.findInput, 'input', () => {
            clearTimeout(findTimer);
            findTimer = setTimeout(() => this.find(''), 150);
        });
        this.on(this.findInput, 'keydown', (event) => {
            if (event.key === 'Enter') {
                event.preventDefault();
                clearTimeout(findTimer);
                this.find('again', event.shiftKey);
            } else if (event.key === 'Escape') {
                event.preventDefault();
                this.closeFind();
            }
        });

        this.darkToggle = this.button('◐', 'Dark pages', () =>
            this.setDark(!this.root.classList.contains('is-dark-page')),
        );
        this.panelToggle = this.button(
            'highlights',
            'Highlights in this PDF',
            () => this.setPanel(!this.panelOpen),
            'btn btn-ghost btn-sm',
        );
        return el(
            'div',
            { className: 'pdf-toolbar', role: 'toolbar', ariaLabel: 'PDF' },
            el(
                'div',
                { className: 'pdf-toolbar__group' },
                this.button('‹', 'Previous page (K)', () => this.goToPage((this.viewer?.currentPageNumber || 1) - 1)),
                this.pageInput,
                this.pageTotal,
                this.button('›', 'Next page (J)', () => this.goToPage((this.viewer?.currentPageNumber || 1) + 1)),
            ),
            el(
                'div',
                { className: 'pdf-toolbar__group' },
                this.button('−', 'Zoom out (Ctrl/⌘ −)', () => this.viewer?.decreaseScale()),
                this.zoomSelect,
                this.button('+', 'Zoom in (Ctrl/⌘ +)', () => this.viewer?.increaseScale()),
                this.button('↔', 'Fit width (Ctrl/⌘ 0)', () => this.setZoom('page-width')),
            ),
            el(
                'div',
                { className: 'pdf-toolbar__group pdf-toolbar__find' },
                this.findInput,
                this.button('↑', 'Previous match (Shift+Enter)', () => this.find('again', true)),
                this.button('↓', 'Next match (Enter)', () => this.find('again', false)),
                this.findCount,
            ),
            el('div', { className: 'pdf-toolbar__spacer' }),
            this.darkToggle,
            this.panelToggle,
        );
    }

    buildPanel() {
        this.panelList = el('div', { className: 'pdf-panel__list' });
        this.panelFoot = el('div', { className: 'pdf-panel__foot muted' });
        return el(
            'aside',
            { className: 'pdf-panel', ariaLabel: 'Highlights' },
            el(
                'div',
                { className: 'pdf-panel__head' },
                el('span', { className: 'eyebrow' }, 'highlights'),
                this.button('×', 'Close', () => this.setPanel(false)),
            ),
            this.panelList,
            this.panelFoot,
        );
    }

    setDark(dark) {
        this.root.classList.toggle('is-dark-page', dark);
        this.darkToggle.classList.toggle('is-on', dark);
        this.darkToggle.setAttribute('aria-pressed', String(dark));
        store(DARK_KEY, dark ? '1' : '0');
    }

    setPanel(open) {
        this.panelOpen = open;
        this.root.classList.toggle('has-panel', open);
        this.panelToggle.classList.toggle('is-on', open);
        this.panelToggle.setAttribute('aria-pressed', String(open));
        store(PANEL_KEY, open ? '1' : '0');
    }

    setUpViewer({ components }, pdfjs) {
        const { EventBus, LinkTarget, PDFFindController, PDFLinkService, PDFViewer } = components;
        const eventBus = new EventBus();
        const linkService = new PDFLinkService({
            eventBus,
            externalLinkTarget: LinkTarget.BLANK,
            externalLinkRel: 'noopener noreferrer nofollow',
        });
        const findController = new PDFFindController({ eventBus, linkService });
        this.viewer = new PDFViewer({
            container: this.scroller,
            viewer: this.pages,
            eventBus,
            linkService,
            findController,
            annotationMode: pdfjs.AnnotationMode.ENABLE,
            annotationEditorMode: pdfjs.AnnotationEditorType.DISABLE,
            enableSelectionRendering: false,
            abortSignal: this.ac.signal,
        });
        linkService.setViewer(this.viewer);
        this.eventBus = eventBus;
        this.linkService = linkService;
        this.findController = findController;
        this.viewer.setDocument(this.pdf);
        linkService.setDocument(this.pdf, null);
        this.pageTotal.textContent = `/ ${this.pdf.numPages}`;

        eventBus.on('pagesinit', () => {
            if (this.destroyed) return;
            this.setZoom(stored(ZOOM_KEY, 'auto'), { remember: false });
            const fragment = this.pendingFragment;
            this.pendingFragment = null;
            this.go(fragment, { initial: true });
        });
        eventBus.on('pagechanging', ({ pageNumber }) => {
            if (document.activeElement !== this.pageInput) this.pageInput.value = String(pageNumber);
            rememberPage(this.path, pageNumber);
        });
        eventBus.on('scalechanging', ({ scale, presetValue }) => {
            this.closePopover();
            const preset = presetValue && ZOOM_PRESETS.some(([v]) => v === presetValue) ? presetValue : null;
            const exact = ZOOM_PRESETS.find(([v]) => Number(v) === Math.round(scale * 100) / 100);
            if (preset) this.zoomSelect.value = preset;
            else if (exact) this.zoomSelect.value = exact[0];
            else {
                this.zoomCustom.textContent = `${Math.round(scale * 100)}%`;
                this.zoomSelect.value = 'custom';
            }
        });
        eventBus.on('textlayerrendered', ({ pageNumber }) => this.drawPage(pageNumber));
        eventBus.on('pagerendered', ({ pageNumber }) => this.drawPage(pageNumber));
        eventBus.on('updatefindmatchescount', ({ matchesCount }) => this.showMatches(matchesCount));
        eventBus.on('updatefindcontrolstate', ({ state, matchesCount }) => {
            if (state === 1 && this.findInput.value) this.findCount.textContent = 'not found';
            else this.showMatches(matchesCount);
        });
    }

    bindEvents() {
        this.on(document, 'keydown', (event) => this.onKey(event));
        this.on(document, 'pointerdown', (event) => {
            this.pointerDown = true;
            if (this.popover && !this.popover.el.contains(event.target)) this.closePopover();
        });
        this.on(document, 'pointerup', (event) => {
            this.pointerDown = false;
            if (event.button !== 0 || !this.root.contains(event.target)) return;
            setTimeout(() => this.afterPointerUp(event), 0);
        });
        // Touch selection (handles) and keyboard selection don't end with a pointerup here.
        let selectTimer = null;
        this.on(document, 'selectionchange', () => {
            clearTimeout(selectTimer);
            selectTimer = setTimeout(() => {
                if (!this.pointerDown && !this.popover?.edit) this.offerSelection();
            }, 350);
        });
        this.on(
            this.scroller,
            'wheel',
            (event) => {
                if (!(event.ctrlKey || event.metaKey) || !this.viewer) return;
                event.preventDefault();
                const delta = event.deltaMode === 1 ? event.deltaY * 16 : event.deltaY;
                const factor = Math.min(1.5, Math.max(0.66, Math.exp(-delta / 300)));
                this.viewer.updateScale({
                    scaleFactor: factor,
                    origin: [event.clientX, event.clientY],
                    drawingDelay: 300,
                });
                this.rememberZoom();
            },
            { passive: false },
        );
        let hoverFrame = 0;
        this.on(this.scroller, 'pointermove', (event) => {
            if (hoverFrame || event.buttons) return;
            hoverFrame = requestAnimationFrame(() => {
                hoverFrame = 0;
                this.scroller.classList.toggle('is-over-highlight', Boolean(this.hitTest(event)));
            });
        });
    }

    // ------------------------------------------------------------ navigation

    goToPage(page) {
        if (!this.viewer?.pagesCount || !Number.isFinite(page)) return;
        const target = Math.min(this.viewer.pagesCount, Math.max(1, Math.round(page)));
        this.viewer.currentPageNumber = target;
        this.pageInput.value = String(target);
    }

    /** Open at a link's fragment: "page=3", or "page=3&selection=…" to show that passage. */
    go(fragment, { initial = false } = {}) {
        if (!this.viewer?.pagesCount) {
            this.pendingFragment = fragment;
            return;
        }
        const sub = parseSubpath(fragment);
        const page = sub.page ?? (initial ? rememberedPage(this.path) : null);
        if (!page) return;
        const clamped = Math.min(this.viewer.pagesCount, page);
        if (sub.selection) {
            const saved = this.doc?.highlights.find(
                (h) => h.page === clamped && h.selection?.join(',') === sub.selection.join(','),
            );
            this.jumpTo(saved || { page: clamped, selection: sub.selection, color: sub.color });
        } else if (initial || clamped !== this.viewer.currentPageNumber) this.goToPage(clamped);
    }

    setZoom(value, { remember = true } = {}) {
        if (!this.viewer) return;
        const preset = ZOOM_PRESETS.some(([v]) => v === value) || Number(value) > 0 ? value : 'auto';
        this.viewer.currentScaleValue = preset;
        if (remember) store(ZOOM_KEY, String(preset));
    }

    rememberZoom() {
        clearTimeout(this.zoomTimer);
        this.zoomTimer = setTimeout(() => {
            if (this.viewer) store(ZOOM_KEY, String(this.viewer.currentScale));
        }, 500);
    }

    find(type, previous = false) {
        if (!this.eventBus) return;
        const query = this.findInput.value;
        if (!query) {
            this.closeFind(false);
            return;
        }
        this.eventBus.dispatch('find', {
            source: this,
            type,
            query,
            caseSensitive: false,
            entireWord: false,
            highlightAll: true,
            findPrevious: previous,
            matchDiacritics: false,
        });
    }

    closeFind(blur = true) {
        this.findCount.textContent = '';
        if (blur) {
            this.findInput.value = '';
            this.scroller.focus({ preventScroll: true });
        }
        this.eventBus?.dispatch('findbarclose', { source: this });
    }

    showMatches(count) {
        if (!this.findInput.value) {
            this.findCount.textContent = '';
            return;
        }
        const { current = 0, total = 0 } = count || {};
        this.findCount.textContent = total ? `${current} of ${total}` : '';
    }

    onKey(event) {
        if (this.destroyed || event.defaultPrevented || !this.viewer) return;
        if (document.querySelector('.modal-backdrop, .palette-backdrop')) return;
        const key = event.key;
        const mod = modKey(event);
        if (mod && !event.shiftKey && !event.altKey && key.toLowerCase() === 'f') {
            event.preventDefault();
            this.findInput.focus();
            this.findInput.select();
            return;
        }
        if (mod && (key === '=' || key === '+')) {
            event.preventDefault();
            this.viewer.increaseScale();
            this.rememberZoom();
            return;
        }
        if (mod && key === '-') {
            event.preventDefault();
            this.viewer.decreaseScale();
            this.rememberZoom();
            return;
        }
        if (mod && key === '0') {
            event.preventDefault();
            this.setZoom('page-width');
            return;
        }
        if (key === 'Escape' && this.popover) {
            event.preventDefault();
            this.closePopover({ save: false });
            return;
        }
        if (mod || event.altKey || event.shiftKey || isEditableTarget(event.target)) return;
        if (event.target !== document.body && !this.root.contains(event.target)) return;
        const page = this.viewer.currentPageNumber;
        const handled = {
            j: () => this.goToPage(page + 1),
            n: () => this.goToPage(page + 1),
            ArrowRight: () => this.goToPage(page + 1),
            k: () => this.goToPage(page - 1),
            p: () => this.goToPage(page - 1),
            ArrowLeft: () => this.goToPage(page - 1),
            Home: () => this.goToPage(1),
            End: () => this.goToPage(this.viewer.pagesCount),
            g: () => this.pageInput.focus(),
            h: () => this.setPanel(!this.panelOpen),
        }[key];
        if (!handled) {
            // Space, Page Up/Down and the up/down arrows scroll the pages, even if focus wandered.
            if ([' ', 'PageDown', 'PageUp', 'ArrowDown', 'ArrowUp'].includes(key) && event.target === document.body) {
                this.scroller.focus({ preventScroll: true });
            }
            return;
        }
        // Left/right scroll sideways when the page is wider than the window.
        if (key.startsWith('Arrow') && this.scroller.scrollWidth > this.scroller.clientWidth + 1) return;
        event.preventDefault();
        handled();
    }

    // ------------------------------------------------------------ highlights: reading and saving

    async citekeyNow() {
        return (await this.citekey?.().catch(() => '')) || '';
    }

    linkName() {
        const base = this.path.split('/').pop();
        const lower = base.toLowerCase();
        const paths = this.links?.paths || [];
        const same = paths.filter((p) => p.split('/').pop().toLowerCase() === lower).length;
        return same > 1 ? this.path : base;
    }

    parse(text) {
        const links = this.links;
        const from = this.sidecar;
        const matches = links
            ? (target, { markdown }) =>
                  (markdown ? links.resolveHref(target, from) : links.resolveWikilink(target, from)) === this.path
            : null;
        try {
            return new Sidecar(text || '', { pdfPath: this.path, linkName: this.linkName(), matches });
        } catch {
            return new Sidecar('', { pdfPath: this.path, linkName: this.linkName() });
        }
    }

    async loadSidecar() {
        let text = null;
        try {
            text = await this.sync.text(this.sidecar);
        } catch {
            this.readOnly = true;
            toast("Couldn't read this PDF's highlights yet; they'll show when it's downloaded.", { type: 'warning' });
        }
        if (this.destroyed) return;
        this.savedText = text;
        this.setDoc(this.parse(text));
    }

    /** Show a freshly read sidecar. */
    setDoc(doc) {
        this.doc = doc;
        this.rects.clear();
        this.placed.clear();
        this.redraw();
        this.checkPlacement();
    }

    /** The vault changed: if the sidecar was edited elsewhere, show its new highlights. */
    async onVaultChanged(touched) {
        if (this.destroyed || !this.doc || !touched?.has?.(this.sidecar) || this.ops.length) return;
        const text = await this.sync.text(this.sidecar).catch(() => undefined);
        if (text === undefined || this.destroyed || this.ops.length || text === this.savedText) return;
        this.savedText = text;
        this.readOnly = false;
        this.closePopover({ save: false });
        this.setDoc(this.parse(text));
    }

    /**
     * Change the highlights. `op(doc)` is applied at once, then saved; if the sidecar changed on
     * disk (or on GitHub) meanwhile, the same op is applied to that version instead, so neither
     * edit is lost. Ops find highlights by highlightKey, never by id, for that reason.
     */
    change(op) {
        if (!this.doc) return null;
        if (this.readOnly) {
            toast("Highlights can't be saved until this PDF's highlights note is downloaded.", { type: 'warning' });
            return null;
        }
        const result = op(this.doc);
        this.ops.push(op);
        this.redraw();
        this.saving = this.saving.then(() => this.flush());
        return result;
    }

    async flush() {
        if (!this.ops.length) return;
        const ops = this.ops.slice();
        try {
            const latest = await this.sync.text(this.sidecar);
            if ((latest ?? null) !== (this.savedText ?? null)) {
                const fresh = this.parse(latest);
                for (const op of this.ops) op(fresh);
                this.setDoc(fresh);
            }
            const text = this.doc.toString();
            await this.sync.saveLocal(this.sidecar, text);
            this.savedText = text;
            this.ops.splice(0, ops.length);
            this.renderPanel();
        } catch (error) {
            this.ops.splice(0, ops.length);
            toast(`Couldn't save the highlight: ${error?.message || error}`, { type: 'error' });
        }
    }

    byKey(doc, key) {
        return doc.highlights.find((h) => highlightKey(h) === key) || null;
    }

    addHighlight(captured, { color = this.color, comment = '' } = {}) {
        const fields = { page: captured.page, selection: captured.selection, text: captured.text, color, comment };
        document.getSelection()?.removeAllRanges();
        return this.change((doc) => doc.add(fields));
    }

    updateHighlight(h, changes) {
        const key = highlightKey(h);
        return this.change((doc) => {
            const target = this.byKey(doc, key);
            return target ? doc.update(target.id, changes) : null;
        });
    }

    removeHighlight(h) {
        const key = highlightKey(h);
        const fields = { page: h.page, selection: h.selection, text: h.text, color: h.color, comment: h.comment };
        this.change((doc) => {
            const target = this.byKey(doc, key);
            return target ? doc.remove(target.id) : false;
        });
        toast('Highlight deleted.', {
            timeout: 6000,
            action: { label: 'undo', onSelect: () => this.change((doc) => doc.add(fields)) },
        });
    }

    // ------------------------------------------------------------ highlights: drawing

    /** Text items of a page as pdf.js extracts them for the text layer (cached). */
    async textOfPage(page) {
        if (!this.pageText.has(page)) {
            this.pageText.set(
                page,
                this.pdf
                    .getPage(page)
                    .then((p) => p.getTextContent({ disableNormalization: true }))
                    .then((content) => content.items.filter((item) => item.str !== undefined).map((item) => item.str)),
            );
        }
        return this.pageText.get(page);
    }

    /** Work out which highlights can be placed, for the panel, without rendering their pages. */
    async checkPlacement() {
        const doc = this.doc;
        if (!doc || !this.pdf) return;
        for (const h of doc.highlights) {
            if (this.destroyed || doc !== this.doc) return;
            if (h.page > this.pdf.numPages) {
                this.placed.set(h.id, false);
                continue;
            }
            try {
                this.placed.set(h.id, Boolean(anchor(await this.textOfPage(h.page), h)));
            } catch {
                this.placed.set(h.id, false);
            }
        }
        if (doc === this.doc) this.renderPanel();
    }

    redraw() {
        if (this.viewer) for (let page = 1; page <= this.viewer.pagesCount; page++) this.drawPage(page);
        this.renderPanel();
    }

    /** Draw the highlights of one page (after pdf.js renders its text layer). */
    drawPage(pageNumber) {
        if (this.destroyed || !this.viewer) return;
        const pageView = this.viewer.getPageView(pageNumber - 1);
        const mapping = pageView?._textHighlighter;
        const divs = mapping?.textDivs;
        const strs = mapping?.textContentItemsStr;
        if (!pageView?.div || !divs || !strs || !pageView.textLayer) return;
        let layer = pageView.div.querySelector(':scope > .pdf-hl-layer');
        if (!layer) {
            layer = el('div', { className: 'pdf-hl-layer', ariaHidden: 'true' });
            pageView.div.append(layer);
        }
        const box = layer.getBoundingClientRect();
        if (!box.width || !box.height) return;
        const nodes = [];
        for (const h of this.doc?.highlights || []) {
            if (h.page !== pageNumber) continue;
            const selection = anchor(strs, h);
            this.placed.set(h.id, Boolean(selection));
            if (!selection) {
                this.rects.delete(h.id);
                continue;
            }
            const rects = rectsOf(divs, selection, box);
            if (!rects.length) continue;
            this.rects.set(h.id, { page: pageNumber, rects });
            const custom = cssColor(h.color);
            rects.forEach((r, index) => {
                const node = el('div', {
                    className: `pdf-hl pdf-hl--${COLORS.includes(h.color) ? h.color : 'custom'}${index === 0 && h.comment ? ' has-comment' : ''}`,
                    dataset: { id: h.id },
                    style: { left: `${r.x}%`, top: `${r.y}%`, width: `${r.w}%`, height: `${r.h}%` },
                });
                if (custom) node.style.setProperty('--hl', custom);
                nodes.push(node);
            });
        }
        layer.replaceChildren(...nodes);
        if (this.pendingJump?.page === pageNumber) this.finishJump(layer, divs, strs, box);
    }

    /** Scroll to a highlight (or a linked selection) and make it blink. */
    jumpTo(target) {
        this.pendingJump = target;
        const pageView = this.viewer?.getPageView(target.page - 1);
        const layer = pageView?.div?.querySelector(':scope > .pdf-hl-layer');
        const mapping = pageView?._textHighlighter;
        if (layer && mapping?.textDivs && pageView.textLayer) {
            this.finishJump(layer, mapping.textDivs, mapping.textContentItemsStr, layer.getBoundingClientRect());
        } else this.viewer?.scrollPageIntoView({ pageNumber: target.page });
    }

    finishJump(layer, divs, strs, box) {
        const target = this.pendingJump;
        this.pendingJump = null;
        let rects = target.id ? this.rects.get(target.id)?.rects : null;
        let flash = null;
        if (!rects) {
            const selection = anchor(strs, target);
            rects = selection ? rectsOf(divs, selection, box) : null;
            if (rects?.length) {
                flash = rects.map((r) =>
                    el('div', {
                        className: 'pdf-hl pdf-hl--flash',
                        style: { left: `${r.x}%`, top: `${r.y}%`, width: `${r.w}%`, height: `${r.h}%` },
                    }),
                );
                layer.append(...flash);
                setTimeout(() => flash.forEach((n) => n.remove()), 2400);
            }
        }
        const pageDiv = layer.parentElement;
        const y = rects?.length ? rects[0].y : 0;
        const x = rects?.length ? rects[0].x : 0;
        const top = pageDiv.offsetTop + layer.offsetTop + (y / 100) * layer.offsetHeight;
        const left = pageDiv.offsetLeft + layer.offsetLeft + (x / 100) * layer.offsetWidth;
        this.scroller.scrollTo({
            top: Math.max(0, top - this.scroller.clientHeight * 0.3),
            left: this.scroller.scrollWidth > this.scroller.clientWidth ? Math.max(0, left - 40) : 0,
        });
        if (target.id) {
            const nodes = layer.querySelectorAll(`.pdf-hl[data-id="${target.id}"]`);
            nodes.forEach((n) => n.classList.remove('is-flash'));
            void layer.offsetWidth;
            nodes.forEach((n) => n.classList.add('is-flash'));
        }
    }

    /** The highlight under the pointer, if any. */
    hitTest(event) {
        const pageDiv = event.target?.closest?.('.page');
        if (!pageDiv || !this.pages.contains(pageDiv)) return null;
        const page = Number(pageDiv.dataset.pageNumber);
        const layer = pageDiv.querySelector(':scope > .pdf-hl-layer');
        if (!layer) return null;
        const box = layer.getBoundingClientRect();
        const x = ((event.clientX - box.left) / box.width) * 100;
        const y = ((event.clientY - box.top) / box.height) * 100;
        let best = null;
        for (const [id, placed] of this.rects) {
            if (placed.page !== page) continue;
            for (const r of placed.rects) {
                if (x >= r.x && x <= r.x + r.w && y >= r.y && y <= r.y + r.h) {
                    const area = r.w * r.h;
                    if (!best || area < best.area) best = { id, area };
                }
            }
        }
        return best ? this.doc?.find(best.id)?.highlight || null : null;
    }

    // ------------------------------------------------------------ selecting and editing

    /** The current selection as { page, selection, text }, if it's text in a page. */
    capture() {
        const selection = document.getSelection();
        if (!selection || selection.isCollapsed || !selection.rangeCount || !this.viewer) return null;
        const range = selection.getRangeAt(0);
        if (!this.pages.contains(range.commonAncestorContainer) && !range.intersectsNode(this.pages)) return null;
        const start =
            range.startContainer.nodeType === Node.ELEMENT_NODE
                ? range.startContainer
                : range.startContainer.parentElement;
        let pageDiv = start?.closest?.('.page');
        if (!pageDiv || !this.pages.contains(pageDiv)) {
            pageDiv = [...this.pages.querySelectorAll('.page')].find((div) => range.intersectsNode(div));
        }
        if (!pageDiv) return null;
        // A selection over two pages keeps the part on the first.
        const page = Number(pageDiv.dataset.pageNumber);
        const mapping = this.viewer.getPageView(page - 1)?._textHighlighter;
        const divs = mapping?.textDivs;
        const strs = mapping?.textContentItemsStr;
        if (!divs || !strs) return null;
        const hit = [];
        divs.forEach((div, i) => {
            if (strs[i] && div.isConnected && range.intersectsNode(div)) hit.push(i);
        });
        if (!hit.length) return null;
        let bi = hit[0];
        let ei = hit[hit.length - 1];
        let bo = divs[bi].contains(range.startContainer)
            ? offsetIn(divs[bi], range.startContainer, range.startOffset)
            : 0;
        let eo = divs[ei].contains(range.endContainer)
            ? offsetIn(divs[ei], range.endContainer, range.endOffset)
            : strs[ei].length;
        // Ends that only touch an item don't count.
        while (hit.length > 1 && bo >= strs[bi].length) {
            hit.shift();
            bi = hit[0];
            bo = 0;
        }
        while (hit.length > 1 && eo <= 0) {
            hit.pop();
            ei = hit[hit.length - 1];
            eo = strs[ei].length;
        }
        if (bi === ei && bo >= eo) return null;
        const sel = [bi, bo, ei, Math.min(eo, strs[ei].length)];
        const text = cleanQuote(textOf(divs, strs, sel));
        if (!text) return null;
        const pageBox = pageDiv.getBoundingClientRect();
        const rects = [...range.getClientRects()].filter(
            (r) => r.width && r.bottom > pageBox.top && r.top < pageBox.bottom,
        );
        return { page, selection: sel, text, rect: rects[rects.length - 1] || range.getBoundingClientRect() };
    }

    afterPointerUp(event) {
        if (this.destroyed || this.popover?.edit) return;
        if (this.offerSelection()) return;
        if (event.target.closest?.('a, .pdf-popover, .annotationLayer section')) return;
        if (!this.scroller.contains(event.target)) return;
        const h = this.hitTest(event);
        if (h) this.editHighlight(h);
    }

    /** Show the highlight buttons next to a fresh selection. */
    offerSelection() {
        const captured = this.capture();
        if (!captured) {
            if (this.popover && !this.popover.edit) this.closePopover();
            return false;
        }
        const swatches = COLORS.map((color) =>
            this.popButton(el('span', { className: swatchClass(color) }), `Highlight ${color}`, () => {
                this.color = color;
                store(COLOR_KEY, color);
                this.addHighlight(captured, { color });
                this.closePopover();
            }),
        );
        const comment = this.popButton('comment', 'Highlight and add a comment', () => {
            const h = this.addHighlight(captured);
            this.closePopover();
            if (h) this.editHighlight(h, { focus: true });
        });
        // Copying keeps the selection and the buttons, so it can still be highlighted after.
        const copy = this.popButton('copy', 'Copy the quote with a link to it', async () => {
            const ok = await copyText(quoteWithLink(this.linkName(), captured, await this.citekeyNow()));
            toast(ok ? 'Quote copied with a link to it.' : "Couldn't copy.", { type: ok ? 'info' : 'error' });
        });
        const box = el(
            'div',
            { className: 'pdf-popover', role: 'toolbar', ariaLabel: 'Highlight' },
            ...swatches,
            comment,
            copy,
        );
        this.showPopover(box, captured.rect, { edit: false });
        return true;
    }

    popButton(label, title, onClick) {
        const button = el('button', { type: 'button', className: 'pdf-popover__btn', title, ariaLabel: title }, label);
        // Keep the selection: don't let the click move focus or collapse it.
        button.addEventListener('pointerdown', (event) => event.preventDefault());
        button.addEventListener('click', onClick);
        return button;
    }

    /** Edit a highlight's colour and comment, copy it, or delete it. */
    editHighlight(h, { focus = false } = {}) {
        const placed = this.rects.get(h.id);
        const layer = this.viewer?.getPageView(h.page - 1)?.div?.querySelector(':scope > .pdf-hl-layer');
        if (!placed || !layer) return;
        const box = layer.getBoundingClientRect();
        const last = placed.rects[placed.rects.length - 1];
        const anchorRect = new DOMRect(
            box.left + (last.x / 100) * box.width,
            box.top + (last.y / 100) * box.height,
            (last.w / 100) * box.width,
            (last.h / 100) * box.height,
        );
        let current = h;
        const swatches = COLORS.map((color) => {
            const button = this.popButton(el('span', { className: swatchClass(color) }), `Make it ${color}`, () => {
                current = this.updateHighlight(current, { color }) || current;
                swatches.forEach((b, i) => b.classList.toggle('is-on', COLORS[i] === color));
                this.color = color;
                store(COLOR_KEY, color);
            });
            button.classList.toggle('is-on', color === h.color);
            return button;
        });
        const textarea = el('textarea', {
            className: 'pdf-popover__comment',
            rows: 3,
            placeholder: 'add a comment…',
            value: h.comment || '',
            ariaLabel: 'Comment',
        });
        const save = () => {
            if (textarea.value.trim() !== (current.comment || '').trim()) {
                current = this.updateHighlight(current, { comment: textarea.value }) || current;
            }
        };
        textarea.addEventListener('keydown', (event) => {
            if (event.key === 'Enter' && (event.ctrlKey || event.metaKey)) {
                event.preventDefault();
                this.closePopover();
            } else if (event.key === 'Escape') {
                event.preventDefault();
                event.stopPropagation();
                this.closePopover({ save: false });
            }
        });
        const box2 = el(
            'div',
            { className: 'pdf-popover pdf-popover--edit', role: 'dialog', ariaLabel: `Highlight on page ${h.page}` },
            el(
                'div',
                { className: 'pdf-popover__row' },
                ...swatches,
                el('span', { className: 'pdf-popover__spacer' }),
                this.popButton('copy', 'Copy the quote with a link to it', async () => {
                    const ok = await copyText(quoteWithLink(this.linkName(), current, await this.citekeyNow()));
                    toast(ok ? 'Quote copied with a link to it.' : "Couldn't copy.", { type: ok ? 'info' : 'error' });
                }),
                this.popButton('delete', 'Delete this highlight', () => {
                    this.closePopover({ save: false });
                    this.removeHighlight(current);
                }),
            ),
            textarea,
            el(
                'div',
                { className: 'pdf-popover__row pdf-popover__row--end' },
                el('span', { className: 'muted pdf-popover__hint' }, 'Ctrl/⌘+Enter'),
                el(
                    'button',
                    { type: 'button', className: 'btn btn-primary btn-sm', onclick: () => this.closePopover() },
                    'save',
                ),
            ),
        );
        this.showPopover(box2, anchorRect, { edit: true, save });
        if (focus) textarea.focus({ preventScroll: true });
    }

    showPopover(box, rect, { edit, save = null }) {
        this.closePopover();
        this.scroller.append(box);
        const area = this.scroller.getBoundingClientRect();
        const { width, height } = box.getBoundingClientRect();
        let left = rect.left - area.left + this.scroller.scrollLeft;
        left = Math.max(
            this.scroller.scrollLeft + 8,
            Math.min(left, this.scroller.scrollLeft + this.scroller.clientWidth - width - 8),
        );
        let top = rect.bottom - area.top + this.scroller.scrollTop + 6;
        if (rect.bottom + height + 12 > area.bottom) top = rect.top - area.top + this.scroller.scrollTop - height - 6;
        box.style.left = `${left}px`;
        box.style.top = `${Math.max(this.scroller.scrollTop + 4, top)}px`;
        this.popover = { el: box, edit, save };
    }

    closePopover({ save = true } = {}) {
        const popover = this.popover;
        if (!popover) return;
        this.popover = null;
        if (save) popover.save?.();
        popover.el.remove();
    }

    // ------------------------------------------------------------ the side panel

    renderPanel() {
        if (!this.panelList) return;
        const list = (this.doc?.highlights || [])
            .slice()
            .sort(
                (a, b) =>
                    a.page - b.page ||
                    (a.selection?.[0] ?? 1e9) - (b.selection?.[0] ?? 1e9) ||
                    (a.selection?.[1] ?? 0) - (b.selection?.[1] ?? 0),
            );
        this.panelToggle.textContent = list.length ? `highlights ${list.length}` : 'highlights';
        if (!list.length) {
            this.panelList.replaceChildren(
                el(
                    'p',
                    { className: 'pdf-panel__empty muted' },
                    'Select text on a page to highlight it or add a comment.',
                ),
            );
        } else {
            this.panelList.replaceChildren(
                ...list.map((h) => {
                    const missing = this.placed.get(h.id) === false;
                    const item = el(
                        'button',
                        {
                            type: 'button',
                            className: `pdf-note${missing ? ' is-missing' : ''}`,
                            title: missing ? "Couldn't find this passage on its page" : `Go to page ${h.page}`,
                        },
                        el(
                            'span',
                            { className: 'pdf-note__meta' },
                            el('span', { className: swatchClass(h.color) }),
                            `p. ${h.page}`,
                            missing ? el('span', { className: 'pdf-note__missing' }, 'not found') : null,
                        ),
                        el('span', { className: 'pdf-note__quote' }, h.text || '(no quote)'),
                        h.comment ? el('span', { className: 'pdf-note__comment' }, h.comment) : null,
                    );
                    const custom = cssColor(h.color);
                    if (custom) item.querySelector('.pdf-swatch').style.setProperty('--hl', custom);
                    item.addEventListener('click', () => {
                        if (h.page <= (this.viewer?.pagesCount || 0)) this.jumpTo(h);
                        if (globalThis.matchMedia?.('(max-width: 860px)').matches) this.setPanel(false);
                    });
                    return item;
                }),
            );
        }
        const exists = this.savedText != null;
        this.panelFoot.replaceChildren(
            exists
                ? el(
                      'span',
                      {},
                      'Saved in ',
                      el('a', { href: noteHref(this.sidecar) }, displayName(this.sidecar)),
                      ', next to the PDF.',
                  )
                : el('span', {}, `Highlights are saved in ${displayName(this.sidecar)}, next to the PDF.`),
        );
    }

    destroy() {
        if (this.destroyed) return;
        this.closePopover();
        this.destroyed = true;
        clearTimeout(this.zoomTimer);
        try {
            this.viewer?.setDocument(null);
            this.linkService?.setDocument(null);
        } catch {
            // Already torn down.
        }
        this.ac.abort();
        this.task?.destroy();
        this.view?.classList.remove('view--pdf');
    }
}
