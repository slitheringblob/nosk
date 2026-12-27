// A note's history: its earlier versions (git commits on desktop git mode and GitHub, nosk's own
// snapshots in folder mode), what each changed compared with now, and restoring one. Restoring
// saves the old text as a new edit, so nothing is lost: the restore itself is in the history.

import { confirmDialog, modal, toast } from '../ui.js';
import { el, formatRelativeTime } from '../utils.js';
import { lineDiff } from './core.js';
import { displayName } from './links.js';

const when = (date) => {
    if (!(date instanceof Date) || Number.isNaN(date.getTime())) return '';
    return formatRelativeTime(date.getTime());
};

const exact = (date) =>
    date instanceof Date && !Number.isNaN(date.getTime())
        ? date.toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' })
        : '';

/** The changes from `before` to `after` as lines; returns the element and the counts. */
export function diffView(before, after) {
    const lines = lineDiff(before ?? '', after ?? '', { context: 3 });
    let added = 0;
    let removed = 0;
    const rows = lines.map((line) => {
        if (line.op === '~')
            return el(
                'div',
                { className: 'diff__line diff__line--skip' },
                `⋯ ${line.skipped} unchanged line${line.skipped === 1 ? '' : 's'}`,
            );
        if (line.op === '+') added += 1;
        if (line.op === '-') removed += 1;
        const kind = line.op === '+' ? 'add' : line.op === '-' ? 'del' : 'same';
        return el(
            'div',
            { className: `diff__line diff__line--${kind}` },
            el('span', { className: 'diff__op', ariaHidden: 'true' }, line.op === ' ' ? '' : line.op),
            el('span', { className: 'diff__text' }, line.text || ' '),
        );
    });
    return { element: el('div', { className: 'diff', role: 'list' }, ...rows), added, removed };
}

/**
 * Show `path`'s history. `sync` has history(path) and versionText(version); `current` is the
 * note's text now; `onRestore(text)` saves an old version.
 */
export async function showHistory({ path, sync, current, mode = '', onRestore }) {
    let versions;
    try {
        versions = await sync.history(path);
    } catch (error) {
        toast(`Couldn't load the history of ${displayName(path)}: ${error.message}`, { type: 'error' });
        return;
    }
    modal(
        `History of ${displayName(path)}`,
        (body, close) => {
            if (!versions.length) {
                body.append(
                    el(
                        'p',
                        { className: 'history__empty' },
                        mode === 'folder'
                            ? 'No earlier versions yet. In a local folder, nosk keeps a copy of a note each time you save over it, at most every 10 minutes. Open the vault in git mode for full history.'
                            : 'No earlier versions yet: this file has no commits. They appear once it syncs.',
                    ),
                );
                return;
            }
            const list = el('ol', { className: 'history__list', ariaLabel: 'Versions' });
            const pane = el('div', { className: 'history__pane' });
            const texts = new Map();
            let selected = null;
            let showing = 'changes';

            const select = async (version, button) => {
                selected = version;
                list.querySelectorAll('.history__version').forEach((b) =>
                    b.setAttribute('aria-current', b === button ? 'true' : 'false'),
                );
                pane.replaceChildren(el('div', { className: 'history__loading' }, 'loading…'));
                let text = texts.get(version.id);
                if (text === undefined) {
                    text = await sync.versionText(version).catch(() => null);
                    texts.set(version.id, text);
                }
                if (selected !== version) return;
                if (text == null) {
                    pane.replaceChildren(el('p', { className: 'history__empty' }, "Couldn't read this version."));
                    return;
                }
                draw(version, text);
            };

            const draw = (version, text) => {
                const same = text === current;
                const { element, added, removed } = diffView(text, current);
                const tabs = el(
                    'div',
                    { className: 'history__tabs', role: 'tablist' },
                    ...['changes', 'text'].map((name) => {
                        const tab = el(
                            'button',
                            {
                                type: 'button',
                                role: 'tab',
                                className: 'btn btn-ghost btn-sm',
                                ariaSelected: String(showing === name),
                            },
                            name === 'changes' ? 'changes since' : 'this version',
                        );
                        tab.addEventListener('click', () => {
                            showing = name;
                            draw(version, text);
                        });
                        return tab;
                    }),
                );
                const restore = el(
                    'button',
                    { type: 'button', className: 'btn btn-primary btn-sm', disabled: same },
                    same ? 'same as now' : 'restore this version',
                );
                restore.addEventListener('click', async () => {
                    const ok = await confirmDialog(
                        `Replace ${displayName(path)} with the version from ${exact(version.date) || 'then'}? The current text stays in its history.`,
                        { confirmLabel: 'Restore' },
                    );
                    if (!ok) return;
                    close();
                    await onRestore(text, version);
                });
                const summary = same
                    ? 'identical to the current text'
                    : `now has +${added} −${removed} line${added + removed === 1 ? '' : 's'} compared with this version`;
                pane.replaceChildren(
                    el(
                        'div',
                        { className: 'history__head' },
                        el(
                            'div',
                            {},
                            el('div', { className: 'history__title' }, version.message || 'saved'),
                            el(
                                'div',
                                { className: 'history__meta' },
                                [exact(version.date), version.author, version.path !== path ? `as ${version.path}` : '']
                                    .filter(Boolean)
                                    .join(' · '),
                            ),
                        ),
                        restore,
                    ),
                    tabs,
                    el('div', { className: 'history__summary' }, summary),
                    showing === 'changes' ? element : el('pre', { className: 'history__text' }, text),
                );
            };

            versions.forEach((version, i) => {
                const button = el(
                    'button',
                    { type: 'button', className: 'history__version', ariaCurrent: 'false' },
                    el(
                        'span',
                        { className: 'history__when', title: exact(version.date) },
                        when(version.date) || exact(version.date),
                    ),
                    el('span', { className: 'history__message' }, version.message || 'saved'),
                    version.author ? el('span', { className: 'history__author' }, version.author) : null,
                );
                button.addEventListener('click', () => select(version, button));
                list.append(el('li', {}, button));
                if (i === 0) queueMicrotask(() => select(version, button));
            });
            body.append(el('div', { className: 'history' }, list, pane));
        },
        { wide: true, eyebrow: `${versions.length} version${versions.length === 1 ? '' : 's'}` },
    );
}
