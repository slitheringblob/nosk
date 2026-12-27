// The desktop app's vault: a folder on this machine, served by the native `nosk` program
// (desktop/). LocalSync has VaultSync's interface, so the app works the same on either: here
// edits are written to disk at once, changes made outside nosk (another editor, a git pull in a
// terminal) show up within a second or two, and in git mode the folder is committed and synced
// with its remote shortly after you stop typing.
import { Emitter } from '../utils.js';
import { conflictPath, hasText, kindOf, mimeOf } from './sync.js';

/** Whether this page is the desktop app (its server marks index.html). */
export function isLocalApp(doc = globalThis.document) {
    return Boolean(doc?.querySelector?.('meta[name="nosk-desktop"]'));
}

export class LocalError extends Error {
    constructor(status, message) {
        super(message);
        this.name = 'LocalError';
        this.status = status;
    }
}

const encodePath = (path) => path.split('/').map(encodeURIComponent).join('/');

/** The native server's API (desktop/server.blood). */
export class LocalApi {
    constructor({ base = '', fetch = globalThis.fetch?.bind(globalThis) } = {}) {
        this.base = base;
        this.fetch = fetch;
    }

    async call(method, path, { query, body, json } = {}) {
        const qs = query ? `?${new URLSearchParams(query)}` : '';
        const headers = { 'X-Nosk': '1' };
        if (json !== undefined) headers['Content-Type'] = 'application/json';
        let response;
        try {
            response = await this.fetch(`${this.base}api/${path}${qs}`, {
                method,
                headers,
                credentials: 'same-origin',
                body: json !== undefined ? JSON.stringify(json) : body,
            });
        } catch {
            throw new LocalError(0, "nosk isn't running. Open it again from your app launcher.");
        }
        const data = await response.json().catch(() => ({}));
        if (!response.ok)
            throw new LocalError(response.status, data.error || `${response.status} ${response.statusText}`);
        return data;
    }

    state() {
        return this.call('GET', 'state');
    }

    dirs(path) {
        return this.call('GET', 'dirs', path ? { query: { path } } : {});
    }

    open(path, mode, create = false) {
        return this.call('POST', 'open', { json: { path, mode, create } });
    }

    close() {
        return this.call('POST', 'close', { json: {} });
    }

    clone(url, path) {
        return this.call('POST', 'clone', { json: { url, path } });
    }

    files() {
        return this.call('GET', 'files');
    }

    /** Fetch a web page to capture: { url, html, error }. */
    capture(url) {
        return this.call('POST', 'capture', { json: { url } });
    }

    /** A file's earlier versions: { mode, versions: [{ id, date, author, message, path }] }. */
    history(path) {
        return this.call('GET', 'history', { query: { path } });
    }

    /** The text of one earlier version. */
    async version(path, id) {
        let response;
        try {
            response = await this.fetch(`${this.base}api/version?${new URLSearchParams({ path, id })}`, {
                headers: { 'X-Nosk': '1' },
                credentials: 'same-origin',
            });
        } catch {
            throw new LocalError(0, "nosk isn't running. Open it again from your app launcher.");
        }
        if (!response.ok) {
            const data = await response.json().catch(() => ({}));
            throw new LocalError(response.status, data.error || `${response.status} ${response.statusText}`);
        }
        return response.text();
    }

    changes(since) {
        return this.call('GET', 'changes', { query: { since } });
    }

    write(path, body) {
        return this.call('PUT', 'file', { query: { path }, body });
    }

    remove(path) {
        return this.call('DELETE', 'file', { query: { path } });
    }

    move(moves) {
        return this.call('POST', 'move', { json: { moves } });
    }

    sync(held, stamp) {
        return this.call('POST', 'sync', { json: { held, stamp } });
    }

    git() {
        return this.call('GET', 'git');
    }

    rawUrl(path) {
        return `${this.base}api/raw/${encodePath(path)}`;
    }
}

const POLL_MS = 1500;
const HIDDEN_POLL_MS = 30_000;
const PUSH_DELAY_MS = 15_000;
const FETCH_MS = 60_000;

/** "2026-11-21 14.05": the stamp conflict copies are named with, in local time. */
export function conflictStamp(date = new Date()) {
    return conflictPath('x', date).slice('x (conflict '.length, -1);
}

const rowOf = (file) => ({
    path: file.path,
    kind: file.kind,
    size: file.size,
    mtime: file.mtime,
    // Notes have no git blob sha here; size and time say when the file changed.
    sha: `${file.size}:${file.mtime}`,
    text: file.text ?? undefined,
});

function bufferToBase64(buffer) {
    const bytes = new Uint8Array(buffer);
    let binary = '';
    for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
    return btoa(binary);
}

export class LocalSync extends Emitter {
    /** `mode` is "folder" (plain files) or "git" (commit and sync with the remote). */
    constructor({ api = new LocalApi(), mode = 'folder', pollMs = POLL_MS, pushDelayMs = PUSH_DELAY_MS } = {}) {
        super();
        this.api = api;
        this.mode = mode;
        this.pollMs = pollMs;
        this.pushDelayMs = pushDelayMs;
        this.rows = new Map();
        this.version = 0;
        this.state = 'idle';
        this.error = null;
        this.lastPull = 0;
        this.pendingCount = 0;
        this.held = new Set();
        this.lock = Promise.resolve();
        this.pulling = null;
        this.pushing = null;
        this.beforeSync = null;
        this.info = null;
    }

    get git() {
        return this.mode === 'git';
    }

    setState(state, error = null) {
        if (state === 'idle' && this.pendingCount) state = 'pending';
        this.state = state;
        this.error = error;
        this.emit('state', { state, error, pending: this.pendingCount });
    }

    failed(error) {
        if (error instanceof LocalError && error.status === 0) this.setState('offline', error);
        else this.setState('error', error);
    }

    exclusive(fn) {
        const run = this.lock.then(fn, fn);
        this.lock = run.catch(() => {});
        return run;
    }

    hold(path) {
        this.held.add(path);
    }

    release(path) {
        if (this.held.delete(path)) this.schedulePush();
    }

    /** Load the whole vault (paths and the text of notes) once, before the first render. */
    async load() {
        const { version, files } = await this.api.files();
        this.rows = new Map(files.map((f) => [f.path, rowOf(f)]));
        this.version = version;
        this.lastPull = Date.now();
        await this.countPending();
    }

    files() {
        return Promise.resolve([...this.rows.values()].map((row) => ({ ...row })));
    }

    /** What we know about one path: { file, edit } like the browser app's store. */
    async entry(path) {
        return { file: this.rows.get(path) ?? null, edit: null };
    }

    /** Edits waiting to be committed don't change the tree here. */
    async pendingShape() {
        return [];
    }

    async pulledAt() {
        return this.lastPull || null;
    }

    /** Fetch a web page through the desktop app (a page can't fetch other sites itself). */
    async fetchPage(url) {
        const { html = '', error = '', url: final = url } = await this.api.capture(url);
        if (error) throw new LocalError(400, error);
        return { html, url: final };
    }

    /** Earlier versions, newest first: git commits, or nosk's snapshots in folder mode. */
    async history(path) {
        const { versions = [] } = await this.api.history(path);
        return versions.map((v) => ({
            id: v.id,
            // Snapshots are named by unix ms; commits carry ISO dates.
            date: /^\d+$/.test(v.date) ? new Date(Number(v.date)) : new Date(v.date),
            author: v.author || '',
            message: v.message || '',
            path: v.path || path,
        }));
    }

    versionText(version) {
        return this.api.version(version.path, version.id);
    }

    async text(path) {
        const row = this.rows.get(path);
        if (!row) return null;
        if (row.text !== undefined) return row.text;
        const response = await this.api.fetch(this.api.rawUrl(path), { credentials: 'same-origin' });
        if (!response.ok) throw new LocalError(response.status, `Couldn't read ${path}`);
        const text = await response.text();
        if (hasText(row.kind)) row.text = text;
        return text;
    }

    async blobUrl(path) {
        const row = this.rows.get(path);
        if (!row) return null;
        // Served straight from the disk; the time keeps the browser from showing an old copy.
        return `${this.api.rawUrl(path)}?v=${row.mtime}`;
    }

    async blobDataUrl(path) {
        const row = this.rows.get(path);
        if (!row) return null;
        const response = await this.api.fetch(this.api.rawUrl(path), { credentials: 'same-origin' });
        if (!response.ok) return null;
        const buffer = await response.arrayBuffer();
        const mimeType = mimeOf(path);
        return { dataURL: `data:${mimeType};base64,${bufferToBase64(buffer)}`, mimeType, sha: row.sha };
    }

    // ------------------------------------------------------------ local edits

    put(entry, text) {
        const row = rowOf(entry);
        row.text = text ?? undefined;
        this.rows.set(entry.path, row);
        return row;
    }

    saveLocal(path, text, kind = kindOf(path)) {
        return this.exclusive(async () => {
            const row = this.rows.get(path);
            if (row && row.text === text) return false;
            const { entry } = await this.api.write(path, text);
            this.put({ ...entry, kind: entry.kind || kind }, text);
            return true;
        }).then(async (changed) => {
            if (changed) await this.afterLocal([path]);
            return changed;
        });
    }

    deleteLocal(path) {
        return this.exclusive(async () => {
            if (!this.rows.has(path)) return;
            await this.api.remove(path);
            this.rows.delete(path);
        }).then(() => this.afterLocal([path]));
    }

    renameLocal(from, to, rewrites = []) {
        return this.moveLocal([{ from, to }], rewrites);
    }

    /** Move files (a rename or a folder move), then save the notes whose links changed. */
    moveLocal(moves, rewrites = []) {
        return this.exclusive(async () => {
            const real = moves.filter((m) => m.from !== m.to && this.rows.has(m.from));
            if (real.length) await this.api.move(real);
            for (const { from, to } of real) {
                const row = this.rows.get(from);
                this.rows.delete(from);
                this.rows.set(to, { ...row, path: to, kind: kindOf(to) });
            }
            for (const { path, text } of rewrites) {
                const { entry } = await this.api.write(path, text);
                this.put(entry, text);
            }
        }).then(() => this.afterLocal([...moves.flatMap((m) => [m.from, m.to]), ...rewrites.map((r) => r.path)]));
    }

    saveBlobLocal(path, buffer, kind = kindOf(path)) {
        const bytes = buffer instanceof ArrayBuffer || ArrayBuffer.isView(buffer) ? buffer : new ArrayBuffer(0);
        return this.exclusive(async () => {
            const { entry } = await this.api.write(path, bytes);
            const row = this.put({ ...entry, kind: entry.kind || kind });
            return { path, sha: row.sha, size: row.size, type: mimeOf(path) };
        }).then((info) => this.afterLocal([path]).then(() => info));
    }

    async afterLocal(paths) {
        await this.countPending();
        if (this.state === 'idle' || this.state === 'pending') this.setState('idle');
        else this.emit('state', { state: this.state, error: this.error, pending: this.pendingCount });
        this.emit('local', { paths });
        this.schedulePush();
    }

    /** Files changed and not committed yet (git mode). */
    async countPending() {
        if (!this.git) {
            this.pendingCount = 0;
            return 0;
        }
        try {
            this.info = await this.api.git();
            this.pendingCount = Math.max(0, this.info.dirty - this.held.size) + (this.info.ahead ? 1 : 0);
        } catch {
            // Keep the last count.
        }
        return this.pendingCount;
    }

    // ------------------------------------------------------------ changes from the disk

    /** Pick up what changed on disk since the last look. */
    pull({ force = false } = {}) {
        this.pulling ??= this.exclusive(() => this.runPull({ force })).finally(() => {
            this.pulling = null;
        });
        return this.pulling;
    }

    async runPull({ force = false } = {}) {
        const result = { changed: [], removed: [], merged: [], conflicts: [] };
        try {
            const answer = force ? { reset: true } : await this.api.changes(this.version);
            this.lastPull = Date.now();
            if (answer.reset) {
                const before = this.rows;
                await this.load();
                for (const [path, row] of this.rows) {
                    const old = before.get(path);
                    if (!old || old.sha !== row.sha || old.text !== row.text) result.changed.push(path);
                }
                for (const path of before.keys()) if (!this.rows.has(path)) result.removed.push(path);
            } else {
                for (const file of answer.changed) {
                    const old = this.rows.get(file.path);
                    const row = rowOf(file);
                    this.rows.set(file.path, row);
                    // Our own saves come back here too; only real differences count.
                    if (!old || (hasText(row.kind) ? old.text !== row.text : old.sha !== row.sha))
                        result.changed.push(file.path);
                }
                for (const path of answer.removed) {
                    if (this.rows.delete(path)) result.removed.push(path);
                }
                this.version = answer.version;
            }
            if (this.state === 'offline' || this.state === 'error') this.setState('idle');
        } catch (error) {
            this.failed(error);
            throw error;
        }
        if (result.changed.length || result.removed.length) this.emit('changed', result);
        return result;
    }

    // ------------------------------------------------------------ git

    schedulePush(delay = this.pushDelayMs) {
        if (!this.git) return;
        clearTimeout(this.pushTimer);
        this.pushTimer = setTimeout(() => this.push().catch(() => {}), delay);
    }

    /** Git mode: commit, fetch, merge and push now. Folder mode: just look for changes. */
    push() {
        clearTimeout(this.pushTimer);
        if (!this.git) return this.pull();
        this.pushing ??= (async () => {
            await this.beforeSync?.();
            return this.exclusive(() => this.runPush());
        })().finally(() => {
            this.pushing = null;
        });
        return this.pushing;
    }

    async runPush() {
        this.setState('syncing');
        let answer;
        try {
            answer = await this.api.sync([...this.held], conflictStamp());
        } catch (error) {
            this.failed(error);
            throw error;
        }
        const { result } = answer;
        this.info = result.info;
        await this.countPending();
        if (!result.ok) {
            const error = new LocalError(500, result.error);
            // Can't reach the remote: everything is still committed here and goes next time.
            if (
                /resolve host|unable to access|Could not read from remote|Connection timed out|Network is unreachable/i.test(
                    result.error,
                )
            )
                this.setState('offline', error);
            else this.setState('error', error);
            throw error;
        }
        this.setState('idle');
        if (result.conflicts.length) this.emit('conflict', { conflicts: result.conflicts });
        await this.runPull();
        this.emit('pushed', { commit: result.info?.head, paths: result.changed });
        return result;
    }

    async sync() {
        if (this.git) await this.push();
        else await this.pull();
    }

    start() {
        const visible = () => globalThis.document?.visibilityState !== 'hidden';
        const poll = () => {
            const wait = visible() ? this.pollMs : HIDDEN_POLL_MS;
            this.pollTimer = setTimeout(async () => {
                await this.pull().catch(() => {});
                poll();
            }, wait);
        };
        poll();
        if (this.git) {
            this.fetchTimer = setInterval(() => {
                if (visible()) this.push().catch(() => {});
            }, FETCH_MS);
        }
        this.onVisible = () => {
            if (!visible()) {
                if (this.git && this.pendingCount) this.push().catch(() => {});
            } else this.pull().catch(() => {});
        };
        globalThis.document?.addEventListener('visibilitychange', this.onVisible);
        this.setState('idle');
        return this.git ? this.push() : Promise.resolve();
    }

    stop() {
        clearTimeout(this.pollTimer);
        clearInterval(this.fetchTimer);
        clearTimeout(this.pushTimer);
        globalThis.document?.removeEventListener('visibilitychange', this.onVisible);
    }
}
