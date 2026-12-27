import * as markedLib from 'marked';
import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import { CoreVault } from '../../js/vault/core.js';
import { NoteEditor } from '../../js/vault/editor.js';
import { highlightInline } from '../../js/vault/highlight.js';
import { LinkIndex } from '../../js/vault/links.js';
import { PaperLibrary } from '../../js/vault/papers.js';
import { quoteWithLink } from '../../js/vault/pdf-annotations.js';
import { noteHref, renderNote, useCitations } from '../../js/vault/render.js';
import { VaultSearch } from '../../js/vault/search.js';
import { Emitter } from '../../js/utils.js';

const VASWANI = `---
title: "Attention Is All You Need"
authors:
  - "Ashish Vaswani"
  - "Noam Shazeer"
  - "Niki Parmar"
year: 2017
venue: "NeurIPS"
doi: "10.5555/3295222.3295349"
citekey: vaswani2017attention
---
# Attention Is All You Need
`;

const HE = `---
title: Deep Residual Learning for Image Recognition
authors: [Kaiming He, Xiangyu Zhang]
year: 2016
arxiv: "1512.03385"
citekey: he2016deep
---
`;

const files = [
    { path: 'Papers/Attention.md', kind: 'note', text: VASWANI },
    { path: 'Papers/ResNet.md', kind: 'note', text: HE },
    { path: 'Draft.md', kind: 'note', text: '' },
];

function vault() {
    const v = new CoreVault();
    v.load(files);
    return v;
}

const links = new LinkIndex(files.map((f) => f.path));
const render = (text) => {
    const root = document.createElement('div');
    root.innerHTML = renderNote(text, { path: 'Draft.md', links }).html;
    return root;
};

beforeAll(() => {
    window.marked = markedLib;
});

afterEach(() => useCitations(null));

describe('citations in the core', () => {
    it('formats a bracketed citation with locators and several works', () => {
        const hit = vault().citeAt('[see @vaswani2017attention, p. 3; @he2016deep] and more');
        expect(hit.length).toBe('[see @vaswani2017attention, p. 3; @he2016deep]'.length);
        expect(hit.pieces.map((p) => p.text).join('')).toBe('(see Vaswani et al., 2017, p. 3; He & Zhang, 2016)');
        const linked = hit.pieces.filter((p) => p.path);
        expect(linked.map((p) => p.path)).toEqual(['Papers/Attention.md', 'Papers/ResNet.md']);
        expect(linked[0].tip).toContain('Attention Is All You Need');
    });

    it('counts a bare @word only when a note has that citekey', () => {
        const v = vault();
        expect(
            v
                .citeAt('@vaswani2017attention shows')
                .pieces.map((p) => p.text)
                .join(''),
        ).toBe('Vaswani et al. (2017)');
        expect(v.citeAt('@everyone look')).toBeNull();
        expect(v.citeAt('[@ghost2020]').pieces.find((p) => p.missing)).toMatchObject({ text: '@ghost2020' });
    });

    it('lists references sorted by author, unknown keys last, @handles left out', () => {
        const refs = vault().citeRefs('[@vaswani2017attention] then [@ghost; @he2016deep], cc @everyone');
        expect(refs.map((r) => r.key)).toEqual(['he2016deep', 'vaswani2017attention', 'ghost']);
        expect(refs[0].text).toBe(
            'He, K., & Zhang, X. (2016). Deep Residual Learning for Image Recognition. arXiv:1512.03385',
        );
        expect(refs[1].text).toContain('https://doi.org/10.5555/3295222.3295349');
        expect(refs[2].path).toBe('');
    });

    it('suggests by citekey, author or title', () => {
        const v = vault();
        expect(v.citeSuggest('vas')[0].key).toBe('vaswani2017attention');
        expect(v.citeSuggest('residual')[0]).toMatchObject({ key: 'he2016deep', byline: 'He and Zhang 2016' });
        expect(v.citeSuggest('shazeer attention').map((r) => r.key)).toEqual(['vaswani2017attention']);
        expect(v.citeSuggest('')).toHaveLength(2);
    });

    it('counts citations as links, so backlinks show where a paper is cited', () => {
        const v = new CoreVault();
        v.load([...files.slice(0, 2), { path: 'Draft.md', kind: 'note', text: 'As [@he2016deep] showed.' }]);
        expect(v.backlinks('Papers/ResNet.md').map((b) => b.path)).toEqual(['Draft.md']);
    });
});

describe('rendering citations', () => {
    it('links each work and adds a References section', () => {
        const v = vault();
        useCitations({ citeAt: (src) => v.citeAt(src), refs: (body) => v.citeRefs(body) });
        const root = render('Transformers [@vaswani2017attention, p. 3] beat RNNs. Also @he2016deep.\n');
        const cites = root.querySelectorAll('.cite');
        expect(cites).toHaveLength(2);
        expect(cites[0].textContent).toBe('(Vaswani et al., 2017, p. 3)');
        expect(cites[0].querySelector('a').getAttribute('href')).toBe(noteHref('Papers/Attention.md'));
        expect(cites[1].textContent).toBe('He and Zhang (2016)');
        const refs = root.querySelectorAll('.references li');
        expect([...refs].map((li) => li.textContent.slice(0, 3))).toEqual(['He,', 'Vas']);
        expect(refs[0].querySelector('a[href^="https://arxiv.org/abs/1512.03385"]')).not.toBeNull();
    });

    it('marks unknown keys, and leaves emails, code, links and wikilinks alone', () => {
        const v = vault();
        useCitations({ citeAt: (src) => v.citeAt(src), refs: (body) => v.citeRefs(body) });
        const root = render('[@nobody] mail a@b.com `[@he2016deep]` [[Draft]] [x](@he2016deep)\n');
        expect(root.querySelector('.cite__missing').textContent).toBe('@nobody');
        expect(root.querySelectorAll('.cite')).toHaveLength(1);
        expect(root.querySelector('code').textContent).toBe('[@he2016deep]');
        expect(root.textContent).toContain('a@b.com');
        expect(root.querySelector('.references .is-missing').textContent).toContain('nobody');
    });

    it('without a citation source, [@key] stays as text', () => {
        const root = render('See [@he2016deep].\n');
        expect(root.querySelector('.cite')).toBeNull();
        expect(root.textContent).toContain('[@he2016deep]');
        expect(root.querySelector('.references')).toBeNull();
    });

    it('colours citations in the editor without changing a character', () => {
        const html = highlightInline('as [@he2016deep, p. 2] said');
        expect(html).toContain('<span class="md-cite">[@he2016deep, p. 2]</span>');
    });
});

describe('the @ menu in the editor', () => {
    const typeInto = async (editor, text) => {
        const area = editor.textarea;
        area.value = text;
        area.setSelectionRange(text.length, text.length);
        area.dispatchEvent(new Event('input'));
        await new Promise((r) => setTimeout(r, 0));
    };
    const makeEditor = () => {
        const asked = [];
        const editor = new NoteEditor({
            text: '',
            onChange: () => {},
            suggest: async () => [],
            suggestCite: async (query) => {
                asked.push(query);
                return [{ label: '@he2016deep', detail: 'He and Zhang 2016', insert: 'he2016deep' }];
            },
            saveDelay: 10_000,
        });
        document.body.append(editor.element);
        return { editor, asked };
    };

    it('in running text, inserts a bracketed citation', async () => {
        const { editor, asked } = makeEditor();
        await typeInto(editor, 'As shown by @he');
        expect(asked).toEqual(['he']);
        expect(editor.suggestionsOpen).toBe(true);
        editor.textarea.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
        expect(editor.textarea.value).toBe('As shown by [@he2016deep]');
        editor.element.remove();
    });

    it('inside brackets, inserts just the key', async () => {
        const { editor } = makeEditor();
        await typeInto(editor, 'see [@vaswani2017attention; @re');
        editor.textarea.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
        expect(editor.textarea.value).toBe('see [@vaswani2017attention; @he2016deep');
        editor.element.remove();
    });

    it('stays shut for emails', async () => {
        const { editor, asked } = makeEditor();
        await typeInto(editor, 'mail me at me@ex');
        expect(asked).toEqual([]);
        expect(editor.suggestionsOpen).toBe(false);
        editor.element.remove();
    });
});

describe('BibTeX', () => {
    const BIB = `@article{devlin2018bert,
  title={{BERT}: Pre-training of Deep Bidirectional Transformers},
  author={Devlin, Jacob and Chang, Ming-Wei},
  journal={arXiv preprint arXiv:1810.04805},
  year={2018}
}
@inproceedings{vaswaniAttention2017,
  title = {Attention Is All You Need},
  author = {Vaswani, Ashish},
  doi = {10.5555/3295222.3295349},
  year = 2017
}`;

    function library() {
        const sync = new Emitter();
        sync.rows = new Map(files.map((f) => [f.path, { ...f, sha: 'x', size: f.text.length }]));
        sync.files = async () => [...sync.rows.values()].map((f) => ({ ...f }));
        sync.text = async (path) => sync.rows.get(path)?.text ?? null;
        sync.saveLocal = async (path, text) => {
            sync.rows.set(path, {
                path,
                kind: path.endsWith('.md') ? 'note' : 'text',
                sha: 'y',
                size: text.length,
                text,
            });
            sync.emit('local', { paths: [path] });
            return true;
        };
        const search = new VaultSearch({ allFiles: () => sync.files() });
        sync.on('local', () => search.invalidate());
        const lib = new PaperLibrary({
            sync,
            search,
            local: false,
            settings: async () => ({ papersFolder: '/Lit/' }),
            freePath: (path) => path,
            today: () => new Date(2026, 11, 27),
        });
        return { lib, sync, search };
    }

    it('imports new entries as literature notes and skips ones the vault has (by DOI)', async () => {
        const { lib, sync } = library();
        const { written, skipped } = await lib.importBibtex(BIB);
        expect(skipped).toBe(1);
        expect(written).toEqual(['Lit/BERT Pre-training of Deep Bidirectional Transformers.md']);
        const note = sync.rows.get(written[0]).text;
        expect(note).toContain('citekey: devlin2018bert');
        expect(note).toContain('arxiv: "1810.04805"');
        expect(note).toContain('added: 2026-12-27');
        const entries = await lib.entries();
        expect(entries.filter((e) => e.ref).map((e) => e.path)).toContain(written[0]);
    });

    it('exports every literature note to references.bib', async () => {
        const { lib, sync } = library();
        const { path, entries } = await lib.exportBibtex();
        expect(path).toBe('references.bib');
        expect(entries).toBe(2);
        const bib = sync.rows.get('references.bib').text;
        expect(bib).toContain('@misc{he2016deep,');
        expect(bib).toContain('author = {Vaswani, Ashish and Shazeer, Noam and Parmar, Niki}');
    });

    it('a quote copied from a PDF cites the paper', () => {
        const text = quoteWithLink(
            'Attention.pdf',
            { page: 4, text: 'Attention is all.', selection: null },
            'vaswani2017attention',
        );
        expect(text).toContain('[@vaswani2017attention, p. 4]');
        expect(quoteWithLink('Attention.pdf', { page: 4, text: 'x', selection: null })).not.toContain('[@');
    });
});
