// Data in nosk: CSV/TSV files open as a sortable, filterable table with a chart panel; ```chart
// blocks and ![[data.csv]] embeds draw in notes. The core parses the CSV and draws the SVG
// (core/data.blood); this file lays it out and handles the clicks.

import { el, escapeHTML } from '../utils.js';
import { toast } from '../ui.js';
import { chartFile, chartSvg, csvTable } from './core.js';
import { displayName } from './links.js';

/** Rows the table draws at once; the filter narrows the rest. */
const SHOWN = 1000;

const sanitizeSvg = (svg) => {
    const purify = globalThis.window?.DOMPurify;
    return purify ? purify.sanitize(svg, { USE_PROFILES: { svg: true }, ADD_ATTR: ['data-tip'] }) : '';
};

/** Compare two cells: numbers by value in number columns, text naturally, blanks last. */
function compareCells(a, b, numeric) {
    const ea = a.trim() === '';
    const eb = b.trim() === '';
    if (ea || eb) return ea === eb ? 0 : ea ? 1 : -1;
    if (numeric) {
        const na = Number(a.replace(/[,%_]/g, ''));
        const nb = Number(b.replace(/[,%_]/g, ''));
        if (!Number.isNaN(na) && !Number.isNaN(nb)) return na - nb;
    }
    return a.localeCompare(b, undefined, { numeric: true, sensitivity: 'base' });
}

/** A ```chart block for the current chart settings. */
export function chartBlock({ file, kind, x, y }) {
    const lines = ['```chart', `file: "[[${file}]]"`];
    if (kind) lines.push(`type: ${kind}`);
    if (x) lines.push(`x: ${x}`);
    if (y.length) lines.push(`y: ${y.join(', ')}`);
    lines.push('```');
    return lines.join('\n');
}

/** The CSV viewer: a table you can sort and filter, and a chart of any columns. */
export function showCsv(article, { path, text }) {
    const table = csvTable(text ?? '', { path });
    if (table.error) {
        article.append(el('div', { className: 'notice' }, `This file couldn't be read as CSV: ${table.error}`));
        article.append(el('pre', { className: 'file-source' }, el('code', {}, text ?? '')));
        return;
    }
    const { headers, numeric, rows } = table;
    let sortCol = -1;
    let descending = false;
    const filter = el('input', {
        className: 'data__filter',
        type: 'search',
        placeholder: `filter ${rows.length} rows…`,
        ariaLabel: 'Filter rows',
        spellcheck: false,
    });
    const count = el('span', { className: 'data__count' });
    const thead = el('thead');
    const tbody = el('tbody');
    const grid = el('table', { className: 'data__table' }, thead, tbody);

    // Chart controls.
    const firstNumber = numeric.indexOf(true);
    const kindSelect = el(
        'select',
        { ariaLabel: 'Chart type' },
        ...['auto', 'line', 'bar', 'scatter'].map((k) => el('option', { value: k === 'auto' ? '' : k }, k)),
    );
    const xSelect = el(
        'select',
        { ariaLabel: 'x column' },
        ...headers.map((h, i) => el('option', { value: h, selected: i === 0 }, h)),
    );
    const yBoxes = headers.map((h, i) =>
        el('input', { type: 'checkbox', value: h, checked: numeric[i] && i !== 0 && i < 9 }),
    );
    const yPicker = el(
        'div',
        { className: 'data__ys', role: 'group', ariaLabel: 'y columns' },
        ...headers.map((h, i) =>
            numeric[i] ? el('label', { className: 'check-row' }, yBoxes[i], el('span', {}, h)) : null,
        ),
    );
    const chartBox = el('div', { className: 'chart-block' });
    const copy = el('button', { type: 'button', className: 'btn btn-ghost btn-sm' }, 'copy as chart block');
    const panel = el(
        'details',
        { className: 'data__chart', open: firstNumber >= 0 },
        el('summary', {}, 'chart'),
        el(
            'div',
            { className: 'data__controls' },
            el('label', { className: 'field' }, el('span', { className: 'eyebrow' }, 'type'), kindSelect),
            el('label', { className: 'field' }, el('span', { className: 'eyebrow' }, 'x'), xSelect),
            el('div', { className: 'field' }, el('span', { className: 'eyebrow' }, 'y'), yPicker),
            copy,
        ),
        chartBox,
    );
    const settings = () => ({
        file: path,
        kind: kindSelect.value,
        x: xSelect.value,
        y: yBoxes.filter((box) => box.checked && box.value !== xSelect.value).map((box) => box.value),
    });
    const drawChart = () => {
        const s = settings();
        const block = chartBlock(s).split('\n').slice(1, -1).join('\n');
        const { svg, error } = chartSvg(block, { csv: text, path });
        chartBox.innerHTML = error ? '' : sanitizeSvg(svg);
        if (error) chartBox.append(el('div', { className: 'chart__error' }, error));
    };
    [kindSelect, xSelect, ...yBoxes].forEach((input) => input.addEventListener('change', drawChart));
    copy.addEventListener('click', async () => {
        const ok = await navigator.clipboard
            ?.writeText(chartBlock(settings()))
            .then(() => true)
            .catch(() => false);
        toast(ok ? 'Chart block copied: paste it into a note.' : "Couldn't copy.", { type: ok ? 'success' : 'error' });
    });

    const drawHead = () => {
        thead.replaceChildren(
            el(
                'tr',
                {},
                ...headers.map((h, i) => {
                    const th = el(
                        'th',
                        {
                            className: numeric[i] ? 'is-number' : '',
                            ariaSort: i === sortCol ? (descending ? 'descending' : 'ascending') : 'none',
                            title: 'Sort',
                        },
                        h,
                        i === sortCol ? el('span', { className: 'data__arrow' }, descending ? ' ↓' : ' ↑') : null,
                    );
                    th.addEventListener('click', () => {
                        descending = sortCol === i ? !descending : false;
                        sortCol = i;
                        drawHead();
                        drawBody();
                    });
                    return th;
                }),
            ),
        );
    };
    const drawBody = () => {
        const q = filter.value.trim().toLowerCase();
        let shown = q ? rows.filter((row) => row.some((cell) => cell.toLowerCase().includes(q))) : rows.slice();
        if (sortCol >= 0) {
            shown.sort((a, b) => compareCells(a[sortCol], b[sortCol], numeric[sortCol]));
            if (descending) shown.reverse();
        }
        const total = shown.length;
        shown = shown.slice(0, SHOWN);
        const body = shown
            .map(
                (row) =>
                    `<tr>${row.map((cell, i) => `<td${numeric[i] ? ' class="is-number"' : ''}>${escapeHTML(cell)}</td>`).join('')}</tr>`,
            )
            .join('');
        tbody.innerHTML = body;
        count.textContent =
            total > SHOWN
                ? `showing ${SHOWN} of ${total} rows (filter to narrow)`
                : `${total} of ${rows.length} rows · ${headers.length} columns`;
    };
    filter.addEventListener('input', drawBody);
    article.append(
        el(
            'div',
            { className: 'data' },
            panel,
            el('div', { className: 'data__bar' }, filter, count),
            el('div', { className: 'data__scroll' }, grid),
        ),
    );
    drawHead();
    drawBody();
    if (firstNumber >= 0) drawChart();
}

/** A ```chart block's placeholder; `hydrateCharts` draws it once the note is on screen. */
export const chartPlaceholder = (block) => `<div class="chart-block" data-chart="${escapeHTML(block)}"></div>`;

/** Draw the ```chart blocks and ![[data.csv]] embeds in `root`. */
export function hydrateData(root, { path, links, sync, noteHref }) {
    const jobs = [];
    root.querySelectorAll('.chart-block[data-chart]').forEach((box) => {
        const block = box.dataset.chart;
        box.removeAttribute('data-chart');
        jobs.push(
            (async () => {
                const file = chartFile(block);
                let csv = '';
                let resolved = '';
                if (file) {
                    resolved = links?.resolveWikilink?.(file, path) || links?.resolveHref?.(file, path) || '';
                    if (!resolved) {
                        box.append(
                            el('div', { className: 'chart__error' }, `chart: no file named ${file} in this vault`),
                        );
                        return;
                    }
                    csv = (await sync.text(resolved).catch(() => null)) ?? '';
                }
                const { svg, error } = chartSvg(block, { csv, path: resolved });
                if (error) {
                    box.append(el('div', { className: 'chart__error' }, `chart: ${error}`));
                    return;
                }
                box.innerHTML = sanitizeSvg(svg);
                // The numbers behind it, for screen readers and for reading off exact values.
                const table = csvTable(csv || block, { path: resolved, maxRows: 200 });
                if (!table.error && table.rows.length) box.append(dataDetails(table, resolved, noteHref));
            })().catch(() => {}),
        );
    });
    root.querySelectorAll('.csv-embed[data-csv]').forEach((box) => {
        const target = box.dataset.csv;
        box.removeAttribute('data-csv');
        jobs.push(
            (async () => {
                const text = (await sync.text(target).catch(() => null)) ?? '';
                const table = csvTable(text, { path: target, maxRows: 20 });
                if (table.error) {
                    box.append(el('div', { className: 'chart__error' }, `${displayName(target)}: ${table.error}`));
                    return;
                }
                box.append(
                    miniTable(table),
                    el('a', { className: 'wikilink', href: noteHref(target) }, `open ${displayName(target)}`),
                );
            })().catch(() => {}),
        );
    });
    return Promise.all(jobs);
}

function miniTable({ headers, numeric, rows }) {
    const head = `<tr>${headers.map((h) => `<th>${escapeHTML(h)}</th>`).join('')}</tr>`;
    const body = rows
        .map(
            (row) =>
                `<tr>${row.map((c, i) => `<td${numeric[i] ? ' class="is-number"' : ''}>${escapeHTML(c)}</td>`).join('')}</tr>`,
        )
        .join('');
    const table = el('table', { className: 'data__table data__table--mini' });
    table.innerHTML = `<thead>${head}</thead><tbody>${body}</tbody>`;
    return el('div', { className: 'data__scroll' }, table);
}

function dataDetails(table, file, noteHref) {
    return el(
        'details',
        { className: 'chart__data' },
        el('summary', {}, file ? `data · ${displayName(file)}` : 'data'),
        miniTable(table),
        file ? el('a', { className: 'wikilink', href: noteHref(file) }, `open ${displayName(file)}`) : null,
    );
}

/** One tooltip for every chart: shows a mark's data-tip on hover or focus. */
export function bindChartTooltips(doc = document) {
    let tip = null;
    const hide = () => tip?.remove();
    doc.addEventListener('mouseover', (event) => {
        const mark = event.target instanceof Element ? event.target.closest('.chart [data-tip]') : null;
        if (!mark) return hide();
        tip ??= el('div', { className: 'chart-tip', role: 'tooltip' });
        tip.textContent = mark.getAttribute('data-tip');
        doc.body.append(tip);
        const box = mark.getBoundingClientRect();
        const width = tip.offsetWidth;
        tip.style.left = `${Math.max(8, Math.min(window.innerWidth - width - 8, box.left + box.width / 2 - width / 2))}px`;
        tip.style.top = `${Math.max(8, box.top - tip.offsetHeight - 8)}px`;
        mark.classList.add('is-hover');
        mark.addEventListener('mouseleave', () => mark.classList.remove('is-hover'), { once: true });
    });
    doc.addEventListener('scroll', hide, true);
}
