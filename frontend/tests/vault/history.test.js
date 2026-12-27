import { describe, expect, it, vi } from 'vitest';
import { lineDiff } from '../../js/vault/core.js';
import { GitHub } from '../../js/vault/github.js';
import { diffView, showHistory } from '../../js/vault/history-view.js';
import { LocalApi, LocalSync } from '../../js/vault/local.js';

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

describe('line diff', () => {
    it('marks added, removed and folded lines', () => {
        const lines = lineDiff('a\nb\nc\nd\ne\nf\ng\n', 'a\nb\nc\nD\ne\nf\ng\n', { context: 1 });
        expect(lines.map((l) => l.op).join('')).toBe('~ -+ ~');
        expect(lines[0].skipped).toBe(2);
        const { added, removed } = diffView('x\n', 'x\ny\n');
        expect([added, removed]).toEqual([1, 0]);
    });
});

describe('history sources', () => {
    it('reads commits for a file from GitHub', async () => {
        const fetch = vi.fn(async () => ({
            ok: true,
            status: 200,
            headers: new Headers({ 'content-type': 'application/json' }),
            json: async () => [
                {
                    sha: 'a'.repeat(40),
                    commit: { author: { name: 'Lee', date: '2026-12-27T10:00:00Z' }, message: 'Edit Plan\n\nmore' },
                },
            ],
        }));
        const github = new GitHub({ token: 't', owner: 'me', repo: 'notes', fetchImpl: fetch });
        const versions = await github.fileHistory('main', 'Notes/Plan.md');
        expect(String(fetch.mock.calls[0][0])).toContain('/repos/me/notes/commits?sha=main&path=Notes%2FPlan.md');
        expect(versions).toEqual([
            {
                id: 'a'.repeat(40),
                date: new Date('2026-12-27T10:00:00Z'),
                author: 'Lee',
                message: 'Edit Plan',
                path: 'Notes/Plan.md',
            },
        ]);
        expect(await github.textAt('HEAD', 'x.md')).toBeNull();
    });

    it('reads snapshots and commits from the desktop app', async () => {
        const api = new LocalApi({ fetch: async () => ({ ok: true, json: async () => ({}) }) });
        api.history = async () => ({
            mode: 'folder',
            versions: [{ id: '1766829600000', date: '1766829600000', message: 'saved', path: 'Plan.md' }],
        });
        api.version = async (path, id) => `${path}@${id}`;
        const sync = new LocalSync({ api });
        const [v] = await sync.history('Plan.md');
        expect(v.date.getTime()).toBe(1766829600000);
        expect(await sync.versionText(v)).toBe('Plan.md@1766829600000');
    });
});

describe('the history view', () => {
    it('lists versions, shows the changes since one, and restores it', async () => {
        const restored = [];
        const sync = {
            history: async () => [
                { id: 'b', date: new Date('2026-12-27T10:00:00Z'), author: 'Lee', message: 'second', path: 'Plan.md' },
                { id: 'a', date: new Date('2026-12-26T10:00:00Z'), author: 'Lee', message: 'first', path: 'Plan.md' },
            ],
            versionText: async (v) => (v.id === 'a' ? 'one\n' : 'one\ntwo\n'),
        };
        await showHistory({
            path: 'Plan.md',
            sync,
            current: 'one\ntwo\nthree\n',
            onRestore: async (t) => restored.push(t),
        });
        await flush();
        await flush();
        const versions = document.querySelectorAll('.history__version');
        expect(versions).toHaveLength(2);
        expect(document.querySelector('.history__summary').textContent).toMatch(/\+1 −0/);
        versions[1].click();
        await flush();
        await flush();
        expect(document.querySelector('.history__title').textContent).toBe('first');
        expect([...document.querySelectorAll('.diff__line--add .diff__text')].map((n) => n.textContent)).toEqual([
            'two',
            'three',
        ]);
        [...document.querySelectorAll('.history__head button')].at(-1).click();
        await flush();
        // The confirm dialog: press Restore.
        [...document.querySelectorAll('button')].find((b) => b.textContent === 'Restore').click();
        await flush();
        expect(restored).toEqual(['one\n']);
        document.body.replaceChildren();
    });

    it('explains an empty history', async () => {
        await showHistory({ path: 'New.md', sync: { history: async () => [] }, current: '', mode: 'folder' });
        expect(document.querySelector('.history__empty').textContent).toMatch(/at most every 10 minutes/);
        document.body.replaceChildren();
    });
});
