import { describe, expect, it, vi } from 'vitest';
import { LocalApi, LocalError, LocalSync, conflictStamp, isLocalApp } from '../../js/vault/local.js';

/** An in-memory stand-in for the desktop server (desktop/server.blood). */
function fakeServer(initial = {}) {
    const files = new Map(Object.entries(initial).map(([path, text]) => [path, text]));
    let version = 1;
    let mtime = 1000;
    const log = [];
    const meta = new Map([...files.keys()].map((p) => [p, mtime]));
    const kind = (path) => (path.endsWith('.md') ? 'note' : path.endsWith('.png') ? 'image' : 'file');
    const out = (path) => ({
        path,
        kind: kind(path),
        size: files.get(path).length,
        mtime: meta.get(path),
        text: kind(path) === 'note' ? files.get(path) : null,
    });
    const change = (path) => {
        version += 1;
        log.push({ version, path });
    };
    const state = { git: { repo: true, branch: 'main', upstream: 'origin/main', dirty: 0, ahead: 0, behind: 0 } };
    const calls = [];
    const json = (data, status = 200) => ({ ok: status < 400, status, json: async () => data, text: async () => '' });
    const fetch = vi.fn(async (url, init = {}) => {
        const u = new URL(url, 'http://127.0.0.1:47213/');
        const method = init.method || 'GET';
        calls.push(`${method} ${u.pathname}`);
        if (u.pathname.startsWith('/api/raw/')) {
            const path = u.pathname.slice('/api/raw/'.length).split('/').map(decodeURIComponent).join('/');
            const text = files.get(path);
            return {
                ok: text !== undefined,
                status: 200,
                text: async () => text,
                arrayBuffer: async () => new TextEncoder().encode(text).buffer,
            };
        }
        expect(init.headers['X-Nosk']).toBe('1');
        const path = u.searchParams.get('path');
        switch (`${method} ${u.pathname}`) {
            case 'GET /api/files':
                return json({ version, files: [...files.keys()].sort().map(out) });
            case 'GET /api/changes': {
                const since = Number(u.searchParams.get('since'));
                const touched = [...new Set(log.filter((c) => c.version > since).map((c) => c.path))];
                return json({
                    version,
                    reset: false,
                    changed: touched.filter((p) => files.has(p)).map(out),
                    removed: touched.filter((p) => !files.has(p)),
                });
            }
            case 'PUT /api/file': {
                const body = typeof init.body === 'string' ? init.body : new TextDecoder().decode(init.body);
                files.set(path, body);
                meta.set(path, ++mtime);
                change(path);
                state.git.dirty += 1;
                const { text: _text, ...entry } = out(path);
                return json({ version, entry });
            }
            case 'DELETE /api/file':
                files.delete(path);
                change(path);
                return json({ version, trashed: `.trash/${path}` });
            case 'POST /api/move': {
                for (const { from, to } of JSON.parse(init.body).moves) {
                    files.set(to, files.get(from));
                    meta.set(to, meta.get(from));
                    files.delete(from);
                    change(from);
                    change(to);
                }
                return json({ version });
            }
            case 'GET /api/git':
                return json(state.git);
            case 'POST /api/sync': {
                const body = JSON.parse(init.body);
                state.lastSync = body;
                state.git.dirty = body.held.length;
                return json({
                    version,
                    result: {
                        ok: true,
                        committed: true,
                        pushed: true,
                        changed: [],
                        conflicts: state.conflicts || [],
                        info: state.git,
                    },
                });
            }
            default:
                return json({ error: `No such call: ${u.pathname}` }, 404);
        }
    });
    return {
        files,
        calls,
        state,
        api: new LocalApi({ fetch }),
        /** Someone edits the folder outside nosk. */
        external(path, text) {
            if (text === null) files.delete(path);
            else {
                files.set(path, text);
                meta.set(path, ++mtime);
            }
            change(path);
        },
    };
}

describe('the desktop app’s local vault', () => {
    it('knows when it runs in the desktop app', () => {
        const doc = { querySelector: (q) => (q === 'meta[name="nosk-desktop"]' ? {} : null) };
        expect(isLocalApp(doc)).toBe(true);
        expect(isLocalApp({ querySelector: () => null })).toBe(false);
    });

    it('loads the folder and saves edits straight to disk', async () => {
        const server = fakeServer({ 'Notes/Plan.md': '# Plan\n', 'img/cat.png': 'png' });
        const sync = new LocalSync({ api: server.api });
        await sync.load();
        expect((await sync.files()).map((f) => f.path)).toEqual(['Notes/Plan.md', 'img/cat.png']);
        expect(await sync.text('Notes/Plan.md')).toBe('# Plan\n');
        expect(await sync.text('img/cat.png')).toBe('png');
        expect(await sync.blobUrl('img/cat.png')).toMatch(/^api\/raw\/img\/cat\.png\?v=\d+$/);

        const local = vi.fn();
        sync.on('local', local);
        expect(await sync.saveLocal('Notes/Plan.md', '# Plan\n\nmore\n')).toBe(true);
        expect(server.files.get('Notes/Plan.md')).toBe('# Plan\n\nmore\n');
        expect(local).toHaveBeenCalledWith({ paths: ['Notes/Plan.md'] });
        // Saving the same text again doesn't touch the disk.
        const writes = server.calls.filter((c) => c === 'PUT /api/file').length;
        expect(await sync.saveLocal('Notes/Plan.md', '# Plan\n\nmore\n')).toBe(false);
        expect(server.calls.filter((c) => c === 'PUT /api/file').length).toBe(writes);
        const { file, edit } = await sync.entry('Notes/Plan.md');
        expect(file.text).toBe('# Plan\n\nmore\n');
        expect(edit).toBeNull();
    });

    it('picks up changes made outside nosk, ignoring its own saves', async () => {
        const server = fakeServer({ 'a.md': 'a', 'b.md': 'b' });
        const sync = new LocalSync({ api: server.api });
        await sync.load();
        const changed = vi.fn();
        sync.on('changed', changed);
        await sync.saveLocal('a.md', 'a2');
        await sync.pull();
        expect(changed).not.toHaveBeenCalled();

        server.external('b.md', 'b from vim');
        server.external('c.md', 'new from obsidian');
        server.external('a.md', null);
        const result = await sync.pull();
        expect(result.changed.sort()).toEqual(['b.md', 'c.md']);
        expect(result.removed).toEqual(['a.md']);
        expect(await sync.text('b.md')).toBe('b from vim');
        expect((await sync.files()).map((f) => f.path).sort()).toEqual(['b.md', 'c.md']);
        expect(changed).toHaveBeenCalledTimes(1);
    });

    it('moves, deletes and saves link rewrites', async () => {
        const server = fakeServer({ 'Old.md': 'old', 'Links.md': '[[Old]]' });
        const sync = new LocalSync({ api: server.api });
        await sync.load();
        await sync.moveLocal([{ from: 'Old.md', to: 'Archive/New.md' }], [{ path: 'Links.md', text: '[[New]]' }]);
        expect(server.files.get('Archive/New.md')).toBe('old');
        expect(server.files.get('Links.md')).toBe('[[New]]');
        expect((await sync.files()).map((f) => f.path).sort()).toEqual(['Archive/New.md', 'Links.md']);
        await sync.deleteLocal('Links.md');
        expect(server.files.has('Links.md')).toBe(false);
        expect((await sync.files()).map((f) => f.path)).toEqual(['Archive/New.md']);
    });

    it('in git mode, commits shortly after an edit, keeping held notes out', async () => {
        vi.useFakeTimers();
        try {
            const server = fakeServer({ 'a.md': 'a' });
            const sync = new LocalSync({ api: server.api, mode: 'git', pushDelayMs: 1000 });
            await sync.load();
            sync.hold('Untitled.md');
            await sync.saveLocal('Untitled.md', '');
            await sync.saveLocal('a.md', 'a2');
            expect(sync.pendingCount).toBe(1);
            await vi.advanceTimersByTimeAsync(1100);
            expect(server.state.lastSync.held).toEqual(['Untitled.md']);
            expect(server.state.lastSync.stamp).toMatch(/^\d{4}-\d\d-\d\d \d\d\.\d\d$/);
            expect(sync.state).toBe('idle');
        } finally {
            vi.useRealTimers();
        }
    });

    it('reports conflicts from a git sync like the browser app does', async () => {
        const server = fakeServer({ 'a.md': 'a' });
        server.state.conflicts = [{ path: 'a.md', copy: 'a (conflict 2026-12-27 10.05).md', kept: 'local' }];
        const sync = new LocalSync({ api: server.api, mode: 'git' });
        await sync.load();
        const conflict = vi.fn();
        sync.on('conflict', conflict);
        await sync.push();
        expect(conflict).toHaveBeenCalledWith({ conflicts: server.state.conflicts });
    });

    it('folder mode never commits', async () => {
        const server = fakeServer({ 'a.md': 'a' });
        const sync = new LocalSync({ api: server.api, mode: 'folder' });
        await sync.load();
        await sync.saveLocal('a.md', 'b');
        await sync.push();
        expect(server.calls).not.toContain('POST /api/sync');
        expect(sync.pendingCount).toBe(0);
    });

    it('says so when the desktop server is gone', async () => {
        const api = new LocalApi({ fetch: async () => Promise.reject(new TypeError('Failed to fetch')) });
        const error = await api.state().catch((e) => e);
        expect(error).toBeInstanceOf(LocalError);
        expect(error.status).toBe(0);
        expect(conflictStamp(new Date(2026, 10, 21, 14, 5))).toBe('2026-11-21 14.05');
    });
});
