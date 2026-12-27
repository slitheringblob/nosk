import * as markedLib from 'marked';
import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import { CoreVault } from '../../js/vault/core.js';
import { LinkIndex } from '../../js/vault/links.js';
import { hasQuery, renderNote, useQueries } from '../../js/vault/render.js';

const files = [
    { path: 'Papers/Attention.md', kind: 'note', text: '---\nyear: 2017\nstatus: read\ntags: [paper]\n---\n' },
    {
        path: 'Papers/ResNet.md',
        kind: 'note',
        text: '---\nyear: 2016\nstatus: unread\ntags: [paper]\n---\n- [ ] reproduce table 2\n- [x] skim\n',
    },
    { path: 'Home.md', kind: 'note', text: '' },
];
const links = new LinkIndex(files.map((f) => f.path));
const vault = new CoreVault();
vault.load(files);

const render = (text) => {
    const root = document.createElement('div');
    root.innerHTML = renderNote(text, { path: 'Home.md', links }).html;
    return root;
};

beforeAll(() => {
    window.marked = markedLib;
});
afterEach(() => useQueries(null));

const use = () => useQueries((source, from) => vault.query(source, { from, today: '2026-12-27' }));

describe('query blocks', () => {
    it('finds query blocks', () => {
        expect(hasQuery('# x\n\n```dataview\nLIST\n```\n')).toBe(true);
        expect(hasQuery('```query\nTASK\n```')).toBe(true);
        expect(hasQuery('```js\nquery()\n```')).toBe(false);
    });

    it('renders a TABLE with links to each note', () => {
        use();
        const root = render('```dataview\nTABLE year, status FROM #paper SORT year DESC\n```\n');
        expect([...root.querySelectorAll('th')].map((th) => th.textContent)).toEqual(['File', 'year', 'status']);
        const rows = [...root.querySelectorAll('tbody tr')].map((tr) => [...tr.children].map((td) => td.textContent));
        expect(rows).toEqual([
            ['Attention', '2017', 'read'],
            ['ResNet', '2016', 'unread'],
        ]);
        expect(root.querySelector('tbody a.wikilink')).not.toBeNull();
        expect(root.querySelector('.query__count').textContent).toBe('2 results');
    });

    it('renders LIST and TASK, with checkboxes that know their note and line', () => {
        use();
        const list = render('```query\nLIST status FROM #paper\n```\n');
        expect([...list.querySelectorAll('.query__list li')].map((li) => li.textContent)).toEqual([
            'Attention: read',
            'ResNet: unread',
        ]);
        const tasks = render('```dataview\nTASK FROM #paper\n```\n');
        const boxes = [...tasks.querySelectorAll('.query__check')];
        expect(boxes.map((b) => [b.dataset.taskPath, b.dataset.taskLine, b.checked])).toEqual([
            ['Papers/ResNet.md', '6', false],
            ['Papers/ResNet.md', '7', true],
        ]);
        expect(tasks.querySelector('.query__group a').textContent).toBe('ResNet');
    });

    it('shows errors and empty results, and plain code without a query source', () => {
        use();
        expect(render('```dataview\nSELECT x\n```\n').querySelector('.query--error').textContent).toContain(
            'a query starts with TABLE, LIST or TASK',
        );
        expect(render('```dataview\nLIST FROM #nothing\n```\n').textContent).toContain('No results');
        useQueries(null);
        expect(render('```dataview\nLIST\n```\n').querySelector('pre code')).not.toBeNull();
    });
});
