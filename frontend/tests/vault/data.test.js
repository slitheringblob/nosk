import * as markedLib from 'marked';
import DOMPurify from 'dompurify';
import { beforeAll, describe, expect, it } from 'vitest';
import { chartFile, chartSvg, csvTable } from '../../js/vault/core.js';
import { chartBlock, hydrateData, showCsv } from '../../js/vault/data-view.js';
import { LinkIndex } from '../../js/vault/links.js';
import { renderNote } from '../../js/vault/render.js';

const RESULTS = 'epoch,train_loss,val_loss\n1,0.9,1.1\n2,0.6,0.8\n3,0.4,0.7\n';

beforeAll(() => {
    window.marked = markedLib;
    window.DOMPurify = DOMPurify(window);
});

describe('csv in the core', () => {
    it('reads a table with its number columns', () => {
        const t = csvTable('name;score\n"Lee; A";12\nKim;7\n', { path: 'x.csv' });
        expect(t.error).toBe('');
        expect(t.headers).toEqual(['name', 'score']);
        expect(t.numeric).toEqual([false, true]);
        expect(t.rows).toEqual([
            ['Lee; A', '12'],
            ['Kim', '7'],
        ]);
    });

    it('stops at maxRows and reports bad CSV', () => {
        expect(csvTable('a\n1\n2\n3\n', { maxRows: 2 }).rows).toHaveLength(2);
        expect(csvTable('a,b\n"open,1\n').error).toMatch(/valid CSV/);
    });

    it('finds the file a chart block names and draws it', () => {
        expect(chartFile('file: "[[runs/results.csv]]"\ntype: line')).toBe('runs/results.csv');
        expect(chartFile('type: bar\n\na,b\nx,1\n')).toBe('');
        const { svg, error } = chartSvg('x: epoch\ny: val_loss', { csv: RESULTS, path: 'r.csv' });
        expect(error).toBe('');
        expect(svg).toContain('chart__line chart__s1');
        expect(chartSvg('y: nope', { csv: RESULTS }).error).toBe('no column named "nope"');
    });

    it('writes a chart block for the viewer settings', () => {
        expect(chartBlock({ file: 'r.csv', kind: 'line', x: 'epoch', y: ['val_loss'] })).toBe(
            '```chart\nfile: "[[r.csv]]"\ntype: line\nx: epoch\ny: val_loss\n```',
        );
    });
});

describe('charts in notes', () => {
    const links = new LinkIndex(['Home.md', 'runs/results.csv']);
    const sync = { text: async (path) => (path === 'runs/results.csv' ? RESULTS : null) };
    const draw = async (text) => {
        const root = document.createElement('div');
        root.innerHTML = renderNote(text, { path: 'Home.md', links }).html;
        await hydrateData(root, { path: 'Home.md', links, sync, noteHref: (p) => `#/${p}` });
        return root;
    };

    it('draws a ```chart block from a vault file, with its data table', async () => {
        const root = await draw('```chart\nfile: "[[results.csv]]"\nx: epoch\ny: train_loss, val_loss\n```\n');
        const svg = root.querySelector('svg.chart');
        expect(svg).not.toBeNull();
        expect(root.querySelectorAll('.chart__line')).toHaveLength(2);
        expect(root.querySelector('[data-tip]').getAttribute('data-tip')).toMatch(/epoch 1/);
        expect(root.querySelector('.chart__data table')).not.toBeNull();
    });

    it('draws inline data, and says what is wrong instead of failing', async () => {
        const inline = await draw('```chart\ntype: bar\n\nfruit,count\napple,3\npear,5\n```\n');
        expect(inline.querySelectorAll('.chart__bar')).toHaveLength(2);
        const missing = await draw('```chart\nfile: [[nowhere.csv]]\n```\n');
        expect(missing.querySelector('.chart__error').textContent).toMatch(/no file named nowhere\.csv/);
    });

    it('embeds a csv as a table', async () => {
        const root = await draw('![[results.csv]]\n');
        expect(root.querySelectorAll('.csv-embed tbody tr')).toHaveLength(3);
    });
});

describe('the csv viewer', () => {
    it('sorts by a column and filters rows', () => {
        const article = document.createElement('article');
        showCsv(article, { path: 'r.csv', text: 'name,score\nb,10\na,9\nc,100\n' });
        const firstCells = () => [...article.querySelectorAll('tbody tr')].map((tr) => tr.cells[0].textContent);
        expect(firstCells()).toEqual(['b', 'a', 'c']);
        const [, score] = article.querySelectorAll('thead th');
        score.click();
        expect(firstCells()).toEqual(['a', 'b', 'c']);
        article.querySelectorAll('thead th')[1].click();
        expect(firstCells()).toEqual(['c', 'b', 'a']);
        const filter = article.querySelector('.data__filter');
        filter.value = 'c';
        filter.dispatchEvent(new Event('input'));
        expect(firstCells()).toEqual(['c']);
        expect(article.querySelector('.data__count').textContent).toBe('1 of 3 rows · 2 columns');
        expect(article.querySelector('.chart-block svg')).not.toBeNull();
    });
});
