import { describe, expect, it } from 'vitest';
import { LinkIndex } from '../../js/vault/links.js';
import {
    Sidecar,
    anchor,
    cleanQuote,
    findQuote,
    formatSubpath,
    highlightKey,
    parseSubpath,
    pdfOfSidecar,
    quoteWithLink,
    selectionText,
    sidecarPath,
    validSelection,
    withSidecarMoves,
} from '../../js/vault/pdf-annotations.js';

const PDF = 'Papers/paper.pdf';

describe('sidecar names', () => {
    it('keeps the .pdf, so [[paper.pdf]] still names only the PDF', () => {
        expect(sidecarPath(PDF)).toBe('Papers/paper.pdf.annotations.md');
        expect(pdfOfSidecar('Papers/paper.pdf.annotations.md')).toBe(PDF);
        expect(pdfOfSidecar('Papers/paper.md')).toBeNull();
        const index = new LinkIndex([PDF, sidecarPath(PDF), 'Home.md']);
        expect(index.resolveWikilink('paper.pdf', 'Home.md')).toBe(PDF);
        expect(index.resolveWikilink('paper.pdf.annotations', 'Home.md')).toBe(sidecarPath(PDF));
    });

    it('moves a sidecar along with its PDF', () => {
        const files = [{ path: PDF }, { path: sidecarPath(PDF) }, { path: 'other.pdf' }];
        expect(withSidecarMoves([{ from: PDF, to: 'Read/paper.pdf' }], files)).toEqual([
            { from: PDF, to: 'Read/paper.pdf' },
            { from: sidecarPath(PDF), to: 'Read/paper.pdf.annotations.md' },
        ]);
        // Already moving (a folder move), or no sidecar: unchanged.
        const both = [
            { from: PDF, to: 'X/paper.pdf' },
            { from: sidecarPath(PDF), to: 'X/paper.pdf.annotations.md' },
        ];
        expect(withSidecarMoves(both, files)).toBe(both);
        const lone = [{ from: 'other.pdf', to: 'b.pdf' }];
        expect(withSidecarMoves(lone, files)).toBe(lone);
    });
});

describe('PDF++ subpaths', () => {
    it('parses page, selection and colour', () => {
        expect(parseSubpath('page=3&selection=4,0,6,12&color=yellow')).toEqual({
            page: 3,
            selection: [4, 0, 6, 12],
            color: 'yellow',
        });
        expect(parseSubpath('#page=12')).toEqual({ page: 12, selection: null, color: null });
        expect(parseSubpath('page=2&color=255,208,0').color).toBe('255,208,0');
    });

    it('ignores what it does not understand', () => {
        expect(parseSubpath('Heading')).toEqual({ page: null, selection: null, color: null });
        expect(parseSubpath('page=0&selection=1,2&color=<b>')).toEqual({ page: null, selection: null, color: null });
        // A backwards selection isn't one.
        expect(parseSubpath('page=1&selection=6,0,4,2').selection).toBeNull();
        expect(parseSubpath('page=1&offset=0,100,1.5').page).toBe(1);
    });

    it('formats what it parses', () => {
        const sub = { page: 3, selection: [4, 0, 6, 12], color: 'green' };
        expect(parseSubpath(formatSubpath(sub))).toEqual(sub);
        expect(formatSubpath({ page: 5 })).toBe('page=5');
    });
});

describe('Sidecar', () => {
    it('writes a new sidecar with a heading and the highlight', () => {
        const doc = new Sidecar('', { pdfPath: PDF });
        doc.add({ page: 3, selection: [4, 0, 6, 12], color: 'yellow', text: 'Attention is\nall you need.' });
        expect(doc.toString()).toBe(
            '# Highlights in [[paper.pdf]]\n\n' +
                '> [!PDF|yellow] [[paper.pdf#page=3&selection=4,0,6,12&color=yellow|p. 3]]\n' +
                '> > Attention is all you need.\n',
        );
    });

    it('round-trips: what it writes, it reads back the same', () => {
        const doc = new Sidecar('', { pdfPath: PDF });
        doc.add({ page: 7, selection: [10, 3, 10, 40], color: 'blue', text: 'later quote', comment: 'second' });
        doc.add({
            page: 2,
            selection: [0, 0, 3, 5],
            color: 'pink',
            text: '# not a heading',
            comment: 'line one\n\n- a list\n> a quote of my own',
        });
        const text = doc.toString();
        const again = new Sidecar(text, { pdfPath: PDF });
        const strip = ({ id, ...rest }) => rest;
        expect(again.highlights.map(strip)).toEqual(doc.highlights.map(strip));
        expect(again.toString()).toBe(text);
        // Page order: page 2 comes before page 7.
        expect(again.highlights.map((h) => h.page)).toEqual([2, 7]);
        expect(again.highlights[0].text).toBe('# not a heading');
        expect(text).toContain('> > \\# not a heading');
    });

    it('keeps hand-written notes between highlights untouched', () => {
        const text = [
            '---',
            'tags: [paper]',
            '---',
            '# My reading of the paper',
            '',
            'Some thoughts first.',
            '',
            '> [!PDF|green] [[paper.pdf#page=1&selection=0,0,0,5&color=green|p. 1]]',
            '> > Hello',
            '',
            '## Method',
            '',
            '> [!note] my own callout',
            '> stays',
            '',
            '> [!PDF|yellow] [[paper.pdf#page=4&selection=2,0,2,9&color=yellow|p. 4]]',
            '> > the method',
            '>',
            '> Looks shaky.',
            '',
        ].join('\n');
        const doc = new Sidecar(text, { pdfPath: PDF });
        expect(doc.toString()).toBe(text);
        expect(doc.highlights).toHaveLength(2);
        expect(doc.highlights[1]).toMatchObject({
            page: 4,
            color: 'yellow',
            text: 'the method',
            comment: 'Looks shaky.',
        });

        // A highlight on page 2 lands between them; the rest stays as it was.
        doc.add({ page: 2, selection: [1, 0, 1, 3], text: 'new', color: 'blue' });
        const lines = doc.toString().split('\n');
        expect(lines.slice(0, 10)).toEqual(text.split('\n').slice(0, 10));
        expect(doc.toString()).toContain('> [!note] my own callout\n> stays\n\n> [!PDF|blue]');

        // Editing the comment rewrites only that callout.
        const last = doc.highlights[2];
        doc.update(last.id, { comment: 'Convinced now.', color: 'green' });
        expect(doc.toString()).toContain(
            '> [!PDF|green] [[paper.pdf#page=4&selection=2,0,2,9&color=green|p. 4]]\n> > the method\n>\n> Convinced now.\n',
        );
        expect(doc.toString()).toContain('Some thoughts first.');

        // Deleting it takes one blank line with it.
        doc.remove(doc.highlights[0].id);
        expect(doc.toString()).not.toContain('Hello');
        expect(doc.toString()).not.toMatch(/\n\n\n/);
        expect(new Sidecar(doc.toString(), { pdfPath: PDF }).highlights.map((h) => h.page)).toEqual([2, 4]);
    });

    it('reads hand-edited callouts it can, and keeps the rest as text', () => {
        const text = [
            '> [!pdf] [[paper#page=3]]', // no selection, no colour, name without .pdf
            '> > a quote',
            '> > on two lines',
            '',
            '> [!PDF|pink] [quote](paper.pdf#page=5&selection=1,2,3,4)', // markdown link
            '',
            '> [!PDF|yellow] [[other.pdf#page=2&selection=0,0,0,4|p. 2]]', // another PDF
            '> > not ours',
            '',
            '> [!PDF] no link at all',
            '',
            '> [!PDF|yellow] [[paper.pdf#page=zero&selection=x|p. ?]]', // nonsense
            '',
            '> [!PDF|green] [[paper.pdf#page=9&selection=9,9,1,1]]', // backwards selection
            '',
        ].join('\n');
        const doc = new Sidecar(text, { pdfPath: PDF });
        expect(doc.toString()).toBe(text);
        expect(doc.highlights.map(({ id, ...h }) => h)).toEqual([
            { page: 3, selection: null, color: 'yellow', text: 'a quote on two lines', comment: '' },
            { page: 5, selection: [1, 2, 3, 4], color: 'pink', text: '', comment: '' },
            { page: 9, selection: null, color: 'green', text: '', comment: '' },
        ]);
    });

    it('never throws on odd input', () => {
        for (const text of [
            null,
            undefined,
            '>',
            '> [!PDF',
            '> [!PDF|]',
            '\r\n> [!PDF|x] [[paper.pdf#page=1]]\r\n',
            '[[',
            '> [!PDF] [[#page=2]]',
        ]) {
            const doc = new Sidecar(text, { pdfPath: PDF });
            expect(Array.isArray(doc.highlights)).toBe(true);
            expect(typeof doc.toString()).toBe('string');
        }
        // Windows line ends are read; the note is written with \n.
        expect(
            new Sidecar('> [!PDF|x] [[paper.pdf#page=1]]\r\n> > hi\r\n', { pdfPath: PDF }).highlights[0],
        ).toMatchObject({
            page: 1,
            text: 'hi',
            color: 'x',
        });
    });

    it('uses a link index to tell which PDF a link means', () => {
        const index = new LinkIndex([PDF, 'Other/paper.pdf', sidecarPath(PDF)]);
        const from = sidecarPath(PDF);
        const matches = (target, { markdown }) =>
            (markdown ? index.resolveHref(target, from) : index.resolveWikilink(target, from)) === PDF;
        const doc = new Sidecar(
            '> [!PDF] [[Other/paper.pdf#page=1]]\n\n> [!PDF] [[paper.pdf#page=2]]\n\n> [!PDF] [x](paper.pdf#page=3)\n',
            { pdfPath: PDF, matches, linkName: 'Papers/paper.pdf' },
        );
        expect(doc.highlights.map((h) => h.page)).toEqual([2, 3]);
        doc.add({ page: 4, text: 'x' });
        expect(doc.toString()).toContain('[[Papers/paper.pdf#page=4&color=yellow|p. 4]]');
    });

    it('identifies highlights by page, selection and quote', () => {
        const a = { page: 2, selection: [1, 0, 2, 3], text: 'Hello  World' };
        expect(highlightKey(a)).toBe(highlightKey({ ...a, text: 'hello world', color: 'blue' }));
        expect(highlightKey(a)).not.toBe(highlightKey({ ...a, page: 3 }));
    });
});

describe('quotes', () => {
    it('joins lines and words hyphenated across them', () => {
        expect(cleanQuote('atten-\ntion is  all\nyou need')).toBe('attention is all you need');
        expect(cleanQuote('state-of-the-art\nmodels')).toBe('state-of-the-art models');
    });

    it('copies as a markdown quote with a link back', () => {
        expect(quoteWithLink('Papers/paper.pdf', { page: 3, selection: [4, 0, 6, 12], text: 'Hi there' })).toBe(
            '> Hi there\n>\n> [[Papers/paper.pdf#page=3&selection=4,0,6,12|paper, p. 3]]\n',
        );
    });
});

describe('anchoring', () => {
    // Text items of one page, as pdf.js gives them (empty items are end-of-line markers).
    const strs = ['Attention Is All You Need', '', 'Abstract', ' ', 'The domi-', 'nant sequence', ' models', ''];

    it('checks selections against the items', () => {
        expect(validSelection(strs, [0, 0, 0, 9])).toBe(true);
        expect(validSelection(strs, [0, 0, 8, 1])).toBe(false);
        expect(validSelection(strs, [0, 30, 0, 31])).toBe(false);
        expect(validSelection(strs, [2, 3, 2, 3])).toBe(false);
        expect(validSelection(strs, 'nope')).toBe(false);
        expect(selectionText(strs, [4, 4, 6, 3])).toBe('domi-nant sequence mo');
    });

    it('keeps a selection that still covers its quote', () => {
        const selection = [4, 4, 5, 4];
        expect(anchor(strs, { selection, text: 'dominant' })).toEqual(selection);
        expect(anchor(strs, { selection, text: '' })).toEqual(selection);
    });

    it('finds the quote when the offsets are off', () => {
        // Offsets from a different pdf.js, one item off.
        expect(anchor(strs, { selection: [5, 0, 6, 3], text: 'The dominant' })).toEqual([4, 0, 5, 4]);
        // Whitespace items around a selection don't matter.
        expect(anchor(strs, { selection: [3, 0, 5, 4], text: 'The dominant' })).toEqual([3, 0, 5, 4]);
        // No offsets at all (written by hand): found by the quote alone, across items.
        expect(anchor(strs, { text: 'sequence models' })).toEqual([5, 5, 6, 7]);
        expect(anchor(strs, { text: 'all you NEED' })).toEqual([0, 13, 0, 25]);
    });

    it('trusts the offsets when the quote was edited by hand', () => {
        expect(anchor(strs, { selection: [0, 0, 0, 9], text: 'Attentoin (sic)' })).toEqual([0, 0, 0, 9]);
    });

    it('skips what it cannot place', () => {
        expect(anchor(strs, { selection: [40, 0, 41, 2], text: 'not on this page' })).toBeNull();
        expect(anchor(strs, { text: '' })).toBeNull();
        expect(anchor([], { selection: [0, 0, 0, 1], text: 'x' })).toBeNull();
    });

    it('handles ligatures and picks the match nearest the old offsets', () => {
        expect(findQuote(['the ﬁrst', 'and then the first'], 'first')).toEqual([0, 4, 0, 8]);
        expect(findQuote(['the ﬁrst', 'and then the first'], 'first', 1)).toEqual([1, 13, 1, 18]);
    });
});
