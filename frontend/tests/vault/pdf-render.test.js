import * as markedLib from 'marked';
import { beforeAll, describe, expect, it } from 'vitest';
import { parseRoute } from '../../js/vault/app.js';
import { LinkIndex } from '../../js/vault/links.js';
import { Sidecar } from '../../js/vault/pdf-annotations.js';
import { hydrate, noteHref, renderNote } from '../../js/vault/render.js';

const links = new LinkIndex(['Home.md', 'Papers/paper.pdf', 'Papers/paper.pdf.annotations.md']);
const render = async (text, path = 'Home.md') => {
    const root = document.createElement('div');
    root.innerHTML = renderNote(text, { path, links }).html;
    await hydrate(root, { path, links, sync: null });
    return root;
};

beforeAll(() => {
    window.marked = markedLib;
});

describe('links into a PDF', () => {
    it('carry the page (and PDF++ selection) to the viewer', async () => {
        const root = await render(
            'See [[paper.pdf#page=3]] and [[paper.pdf#page=5&selection=1,0,2,4&color=blue|this]].',
        );
        const [plain, picked] = root.querySelectorAll('a.wikilink--file');
        expect(plain.getAttribute('href')).toBe(noteHref('Papers/paper.pdf', 'page=3'));
        expect(parseRoute(plain.getAttribute('href'))).toEqual({
            name: 'note',
            path: 'Papers/paper.pdf',
            fragment: 'page=3',
        });
        expect(parseRoute(picked.getAttribute('href')).fragment).toBe('page=5&selection=1,0,2,4&color=blue');
        expect(picked.textContent).toBe('this');
    });

    it('embeds a page with ![[paper.pdf#page=3]], and keeps a whole-PDF embed a link', async () => {
        const root = await render('![[paper.pdf#page=3|400]]\n\n![[paper.pdf]]');
        const embed = root.querySelector('.pdf-embed');
        expect(embed.dataset.pdf).toBe('Papers/paper.pdf');
        expect(embed.dataset.fragment).toBe('page=3');
        expect(embed.dataset.width).toBe('400');
        const title = embed.querySelector('.pdf-embed__title');
        expect(title.getAttribute('href')).toBe(noteHref('Papers/paper.pdf', 'page=3'));
        expect(title.textContent).toContain('p. 3');
        expect(root.querySelectorAll('.pdf-embed')).toHaveLength(1);
        expect(root.querySelector('a.wikilink--file').getAttribute('href')).toBe(noteHref('Papers/paper.pdf'));
    });
});

describe('sidecar notes render as PDF++ callouts', () => {
    it('shows each highlight as a callout with its colour, quote and comment', async () => {
        const doc = new Sidecar('', { pdfPath: 'Papers/paper.pdf' });
        doc.add({ page: 2, selection: [0, 0, 0, 5], color: 'green', text: 'Quoted words', comment: 'My **take**.' });
        const root = await render(doc.toString(), 'Papers/paper.pdf.annotations.md');
        const callout = root.querySelector('.callout');
        expect(callout.dataset.callout).toBe('pdf');
        expect(callout.dataset.calloutMetadata).toBe('green');
        const link = callout.querySelector('.callout__title a');
        expect(link.textContent).toBe('p. 2');
        expect(parseRoute(link.getAttribute('href')).fragment).toBe('page=2&selection=0,0,0,5&color=green');
        expect(callout.querySelector('blockquote').textContent.trim()).toBe('Quoted words');
        expect(callout.querySelector('strong').textContent).toBe('take');
        expect(root.querySelector('h1 a').getAttribute('href')).toBe(noteHref('Papers/paper.pdf'));
    });

    it('still reads plain callouts and folds', async () => {
        const root = await render('> [!tip]- Folded\n> inside\n\n> [!info|wide] Title\n> body');
        const [folded, wide] = root.querySelectorAll('.callout');
        expect(folded.tagName).toBe('DETAILS');
        expect(folded.dataset.calloutMetadata).toBeUndefined();
        expect(wide.dataset.callout).toBe('info');
        expect(wide.dataset.calloutMetadata).toBe('wide');
        expect(wide.querySelector('.callout__title').textContent).toBe('Title');
    });
});
