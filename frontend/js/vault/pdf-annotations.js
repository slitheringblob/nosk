// Highlights and comments on a PDF, kept as a plain markdown note next to it, so they sync with
// the vault (git or GitHub), show up in search and backlinks, and read fine in Obsidian.
//
// `Papers/paper.pdf` keeps its highlights in `Papers/paper.pdf.annotations.md` (the "sidecar").
// The name keeps the ".pdf": `paper.pdf.md` would make [[paper.pdf]] ambiguous, since Obsidian
// links to notes by their name without ".md". Each highlight is one callout, in the format the
// Obsidian PDF++ plugin copies (so PDF++ draws the same highlights from it):
//
//   > [!PDF|yellow] [[paper.pdf#page=3&selection=4,0,6,12&color=yellow|p. 3]]
//   > > The quoted text.
//   >
//   > Your comment, any markdown.
//
// `selection=` is PDF++'s anchor: begin item, begin offset, end item, end offset (exclusive), in
// the page's text items as pdf.js extracts them. The quote is kept too, and used to find the
// highlight again when the offsets no longer fit the text. Everything else in the note (your own
// headings and notes between highlights) is left exactly as it is.

export const SIDECAR_SUFFIX = '.annotations.md';
export const COLORS = ['yellow', 'green', 'blue', 'pink'];
export const DEFAULT_COLOR = 'yellow';

/** `Papers/paper.pdf` → `Papers/paper.pdf.annotations.md`. */
export const sidecarPath = (pdfPath) => `${pdfPath}${SIDECAR_SUFFIX}`;

/** The PDF a sidecar belongs to, or null if `path` isn't one. */
export function pdfOfSidecar(path) {
    const value = String(path || '');
    return /\.pdf\.annotations\.md$/i.test(value) ? value.slice(0, -SIDECAR_SUFFIX.length) : null;
}

/** When PDFs move, their sidecars move with them (unless they're already part of the move). */
export function withSidecarMoves(moves, files) {
    const paths = new Set(files.map((f) => f.path));
    const moving = new Set(moves.map((m) => m.from));
    const extra = [];
    for (const { from, to } of moves) {
        if (!/\.pdf$/i.test(from) || !/\.pdf$/i.test(to)) continue;
        const side = sidecarPath(from);
        if (paths.has(side) && !moving.has(side)) extra.push({ from: side, to: sidecarPath(to) });
    }
    return extra.length ? [...moves, ...extra] : moves;
}

const decode = (value) => {
    try {
        return decodeURIComponent(value);
    } catch {
        return value;
    }
};

const COLOR_VALUE = /^(?:[a-z][\w-]*|\d{1,3},\d{1,3},\d{1,3})$/i;

/** "page=3&selection=4,0,6,12&color=yellow" → { page: 3, selection: [4, 0, 6, 12], color: 'yellow' }. */
export function parseSubpath(fragment) {
    const out = { page: null, selection: null, color: null };
    for (const part of String(fragment || '')
        .replace(/^#/, '')
        .split('&')) {
        const eq = part.indexOf('=');
        if (eq < 0) continue;
        const key = part.slice(0, eq).trim().toLowerCase();
        const value = decode(part.slice(eq + 1)).trim();
        if (key === 'page' && /^\d+$/.test(value) && Number(value) >= 1) out.page = Number(value);
        else if (key === 'selection' && /^\d+\s*,\s*\d+\s*,\s*\d+\s*,\s*\d+$/.test(value)) {
            const sel = value.split(',').map((n) => Number(n.trim()));
            if (sel[0] < sel[2] || (sel[0] === sel[2] && sel[1] < sel[3])) out.selection = sel;
        } else if (key === 'color' && COLOR_VALUE.test(value)) out.color = value.toLowerCase();
    }
    return out;
}

/** The inverse of parseSubpath: "page=3&selection=4,0,6,12&color=yellow". */
export function formatSubpath({ page, selection = null, color = null }) {
    let out = `page=${page}`;
    if (selection) out += `&selection=${selection.join(',')}`;
    if (color) out += `&color=${color}`;
    return out;
}

/** A quote as one line: joined lines, words split by a hyphen at a line end put back together. */
export function cleanQuote(text) {
    return String(text || '')
        .replace(/(\p{L})[-­‐]\s*\n\s*(?=\p{Ll})/gu, '$1')
        .replace(/\s+/g, ' ')
        .trim();
}

// A quote line that markdown would read as a heading, list or quote gets a backslash.
const MARKER = /^(#{1,6}\s|[-+*]\s|\d+[.)]\s|>|\[!)/;
const escapeQuote = (line) => (MARKER.test(line) ? `\\${line}` : line);
const unescapeQuote = (line) => (line.startsWith('\\') && MARKER.test(line.slice(1)) ? line.slice(1) : line);

/** A wikilink (or markdown link) to the PDF in "copy quote with link" text and in sidecars. */
export function highlightLink(linkName, { page, selection = null, color = null }, alias = `p. ${page}`) {
    const target = String(linkName).replace(/[|[\]]/g, '');
    return `[[${target}#${formatSubpath({ page, selection, color })}|${alias}]]`;
}

/** "Copy quote with link": a markdown quote that links back to the spot in the PDF. */
export function quoteWithLink(linkName, highlight, citekey = '') {
    const name = String(linkName)
        .split('/')
        .pop()
        .replace(/\.pdf$/i, '');
    const link = highlightLink(
        linkName,
        { page: highlight.page, selection: highlight.selection },
        `${name}, p. ${highlight.page}`,
    );
    // With the paper's citekey, the quote also cites it, so a draft's References list it.
    const cite = citekey ? ` [@${citekey}, p. ${highlight.page}]` : '';
    return `> ${escapeQuote(cleanQuote(highlight.text))}\n>\n> ${link}${cite}\n`;
}

const HEADER = /^>[ \t]?\[!pdf(?:\|([^\]]*))?\][+-]?[ \t]*(.*)$/i;
const WIKI_LINK = /\[\[([^\]|#]*)#([^\]|]*)(?:\|[^\]]*)?\]\]/g;
const MD_LINK = /\[[^\]]*\]\(\s*<?([^)#>\s]*)#([^)>\s]*)>?(?:\s+"[^"]*")?\s*\)/g;

/** The page/selection/colour a callout header links to, if it links to this PDF. */
function headerLink(rest, matches) {
    for (const [re, markdown] of [
        [WIKI_LINK, false],
        [MD_LINK, true],
    ]) {
        re.lastIndex = 0;
        for (const m of rest.matchAll(re)) {
            const target = markdown ? decode(m[1]) : m[1].trim();
            if (!matches(target, { markdown })) continue;
            const sub = parseSubpath(m[2]);
            if (sub.page) return sub;
        }
    }
    return null;
}

/** Name-only check for when there's no link index: "paper.pdf", "Papers/paper.pdf", "paper". */
function nameMatcher(pdfPath) {
    const full = String(pdfPath || '').toLowerCase();
    const base = full.split('/').pop();
    return (target) => {
        const t = String(target || '')
            .trim()
            .toLowerCase()
            .replace(/^\.?\//, '');
        if (!t) return false;
        const name = t.endsWith('.pdf') ? t : `${t}.pdf`;
        return name === full || name === base || full.endsWith(`/${name}`);
    };
}

function parseBlock(lines, matches) {
    const header = lines[0].match(HEADER);
    const link = headerLink(header[2], matches);
    if (!link) return null;
    const body = lines.slice(1).map((line) => line.replace(/^>[ \t]?/, ''));
    const quote = [];
    let i = 0;
    for (; i < body.length && /^>/.test(body[i]); i++) quote.push(unescapeQuote(body[i].replace(/^>[ \t]?/, '')));
    const comment = body.slice(i);
    while (comment.length && !comment[0].trim()) comment.shift();
    while (comment.length && !comment[comment.length - 1].trim()) comment.pop();
    const meta = (header[1] || '').trim().toLowerCase();
    return {
        page: link.page,
        selection: link.selection,
        color: link.color || (COLOR_VALUE.test(meta) ? meta : null) || DEFAULT_COLOR,
        text: quote.join(' ').replace(/\s+/g, ' ').trim(),
        comment: comment.join('\n'),
    };
}

const sortKey = (h) => [h.page, h.selection ? h.selection[0] : Infinity, h.selection ? h.selection[1] : 0];
function before(a, b) {
    const x = sortKey(a);
    const y = sortKey(b);
    for (let i = 0; i < x.length; i++) if (x[i] !== y[i]) return x[i] < y[i];
    return false;
}

/** What identifies a highlight across a re-read of its sidecar. */
export const highlightKey = (h) => `${h.page}|${h.selection ? h.selection.join(',') : ''}|${squash(h.text)}`;

/**
 * A sidecar note, parsed. `highlights` are the callouts that link to this PDF; edits rewrite only
 * those callouts and leave every other line as it was. Never throws on odd input: anything it
 * can't read as a highlight is kept as plain text.
 */
export class Sidecar {
    constructor(text = '', { pdfPath = '', linkName = null, matches = null } = {}) {
        this.pdfPath = pdfPath;
        this.linkName = linkName || String(pdfPath).split('/').pop();
        this.matches = matches || nameMatcher(pdfPath);
        this.nextId = 1;
        this.parts = [];
        const source = String(text ?? '').replace(/\r\n?/g, '\n');
        this.trailingNewline = source.endsWith('\n') || !source;
        const lines = source ? source.replace(/\n$/, '').split('\n') : [];
        let plain = [];
        const flush = () => {
            if (plain.length) this.parts.push({ lines: plain });
            plain = [];
        };
        for (let i = 0; i < lines.length; ) {
            if (!HEADER.test(lines[i])) {
                plain.push(lines[i++]);
                continue;
            }
            let end = i + 1;
            while (end < lines.length && lines[end].startsWith('>') && !HEADER.test(lines[end])) end++;
            const block = lines.slice(i, end);
            let highlight = null;
            try {
                highlight = parseBlock(block, this.matches);
            } catch {
                highlight = null;
            }
            if (highlight) {
                flush();
                this.parts.push({ lines: block, highlight: { id: `h${this.nextId++}`, ...highlight } });
            } else plain.push(...block);
            i = end;
        }
        flush();
    }

    get highlights() {
        return this.parts.filter((p) => p.highlight).map((p) => p.highlight);
    }

    find(id) {
        return this.parts.find((p) => p.highlight?.id === id) || null;
    }

    /** Callout lines for one highlight. */
    format(h) {
        const color = h.color || DEFAULT_COLOR;
        const lines = [
            `> [!PDF|${color}] ${highlightLink(this.linkName, { page: h.page, selection: h.selection, color })}`,
        ];
        const quote = cleanQuote(h.text);
        if (quote) lines.push(`> > ${escapeQuote(quote)}`);
        const comment = String(h.comment || '')
            .replace(/\r\n?/g, '\n')
            .trim();
        if (comment) {
            lines.push('>');
            for (const line of comment.split('\n')) lines.push(line.trim() ? `> ${line}` : '>');
        }
        return lines;
    }

    /** Add a highlight ({ page, selection, color, text, comment }); it goes in page order. */
    add(fields) {
        const highlight = {
            id: `h${this.nextId++}`,
            page: fields.page,
            selection: fields.selection || null,
            color: fields.color || DEFAULT_COLOR,
            text: cleanQuote(fields.text),
            comment: String(fields.comment || '').trim(),
        };
        const part = { lines: this.format(highlight), highlight };
        if (!this.parts.length) {
            this.parts.push({ lines: [`# Highlights in [[${this.linkName.replace(/[|[\]]/g, '')}]]`, ''] });
        }
        // A callout needs a blank line before it after a highlight or a quote, or they'd merge.
        const needsGap = (prev) => {
            const line = prev?.lines[prev.lines.length - 1];
            return Boolean(prev && (prev.highlight || (line !== undefined && line.trim())));
        };
        const at = this.parts.findIndex((p) => p.highlight && before(highlight, p.highlight));
        if (at >= 0) {
            const gap = needsGap(this.parts[at - 1]) && this.parts[at - 1].lines.at(-1).startsWith('>');
            this.parts.splice(at, 0, ...(gap ? [{ lines: [''] }] : []), part, { lines: [''] });
        } else {
            if (needsGap(this.parts[this.parts.length - 1])) this.parts.push({ lines: [''] });
            this.parts.push(part);
        }
        return highlight;
    }

    /** Change a highlight's colour or comment (or anything else). Returns it, or null. */
    update(id, changes) {
        const part = this.find(id);
        if (!part) return null;
        Object.assign(part.highlight, changes);
        if ('comment' in changes) part.highlight.comment = String(changes.comment || '').trim();
        part.lines = this.format(part.highlight);
        return part.highlight;
    }

    /** Delete a highlight (and one blank line next to it, so gaps don't pile up). */
    remove(id) {
        const at = this.parts.findIndex((p) => p.highlight?.id === id);
        if (at < 0) return false;
        this.parts.splice(at, 1);
        const next = this.parts[at];
        const prev = this.parts[at - 1];
        if (next && !next.highlight && next.lines[0] === '') {
            next.lines.shift();
            if (!next.lines.length) this.parts.splice(at, 1);
        } else if (prev && !prev.highlight && prev.lines[prev.lines.length - 1] === '') {
            prev.lines.pop();
            if (!prev.lines.length) this.parts.splice(at - 1, 1);
        }
        return true;
    }

    toString() {
        const text = this.parts.flatMap((p) => p.lines).join('\n');
        return text && this.trailingNewline ? `${text}\n` : text;
    }
}

// ------------------------------------------------------------ anchoring

/**
 * Text compared without what pdf.js and selections disagree on: whitespace, hyphens, case,
 * ligatures (ﬁ → fi).
 */
export function squash(text) {
    return String(text || '')
        .normalize('NFKC')
        .toLowerCase()
        .replace(/[\s\-­‐‑]+/gu, '');
}

/** Whether a selection fits the page's text items. */
export function validSelection(strs, selection) {
    if (!Array.isArray(selection) || selection.length !== 4) return false;
    const [bi, bo, ei, eo] = selection;
    if (![bi, bo, ei, eo].every((n) => Number.isInteger(n) && n >= 0)) return false;
    if (bi >= strs.length || ei >= strs.length || bi > ei) return false;
    if (bo > strs[bi].length || eo > strs[ei].length) return false;
    return bi < ei || bo < eo;
}

/** The text a selection covers (items joined as they are). */
export function selectionText(strs, [bi, bo, ei, eo]) {
    if (bi === ei) return strs[bi].slice(bo, eo);
    let out = strs[bi].slice(bo);
    for (let i = bi + 1; i < ei; i++) out += strs[i];
    return out + strs[ei].slice(0, eo);
}

/** Every place `quote` occurs in the page's items, as selections. */
function quoteMatches(strs, quote) {
    const want = squash(quote);
    if (!want) return [];
    // One squashed character → the item and offset it came from.
    let text = '';
    const from = [];
    strs.forEach((str, item) => {
        let offset = 0;
        for (const ch of str) {
            const out = squash(ch);
            for (let k = 0; k < out.length; k++) from.push([item, offset, ch.length]);
            text += out;
            offset += ch.length;
        }
    });
    const found = [];
    for (let at = text.indexOf(want); at >= 0; at = text.indexOf(want, at + 1)) {
        const [bi, bo] = from[at];
        const [ei, eo, len] = from[at + want.length - 1];
        found.push([bi, bo, ei, eo + len]);
    }
    return found;
}

/** Find a quote on the page; with several matches, the one nearest `near` (an item index). */
export function findQuote(strs, quote, near = null) {
    const found = quoteMatches(strs, quote);
    if (!found.length) return null;
    if (near == null) return found[0];
    return found.reduce((best, sel) => (Math.abs(sel[0] - near) < Math.abs(best[0] - near) ? sel : best));
}

/**
 * Where a highlight goes on its page, given the page's text items: its selection if that still
 * covers its quote, else wherever the quote is found, else its selection as is (a quote edited by
 * hand). Null when it can't be placed.
 */
export function anchor(strs, { selection = null, text = '' } = {}) {
    const fits = validSelection(strs, selection);
    const want = squash(text);
    if (fits && (!want || squash(selectionText(strs, selection)) === want)) return selection;
    if (want) {
        const found = findQuote(strs, text, fits ? selection[0] : null);
        if (found) return found;
    }
    return fits ? selection : null;
}
