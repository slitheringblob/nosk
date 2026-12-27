// Markdown source editor: a textarea that grows with its content, plus the small comforts of
// Obsidian's editor (list continuation, indenting, bold/italic, task toggling, [[link
// suggestions, auto-closed brackets, links from pasted URLs) and a toolbar for phones. Edits go
// through execCommand so undo keeps working.
//
// Highlighting: the textarea's text is transparent and sits over a copy drawn in colour
// (highlight.js). Both must lay text out identically, so they share every metric in CSS
// (.note-editor, .note-editor-highlight) and the highlighter only adds spans.
import { debounce, el, modKey } from '../utils.js';
import { highlightMarkdown } from './highlight.js';

const LIST_ITEM = /^(\s*)((?:[-*+]|\d+[.)])\s+)(\[[^\]]\]\s+)?(.*)$/;
const QUOTE = /^(\s*(?:>\s?)+)(.*)$/;
const URL_ONLY = /^https?:\/\/\S+$/;
// Typed openers that get their closer, when the caret is before space or punctuation.
const PAIRS = { '(': ')', '[': ']', '{': '}' };
const CLOSERS = new Set(Object.values(PAIRS));
// Typed over a selection, these wrap it instead of replacing it.
const WRAPS = {
    '(': ['(', ')'],
    '[': ['[', ']'],
    '{': ['{', '}'],
    '*': ['*', '*'],
    _: ['_', '_'],
    '`': ['`', '`'],
    '=': ['==', '=='],
    '~': ['~~', '~~'],
};
// Past this size, highlighting is skipped so typing stays instant.
const HIGHLIGHT_LIMIT = 200_000;

/** The link under `index` in `text`: { wikilink } for [[...]], { href } for [..](..) or a URL. */
export function linkAt(text, index) {
    const start = text.lastIndexOf('\n', index - 1) + 1;
    const newline = text.indexOf('\n', index);
    const line = text.slice(start, newline < 0 ? text.length : newline);
    const at = index - start;
    const patterns = [
        [/!?\[\[([^[\]\n]+?)\]\]/g, (m) => ({ wikilink: m[1] })],
        [/!?\[[^\]\n]*\]\((<[^>\n]*>|[^)\s]*)(?:\s+"[^"\n]*")?\)/g, (m) => ({ href: m[1].replace(/^<|>$/g, '') })],
        [/https?:\/\/[^\s<>()[\]]*[^\s<>()[\].,;:!?'"*_~]/g, (m) => ({ href: m[0] })],
    ];
    for (const [regex, make] of patterns) {
        for (const match of line.matchAll(regex)) {
            if (at >= match.index && at <= match.index + match[0].length) return make(match);
        }
    }
    return null;
}

/**
 * What Enter should do at the end of `line`: { insert } to continue a list or quote,
 * { replace } to end it (an empty item ends the list, or moves up a level if nested),
 * or null for a plain newline.
 */
export function continuation(line) {
    const item = line.match(LIST_ITEM);
    if (item) {
        const [, indent, marker, task, rest] = item;
        if (!rest.trim()) {
            if (!indent) return { replace: '' };
            return { replace: `${indent.replace(/(\t| {1,4})$/, '')}${marker}${task ? '[ ] ' : ''}` };
        }
        const number = marker.match(/^(\d+)([.)])(\s+)$/);
        const next = number ? `${Number(number[1]) + 1}${number[2]}${number[3]}` : marker;
        return { insert: `\n${indent}${next}${task ? '[ ] ' : ''}` };
    }
    const quote = line.match(QUOTE);
    if (quote) return quote[2].trim() ? { insert: `\n${quote[1]}` } : { replace: '' };
    return null;
}

/** Cycle a line through "- [ ] " → "- [x] " → "- [ ] ", turning plain lines into tasks. */
export function toggleTaskLine(line) {
    const item = line.match(LIST_ITEM);
    if (item) {
        const [, indent, marker, task, rest] = item;
        if (!task) return `${indent}${marker}[ ] ${rest}`;
        return `${indent}${marker}${/\[ \]/.test(task) ? '[x] ' : '[ ] '}${rest}`;
    }
    const indent = line.match(/^\s*/)[0];
    return `${indent}- [ ] ${line.slice(indent.length)}`;
}

/** Pixel position of the caret inside a textarea, relative to the textarea's top-left. */
function caretPosition(textarea, index) {
    const style = getComputedStyle(textarea);
    const mirror = document.createElement('div');
    for (const prop of [
        'fontFamily',
        'fontSize',
        'fontWeight',
        'lineHeight',
        'letterSpacing',
        'padding',
        'border',
        'boxSizing',
        'tabSize',
        'textIndent',
    ]) {
        mirror.style[prop] = style[prop];
    }
    Object.assign(mirror.style, {
        position: 'absolute',
        visibility: 'hidden',
        whiteSpace: 'pre-wrap',
        overflowWrap: 'anywhere',
        width: `${textarea.clientWidth}px`,
        top: '0',
        left: '0',
    });
    mirror.textContent = textarea.value.slice(0, index);
    const marker = document.createElement('span');
    marker.textContent = '​';
    mirror.append(marker);
    document.body.append(mirror);
    const position = { top: marker.offsetTop, left: marker.offsetLeft, height: marker.offsetHeight };
    mirror.remove();
    return position;
}

export class NoteEditor {
    /**
     * onChange(text): called (debounced) as the user types.
     * suggest(query): returns [{ label, detail, insert }] for [[link suggestions.
     * suggestCite(query): the same for @citations (insert is the citekey).
     * onTemplate(): the toolbar's "insert template" button.
     * onSave(): Ctrl/Cmd+S.
     * onOpenLink(link): Ctrl/Cmd+click on a link; link is { wikilink } or { href }.
     * onUploadImages(files): called with File[] on paste, drag-drop, or toolbar image button;
     *   returns Promise<string[]> of markdown snippets to insert at the caret.
     */
    constructor({
        text,
        onChange,
        suggest,
        suggestCite = null,
        onTemplate = null,
        onSave,
        onOpenLink = null,
        onUploadImages = null,
        saveDelay = 300,
        placeholder = 'Start writing…',
    }) {
        this.onChange = onChange;
        this.suggest = suggest;
        this.suggestCite = suggestCite;
        this.onTemplate = onTemplate;
        this.onSave = onSave;
        this.onOpenLink = onOpenLink;
        this.onUploadImages = onUploadImages;
        this.textarea = el('textarea', {
            className: 'note-editor',
            spellcheck: true,
            autocapitalize: 'sentences',
            ariaLabel: 'Note text (markdown)',
            placeholder,
            value: text,
        });
        this.highlight = el('div', { className: 'note-editor-highlight', ariaHidden: 'true' });
        this.menu = el('div', { className: 'link-suggest', role: 'listbox', hidden: true });
        this.field = el('div', { className: 'note-editor-field' }, this.highlight, this.textarea, this.menu);
        this.toolbar = this.buildToolbar();
        this.element = el('div', { className: 'note-editor-wrap' }, this.toolbar, this.field);
        this.lastSaved = text;
        this.save = debounce(() => this.emitChange(), saveDelay);
        this.suggestions = [];
        this.suggestIndex = 0;
        this.textarea.addEventListener('input', () => {
            this.autosize();
            this.scheduleHighlight();
            this.save();
            this.updateSuggestions();
        });
        this.textarea.addEventListener('beforeinput', (event) => this.onBeforeInput(event));
        this.textarea.addEventListener('keydown', (event) => this.onKeydown(event));
        this.textarea.addEventListener('paste', (event) => this.onPasteText(event));
        this.textarea.addEventListener('click', (event) => this.onClick(event));
        this.textarea.addEventListener('scroll', () => {
            this.highlight.scrollTop = this.textarea.scrollTop;
        });
        this.textarea.addEventListener('blur', () => {
            setTimeout(() => this.closeSuggestions(), 150);
            this.flush();
        });
        if (this.onUploadImages) this.bindImageDrops();
        this.renderHighlight();
        requestAnimationFrame(() => this.autosize());
    }

    // ------------------------------------------------------------ highlighting

    scheduleHighlight() {
        if (this.highlightFrame) return;
        this.highlightFrame = requestAnimationFrame(() => {
            this.highlightFrame = null;
            this.renderHighlight();
        });
    }

    renderHighlight() {
        const text = this.textarea.value;
        const plain = text.length > HIGHLIGHT_LIMIT;
        this.field.classList.toggle('is-plain', plain);
        if (plain) {
            this.highlight.textContent = '';
            return;
        }
        // A trailing newline needs something after it, or the copy ends a line short.
        this.highlight.innerHTML = highlightMarkdown(text) + (text.endsWith('\n') || !text ? ' ' : '');
    }

    get value() {
        return this.textarea.value;
    }

    get dirty() {
        return this.textarea.value !== this.lastSaved;
    }

    emitChange() {
        const text = this.textarea.value;
        if (text === this.lastSaved) return undefined;
        this.lastSaved = text;
        return this.onChange(text);
    }

    /** Save now if there are unsaved keystrokes. */
    flush() {
        this.save.cancel();
        return this.emitChange();
    }

    /** Replace the text (e.g. after a merge) keeping the caret roughly where it was. */
    setValue(text) {
        if (text === this.textarea.value) return;
        const { selectionStart, selectionEnd } = this.textarea;
        const focused = document.activeElement === this.textarea;
        this.textarea.value = text;
        this.lastSaved = text;
        if (focused)
            this.textarea.setSelectionRange(Math.min(selectionStart, text.length), Math.min(selectionEnd, text.length));
        this.autosize();
        this.renderHighlight();
    }

    focus(atEnd = false) {
        this.textarea.focus({ preventScroll: true });
        if (atEnd) this.textarea.setSelectionRange(this.textarea.value.length, this.textarea.value.length);
    }

    /** Put the caret on the heading called `heading` and scroll it into view. */
    revealHeading(heading) {
        const wanted = heading.trim().toLowerCase();
        const value = this.textarea.value;
        let index = 0;
        for (const line of value.split('\n')) {
            const match = line.match(/^#{1,6}\s+(.*?)\s*#*\s*$/);
            if (match && match[1].toLowerCase() === wanted) {
                this.textarea.focus({ preventScroll: true });
                this.textarea.setSelectionRange(index, index);
                const caret = caretPosition(this.textarea, index);
                const top = this.textarea.getBoundingClientRect().top + window.scrollY + caret.top;
                window.scrollTo(window.scrollX, Math.max(0, top - 120));
                return true;
            }
            index += line.length + 1;
        }
        return false;
    }

    autosize() {
        const scroll = window.scrollY;
        this.textarea.style.height = 'auto';
        this.textarea.style.height = `${this.textarea.scrollHeight + 2}px`;
        window.scrollTo(window.scrollX, scroll);
    }

    /** Replace [start, end) with text through the browser's editing pipeline (undoable). */
    replace(start, end, text, select = null) {
        const area = this.textarea;
        area.focus({ preventScroll: true });
        const expected = area.value.slice(0, start) + text + area.value.slice(end);
        area.setSelectionRange(start, end);
        if (typeof document.execCommand === 'function') {
            // Chrome mis-places the caret after insertText(''), so deletions use "delete".
            if (text) document.execCommand('insertText', false, text);
            else if (start !== end) document.execCommand('delete');
        }
        if (area.value !== expected) area.value = expected;
        if (select) area.setSelectionRange(select[0], select[1]);
        else area.setSelectionRange(start + text.length, start + text.length);
        this.autosize();
        this.scheduleHighlight();
        this.save();
    }

    lineBounds(index = this.textarea.selectionStart) {
        const value = this.textarea.value;
        const start = value.lastIndexOf('\n', index - 1) + 1;
        const newline = value.indexOf('\n', index);
        return { start, end: newline < 0 ? value.length : newline };
    }

    /** Apply `fn(line)` to every line touched by the selection. */
    mapLines(fn) {
        const area = this.textarea;
        const first = this.lineBounds(area.selectionStart).start;
        const last = this.lineBounds(Math.max(area.selectionStart, area.selectionEnd)).end;
        const lines = area.value.slice(first, last).split('\n');
        const next = lines.map(fn).join('\n');
        const caretShift = next.length - (last - first);
        const single = lines.length === 1;
        const caret = single ? Math.max(first, area.selectionStart + caretShift) : null;
        this.replace(first, last, next, single ? [caret, caret] : [first, first + next.length]);
    }

    wrap(marker, close = marker) {
        const area = this.textarea;
        const { selectionStart: start, selectionEnd: end } = area;
        const selected = area.value.slice(start, end);
        if (
            selected.startsWith(marker) &&
            selected.endsWith(close) &&
            selected.length >= marker.length + close.length
        ) {
            const inner = selected.slice(marker.length, -close.length);
            this.replace(start, end, inner, [start, start + inner.length]);
        } else {
            this.replace(start, end, `${marker}${selected}${close}`, [start + marker.length, end + marker.length]);
        }
    }

    /** Ctrl/Cmd+K: a markdown link around the selection (or around a selected URL). */
    makeLink() {
        const area = this.textarea;
        const { selectionStart: start, selectionEnd: end } = area;
        const selected = area.value.slice(start, end);
        if (URL_ONLY.test(selected.trim())) this.replace(start, end, `[](${selected.trim()})`, [start + 1, start + 1]);
        else if (selected) {
            const caret = start + selected.length + 3;
            this.replace(start, end, `[${selected}]()`, [caret, caret]);
        } else this.replace(start, end, '[]()', [start + 1, start + 1]);
    }

    // ------------------------------------------------------------ typing helpers

    /** Auto-close brackets and **, step over closers, wrap selections, delete empty pairs. */
    onBeforeInput(event) {
        if (event.isComposing) return;
        const area = this.textarea;
        const { selectionStart: start, selectionEnd: end, value } = area;
        const prev = value[start - 1];
        const next = value[end];
        if (event.inputType === 'deleteContentBackward') {
            if (start === end && start > 0 && PAIRS[prev] && PAIRS[prev] === next) {
                event.preventDefault();
                this.replace(start - 1, start + 1, '');
            }
            return;
        }
        if (event.inputType !== 'insertText' || !event.data || event.data.length !== 1) return;
        const ch = event.data;
        if (start !== end) {
            if (!WRAPS[ch]) return;
            event.preventDefault();
            this.wrap(...WRAPS[ch]);
            return;
        }
        if (CLOSERS.has(ch) && next === ch) {
            event.preventDefault();
            area.setSelectionRange(start + 1, start + 1);
            return;
        }
        if (PAIRS[ch] && (next === undefined || /[\s)\]}.,;:!?]/.test(next))) {
            event.preventDefault();
            this.replace(start, end, ch + PAIRS[ch], [start + 1, start + 1]);
            return;
        }
        if (ch === '*') {
            if (next === '*' && prev !== undefined && !/\s/.test(prev)) {
                // Step over the closing ** of a pair typed earlier.
                event.preventDefault();
                area.setSelectionRange(start + 1, start + 1);
            } else if (prev === '*' && value[start - 2] !== '*' && (next === undefined || /\s/.test(next))) {
                // The second * of "**" closes the pair: **|**
                event.preventDefault();
                this.replace(start, end, '***', [start + 1, start + 1]);
            }
        }
    }

    /** A URL pasted over selected text becomes [text](url). */
    onPasteText(event) {
        const area = this.textarea;
        const { selectionStart: start, selectionEnd: end } = area;
        if (start === end) return;
        const pasted = event.clipboardData?.getData('text/plain')?.trim();
        const selected = area.value.slice(start, end);
        if (!pasted || !URL_ONLY.test(pasted) || URL_ONLY.test(selected.trim()) || selected.includes('\n')) return;
        event.preventDefault();
        this.replace(start, end, `[${selected}](${pasted})`);
    }

    /** Ctrl/Cmd+click follows the link under the pointer. */
    onClick(event) {
        if (!this.onOpenLink || !modKey(event)) return;
        const link = linkAt(this.textarea.value, this.textarea.selectionStart);
        if (!link) return;
        event.preventDefault();
        this.flush();
        this.onOpenLink(link);
    }

    toggleTask() {
        this.mapLines(toggleTaskLine);
    }

    cycleHeading() {
        this.mapLines((line) => {
            const heading = line.match(/^(#{1,6})\s+(.*)$/);
            if (!heading) return `# ${line}`;
            return heading[1].length >= 3 ? heading[2] : `${heading[1]}# ${heading[2]}`;
        });
    }

    toggleList() {
        this.mapLines((line) =>
            /^\s*[-*+]\s/.test(line) ? line.replace(/^(\s*)[-*+]\s+/, '$1') : line.replace(/^(\s*)/, '$1- '),
        );
    }

    insertLink() {
        const { selectionStart: start, selectionEnd: end } = this.textarea;
        const selected = this.textarea.value.slice(start, end);
        this.replace(start, end, `[[${selected}`, null);
        this.updateSuggestions();
    }

    indent(outdent) {
        this.mapLines((line) => (outdent ? line.replace(/^(\t| {1,4})/, '') : `\t${line}`));
    }

    onKeydown(event) {
        if (this.suggestionsOpen && this.onSuggestKey(event)) return;
        if (event.isComposing) return;
        const mod = modKey(event);
        const key = event.key.toLowerCase();
        if (mod && key === 's') {
            event.preventDefault();
            this.flush();
            this.onSave?.();
        } else if (mod && key === 'b') {
            event.preventDefault();
            this.wrap('**');
        } else if (mod && key === 'i') {
            event.preventDefault();
            this.wrap('*');
        } else if (mod && key === 'k') {
            event.preventDefault();
            this.makeLink();
        } else if (mod && key === 'enter') {
            event.preventDefault();
            this.toggleTask();
        } else if (event.key === 'Tab' && !mod && !event.altKey) {
            event.preventDefault();
            this.indent(event.shiftKey);
        } else if (event.key === 'Enter' && !event.shiftKey && !mod && !event.altKey) {
            const area = this.textarea;
            if (area.selectionStart !== area.selectionEnd) return;
            const { start } = this.lineBounds();
            const line = area.value.slice(start, area.selectionStart);
            const next = continuation(line);
            if (!next) return;
            event.preventDefault();
            if (next.replace !== undefined) this.replace(start, area.selectionStart, next.replace);
            else this.replace(area.selectionStart, area.selectionStart, next.insert);
        }
    }

    // ------------------------------------------------------------ [[link suggestions

    get suggestionsOpen() {
        return !this.menu.hidden;
    }

    async updateSuggestions() {
        const area = this.textarea;
        const before = area.value.slice(0, area.selectionStart);
        const open = before.match(/\[\[([^[\]\n|#]*)$/);
        // "@" after a space, "[", ";" or "(" (not in a word or an email) starts a citation.
        const cite = open ? null : before.match(/(^|[\s[;(-])@([\p{L}\p{N}_:.#$%&+?<>~/-]*)$/u);
        const source = open ? this.suggest : cite ? this.suggestCite : null;
        if ((!open && !cite) || !source || area.selectionStart !== area.selectionEnd) {
            this.closeSuggestions();
            return;
        }
        const query = open ? open[1] : cite[2];
        const seq = (this.suggestSeq = (this.suggestSeq || 0) + 1);
        const items = await source(query);
        if (seq !== this.suggestSeq) return;
        this.suggestMode = open ? 'link' : 'cite';
        this.suggestions = items.slice(0, 8);
        this.suggestIndex = 0;
        this.suggestStart = area.selectionStart - query.length;
        if (!this.suggestions.length) {
            this.closeSuggestions();
            return;
        }
        this.drawSuggestions();
        const caret = caretPosition(area, area.selectionStart);
        this.menu.style.top = `${area.offsetTop + caret.top + caret.height + 4}px`;
        this.menu.style.left = `${Math.min(area.offsetLeft + caret.left, area.offsetLeft + area.clientWidth - 260)}px`;
    }

    drawSuggestions() {
        this.menu.hidden = false;
        this.menu.replaceChildren(
            ...this.suggestions.map((item, i) => {
                const row = el(
                    'button',
                    {
                        type: 'button',
                        className: `link-suggest__item${i === this.suggestIndex ? ' is-selected' : ''}`,
                        role: 'option',
                    },
                    el('span', {}, item.label),
                    item.detail ? el('span', { className: 'muted' }, item.detail) : null,
                );
                row.addEventListener('mousedown', (event) => {
                    event.preventDefault();
                    this.acceptSuggestion(i);
                });
                return row;
            }),
        );
    }

    onSuggestKey(event) {
        if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
            event.preventDefault();
            const step = event.key === 'ArrowDown' ? 1 : -1;
            this.suggestIndex = (this.suggestIndex + step + this.suggestions.length) % this.suggestions.length;
            this.drawSuggestions();
            return true;
        }
        if (event.key === 'Enter' || event.key === 'Tab') {
            event.preventDefault();
            this.acceptSuggestion(this.suggestIndex);
            return true;
        }
        if (event.key === 'Escape') {
            event.preventDefault();
            this.closeSuggestions();
            return true;
        }
        return false;
    }

    acceptSuggestion(index) {
        const item = this.suggestions[index];
        if (!item) return;
        const area = this.textarea;
        const end = area.selectionStart;
        if (this.suggestMode === 'cite') {
            this.closeSuggestions();
            // Inside [ … ] (after "[", "[see ", "; "…) the key alone; in running text, [@key].
            const at = this.suggestStart - 1;
            const line = area.value.slice(area.value.lastIndexOf('\n', at - 1) + 1, at);
            const inBrackets = line.lastIndexOf('[') > line.lastIndexOf(']');
            if (inBrackets) this.replace(this.suggestStart, end, item.insert);
            else this.replace(at, end, `[@${item.insert}]`);
            return;
        }
        const closed = area.value.slice(end, end + 2) === ']]';
        this.closeSuggestions();
        this.replace(this.suggestStart, end + (closed ? 2 : 0), `${item.insert}]]`);
    }

    closeSuggestions() {
        this.menu.hidden = true;
        this.suggestions = [];
    }

    // ------------------------------------------------------------ image paste / drop / pick

    bindImageDrops() {
        const extractImages = (list) =>
            [...(list || [])].filter(
                (file) =>
                    file &&
                    (file.type?.startsWith('image/') || /\.(png|jpe?g|gif|webp|avif|bmp|svg)$/i.test(file.name || '')),
            );

        this.textarea.addEventListener('paste', (event) => {
            const items = event.clipboardData?.items;
            const files = items
                ? [...items]
                      .filter((item) => item.kind === 'file')
                      .map((item) => item.getAsFile())
                      .filter(Boolean)
                : [...(event.clipboardData?.files || [])];
            const images = extractImages(files);
            if (!images.length) return;
            event.preventDefault();
            this.handleImageFiles(images);
        });

        this.textarea.addEventListener('dragover', (event) => {
            if (!event.dataTransfer?.types?.includes('Files')) return;
            event.preventDefault();
            event.dataTransfer.dropEffect = 'copy';
            this.textarea.classList.add('is-drop-image');
        });
        this.textarea.addEventListener('dragleave', () => {
            this.textarea.classList.remove('is-drop-image');
        });
        this.textarea.addEventListener('drop', (event) => {
            this.textarea.classList.remove('is-drop-image');
            const images = extractImages(event.dataTransfer?.files);
            if (!images.length) return;
            event.preventDefault();
            this.handleImageFiles(images);
        });
    }

    pickImages() {
        if (!this.onUploadImages) return;
        const input = el('input', {
            type: 'file',
            accept: 'image/png,image/jpeg,image/gif,image/webp,image/avif,image/bmp,image/svg+xml',
            multiple: true,
        });
        input.addEventListener('change', () => {
            const files = [...(input.files || [])];
            if (files.length) this.handleImageFiles(files);
        });
        input.click();
    }

    async handleImageFiles(files) {
        if (!this.onUploadImages || !files.length) return;
        const { selectionStart: start, selectionEnd: end } = this.textarea;
        const snippets = await this.onUploadImages(files);
        if (!snippets?.length) return;
        this.replace(start, end, snippets.join('\n'));
    }

    // ------------------------------------------------------------ toolbar

    buildToolbar() {
        const button = (label, title, action) => {
            const node = el('button', { type: 'button', className: 'editor-tool', title, ariaLabel: title }, label);
            // Keep focus (and the phone keyboard) in the textarea.
            node.addEventListener('mousedown', (event) => event.preventDefault());
            node.addEventListener('click', () => action());
            return node;
        };
        return el(
            'div',
            { className: 'editor-toolbar', role: 'toolbar', ariaLabel: 'Formatting' },
            button('H', 'Heading', () => this.cycleHeading()),
            button('B', 'Bold (Ctrl/⌘+B)', () => this.wrap('**')),
            button('I', 'Italic (Ctrl/⌘+I)', () => this.wrap('*')),
            button('•', 'Bullet list', () => this.toggleList()),
            button('☐', 'Task (Ctrl/⌘+Enter)', () => this.toggleTask()),
            button('[[', 'Link to a note', () => this.insertLink()),
            this.onUploadImages ? button('▣', 'Insert image (or paste/drop)', () => this.pickImages()) : null,
            this.onTemplate ? button('⎘', 'Insert template', () => this.onTemplate()) : null,
            button('⇥', 'Indent', () => this.indent(false)),
            button('⇤', 'Outdent', () => this.indent(true)),
        );
    }
}
