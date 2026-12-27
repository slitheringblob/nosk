// nosk, git-backed: the app shell. Connects to a vault repo, keeps a copy on the device, renders
// notes, and edits them: changes are saved on the device at once and committed to GitHub shortly
// after (see sync.js). Design: project_plan/GIT_BACKED_PLAN.md.
import { SidebarLayout } from '../sidebar-layout.js';
import { PALETTES, theme } from '../theme.js';
import { confirmDialog, modal, promptDialog, showMenu, toast } from '../ui.js';
import { el, formatRelativeTime, isEditableTarget, modKey } from '../utils.js';
import { phoneSettings, takeConnectLink } from './connect-link.js';
import { capturePage, rewriteMovedLinks } from './core.js';
import { applyTemplate, dailyPath, detectDaily, formatDate } from './daily.js';
import { bindChartTooltips, showCsv } from './data-view.js';
import { showDesktopModeHint } from './desktop-mode.js';
import { NoteEditor, toggleTaskLine } from './editor.js';
import {
    currentExcalidrawTheme,
    isExcalidrawFile,
    isExcalidrawPath,
    mountExcalidrawEditor,
    newExcalidrawMarkdownTemplate,
} from './excalidraw.js';
import { GitHub, GitHubError, OfflineError } from './github.js';
import { VaultGraph } from './graph.js';
import { showHistory } from './history-view.js';
import { LinkIndex, displayName, parseLinkTarget } from './links.js';
import { LocalApi, LocalError, LocalSync, isLocalApp } from './local.js';
import { Palette } from './palette.js';
import { withSidecarMoves } from './pdf-annotations.js';
import { PdfView } from './pdf-view.js';
import { papersSettings, readPapersSettings, showPapers } from './papers-view.js';
import {
    addStarters,
    insertIntoEditor,
    listTemplates,
    noteFromTemplate,
    templateConfig,
    templatesSettings,
} from './templates.js';
import { PaperLibrary } from './papers.js';
import { hasQuery, hydrate, noteHref, noteTags, renderNote, useCoreVault } from './render.js';
import { VaultSearch } from './search.js';
import { VaultStore } from './store.js';
import { VaultSync, kindOf, mimeOf } from './sync.js';
import { VaultTree } from './tree.js';

const $ = (id) => document.getElementById(id);
const RECENT_KEY = 'nosk.vault.recent';
const TOKEN_URL = 'https://github.com/settings/personal-access-tokens/new';
const KIND_LABELS = { canvas: 'Obsidian canvas', base: 'Obsidian base' };
// Characters Obsidian won't put in a file name (plus ones that break [[links]]).
const BAD_NAME = /[*"\\<>:|?#^[\]]/;
const TASK_LINE = /^[\s>]*(?:[-*+]|\d+[.)])\s+\[[^\]]\]/;

/** Line numbers of task items ("- [ ] ...", also inside quotes/callouts), skipping code blocks. */
export function taskLines(text) {
    const lines = [];
    let fence = null;
    String(text)
        .split('\n')
        .forEach((line, index) => {
            const marker = line.match(/^\s*(```|~~~)/);
            if (marker) {
                if (!fence) fence = marker[1];
                else if (marker[1] === fence) fence = null;
                return;
            }
            if (!fence && TASK_LINE.test(line)) lines.push(index);
        });
    return lines;
}

/**
 * Fix [[links]] and [markdown](links) in a note after files moved. `moves` maps old path → new
 * path (or pass one `from`/`to`); `newPath` is where this note itself ends up. Only links to a
 * moved file (or every link, if this note moved) are checked, and one is only touched when it no
 * longer names the same file exactly; it then gets the shortest name that does, like Obsidian.
 * Returns the new text, or null when nothing changed.
 */
export function rewriteLinks(text, notePath, { before, after, from, to, moves, newPath = notePath }) {
    return rewriteMovedLinks(text, notePath, newPath, before.vault, after.vault, moves || new Map([[from, to]]));
}

/** Path to `to` written relative to the folder of note `from` (how Obsidian writes markdown links). */
export function relativePath(from, to) {
    const base = from.split('/').slice(0, -1);
    const target = to.split('/');
    let common = 0;
    while (common < base.length && common < target.length - 1 && base[common] === target[common]) common += 1;
    return [...base.slice(common).map(() => '..'), ...target.slice(common)].join('/');
}

const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' });
/** A mouse or trackpad (not a phone): focusing a text box won't pop up a keyboard. */
const finePointer = () => typeof matchMedia === 'function' && matchMedia('(hover: hover) and (pointer: fine)').matches;
function prefersReading() {
    try {
        return localStorage.getItem('nosk.openIn') === 'read';
    } catch {
        return false;
    }
}
const parentOf = (path) => (path.includes('/') ? path.slice(0, path.lastIndexOf('/')) : '');

/** A vault path for a non-note file (keeps its extension), or throw with a readable reason. */
export function filePathFrom(input) {
    const parts = String(input || '')
        .trim()
        .split('/')
        .map((part) => part.trim())
        .filter(Boolean);
    if (!parts.length) throw new Error('Give the file a name.');
    const bad = parts.find((part) => BAD_NAME.test(part) || part.startsWith('.'));
    if (bad) throw new Error(`"${bad}" can't be used: names can't start with "." or contain * " \\ < > : | ? # ^ [ ]`);
    return parts.join('/');
}

/** Where a file goes when dropped into `folder` ('' is the vault root). */
export const movedPath = (path, folder) => {
    const name = path.slice(path.lastIndexOf('/') + 1);
    return folder ? `${folder}/${name}` : name;
};

/** [{ from, to }] for moving `folder` so it becomes `target` (its new full path). */
export function folderMoves(paths, folder, target) {
    const prefix = `${folder}/`;
    return paths
        .filter((p) => p.startsWith(prefix))
        .map((from) => ({ from, to: `${target}/${from.slice(prefix.length)}` }));
}

/**
 * Resolve where Obsidian stores new attachments for `notePath`, reading `attachmentFolderPath`
 * from `.obsidian/app.json` (vault-relative path, `./` = same folder, `./sub` = subfolder).
 */
export function attachmentFolderFor(notePath, appConfig = {}) {
    const raw = String(appConfig?.attachmentFolderPath ?? '').trim();
    const noteDir = parentOf(notePath || '');
    if (!raw || raw === '/') return '';
    if (raw === '.' || raw === './') return noteDir;
    if (raw.startsWith('./')) {
        const sub = raw.slice(2).replace(/^\/+|\/+$/g, '');
        return noteDir ? (sub ? `${noteDir}/${sub}` : noteDir) : sub;
    }
    return raw.replace(/^\/+|\/+$/g, '');
}

/** Clean filename for a pasted/dropped image, falling back to `Pasted image YYYYMMDDHHMMSS.<ext>`. */
export function imageFileName(file, date = new Date()) {
    const mimeExt = {
        'image/png': 'png',
        'image/jpeg': 'jpg',
        'image/gif': 'gif',
        'image/webp': 'webp',
        'image/avif': 'avif',
        'image/bmp': 'bmp',
        'image/svg+xml': 'svg',
    };
    const pad = (n) => String(n).padStart(2, '0');
    const stamp = `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}`;
    const rawName = String(file?.name || '').trim();
    const cleaned = rawName.replace(/[*"\\<>:|?#^[\]/]/g, '-').replace(/^\.+/, '');
    if (cleaned && /\.[a-z0-9]+$/i.test(cleaned) && !/^image\.[a-z0-9]+$/i.test(cleaned)) {
        return cleaned;
    }
    const ext = mimeExt[file?.type] || (cleaned.match(/\.([a-z0-9]+)$/i)?.[1]?.toLowerCase() ?? 'png');
    return `Pasted image ${stamp}.${ext}`;
}

/** The name an attached file is saved under: its own, cleaned; pasted images get a timestamp. */
export function attachmentFileName(file, date = new Date()) {
    const image = file?.type?.startsWith('image/') || /\.(png|jpe?g|gif|webp|avif|bmp|svg)$/i.test(file?.name || '');
    if (image) return imageFileName(file, date);
    const cleaned = String(file?.name || '')
        .trim()
        .replace(/[*"\\<>:|?#^[\]/]/g, '-')
        .replace(/^\.+/, '');
    return (
        cleaned ||
        imageFileName({ name: '', type: '' }, date)
            .replace(/^Pasted image /, 'Pasted file ')
            .replace(/\.png$/, '.bin')
    );
}

/** What an attachment adds to a note: images and tables embed, everything else is a link. */
export function attachmentSnippet(path, name) {
    const embed = ['image'].includes(kindOf(path)) || /\.(csv|tsv)$/i.test(path);
    return `${embed ? '!' : ''}[[${name}]]`;
}

// GitHub refuses files over 100 MB and warns from 50 MB.
const MAX_GITHUB_FILE = 50 * 1024 * 1024;

/** Turn what the user typed into a vault path for a note, or throw with a readable reason. */
export function notePathFrom(input) {
    const cleaned = String(input || '')
        .trim()
        .replace(/\.md$/i, '')
        .split('/')
        .map((part) => part.trim())
        .filter(Boolean);
    if (!cleaned.length) throw new Error('Give the note a name.');
    const bad = cleaned.find((part) => BAD_NAME.test(part) || part.startsWith('.'));
    if (bad) throw new Error(`"${bad}" can't be used: names can't start with "." or contain * " \\ < > : | ? # ^ [ ]`);
    return `${cleaned.join('/')}.md`;
}
/** "owner/repo", a github.com URL or an ssh remote → { owner, repo }. */
export function parseRepo(input) {
    const value = String(input || '')
        .trim()
        .replace(/\.git$/, '')
        .replace(/\/+$/, '');
    const match =
        value.match(/github\.com[/:]([^/\s]+)\/([^/\s]+)/i) || value.match(/^([A-Za-z0-9-]+)\/([A-Za-z0-9._-]+)$/);
    return match ? { owner: match[1], repo: match[2] } : null;
}

/** #/ → home, #/n/<path>?h=<fragment> → a file, #/f/<folder> → a folder, #/tag/<tag> → notes with that tag. */
export function parseRoute(hash) {
    const route = String(hash || '').replace(/^#/, '');
    const note = route.match(/^\/n\/([^?]+)(?:\?h=(.*))?$/);
    if (note) {
        const decode = (v) => {
            try {
                return decodeURIComponent(v);
            } catch {
                return v;
            }
        };
        return { name: 'note', path: decode(note[1]), fragment: note[2] ? decode(note[2]) : null };
    }
    const folder = route.match(/^\/f\/(.+)$/);
    if (folder) return { name: 'folder', path: safeDecode(folder[1]) };
    const tag = route.match(/^\/tag\/(.+)$/);
    if (tag) return { name: 'tag', tag: safeDecode(tag[1]) };
    if (route === '/today') return { name: 'today' };
    if (route === '/capture') return { name: 'capture' };
    if (route === '/graph') return { name: 'graph' };
    if (route === '/papers') return { name: 'papers' };
    return { name: 'home' };
}

const OPEN_IN_KEY = 'nosk.openIn';

/** How a captured line lands in today's note: "- text", or a task for "[] text". */
export function captureLine(input) {
    const text = String(input || '').trim();
    const task = text.match(/^\[\s?\]\s*(.*)$/);
    if (task) return `- [ ] ${task[1]}`;
    if (/^(?:[-*+]|\d+[.)])\s|^#{1,6}\s|^>/.test(text)) return text;
    return `- ${text}`;
}

/** Where Obsidian puts new notes (Settings → Files and links), from .obsidian/app.json. */
export function newNoteFolder(fromPath, appConfig = {}) {
    const where = appConfig?.newFileLocation;
    if (where === 'current') return fromPath?.includes('/') ? fromPath.slice(0, fromPath.lastIndexOf('/')) : '';
    if (where === 'folder') return String(appConfig.newFileFolderPath || '').replace(/^\/+|\/+$/g, '');
    return '';
}

function safeDecode(value) {
    try {
        return decodeURIComponent(value);
    } catch {
        return value;
    }
}

export const folderHref = (folder) => (folder ? `#/f/${encodeURIComponent(folder)}` : '#/');

function readRecent() {
    try {
        return JSON.parse(localStorage.getItem(RECENT_KEY) || '[]');
    } catch {
        return [];
    }
}

function pushRecent(path) {
    try {
        const recent = [path, ...readRecent().filter((p) => p !== path)].slice(0, 12);
        localStorage.setItem(RECENT_KEY, JSON.stringify(recent));
    } catch {
        // Recent list just won't update.
    }
}

class VaultApp {
    constructor() {
        this.store = new VaultStore();
        this.palette = new Palette();
        this.links = new LinkIndex();
        this.files = [];
        this.renderSeq = 0;
        this.current = null;
    }

    async start() {
        theme.watch();
        if (isLocalApp()) {
            await this.startLocal();
            return;
        }
        showDesktopModeHint();
        if ('serviceWorker' in navigator && location.protocol !== 'file:') {
            navigator.serviceWorker.register('sw.js').catch(() => {});
        }
        // A link from another device's QR code fills in the connect form (never connects by itself).
        const scanned = takeConnectLink();
        this.connection = await this.store.getMeta('connection');
        if (scanned && !this.isConnection(scanned)) this.showSetup({ scanned });
        else if (this.connection) await this.boot();
        else this.showSetup();
    }

    /** True when a scanned connection is the one this device already has. */
    isConnection({ owner, repo, token }) {
        const c = this.connection;
        return Boolean(c && !c.local && c.owner === owner && c.repo === repo && c.token === token);
    }

    // ------------------------------------------------------------ desktop app

    /**
     * The desktop app (desktop/): the vault is a folder on this machine. Open the one the app
     * has open, else a GitHub connection made in this window, else let the user pick a folder.
     */
    async startLocal() {
        this.localApi = new LocalApi();
        let state;
        try {
            state = await this.localApi.state();
        } catch (error) {
            this.showLocalProblem(error);
            return;
        }
        if (state.root) {
            await this.openLocal(state);
            return;
        }
        this.connection = await this.store.getMeta('connection');
        if (this.connection) await this.boot();
        else this.showLocalSetup(state);
    }

    async openLocal(state) {
        this.connection = {
            local: true,
            mode: state.mode,
            path: state.root,
            owner: '',
            repo: state.name,
            branch: state.git?.branch || '',
        };
        await this.boot();
    }

    showLocalProblem(error) {
        $('app').hidden = true;
        const setup = $('setup');
        setup.hidden = false;
        setup.replaceChildren(
            el(
                'div',
                { className: 'setup__card' },
                el('div', { className: 'brand brand--large' }, 'nosk'),
                el('p', { className: 'form-error', role: 'alert' }, error.message),
            ),
        );
    }

    /** Pick the vault: a plain folder, or a git repository nosk commits and syncs. */
    async showLocalSetup(state, { reason = '' } = {}) {
        $('app').hidden = true;
        const setup = $('setup');
        setup.hidden = false;
        let mode = 'folder';
        const error = el('p', { className: 'form-error', role: 'alert' }, reason);
        const pathInput = el('input', {
            name: 'path',
            required: true,
            value: state.vaults?.[0]?.path || `${state.home}/notes`,
            autocomplete: 'off',
            spellcheck: false,
        });
        const modeButtons = [
            ['folder', 'local folder'],
            ['git', 'git repo'],
        ].map(([value, label]) => {
            const button = el('button', { type: 'button', className: value === mode ? 'is-active' : '' }, label);
            button.addEventListener('click', () => setMode(value));
            return button;
        });
        const modeHelp = el('p', { className: 'muted' });
        const setMode = (value) => {
            mode = value;
            modeButtons.forEach((b, i) => b.classList.toggle('is-active', ['folder', 'git'][i] === value));
            modeHelp.textContent =
                value === 'git'
                    ? 'Edits are committed and synced with the repo’s remote a few seconds after you stop typing, using your git login.'
                    : 'Notes are plain files in this folder. Nothing leaves this machine.';
        };
        setMode(mode);
        const browser = el('ul', { className: 'folder-browser' });
        const browse = async (path) => {
            try {
                const listing = await this.localApi.dirs(path);
                const row = (label, target, title = '') => {
                    const button = el('button', { type: 'button', title }, label);
                    button.addEventListener('click', () => {
                        pathInput.value = target;
                        browse(target);
                    });
                    return el('li', {}, button);
                };
                browser.replaceChildren(
                    ...(listing.parent ? [row('../', listing.parent, listing.parent)] : []),
                    ...listing.dirs.map((name) =>
                        row(`${name}/`, `${listing.path === '/' ? '' : listing.path}/${name}`),
                    ),
                );
                if (listing.exists) setMode(listing.git ? 'git' : 'folder');
            } catch (failure) {
                error.textContent = failure.message;
            }
        };
        const submit = el('button', { type: 'submit', className: 'btn btn-primary btn-block' }, 'open vault');
        const form = el(
            'form',
            { className: 'form' },
            el('label', { className: 'field' }, el('span', { className: 'eyebrow' }, 'folder'), pathInput),
            browser,
            el('div', { className: 'segmented' }, ...modeButtons),
            modeHelp,
            error,
            submit,
        );
        const open = async (path, chosen, create) => {
            error.textContent = '';
            submit.disabled = true;
            try {
                const opened = await this.localApi.open(path, chosen, create);
                setup.hidden = true;
                await this.openLocal(opened);
            } catch (failure) {
                if (failure instanceof LocalError && /doesn't exist/.test(failure.message) && chosen === 'folder') {
                    if (
                        await confirmDialog(`${failure.message.replace(/\.$/, '')}. Create it?`, {
                            confirmLabel: 'Create',
                        })
                    )
                        return open(path, chosen, true);
                }
                error.textContent = failure.message;
            } finally {
                submit.disabled = false;
            }
        };
        form.addEventListener('submit', (event) => {
            event.preventDefault();
            open(pathInput.value.trim(), mode, false);
        });
        pathInput.addEventListener('change', () => browse(pathInput.value.trim()));

        // Clone: a git URL and where to put it.
        const urlInput = el('input', {
            name: 'clone-url',
            placeholder: 'git@github.com:you/vault.git',
            autocomplete: 'off',
            spellcheck: false,
        });
        const destInput = el('input', {
            name: 'clone-dest',
            placeholder: `${state.home}/notes/vault`,
            autocomplete: 'off',
            spellcheck: false,
        });
        urlInput.addEventListener('input', () => {
            const name = urlInput.value
                .trim()
                .replace(/\.git$/, '')
                .split(/[/:]/)
                .pop();
            if (name) destInput.placeholder = `${state.home}/notes/${name}`;
        });
        const cloneError = el('p', { className: 'form-error', role: 'alert' });
        const cloneButton = el('button', { type: 'submit', className: 'btn btn-ghost btn-block' }, 'clone and open');
        const cloneForm = el(
            'form',
            { className: 'form' },
            el('label', { className: 'field' }, el('span', { className: 'eyebrow' }, 'repo url'), urlInput),
            el('label', { className: 'field' }, el('span', { className: 'eyebrow' }, 'into'), destInput),
            cloneError,
            cloneButton,
        );
        cloneForm.addEventListener('submit', async (event) => {
            event.preventDefault();
            cloneError.textContent = '';
            cloneButton.disabled = true;
            cloneButton.textContent = 'cloning…';
            try {
                const opened = await this.localApi.clone(
                    urlInput.value.trim(),
                    destInput.value.trim() || destInput.placeholder,
                );
                setup.hidden = true;
                await this.openLocal(opened);
            } catch (failure) {
                cloneError.textContent = failure.message;
            } finally {
                cloneButton.disabled = false;
                cloneButton.textContent = 'clone and open';
            }
        });

        const recent = (state.vaults || []).map((v) => {
            const button = el(
                'button',
                { type: 'button', className: 'btn btn-ghost btn-sm', title: v.path },
                `${v.name || v.path} · ${v.mode === 'git' ? 'git' : 'folder'}`,
            );
            button.addEventListener('click', () => open(v.path, v.mode, false));
            return button;
        });
        const github = el(
            'button',
            { type: 'button', className: 'link-btn' },
            'connect to GitHub with a token instead',
        );
        github.addEventListener('click', () => this.showSetup());
        setup.replaceChildren(
            el(
                'div',
                { className: 'setup__card' },
                el(
                    'div',
                    { className: 'brand brand--large' },
                    'nosk',
                    el('span', { className: 'cursor', ariaHidden: 'true' }),
                ),
                el(
                    'div',
                    { className: 'eyebrow' },
                    '~/open ',
                    el('span', { className: 'accent' }, '●'),
                    ' a vault on this machine',
                ),
                el(
                    'p',
                    { className: 'setup__lead' },
                    'Pick a folder of notes (an Obsidian vault works as is). nosk reads and writes the files directly.',
                ),
                recent.length ? el('div', { className: 'setup__recent' }, ...recent) : null,
                form,
                el('div', { className: 'section-label eyebrow' }, 'or clone a git repo'),
                cloneForm,
                github,
            ),
        );
        browse(pathInput.value.trim());
        pathInput.focus();
    }

    /** Close the vault and go back to the chooser (the folder stays as it is). */
    async switchVault() {
        this.sync?.stop();
        this.sync = null;
        const state = await this.localApi.close();
        this.connection = null;
        location.hash = '';
        this.showLocalSetup(state);
    }

    /** The vault's name and where it lives, for headers. */
    vaultLabel() {
        const c = this.connection;
        if (c.local) return { title: c.repo, detail: c.mode === 'git' ? c.branch || 'git' : 'folder', where: c.path };
        return { title: `${c.owner}/${c.repo}`, detail: c.branch, where: `${c.owner}/${c.repo} · ${c.branch}` };
    }

    // ------------------------------------------------------------ connecting

    showSetup({ reason = '', scanned = null } = {}) {
        $('app').hidden = true;
        const setup = $('setup');
        setup.hidden = false;
        const previous = this.connection || {};
        const filled = scanned || previous;
        const error = el('p', { className: 'form-error', role: 'alert' }, reason);
        const repoInput = el('input', {
            name: 'repo',
            required: true,
            placeholder: 'owner/vault-repo',
            value: filled.owner ? `${filled.owner}/${filled.repo}` : '',
            autocomplete: 'off',
            spellcheck: false,
        });
        const branchInput = el('input', {
            name: 'branch',
            placeholder: 'default branch',
            value: filled.branch || '',
            autocomplete: 'off',
            spellcheck: false,
        });
        const tokenInput = el('input', {
            name: 'token',
            required: true,
            type: 'password',
            placeholder: 'github_pat_…',
            value: scanned?.token || '',
            autocomplete: 'off',
            spellcheck: false,
        });
        // From another device's QR code: say so, and let the person keep the vault they have.
        const scannedNote = scanned
            ? el(
                  'p',
                  { className: 'setup__scanned' },
                  'From another device’s code: check that ',
                  el('b', {}, `${scanned.owner}/${scanned.repo}`),
                  ' is your vault, then connect.',
              )
            : null;
        let keep = null;
        if (scanned && previous.owner) {
            keep = el('button', { type: 'button', className: 'btn btn-ghost btn-block' }, 'keep the current vault');
            keep.addEventListener('click', async () => {
                setup.hidden = true;
                await this.boot();
            });
        }
        const submit = el('button', { type: 'submit', className: 'btn btn-primary btn-block' }, 'connect vault');
        const form = el(
            'form',
            { className: 'form' },
            el('label', { className: 'field' }, el('span', { className: 'eyebrow' }, 'vault repo'), repoInput),
            el('label', { className: 'field' }, el('span', { className: 'eyebrow' }, 'branch'), branchInput),
            el('label', { className: 'field' }, el('span', { className: 'eyebrow' }, 'access token'), tokenInput),
            scannedNote,
            error,
            submit,
            keep,
        );
        form.addEventListener('submit', async (event) => {
            event.preventDefault();
            error.textContent = '';
            const repo = parseRepo(repoInput.value);
            if (!repo) {
                error.textContent = 'Use the form owner/repo, or paste the repo URL.';
                return;
            }
            submit.disabled = true;
            submit.textContent = 'checking…';
            try {
                const connection = await this.verify({
                    ...repo,
                    branch: branchInput.value.trim(),
                    token: tokenInput.value.trim(),
                });
                if (previous.owner && (previous.owner !== connection.owner || previous.repo !== connection.repo)) {
                    await this.store.clear();
                }
                await this.store.setMeta('connection', connection);
                this.connection = connection;
                setup.hidden = true;
                await this.boot();
            } catch (failure) {
                error.textContent = failure.message;
            } finally {
                submit.disabled = false;
                submit.textContent = 'connect vault';
            }
        });
        setup.replaceChildren(
            el(
                'div',
                { className: 'setup__card' },
                el(
                    'div',
                    { className: 'brand brand--large' },
                    'nosk',
                    el('span', { className: 'cursor', ariaHidden: 'true' }),
                ),
                el(
                    'div',
                    { className: 'eyebrow' },
                    '~/connect ',
                    el('span', { className: 'accent' }, '●'),
                    ' your vault on github',
                ),
                el(
                    'p',
                    { className: 'setup__lead' },
                    'nosk reads your Obsidian vault straight from its GitHub repo and keeps a copy on this device, so it opens instantly and works offline.',
                ),
                form,
                el(
                    'ol',
                    { className: 'setup__steps' },
                    el(
                        'li',
                        {},
                        'Create a ',
                        el(
                            'a',
                            { href: TOKEN_URL, target: '_blank', rel: 'noopener noreferrer' },
                            'fine-grained token',
                        ),
                        ' on GitHub.',
                    ),
                    el('li', {}, 'Repository access: ', el('b', {}, 'only select repositories'), ' → your vault.'),
                    el(
                        'li',
                        {},
                        'Permissions: ',
                        el('b', {}, 'Contents → Read and write'),
                        ' (read-only works for now).',
                    ),
                    el('li', {}, 'The token stays in this browser and is only ever sent to api.github.com.'),
                ),
            ),
        );
        (scanned ? submit : previous.owner ? tokenInput : repoInput).focus();
    }

    /** Check the token can read the repo and branch; fills in the default branch. */
    async verify({ owner, repo, branch, token }) {
        if (!token) throw new Error('Paste a GitHub access token.');
        const github = new GitHub({ token, owner, repo });
        let info;
        try {
            info = await github.getRepo();
        } catch (error) {
            if (error instanceof OfflineError) throw new Error("Can't reach GitHub. Check your connection.");
            if (error.status === 401) throw new Error('GitHub rejected the token (expired or mistyped?).');
            if (error.status === 404) {
                throw new Error(
                    `This token can't see ${owner}/${repo}. On GitHub, edit the token: Repository access → Only select repositories → ${repo}, and Contents → Read and write.`,
                );
            }
            throw error;
        }
        const chosen = branch || info.default_branch;
        try {
            await github.headCommit(chosen);
        } catch (error) {
            if (error.status === 404 || error.status === 409)
                throw new Error(`Branch "${chosen}" not found (is the repo empty?).`);
            throw error;
        }
        return { owner: info.owner.login, repo: info.name, branch: chosen, token, private: info.private };
    }

    // ------------------------------------------------------------ boot

    async boot() {
        $('app').hidden = false;
        $('setup').hidden = true;
        this.sync?.stop();
        if (this.connection.local) {
            this.github = null;
            this.sync = new LocalSync({ api: this.localApi, mode: this.connection.mode });
            await this.sync.load();
        } else {
            const { owner, repo, branch, token } = this.connection;
            this.github = new GitHub({ token, owner, repo });
            this.sync = new VaultSync({ store: this.store, github: this.github, branch });
        }
        this.search = new VaultSearch({ allFiles: () => this.sync.files() });
        this.graph?.stop();
        this.graph = new VaultGraph({ sync: this.sync, search: this.search });
        // [@key] citations and ```query blocks read the core's copy of the vault.
        useCoreVault(() => this.search.vault);
        this.papers?.stop();
        this.papers = new PaperLibrary({
            sync: this.sync,
            search: this.search,
            local: Boolean(this.connection.local),
            settings: () => readPapersSettings(this.store),
            freePath: (path) => this.freePath(path),
        });
        this.sync.beforeSync = () => {
            this.editor?.flush();
            this.excalidraw?.flush();
        };
        const label = this.vaultLabel();
        $('vault-name').textContent = label.title;
        $('vault-name').title = label.where;
        if (!this.bound) this.bindUI();
        await this.reloadFiles();
        this.sync.on('state', ({ state, error }) => this.showSyncState(state, error));
        this.sync.on('progress', ({ done, total }) => this.showProgress(done, total));
        this.sync.on('changed', (result) => this.onChanged(result));
        this.sync.on('local', () => this.onLocal());
        this.sync.on('pushed', () => this.reloadFiles());
        this.sync.on('conflict', ({ conflicts }) => this.onConflict(conflicts));
        await this.route();
        this.sync.start().catch((error) => this.onSyncError(error));
        this.papers.start().catch((error) => console.warn('nosk: papers', error));
    }

    /** Sync now (pull, then push edits); errors are shown, not thrown. */
    syncNow() {
        return this.sync.sync().catch((error) => this.onSyncError(error));
    }

    bindUI() {
        // "⌘" is for Macs; everywhere else the hint says Ctrl.
        this.markShortcuts(document);
        this.bound = true;
        // Hovering a chart's mark shows its value.
        bindChartTooltips(document);
        // A task in a query's results is ticked in the note it's in.
        document.addEventListener('change', (event) => {
            const box = event.target;
            if (!(box instanceof HTMLInputElement) || !box.classList.contains('query__check')) return;
            this.toggleQueryTask(box.dataset.taskPath, Number(box.dataset.taskLine), box.checked);
        });
        this.tree = new VaultTree({
            list: $('tree'),
            filterInput: $('tree-filter'),
            onMove: (item, target) =>
                item.folder
                    ? this.moveFolder(item.folder, movedPath(item.folder, target))
                    : this.moveFiles([{ from: item.path, to: movedPath(item.path, target) }]),
            onMenu: (item, row) => showMenu(row, item.folder ? this.folderMenu(item.folder) : this.fileMenu(item.path)),
        });
        this.layout = new SidebarLayout({ app: $('app'), resizer: $('sidebar-resizer') });
        $('toggle-sidebar').addEventListener('click', () => this.layout.toggle());
        $('close-sidebar').addEventListener('click', () => this.layout.toggle());
        $('scrim').addEventListener('click', () => $('app').classList.remove('sidebar-open'));
        $('open-palette').addEventListener('click', () => this.openSwitcher());
        $('open-search').addEventListener('click', () => this.openSearch());
        $('open-settings').addEventListener('click', () => this.openSettings());
        $('collapse-tree').addEventListener('click', () => this.tree.collapseAll());
        $('new-note').addEventListener('click', () => this.newNote());
        $('nav-back').addEventListener('click', () => history.back());
        $('nav-forward').addEventListener('click', () => history.forward());
        $('open-today').addEventListener('click', () => this.openToday());
        $('sync-status').addEventListener('click', () => this.syncNow());
        window.addEventListener('hashchange', () => {
            $('app').classList.remove('sidebar-open');
            // A code's link opened in a tab where nosk already runs: take the token out of the
            // address bar at once, then offer the form if it's for another vault.
            if (/^#connect(&|$)/.test(location.hash)) {
                const scanned = takeConnectLink();
                if (scanned && !this.isConnection(scanned)) {
                    this.sync?.stop();
                    this.showSetup({ scanned });
                    return;
                }
            }
            this.route();
        });
        document.addEventListener('keydown', (event) => {
            // The editor handles its own shortcuts (Ctrl/⌘+K makes a link there, S saves).
            if (event.defaultPrevented) return;
            const key = event.key.toLowerCase();
            if (modKey(event) && !event.shiftKey && (key === 'k' || key === 'o')) {
                event.preventDefault();
                this.openSwitcher();
            } else if (modKey(event) && event.shiftKey && key === 'f') {
                event.preventDefault();
                this.openSearch();
            } else if (modKey(event) && event.key === '\\') {
                event.preventDefault();
                this.layout.toggle();
            } else if (modKey(event) && key === 'e' && (this.current?.kind === 'note' || this.current?.excalidraw)) {
                event.preventDefault();
                this.toggleEdit();
            } else if (modKey(event) && key === 's') {
                event.preventDefault();
                this.editor?.flush();
                this.excalidraw?.flush();
                this.syncNow();
            } else if (event.altKey && (key === 'n' || event.code === 'KeyN')) {
                event.preventDefault();
                this.newNote();
            } else if (event.altKey && (key === 'd' || event.code === 'KeyD')) {
                event.preventDefault();
                this.openToday();
            } else if (event.altKey && (key === 'g' || event.code === 'KeyG')) {
                event.preventDefault();
                location.hash = '#/graph';
            } else if (event.altKey && (key === 'p' || event.code === 'KeyP')) {
                event.preventDefault();
                location.hash = '#/papers';
            } else if (event.altKey && (key === 't' || event.code === 'KeyT')) {
                event.preventDefault();
                this.newFromTemplate();
            } else if (event.altKey && (key === 'w' || event.code === 'KeyW')) {
                event.preventDefault();
                this.captureWeb();
            } else if (event.altKey && (key === 'h' || event.code === 'KeyH')) {
                event.preventDefault();
                const open = this.current?.path;
                if (open && (this.current.kind === 'note' || this.current.kind === 'text')) this.showHistory(open);
            } else if (event.altKey && (key === 'l' || event.code === 'KeyL')) {
                event.preventDefault();
                this.graph?.toggleLocal();
            } else if (event.key === '/' && !isEditableTarget(event.target) && !this.palette.isOpen) {
                event.preventDefault();
                this.openSearch();
            }
        });
    }

    async reloadFiles() {
        this.files = await this.sync.files();
        this.pendingKey = this.files
            .filter((f) => f.dirty)
            .map((f) => f.path)
            .join('|');
        this.links.update(this.files.map((f) => f.path));
        this.search.invalidate();
        this.tree.setFiles(this.files);
        if (this.current?.path) this.tree.setActive(this.current.path);
        this.showDirtyMarker();
    }

    /** Keep the "not synced yet" label under the title in step with the open note. */
    showDirtyMarker() {
        const row = document.querySelector('#view .page-actions');
        if (!row || !this.current?.path) return;
        const dirty = this.files.some((f) => f.path === this.current.path && f.dirty);
        const marker = row.querySelector('.unsynced');
        if (dirty && !marker) row.insertBefore(this.unsyncedLabel(), row.querySelector('.icon-btn'));
        else if (!dirty && marker) marker.remove();
    }

    unsyncedLabel() {
        return el(
            'span',
            { className: 'unsynced', title: 'Saved on this device; not on GitHub yet' },
            '● not synced yet',
        );
    }

    async onChanged({ changed, removed, merged = [] }) {
        await this.reloadFiles();
        const touched = new Set([...changed, ...removed, ...merged]);
        const route = parseRoute(location.hash);
        // While editing a note or Excalidraw drawing, don't blow away the active canvas.
        if (this.editor && route.name === 'note' && route.path === this.editorPath) {
            if (touched.has(route.path)) {
                const text = await this.sync.text(route.path);
                if (text != null && !this.editor.dirty) this.editor.setValue(text);
            }
            return;
        }
        if (
            this.excalidraw &&
            !this.excalidraw.viewMode &&
            route.name === 'note' &&
            route.path === this.excalidrawPath
        ) {
            return;
        }
        // An open PDF redraws its highlights when its sidecar note changed.
        this.pdf?.onVaultChanged(touched);
        // Re-render what's on screen if it changed, or if the first download just finished; a
        // note with a query re-renders on any change (its results may have moved), one with a
        // chart or CSV embed when a CSV changed.
        const dataChanged = this.showingData && [...touched].some((p) => /\.(csv|tsv)$/i.test(p));
        if (
            route.name !== 'note' ||
            touched.has(route.path) ||
            !this.current?.sha ||
            this.showingQuery ||
            dataChanged
        ) {
            // A note being read stays in reading view when it's drawn again.
            if (route.name === 'note' && this.current?.path === route.path && this.current.kind === 'note')
                this.readNext = route.path;
            await this.route({ keepScroll: true });
        }
    }

    /** A local edit was saved: refresh the tree only when the set of edited files changed. */
    async onLocal() {
        const pending = await this.sync.pendingShape();
        const files = await this.sync.files();
        const key = files
            .filter((f) => f.dirty)
            .map((f) => f.path)
            .join('|');
        const shape = `${key}#${files.length}#${pending.join('|')}`;
        if (shape === this.localShape) {
            // Same files, new text: search still has to see the new words (it reloads lazily).
            this.search.invalidate();
            this.showDirtyMarker();
            return;
        }
        this.localShape = shape;
        await this.reloadFiles();
    }

    onConflict(conflicts) {
        for (const conflict of conflicts) {
            const name = displayName(conflict.path);
            if (conflict.kept === 'remote') {
                toast(`"${name}" was changed on another device, so it wasn't deleted.`, {
                    type: 'warning',
                    timeout: 8000,
                });
                continue;
            }
            toast(
                `"${name}" was also changed elsewhere. Kept your version; the other one is saved as "${displayName(conflict.copy)}".`,
                {
                    type: 'warning',
                    timeout: 12_000,
                    action: { label: 'open it', onSelect: () => (location.hash = noteHref(conflict.copy)) },
                },
            );
        }
    }

    onSyncError(error) {
        if (error instanceof OfflineError) return;
        if (error instanceof LocalError) {
            if (error.status === 0 || this.sync?.state === 'offline') return;
            toast(error.status === 401 ? error.message : `Sync failed: ${error.message}`, {
                type: 'error',
                timeout: 8000,
            });
            return;
        }
        if (error instanceof GitHubError && this.sync.state === 'readonly') {
            toast("Your edits are saved on this device, but the token can't write to the repo.", {
                type: 'error',
                timeout: 12_000,
                action: { label: 'change token', onSelect: () => this.reconnect() },
            });
            return;
        }
        if (error instanceof GitHubError && error.status === 401) {
            toast('GitHub no longer accepts the saved token.', {
                type: 'error',
                timeout: 10_000,
                action: { label: 'reconnect', onSelect: () => this.reconnect() },
            });
        } else {
            toast(`Sync failed: ${error.message}`, { type: 'error', timeout: 6000 });
        }
    }

    reconnect() {
        this.sync?.stop();
        this.showSetup({ reason: 'Paste a new token to keep syncing. Your downloaded notes stay on this device.' });
    }

    showSyncState(state, error) {
        if (this.connection?.local) {
            this.showLocalState(state, error);
            return;
        }
        const pill = $('sync-status');
        const pending = this.sync.pendingCount;
        pill.dataset.state = state === 'auth' || state === 'readonly' ? 'error' : state;
        const label = pill.querySelector('.sync-status__label');
        const labels = {
            idle: 'synced',
            pending: `${pending} to sync`,
            syncing: 'syncing',
            offline: pending ? `offline · ${pending}` : 'offline',
            auth: 'token?',
            readonly: 'read-only',
            error: 'error',
        };
        label.textContent = labels[state] || state;
        const saved = pending ? `${pending} change${pending === 1 ? '' : 's'} saved on this device. ` : '';
        pill.title =
            state === 'error' || state === 'auth' || state === 'readonly'
                ? `${saved}${error?.message || 'Sync failed'}`
                : state === 'pending'
                  ? `${saved}Committing to GitHub shortly. Click to sync now.`
                  : state === 'offline'
                    ? `${saved}Offline; will sync when you're back online.`
                    : this.sync.lastPull
                      ? `Checked GitHub ${formatRelativeTime(this.sync.lastPull)}. Click to sync now.`
                      : 'Click to sync now';
    }

    /** The pill in the desktop app: saved to disk, and in git mode how far the remote is. */
    showLocalState(state, error) {
        const pill = $('sync-status');
        const git = this.connection.mode === 'git';
        const pending = this.sync.pendingCount;
        pill.dataset.state = state;
        const label = pill.querySelector('.sync-status__label');
        const info = this.sync.info;
        if (!git) {
            label.textContent = state === 'offline' || state === 'error' ? 'not running' : 'saved';
            pill.title =
                state === 'offline' || state === 'error'
                    ? error?.message || 'nosk stopped'
                    : `Every edit is saved to ${this.connection.path} as you type.`;
            return;
        }
        const labels = {
            idle: 'synced',
            pending: `${pending} to sync`,
            syncing: 'syncing',
            offline: pending ? `offline · ${pending}` : 'offline',
            error: 'error',
        };
        label.textContent = labels[state] || state;
        const branch = info?.upstream || info?.branch || 'the remote';
        pill.title =
            state === 'error'
                ? `Saved to disk. ${error?.message || 'Sync failed'}`
                : state === 'offline'
                  ? `Saved and committed on this machine. Can't reach ${branch}; will sync when it's back.`
                  : state === 'pending'
                    ? `Saved to disk. Committing and syncing with ${branch} shortly. Click to sync now.`
                    : info && !info.upstream
                      ? 'Saved and committed. This repository has no remote to sync with.'
                      : `In step with ${branch}. Click to sync now.`;
    }

    showProgress(done, total) {
        if (total > 3) $('sync-status').querySelector('.sync-status__label').textContent = `${done}/${total}`;
        const bar = $('first-sync');
        if (bar) {
            bar.querySelector('[data-done]').textContent = String(done);
            bar.querySelector('[data-total]').textContent = String(total);
            bar.querySelector('.progress__fill').style.width = `${total ? (done / total) * 100 : 0}%`;
        }
    }

    // ------------------------------------------------------------ routing

    async route({ keepScroll = false } = {}) {
        const route = parseRoute(location.hash);
        const scroll = window.scrollY;
        if (this.draftPath && !(route.name === 'note' && route.path === this.draftPath)) await this.discardDraft();
        if (route.name === 'today') {
            history.replaceState(null, '', '#/');
            await this.openToday();
            return;
        }
        if (route.name === 'capture') {
            await this.showHome({ capture: true });
            return;
        }
        if (route.name === 'note') await this.showFile(route.path, route.fragment);
        else if (route.name === 'folder') await this.showFolder(route.path);
        else if (route.name === 'tag') await this.showTag(route.tag);
        else if (route.name === 'graph') await this.showGraph();
        else if (route.name === 'papers') await this.showPapers();
        else await this.showHome();
        if (keepScroll) window.scrollTo(0, scroll);
    }

    beginView(title) {
        this.renderSeq += 1;
        this.graph?.leave();
        if (this.editor) {
            this.editor.flush();
            this.editor = null;
            this.editorPath = null;
        }
        if (this.excalidraw) {
            this.excalidraw.unmount();
            this.excalidraw = null;
            this.excalidrawPath = null;
        }
        if (this.pdf) {
            this.pdf.destroy();
            this.pdf = null;
        }
        document.title = title ? `${title} · nosk` : 'nosk';
        const view = $('view');
        view.classList.remove('view--excalidraw', 'view--pdf');
        view.replaceChildren();
        window.scrollTo(0, 0);
        return { view, seq: this.renderSeq };
    }

    async showHome({ capture = false } = {}) {
        this.current = null;
        this.tree.setActive(null);
        const { view } = this.beginView('');
        this.setCrumbs('');
        const notes = this.files.filter((f) => f.kind === 'note');
        const local = this.connection.local;
        const label = this.vaultLabel();
        const recent = readRecent().filter((path) => this.files.some((f) => f.path === path));
        const pulledAt = await this.sync.pulledAt();
        const where = local ? `in ${label.where}` : 'on this device';
        const home = el(
            'section',
            { className: 'welcome' },
            el(
                'div',
                { className: 'eyebrow' },
                `~/${label.title} `,
                el('span', { className: 'accent' }, '●'),
                ` ${label.detail}`,
            ),
            el(
                'h1',
                { className: 'hero-title hero-title--compact' },
                'Your vault,',
                el('br'),
                el('span', { className: 'hl' }, 'everywhere.'),
                el('span', { className: 'hero-cursor', ariaHidden: 'true' }),
            ),
            el(
                'p',
                { className: 'hero-sub' },
                notes.length
                    ? `${notes.length} notes and ${this.files.length - notes.length} other files ${where}${pulledAt && !local ? `, synced ${formatRelativeTime(pulledAt)}` : ''}.`
                    : local
                      ? `No notes in ${label.where} yet. Press Alt+N to write the first one.`
                      : 'Downloading your vault to this device…',
            ),
        );
        if (!notes.length && !local) {
            home.append(
                el(
                    'div',
                    { id: 'first-sync', className: 'progress' },
                    el('div', { className: 'progress__track' }, el('div', { className: 'progress__fill' })),
                    el(
                        'div',
                        { className: 'eyebrow' },
                        el('span', { dataset: { done: '' } }, '0'),
                        ' / ',
                        el('span', { dataset: { total: '' } }, '…'),
                        ' files',
                    ),
                ),
            );
            view.append(home);
            return;
        }
        home.append(
            this.captureBox({ focus: capture || finePointer() }),
            el(
                'div',
                { className: 'hero-actions' },
                el(
                    'button',
                    { type: 'button', className: 'btn btn-primary', onclick: () => this.openToday() },
                    "today's note",
                ),
                el(
                    'button',
                    { type: 'button', className: 'btn btn-ghost', onclick: () => this.newNote() },
                    '+ new note',
                ),
                el(
                    'button',
                    { type: 'button', className: 'btn btn-ghost', onclick: () => this.openSwitcher() },
                    'open a note ',
                    el('kbd', { dataset: { kbdMod: '' } }, '⌘O'),
                ),
                el(
                    'button',
                    { type: 'button', className: 'btn btn-ghost', onclick: () => this.openSearch() },
                    'search ',
                    el('kbd', {}, '/'),
                ),
            ),
        );
        if (recent.length) {
            home.append(
                el('div', { className: 'section-label eyebrow' }, '01/recent'),
                el(
                    'div',
                    { className: 'home-list' },
                    ...recent.map((path) =>
                        el(
                            'a',
                            { className: 'home-list__item', href: noteHref(path) },
                            el('span', {}, displayName(path)),
                            el(
                                'span',
                                { className: 'muted' },
                                path.includes('/') ? path.slice(0, path.lastIndexOf('/')) : '',
                            ),
                        ),
                    ),
                ),
            );
        }
        const tags = (await this.search.tags()).slice(0, 40);
        if (tags.length) {
            home.append(
                el('div', { className: 'section-label eyebrow' }, `${recent.length ? '02' : '01'}/tags`),
                el(
                    'div',
                    { className: 'tag-cloud' },
                    ...tags.map(([tag, count]) =>
                        el(
                            'a',
                            { className: 'tag', href: `#/tag/${encodeURIComponent(tag)}` },
                            `#${tag}`,
                            el('span', { className: 'muted' }, ` ${count}`),
                        ),
                    ),
                ),
            );
        }
        view.append(home);
        this.markShortcuts(view);
    }

    /** #/graph: every note and how they link (graph.js). */
    async showGraph() {
        this.current = null;
        this.tree.setActive(null);
        const { view } = this.beginView('graph');
        this.setCrumbs('', { extra: 'graph' });
        await this.graph.showGlobal(view, { current: readRecent()[0] ?? null });
    }

    async showPapers() {
        this.current = null;
        this.tree.setActive(null);
        const { view } = this.beginView('Papers');
        this.setCrumbs('', { extra: 'papers' });
        await showPapers(view, { library: this.papers, sync: this.sync, local: Boolean(this.connection.local) });
    }

    /** Switcher commands for the Papers view. */
    paperCommands(query) {
        const q = String(query || '')
            .trim()
            .toLowerCase();
        if (q.length < 2 || !['papers', 'library'].some((word) => word.startsWith(q))) return [];
        return [
            { icon: '⌘', label: 'papers', kind: 'command', hint: 'Alt+P', run: () => (location.hash = '#/papers') },
        ];
    }

    captureCommands(query) {
        const q = String(query || '')
            .trim()
            .toLowerCase();
        if (q.length < 2 || !['capture', 'clip', 'web', 'save page'].some((w) => w.startsWith(q))) return [];
        return [
            { icon: '⌘', label: 'capture a web page', kind: 'command', hint: 'Alt+W', run: () => this.captureWeb() },
        ];
    }

    /**
     * Save a web page's article as a note in Clippings/. The desktop app fetches it (sites don't
     * let a web page fetch them); the core turns the HTML into markdown with its properties.
     */
    async captureWeb(link = null) {
        if (!this.sync?.fetchPage) {
            toast('Capturing web pages needs the desktop app: websites don’t let a page in your browser fetch them.', {
                type: 'info',
                timeout: 6000,
            });
            return;
        }
        const url = (
            link ??
            (await promptDialog('Capture a web page', {
                label: 'Link',
                placeholder: 'https://…',
                confirmLabel: 'Capture',
            }))
        )?.trim();
        if (!url) return;
        const busy = toast(`Capturing ${url}…`, { type: 'info', timeout: 20000 });
        let page;
        try {
            page = await this.sync.fetchPage(/^[a-z][a-z0-9+.-]*:/i.test(url) ? url : `https://${url}`);
        } catch (error) {
            busy?.dismiss?.();
            toast(error.message, { type: 'error', timeout: 6000 });
            return;
        }
        busy?.dismiss?.();
        const { fileName, text, words } = capturePage(page.html, page.url, formatDate(new Date(), 'YYYY-MM-DD'));
        const path = this.freePath(`Clippings/${fileName}.md`);
        await this.sync.saveLocal(path, text);
        this.search.invalidate();
        toast(`Saved ${displayName(path)} (${words} words).`, { type: 'success' });
        this.readNext = path;
        location.hash = noteHref(path);
    }

    historyCommands(query) {
        const q = String(query || '')
            .trim()
            .toLowerCase();
        const open = this.current?.path;
        if (q.length < 2 || !open || !'history'.startsWith(q) || !['note', 'text'].includes(this.current.kind))
            return [];
        return [
            {
                icon: '⌘',
                label: `history of ${displayName(open)}`,
                kind: 'command',
                hint: 'Alt+H',
                run: () => this.showHistory(open),
            },
        ];
    }

    /** Earlier versions of a note, and restoring one (saved as a new edit). */
    async showHistory(path) {
        this.editor?.flush();
        const current = (await this.sync.text(path).catch(() => null)) ?? '';
        const mode = this.github ? 'github' : this.connection?.mode || '';
        await showHistory({
            path,
            sync: this.sync,
            current,
            mode,
            onRestore: async (text) => {
                await this.sync.saveLocal(path, text);
                this.search.invalidate();
                if (this.editor && this.editorPath === path) this.editor.setValue(text);
                toast(`Restored ${displayName(path)}.`, { type: 'success' });
                await this.route({ keepScroll: true });
            },
        });
    }

    templateCommands(query) {
        const q = String(query || '')
            .trim()
            .toLowerCase();
        if (q.length < 2 || !['template', 'new from template', 'insert template'].some((w) => w.startsWith(q)))
            return [];
        const out = [
            {
                icon: '⌘',
                label: 'new note from template',
                kind: 'command',
                hint: 'Alt+T',
                run: () => this.newFromTemplate(),
            },
        ];
        if (this.editor && this.editorPath)
            out.push({ icon: '⌘', label: 'insert template', kind: 'command', run: () => this.insertTemplate() });
        return out;
    }

    /**
     * Pick a template in the palette; `onPick({ path, name, text, config })` runs with the choice.
     * With no templates yet, it offers to add the starter set, then asks again.
     */
    async pickTemplate(placeholder, onPick) {
        const config = await templateConfig({ sync: this.sync, store: this.store });
        const templates = listTemplates(this.files, config.folder);
        this.palette.open({
            anchor: $('main'),
            placeholder,
            sigil: '+',
            source: async (query) => {
                const q = query.trim().toLowerCase();
                const items = templates
                    .filter((t) => !q || t.name.toLowerCase().includes(q))
                    .map((t) => ({
                        icon: '⎘',
                        label: t.name,
                        snippet: config.folder,
                        run: async () => onPick({ ...t, text: (await this.sync.text(t.path)) ?? '', config }),
                    }));
                if (!templates.length)
                    items.push({
                        icon: '+',
                        label: `Add starter templates to ${config.folder}/`,
                        snippet: 'research question, experiment, literature note, meeting, weekly review',
                        run: async () => {
                            const have = new Set(this.files.map((f) => f.path));
                            const written = await addStarters({
                                sync: this.sync,
                                folder: config.folder,
                                exists: (path) => have.has(path),
                            });
                            await this.reloadFiles();
                            toast(`Added ${written.length} templates to ${config.folder}/`, { type: 'success' });
                            this.pickTemplate(placeholder, onPick);
                        },
                    });
                return items;
            },
        });
    }

    /** Alt+T: pick a template, name the note, and open it, in the folder New note would use. */
    newFromTemplate() {
        return this.pickTemplate('New note from template…', async (template) => {
            const name = await promptDialog(`New note from ${template.name}`, {
                label: 'name (use / for folders)',
                value: '',
                confirmLabel: 'Create',
            });
            if (!name || !name.trim()) return;
            let path;
            try {
                path = notePathFrom(name.includes('/') ? name : `${this.newNoteFolder()}${name}`);
            } catch (error) {
                toast(error.message, { type: 'error' });
                return;
            }
            path = this.freePath(path);
            const text = noteFromTemplate(template.text, {
                templatePath: template.path,
                title: displayName(path),
                dateFormat: template.config.dateFormat,
            });
            await this.sync.saveLocal(path, text);
            await this.reloadFiles();
            this.editNext = path;
            location.hash = noteHref(path);
        });
    }

    /** Insert a template at the editor's cursor; its properties merge into the note's. */
    insertTemplate() {
        const editor = this.editor;
        const path = this.editorPath;
        if (!editor || !path) {
            toast('Open a note to insert a template into it.', { type: 'info' });
            return;
        }
        return this.pickTemplate('Insert template…', (template) => {
            if (this.editor !== editor) return;
            insertIntoEditor(editor, template.text, {
                title: displayName(path),
                dateFormat: template.config.dateFormat,
            });
        });
    }

    /** "open note" / "make note" for the PDF on screen. */
    paperNoteButton(path) {
        const button = el(
            'button',
            { type: 'button', className: 'btn btn-ghost btn-sm', title: 'The literature note for this paper' },
            'note',
        );
        let note = null;
        this.papers.noteFor(path).then((found) => {
            note = found;
            button.textContent = found ? 'open note' : 'make note';
        });
        button.addEventListener('click', async () => {
            button.disabled = true;
            try {
                location.hash = noteHref(note || (await this.papers.createNote(path)));
            } catch (error) {
                toast(`Couldn't write the note: ${error.message}`, { type: 'error' });
                button.disabled = false;
            }
        });
        return button;
    }

    async showTag(tag) {
        this.current = null;
        this.tree.setActive(null);
        const { view, seq } = this.beginView(`#${tag}`);
        this.setCrumbs('', { extra: `#${tag}` });
        const results = await this.search.fullText(`#${tag}`, 1000);
        if (seq !== this.renderSeq) return;
        view.append(
            el(
                'article',
                { className: 'editor note' },
                el(
                    'header',
                    { className: 'page-header' },
                    el('h1', { className: 'page-title' }, `#${tag}`),
                    el('div', { className: 'page-meta' }, `${results.length} notes`),
                ),
                el(
                    'div',
                    { className: 'home-list' },
                    ...results.map((r) =>
                        el(
                            'a',
                            { className: 'home-list__item', href: noteHref(r.path) },
                            el('span', {}, r.name),
                            el('span', { className: 'muted', innerHTML: r.snippet }),
                        ),
                    ),
                ),
            ),
        );
    }

    /**
     * Top bar path: vault › folder › … › current. Folders link to their folder view; the vault
     * name goes home. `path` is a file or folder path ('' for home); `extra` adds a last label.
     */
    setCrumbs(path = '', { extra = null } = {}) {
        const parts = path ? path.split('/') : [];
        const items = [{ label: this.connection.repo, href: '#/' }];
        parts.forEach((part, index) => {
            const isLast = index === parts.length - 1;
            items.push({
                label: isLast && !extra ? displayName(part) : part,
                href: folderHref(parts.slice(0, index + 1).join('/')),
            });
        });
        if (extra) items.push({ label: extra });
        const last = items.length - 1;
        $('crumbs').replaceChildren(
            ...items.flatMap((item, index) => {
                const node =
                    index === last
                        ? el(
                              'span',
                              { className: 'crumb crumb--current', title: item.label, ariaCurrent: 'page' },
                              item.label,
                          )
                        : el('a', { className: 'crumb', href: item.href, title: item.label }, item.label);
                return index ? [el('span', { className: 'crumb-sep', ariaHidden: 'true' }, '/'), node] : [node];
            }),
        );
        this.updateHistoryButtons();
    }

    updateHistoryButtons() {
        const nav = globalThis.navigation;
        $('nav-back').disabled = nav ? !nav.canGoBack : false;
        $('nav-forward').disabled = nav ? !nav.canGoForward : false;
    }

    async showFolder(folder) {
        this.current = null;
        this.tree.reveal(folder);
        const { view } = this.beginView(folder.split('/').pop());
        this.setCrumbs(folder);
        const prefix = `${folder}/`;
        const inside = this.files.filter((f) => f.path.startsWith(prefix) && f.kind !== 'config');
        const subfolders = new Map();
        const files = [];
        for (const file of inside) {
            const rest = file.path.slice(prefix.length);
            if (rest.includes('/')) {
                const name = rest.slice(0, rest.indexOf('/'));
                subfolders.set(name, (subfolders.get(name) || 0) + 1);
            } else files.push(file);
        }
        const article = el(
            'article',
            { className: 'editor note' },
            el(
                'header',
                { className: 'page-header' },
                el('h1', { className: 'page-title' }, folder.split('/').pop()),
                el('div', { className: 'page-meta' }, `${inside.length} file${inside.length === 1 ? '' : 's'}`),
                inside.length ? this.folderActions(folder) : null,
            ),
        );
        if (!inside.length) {
            article.append(el('div', { className: 'notice' }, 'Nothing here.'));
        } else {
            article.append(
                el(
                    'div',
                    { className: 'home-list folder-list' },
                    ...[...subfolders]
                        .sort((a, b) => collator.compare(a[0], b[0]))
                        .map(([name, count]) =>
                            el(
                                'a',
                                { className: 'home-list__item', href: folderHref(`${folder}/${name}`) },
                                el('span', {}, el('span', { className: 'folder-list__icon' }, '▸'), name),
                                el('span', { className: 'muted' }, `${count}`),
                            ),
                        ),
                    ...files
                        .sort((a, b) => collator.compare(displayName(a.path), displayName(b.path)))
                        .map((file) =>
                            el(
                                'a',
                                { className: 'home-list__item', href: noteHref(file.path) },
                                el(
                                    'span',
                                    {},
                                    el('span', { className: 'folder-list__icon' }, file.kind === 'note' ? '•' : '◇'),
                                    file.kind === 'note' ? displayName(file.path) : file.path.slice(prefix.length),
                                ),
                                el('span', { className: 'muted' }, file.dirty ? '● not synced' : ''),
                            ),
                        ),
                ),
            );
        }
        view.append(article);
    }

    async showFile(path, fragment) {
        const { file, edit } = await this.sync.entry(path);
        const exists = edit ? edit.text !== null : Boolean(file);
        const kind = file?.kind || edit?.kind || kindOf(path);
        // A link to another page of the PDF that's open: just scroll there.
        if (kind === 'pdf' && this.pdf?.showing(path, file?.sha ?? edit?.blobSha ?? null)) {
            this.pdf.go(fragment);
            return;
        }
        const isDrawingPath = isExcalidrawPath(path);
        let editing = (kind === 'note' || isDrawingPath) && exists && this.editNext === path;
        const showSource = exists && this.sourceNext === path;
        const reading = this.readNext === path;
        this.editNext = null;
        this.sourceNext = null;
        this.readNext = null;
        this.current = { path, sha: file?.sha ?? null, kind, exists, excalidraw: isDrawingPath };
        this.tree.setActive(path);
        const { view, seq } = this.beginView(displayName(path));
        this.setCrumbs(path);
        const article = el('article', { className: `editor note${editing ? ' is-editing' : ''}` });
        view.append(article);
        const header = el(
            'header',
            { className: 'page-header' },
            el('h1', { className: 'page-title' }, displayName(path)),
        );
        article.append(header);
        if (!exists) {
            article.append(
                el(
                    'div',
                    { className: 'notice' },
                    this.files.length
                        ? "This file isn't in the vault (it may have been moved or deleted)."
                        : 'Still downloading the vault…',
                ),
            );
            return;
        }
        pushRecent(path);
        this.graph?.noteOpened(path, kind);

        if (kind === 'note' || isDrawingPath) {
            const text = await this.sync.text(path).catch(() => null);
            if (seq !== this.renderSeq) return;
            const isDrawing = isDrawingPath || (text != null && isExcalidrawFile(path, text));
            this.current.excalidraw = isDrawing;
            // Notes open ready to type; reading view is a toggle (or the default, in settings).
            if (!isDrawing && kind === 'note' && !reading && !showSource && !prefersReading()) editing = true;
            article.classList.toggle('is-editing', editing && !isDrawing);
            const actions = this.fileActions(path, kind, editing, Boolean(edit), { excalidraw: isDrawing, showSource });
            if (text == null) {
                header.append(actions);
                article.append(
                    el(
                        'div',
                        { className: 'notice' },
                        "This file hasn't been downloaded yet. It will load when you're online.",
                    ),
                );
                return;
            }
            if (isDrawing && !showSource) {
                await this.showExcalidraw(view, article, header, actions, path, text, { editing, seq });
                return;
            }
            if (editing) {
                header.append(actions);
                this.makeTitleEditable(header.querySelector('.page-title'), path);
                this.openEditor(article, path, text, fragment);
                this.showBacklinks(article, path, seq);
                return;
            }
            if (showSource && isDrawing) {
                header.append(actions);
                article.append(el('pre', { className: 'file-source' }, el('code', {}, text)));
                return;
            }
            // Citations and queries need the core's vault current.
            this.showingQuery = hasQuery(text);
            this.showingData = /^\s*(```|~~~)\s*chart\b|!\[\[[^\]]+\.(csv|tsv)[|#\]]/im.test(text);
            if (text.includes('@') || this.showingQuery) {
                await this.search.load();
                if (seq !== this.renderSeq) return;
            }
            const { html, data } = renderNote(text, { path, links: this.links });
            const tags = noteTags(text);
            if (tags.length) {
                header.append(
                    el(
                        'div',
                        { className: 'page-tags' },
                        ...tags.map((tag) =>
                            el('a', { className: 'tag', href: `#/tag/${encodeURIComponent(tag)}` }, `#${tag}`),
                        ),
                    ),
                );
            }
            const properties = this.propertiesTable(data, path);
            if (properties) header.append(properties);
            header.append(actions);
            const body = el('div', { className: 'note-body rendered', innerHTML: html });
            // Many notes open with "# <file name>"; the page title already says that.
            const first = body.firstElementChild;
            if (first?.tagName === 'H1' && first.textContent.trim() === displayName(path).trim()) first.remove();
            if (!text.trim())
                body.append(el('p', { className: 'muted' }, 'Empty note. Press edit (or Ctrl/⌘+E) to write.'));
            // Double-click (or double-tap) the text to start editing.
            body.addEventListener('dblclick', (event) => {
                if (!event.target.closest('a, input, summary, img, .excalidraw-embed')) this.toggleEdit();
            });
            // Click any rendered image to inspect it in a lightbox; click an Excalidraw embed stage to open full canvas.
            body.addEventListener('click', (event) => {
                const img = event.target.closest('img');
                if (img && !img.classList.contains('is-missing') && !img.closest('a')) {
                    this.openImageLightbox(img);
                    return;
                }
                const embed = event.target.closest('.excalidraw-embed__stage');
                if (embed && !embed.classList.contains('is-missing')) {
                    const target = embed.closest('.excalidraw-embed')?.dataset.excalidraw;
                    if (target) location.hash = noteHref(target);
                }
            });
            article.append(body);
            await hydrate(body, { path, links: this.links, sync: this.sync });
            if (seq !== this.renderSeq) return;
            this.wireTasks(body, path, text);
            this.scrollToFragment(body, fragment);
            this.showBacklinks(article, path, seq);
            return;
        }

        const actions = this.fileActions(path, kind, editing, Boolean(edit));
        if ((file || edit?.blobSha) && kind === 'pdf') {
            if (this.papers) actions.prepend(this.paperNoteButton(path));
            this.pdf = new PdfView({
                path,
                sha: file?.sha ?? edit?.blobSha ?? null,
                sync: this.sync,
                links: this.links,
                citekey: () => this.citekeyOfPdf(path),
            });
            await this.pdf.mount({ view, article, header, actions, fragment });
            // Its bytes are here now: read it for search and its note (once per file).
            this.papers?.ensureRead(path).catch(() => {});
            return;
        }
        header.append(actions);
        if ((file || edit?.blobSha) && kind === 'image') {
            const holder = el(
                'div',
                { className: `file-view file-view--${kind}` },
                el('div', { className: 'muted' }, 'loading…'),
            );
            article.append(holder);
            try {
                const url = await this.sync.blobUrl(path);
                if (seq !== this.renderSeq) return;
                const isSvg = mimeOf(path) === 'image/svg+xml';
                const imgEl = el('img', { src: url, alt: displayName(path) });
                imgEl.addEventListener('click', () => this.openImageLightbox(imgEl, path));
                const viewActions = el(
                    'div',
                    { className: 'file-view__actions' },
                    el(
                        'a',
                        { className: 'btn btn-ghost btn-sm', href: url, download: path.split('/').pop() },
                        'download',
                    ),
                    // Do not open raw SVG blobs in a top-level tab (inline <script> in SVG executes there).
                    !isSvg
                        ? el(
                              'a',
                              { className: 'btn btn-ghost btn-sm', href: url, target: '_blank', rel: 'noopener' },
                              'open',
                          )
                        : null,
                );
                holder.replaceChildren(imgEl, viewActions);
            } catch {
                holder.replaceChildren(
                    el('div', { className: 'notice' }, "Couldn't download this file. It will load when you're online."),
                );
            }
            return;
        }
        if (kind === 'text') {
            const ext = path.split('.').pop().toLowerCase();
            const text = await this.sync.text(path).catch(() => null);
            if (seq !== this.renderSeq) return;
            if (ext === 'csv' || ext === 'tsv') {
                showCsv(article, { path, text });
                return;
            }
            if (KIND_LABELS[ext]) {
                article.append(
                    el(
                        'div',
                        { className: 'notice' },
                        `${KIND_LABELS[ext]}: open it in Obsidian to see it drawn. The raw file is below.`,
                    ),
                );
            }
            article.append(el('pre', { className: 'file-source' }, el('code', {}, text ?? '')));
            return;
        }
        article.append(
            el(
                'div',
                { className: 'notice' },
                "nosk can't show this kind of file. Download it from GitHub to open it.",
            ),
        );
    }

    /**
     * Render an Excalidraw drawing as a full-viewport interactive canvas (pan + wheel/pinch zoom).
     * Starts in view mode by default so navigating feels instant and drags pan smoothly;
     * "edit drawing" (Ctrl/⌘+E) toggles editing in-place without losing zoom or viewport position.
     */
    async showExcalidraw(view, article, header, actions, path, text, { editing, seq }) {
        view.classList.add('view--excalidraw');
        article.classList.add('note--excalidraw');
        header.classList.add('page-header--compact');
        const titleEl = header.querySelector('.page-title');
        if (titleEl) titleEl.textContent = displayName(path).replace(/\.excalidraw$/i, '');

        const fitBtn = el(
            'button',
            { type: 'button', className: 'btn btn-ghost btn-sm', title: 'Fit drawing to viewport' },
            'fit',
        );
        fitBtn.addEventListener('click', () => this.excalidraw?.fitToContent());

        const exportBtn = el('button', { type: 'button', className: 'btn btn-ghost btn-sm' }, 'svg');
        exportBtn.addEventListener('click', async () => {
            if (!this.excalidraw) return;
            try {
                const data = await this.excalidraw.exportSvg();
                const blob = new Blob([data], { type: 'image/svg+xml' });
                const url = URL.createObjectURL(blob);
                const a = el('a', {
                    href: url,
                    download: `${displayName(path).replace(/\.excalidraw$/i, '')}.svg`,
                });
                a.click();
                setTimeout(() => URL.revokeObjectURL(url), 1000);
            } catch (error) {
                toast(`Couldn't export SVG: ${error.message}`, { type: 'error' });
            }
        });

        const rawBtn = el('button', { type: 'button', className: 'btn btn-ghost btn-sm' }, 'raw');
        rawBtn.addEventListener('click', () => {
            this.sourceNext = path;
            this.route();
        });

        const moreBtn = actions.querySelector('.icon-btn');
        actions.insertBefore(fitBtn, moreBtn);
        actions.insertBefore(exportBtn, moreBtn);
        actions.insertBefore(rawBtn, moreBtn);
        header.append(actions);

        const stage = el(
            'div',
            { className: 'excalidraw-stage' },
            el('div', { className: 'excalidraw-loading muted' }, 'loading Excalidraw…'),
        );
        article.append(stage);
        try {
            const handle = await mountExcalidrawEditor(stage, {
                text,
                path,
                links: this.links,
                sync: this.sync,
                viewMode: !editing,
                theme: currentExcalidrawTheme(),
                onSave: (next) => this.sync.saveLocal(path, next),
            });
            if (seq !== this.renderSeq) {
                handle.unmount();
                return;
            }
            this.excalidraw = handle;
            this.excalidrawPath = path;
        } catch (error) {
            if (seq !== this.renderSeq) return;
            view.classList.remove('view--excalidraw');
            article.classList.remove('note--excalidraw');
            stage.replaceChildren(
                el('div', { className: 'notice' }, `Couldn't open Excalidraw diagram: ${error.message}`),
                el('pre', { className: 'file-source' }, el('code', {}, text)),
            );
        }
    }

    /** Full-screen modal lightbox for inspecting any vault or external image. */
    openImageLightbox(img, vaultPath = img.dataset.vaultSrc || null) {
        const src = img.currentSrc || img.src;
        if (!src) return;
        const title = vaultPath ? displayName(vaultPath) : img.alt || 'Image';
        modal(
            title,
            (body, close) => {
                const preview = el('img', { className: 'lightbox__img', src, alt: img.alt || title });
                const meta = el('div', { className: 'lightbox__meta muted' });
                const updateMeta = () => {
                    const dims =
                        preview.naturalWidth && preview.naturalHeight
                            ? `${preview.naturalWidth} × ${preview.naturalHeight}`
                            : '';
                    meta.textContent = [vaultPath, dims].filter(Boolean).join(' · ');
                };
                preview.addEventListener('load', updateMeta);
                updateMeta();
                const actions = el(
                    'div',
                    { className: 'file-view__actions' },
                    el(
                        'a',
                        {
                            className: 'btn btn-ghost btn-sm',
                            href: src,
                            download: vaultPath ? vaultPath.split('/').pop() : 'image',
                        },
                        'download',
                    ),
                    vaultPath
                        ? el(
                              'a',
                              {
                                  className: 'btn btn-ghost btn-sm',
                                  href: noteHref(vaultPath),
                                  onclick: () => close(),
                              },
                              'open file',
                          )
                        : null,
                );
                body.append(el('div', { className: 'lightbox' }, preview, meta, actions));
            },
            { wide: true },
        );
    }

    /** The row under a file's title: edit/done, unsynced marker and the ⋯ menu. */
    fileActions(path, kind, editing, dirty, { excalidraw = false, showSource = false } = {}) {
        const row = el('div', { className: 'page-meta page-actions' });
        if (kind === 'note' || excalidraw) {
            row.append(
                el(
                    'button',
                    {
                        type: 'button',
                        className: `btn btn-sm ${editing && excalidraw ? 'btn-primary' : 'btn-ghost'}`,
                        dataset: { editToggle: 'true' },
                        title: excalidraw ? 'Ctrl/⌘+E' : editing ? 'Reading view (Ctrl/⌘+E)' : 'Edit (Ctrl/⌘+E)',
                        onclick: () => this.toggleEdit(),
                    },
                    excalidraw ? (editing ? 'done' : 'edit drawing') : editing ? 'read' : 'edit',
                ),
            );
        }
        if (excalidraw && showSource) {
            row.append(
                el(
                    'button',
                    {
                        type: 'button',
                        className: 'btn btn-ghost btn-sm',
                        onclick: () => this.route(),
                    },
                    'diagram',
                ),
            );
        }
        if (kind === 'note' && !excalidraw && this.graph) row.append(this.graph.localButton());
        if (dirty) row.append(this.unsyncedLabel());
        const more = el(
            'button',
            { type: 'button', className: 'icon-btn', ariaLabel: 'More actions', title: 'More' },
            '⋯',
        );
        more.addEventListener('click', () => showMenu(more, this.fileMenu(path)));
        row.append(more);
        return row;
    }

    fileMenu(path) {
        const file = this.files.find((f) => f.path === path);
        return [
            { label: 'Rename', icon: '✎', onSelect: () => this.renameFile(path) },
            { label: 'Move to…', icon: '→', onSelect: () => this.moveTo(path) },
            ...(file && (file.kind === 'note' || file.kind === 'text')
                ? [{ label: 'History', icon: '⟲', onSelect: () => this.showHistory(path) }]
                : []),
            ...(this.github
                ? [
                      {
                          label: 'View on GitHub',
                          icon: '↗',
                          disabled: !file?.sha || file.dirty,
                          onSelect: () =>
                              window.open(this.github.webUrl(path, this.connection.branch), '_blank', 'noopener'),
                      },
                  ]
                : []),
            { separator: true },
            { label: 'Delete', icon: '×', danger: true, onSelect: () => this.deleteFile(path) },
        ];
    }

    folderActions(folder) {
        const more = el(
            'button',
            { type: 'button', className: 'icon-btn', ariaLabel: 'Folder actions', title: 'More' },
            '⋯',
        );
        more.addEventListener('click', () => showMenu(more, this.folderMenu(folder)));
        return el(
            'div',
            { className: 'page-meta page-actions' },
            el(
                'button',
                { type: 'button', className: 'btn btn-ghost btn-sm', onclick: () => this.newNote(`${folder}/`) },
                '+ note',
            ),
            more,
        );
    }

    folderMenu(folder) {
        return [
            { label: 'New note here', icon: '+', onSelect: () => this.newNote(`${folder}/`) },
            { label: 'New drawing here', icon: '✎', onSelect: () => this.newDrawing(`${folder}/`) },
            { label: 'Rename', icon: '✎', onSelect: () => this.renameFolder(folder) },
            { label: 'Move to…', icon: '→', onSelect: () => this.moveTo({ folder }) },
        ];
    }

    openEditor(article, path, text, fragment = null) {
        const editor = new NoteEditor({
            text,
            onChange: (value) => {
                // A new note goes to GitHub once it has something in it.
                if (this.draftPath === path && value.trim()) this.keepDraft();
                return this.sync.saveLocal(path, value);
            },
            suggest: (query) => this.linkSuggestions(query, path),
            suggestCite: (query) => this.citeSuggestions(query),
            onTemplate: () => this.insertTemplate(),
            onSave: () => this.syncNow(),
            onOpenLink: (link) => this.openLinkFromEditor(link, path),
            onUploadFiles: (files) => this.uploadFilesForNote(path, files),
        });
        this.editor = editor;
        this.editorPath = path;
        article.append(editor.element);
        const title = this.titleNext === path ? article.querySelector('.page-title.is-editable') : null;
        if (title) {
            // A brand-new note: name it first, Enter moves on to the text.
            title.focus();
            getSelection()?.selectAllChildren(title);
        } else if (fragment && editor.revealHeading(fragment)) {
            // Opened from a link to a heading: the caret is on it.
        } else if (this.focusNext || this.focusEnd || finePointer()) {
            // On phones, opening a note doesn't pop the keyboard unless you asked to write.
            editor.focus(this.focusEnd);
        }
        this.titleNext = null;
        this.focusNext = false;
        this.focusEnd = false;
    }

    /** In editing view the title is the file name: change it and press Enter to rename. */
    makeTitleEditable(title, path) {
        if (!title) return;
        title.contentEditable = 'plaintext-only';
        if (title.contentEditable !== 'plaintext-only') title.contentEditable = 'true';
        title.spellcheck = false;
        title.title = 'Rename';
        title.classList.add('is-editable');
        const name = displayName(path);
        let done = false;
        const commit = async (thenWrite) => {
            if (done) return;
            done = true;
            const typed = title.textContent.replace(/\s+/g, ' ').trim();
            const revert = () => {
                title.textContent = name;
                done = false;
            };
            if (!typed || typed === name) {
                revert();
                if (thenWrite) this.editor?.focus(true);
                return;
            }
            if (typed.includes('/')) {
                toast('Names can\'t contain "/". Use ⋯ → Move to… to change folders.', { type: 'error' });
                revert();
                return;
            }
            const folder = path.includes('/') ? path.slice(0, path.lastIndexOf('/') + 1) : '';
            let to;
            try {
                to = notePathFrom(`${folder}${typed}`);
            } catch (error) {
                toast(error.message, { type: 'error' });
                revert();
                return;
            }
            this.focusNext = thenWrite;
            if (!(await this.moveFiles([{ from: path, to }]))) revert();
        };
        title.addEventListener('keydown', (event) => {
            if (event.key === 'Enter') {
                event.preventDefault();
                commit(true);
            } else if (event.key === 'Escape') {
                event.preventDefault();
                title.textContent = name;
                this.editor?.focus();
            }
        });
        title.addEventListener('blur', () => commit(false));
        title.addEventListener('paste', (event) => {
            event.preventDefault();
            const text = event.clipboardData?.getData('text/plain')?.replace(/\s+/g, ' ') || '';
            document.execCommand('insertText', false, text);
        });
    }

    /** Ctrl/Cmd+click in the editor: open the note (creating it, like Obsidian) or the URL. */
    async openLinkFromEditor(link, fromPath) {
        if (link.href) {
            if (/^[a-z][a-z0-9+.-]*:/i.test(link.href)) {
                window.open(link.href, '_blank', 'noopener');
                return;
            }
            const target = this.links.resolveHref(link.href, fromPath);
            if (target) location.hash = noteHref(target);
            else toast(`"${link.href}" isn't in the vault.`, { type: 'error' });
            return;
        }
        const { target, fragment } = parseLinkTarget(link.wikilink);
        const resolved = target ? this.links.resolveWikilink(target, fromPath) : fromPath;
        if (resolved) {
            location.hash = noteHref(resolved, fragment);
            return;
        }
        let path;
        try {
            const folder = target.includes('/') ? '' : newNoteFolder(fromPath, await this.appConfig());
            path = notePathFrom(folder ? `${folder}/${target}` : target);
        } catch (error) {
            toast(error.message, { type: 'error' });
            return;
        }
        await this.sync.saveLocal(path, '');
        await this.reloadFiles();
        this.editNext = path;
        this.focusNext = true;
        location.hash = noteHref(path);
    }

    async appConfig() {
        try {
            return JSON.parse((await this.sync.text('.obsidian/app.json')) || '{}');
        } catch {
            return {};
        }
    }

    /** The new note now has a name or text: let it sync. */
    keepDraft() {
        if (!this.draftPath) return;
        this.sync.release(this.draftPath);
        this.draftPath = null;
    }

    /** Left a new note without writing anything: remove it (it never reached GitHub). */
    async discardDraft() {
        const path = this.draftPath;
        this.draftPath = null;
        const text = this.editorPath === path && this.editor ? this.editor.value : await this.sync.text(path);
        if (text != null && !text.trim()) {
            if (this.editorPath === path && this.editor) {
                this.editor.save.cancel();
                this.editor = null;
                this.editorPath = null;
            }
            await this.sync.deleteLocal(path);
            await this.reloadFiles();
        }
        this.sync.release(path);
    }

    /** Home-screen capture: a line added to today's note without opening it. */
    captureBox({ focus = false } = {}) {
        const input = el('input', {
            className: 'capture__input',
            placeholder: "add to today's note…   ([] for a task)",
            ariaLabel: "Add a line to today's note",
            autocomplete: 'off',
            enterKeyHint: 'send',
        });
        input.addEventListener('keydown', async (event) => {
            if (event.key !== 'Enter' || event.isComposing) return;
            event.preventDefault();
            const text = input.value.trim();
            if (!text) return;
            input.value = '';
            try {
                const path = await this.appendToToday(text);
                toast(`Added to ${displayName(path)}`, { type: 'success' });
            } catch (error) {
                input.value = text;
                toast(`Couldn't add it: ${error.message}`, { type: 'error' });
            }
        });
        if (focus) requestAnimationFrame(() => input.focus({ preventScroll: true }));
        return el('label', { className: 'capture' }, el('span', { className: 'capture__sigil' }, '+'), input);
    }

    async appendToToday(text) {
        const { path } = await this.ensureToday();
        const current = (await this.sync.text(path)) ?? '';
        const separator = current && !current.endsWith('\n') ? '\n' : '';
        await this.sync.saveLocal(path, `${current}${separator}${captureLine(text)}\n`);
        await this.reloadFiles();
        return path;
    }

    async attachmentFolder(notePath) {
        let config = {};
        try {
            config = JSON.parse((await this.sync.text('.obsidian/app.json')) || '{}');
        } catch {
            config = {};
        }
        return attachmentFolderFor(notePath, config);
    }

    freeBinaryPath(path) {
        if (!this.exists(path)) return path;
        const dot = path.lastIndexOf('.');
        const stem = dot > 0 ? path.slice(0, dot) : path;
        const ext = dot > 0 ? path.slice(dot) : '';
        for (let n = 1; ; n += 1) if (!this.exists(`${stem} ${n}${ext}`)) return `${stem} ${n}${ext}`;
    }

    /**
     * Save pasted, dropped or picked files into the attachments folder: text files (notes, CSV,
     * JSON...) as text so they open and sync like notes, the rest as bytes. Returns what to add
     * to the note for each one.
     */
    async uploadFilesForNote(notePath, files) {
        const folder = await this.attachmentFolder(notePath);
        const snippets = [];
        for (const file of files) {
            const label = file.name || 'file';
            try {
                if (!this.connection?.local && file.size > MAX_GITHUB_FILE) {
                    toast(`"${label}" is over 50 MB, more than GitHub takes in one file.`, { type: 'error' });
                    continue;
                }
                const name = attachmentFileName(file);
                const rawPath = folder ? `${folder}/${name}` : name;
                const path = this.freeBinaryPath(rawPath);
                const kind = kindOf(path);
                if (kind === 'note' || kind === 'text' || kind === 'config')
                    await this.sync.saveLocal(path, await file.text());
                else await this.sync.saveBlobLocal(path, await file.arrayBuffer());
                await this.reloadFiles();
                const base = path.split('/').pop();
                const target = kind === 'note' ? base.replace(/\.md$/i, '') : base;
                const unique = this.links.resolveWikilink(target, notePath) === path;
                snippets.push(attachmentSnippet(path, unique ? target : path.replace(/\.md$/i, '')));
            } catch (error) {
                toast(`Couldn't add "${label}": ${error.message}`, { type: 'error' });
            }
        }
        if (snippets.length) {
            const saved = this.connection?.local ? '' : ' (will sync on next push)';
            toast(`Added ${snippets.length} file${snippets.length === 1 ? '' : 's'}${saved}.`, { type: 'success' });
        }
        return snippets;
    }

    async newDrawing(inFolder = null) {
        const route = parseRoute(location.hash);
        const folder =
            typeof inFolder === 'string'
                ? inFolder
                : route.name === 'folder'
                  ? `${route.path}/`
                  : this.current?.path?.includes('/')
                    ? this.current.path.slice(0, this.current.path.lastIndexOf('/') + 1)
                    : '';
        const input = await promptDialog('New Excalidraw drawing', {
            label: 'name (saved as .excalidraw.md)',
            value: `${folder}Drawing`,
            placeholder: 'Folder/Diagram',
            confirmLabel: 'Create',
        });
        if (input === null) return;
        let path;
        try {
            const cleaned = notePathFrom(input.replace(/\.excalidraw(?:\.md)?$/i, ''));
            path = this.freePath(cleaned.replace(/\.md$/i, '.excalidraw.md'));
        } catch (error) {
            toast(error.message, { type: 'error' });
            return;
        }
        await this.sync.saveLocal(path, newExcalidrawMarkdownTemplate());
        await this.reloadFiles();
        this.editNext = path;
        location.hash = noteHref(path);
    }

    toggleEdit() {
        const path = this.current?.path;
        if (!path || (this.current.kind !== 'note' && !this.current.excalidraw)) return;
        if (this.editor && this.editorPath === path) {
            this.editor.flush();
            this.readNext = path;
            this.route({ keepScroll: false });
        } else if (this.excalidraw && this.excalidrawPath === path) {
            // Toggle view/edit mode in-place without destroying the Excalidraw canvas or zoom level.
            const nextEditing = this.excalidraw.viewMode;
            this.excalidraw.setViewMode(!nextEditing);
            const btn = document.querySelector('#view [data-edit-toggle]');
            if (btn) {
                btn.textContent = nextEditing ? 'done' : 'edit drawing';
                btn.classList.toggle('btn-primary', nextEditing);
                btn.classList.toggle('btn-ghost', !nextEditing);
            }
        } else {
            this.editNext = path;
            this.route();
        }
    }

    /** Tick or untick the task on `line` (1-based) of `path`, if that line is still a task. */
    async toggleQueryTask(path, line, done) {
        const text = await this.sync.text(path);
        const lines = (text ?? '').split('\n');
        const current = lines[line - 1];
        const task = current?.match(/^(\s*(?:[-*+]|\d+[.)])\s+\[)(.)(\].*)$/);
        if (!task) {
            toast(`That task moved in ${displayName(path)}; showing it again.`, { type: 'info' });
            await this.route({ keepScroll: true });
            return;
        }
        lines[line - 1] = `${task[1]}${done ? 'x' : ' '}${task[3]}`;
        await this.sync.saveLocal(path, lines.join('\n'));
        this.search.invalidate();
        if (this.current?.kind === 'note') this.readNext = this.current.path;
        await this.route({ keepScroll: true });
    }

    /** The citekey of a PDF's literature note, or ''. */
    async citekeyOfPdf(pdfPath) {
        await this.search.load();
        const note = this.search.vault.paperNotes().find((pair) => pair.pdf === pdfPath)?.note;
        if (!note) return '';
        const { data } = splitFrontmatter((await this.sync.text(note).catch(() => '')) || '');
        return String(data.citekey || '').replace(/^@/, '');
    }

    /** Literature notes for the editor's @ menu, by citekey, author or title. */
    async citeSuggestions(query) {
        await this.search.load();
        return this.search.vault.citeSuggest(query, 8).map((r) => ({
            label: `@${r.key}`,
            detail: [r.byline, r.title].filter(Boolean).join(' · '),
            insert: r.key,
        }));
    }

    linkSuggestions(query, fromPath) {
        const q = query.toLowerCase();
        return this.files
            .filter((f) => f.kind === 'note' && f.path !== fromPath)
            .map((f) => {
                const name = displayName(f.path);
                const lower = name.toLowerCase();
                const score = !q
                    ? 2
                    : lower.startsWith(q)
                      ? 0
                      : lower.includes(q)
                        ? 1
                        : f.path.toLowerCase().includes(q)
                          ? 2
                          : -1;
                return { f, name, score };
            })
            .filter((m) => m.score >= 0)
            .sort((a, b) => a.score - b.score || a.name.localeCompare(b.name))
            .slice(0, 8)
            .map(({ f, name }) => {
                const unique = this.links.resolveWikilink(name, fromPath) === f.path;
                return {
                    label: name,
                    detail: f.path.includes('/') ? f.path.slice(0, f.path.lastIndexOf('/')) : '',
                    insert: unique ? name : f.path.replace(/\.md$/i, ''),
                };
            });
    }

    /** Make checkboxes in reading view tickable; each one maps to a task line in the source. */
    wireTasks(body, path, text) {
        const items = [...body.querySelectorAll('li.task')].filter((li) => !li.closest('.note-embed'));
        const lines = taskLines(text);
        if (items.length !== lines.length) return;
        items.forEach((item, index) => {
            const box = item.querySelector('input[type="checkbox"]');
            if (!box) return;
            box.disabled = false;
            box.addEventListener('change', async () => {
                const current = await this.sync.text(path);
                if (current !== text) {
                    this.route({ keepScroll: true });
                    return;
                }
                const all = current.split('\n');
                all[lines[index]] = toggleTaskLine(all[lines[index]]);
                text = all.join('\n');
                item.classList.toggle('is-done', box.checked);
                await this.sync.saveLocal(path, text);
            });
        });
    }

    // ------------------------------------------------------------ creating, renaming, deleting

    exists(path) {
        return this.files.some((f) => f.path.toLowerCase() === path.toLowerCase());
    }

    freePath(path) {
        if (!this.exists(path)) return path;
        const stem = path.replace(/\.md$/i, '');
        for (let n = 1; ; n += 1) if (!this.exists(`${stem} ${n}.md`)) return `${stem} ${n}.md`;
    }

    /** The folder a new note goes in: the folder on screen, else the open note's. */
    newNoteFolder() {
        const route = parseRoute(location.hash);
        return route.name === 'folder'
            ? `${route.path}/`
            : this.current?.path?.includes('/')
              ? this.current.path.slice(0, this.current.path.lastIndexOf('/') + 1)
              : '';
    }

    async newNote(inFolder = null) {
        const folder = typeof inFolder === 'string' ? inFolder : this.newNoteFolder();
        const path = this.freePath(`${folder}Untitled.md`);
        // Held back from GitHub until it has a name or some text; dropped if left empty.
        this.sync.hold(path);
        await this.sync.saveLocal(path, '');
        await this.reloadFiles();
        this.draftPath = path;
        this.editNext = path;
        this.titleNext = path;
        location.hash = noteHref(path);
    }

    async renameFile(path) {
        const input = await promptDialog('Rename or move', {
            label: 'new name (use / for folders)',
            value: kindOf(path) === 'note' ? path.replace(/\.md$/i, '') : path,
            confirmLabel: 'Rename',
        });
        if (input === null) return;
        let to;
        try {
            to = kindOf(path) === 'note' ? notePathFrom(input) : filePathFrom(input);
        } catch (error) {
            toast(error.message, { type: 'error' });
            return;
        }
        await this.moveFiles([{ from: path, to }]);
    }

    /** All folders in the vault, as paths. */
    folders() {
        const folders = new Set();
        for (const file of this.files) {
            if (file.kind === 'config') continue;
            const parts = file.path.split('/');
            for (let i = 1; i < parts.length; i += 1) folders.add(parts.slice(0, i).join('/'));
        }
        return [...folders].sort((a, b) => collator.compare(a, b));
    }

    /** Ask where to move `what` (a file path, or { folder }). Typing a new name makes a folder. */
    async moveTo(what) {
        const folder = typeof what === 'object' ? what.folder : null;
        const current = folder ? parentOf(folder) : parentOf(what);
        const name = folder ? folder.split('/').pop() : displayName(what);
        const choices = this.folders().filter((f) => !folder || (f !== folder && !f.startsWith(`${folder}/`)));
        const go = (target) =>
            folder
                ? this.moveFolder(folder, target ? `${target}/${name}` : name)
                : this.moveFiles([{ from: what, to: movedPath(what, target) }]);
        await this.palette.open({
            placeholder: `Move "${name}" to…`,
            sigil: '→',
            anchor: $('main'),
            source: (query) => {
                const typed = query.trim().replace(/^\/+|\/+$/g, '');
                const q = typed.toLowerCase();
                const items = ['', ...choices]
                    .filter((f) => f !== current && (!q || f.toLowerCase().includes(q)))
                    .slice(0, 50)
                    .map((f) => ({ icon: f ? '▸' : '⌂', label: f || '/ (vault root)', run: () => go(f) }));
                if (q && !choices.some((f) => f.toLowerCase() === q)) {
                    let target = null;
                    try {
                        target = notePathFrom(typed).replace(/\.md$/i, '');
                    } catch {
                        target = null;
                    }
                    if (target)
                        items.push({ icon: '+', label: `New folder "${target}"`, kind: 'new', run: () => go(target) });
                }
                return items;
            },
        });
    }

    async renameFolder(folder) {
        const input = await promptDialog('Rename or move folder', {
            label: 'new path (use / for folders)',
            value: folder,
            confirmLabel: 'Rename',
        });
        if (input === null) return;
        let target;
        try {
            target = notePathFrom(input).replace(/\.md$/i, '');
        } catch (error) {
            toast(error.message, { type: 'error' });
            return;
        }
        await this.moveFolder(folder, target);
    }

    async moveFolder(folder, target) {
        if (target === folder) return;
        if (target.toLowerCase().startsWith(`${folder.toLowerCase()}/`)) {
            toast("A folder can't go inside itself.", { type: 'error' });
            return;
        }
        const moves = folderMoves(
            this.files.map((f) => f.path),
            folder,
            target,
        );
        await this.moveFiles(moves, { folder: { from: folder, to: target } });
    }

    /**
     * Every rename and move ends here: checks for clashes, fixes [[links]] across the vault, saves
     * it all as one local change (pushed as one commit), and keeps the open view on the file.
     */
    async moveFiles(moves, { folder = null } = {}) {
        moves = moves.filter((m) => m.from !== m.to);
        if (!moves.length) return false;
        if (this.draftPath && moves.some((m) => m.from === this.draftPath)) this.keepDraft();
        if (this.editor) await this.editor.flush();
        await this.reloadFiles();
        // A PDF's highlights note (paper.pdf.annotations.md) moves with it.
        const asked = moves.length;
        moves = withSidecarMoves(moves, this.files);
        const leaving = new Set(moves.map((m) => m.from.toLowerCase()));
        const clash = moves.find((m) => this.exists(m.to) && !leaving.has(m.to.toLowerCase()));
        if (clash) {
            toast(`"${clash.to}" already exists.`, { type: 'error' });
            return false;
        }
        const map = new Map(moves.map((m) => [m.from, m.to]));
        const before = this.links;
        const after = new LinkIndex(this.files.map((f) => map.get(f.path) ?? f.path));
        const rewrites = [];
        for (const note of this.files) {
            if (note.kind !== 'note' || note.text == null) continue;
            const newPath = map.get(note.path) ?? note.path;
            const text = rewriteLinks(note.text, note.path, { before, after, moves: map, newPath });
            if (text !== null) rewrites.push({ path: newPath, text, others: !map.has(note.path) });
        }
        // An open editor is tied to the old path; reopen it at the new one.
        const editing = this.editor && map.has(this.editorPath) ? map.get(this.editorPath) : null;
        if (editing) {
            this.editor.save.cancel();
            this.editor = null;
            this.editorPath = null;
            this.editNext = editing;
        }
        await this.sync.moveLocal(
            moves,
            rewrites.map(({ path, text }) => ({ path, text })),
        );
        await this.reloadFiles();
        const route = parseRoute(location.hash);
        if (route.name === 'note' && map.has(route.path)) location.hash = noteHref(map.get(route.path));
        else if (
            folder &&
            route.name === 'folder' &&
            (route.path === folder.from || route.path.startsWith(`${folder.from}/`))
        )
            location.hash = folderHref(folder.to + route.path.slice(folder.from.length));
        else await this.route({ keepScroll: true });
        const fixed = rewrites.filter((r) => r.others).length;
        const links = fixed ? `updated links in ${fixed} note${fixed === 1 ? '' : 's'}` : '';
        const renamed = !folder && asked === 1 && parentOf(moves[0].from) === parentOf(moves[0].to);
        // A rename shows in the title; only say something if other notes changed too.
        if (renamed) {
            if (links) toast(`Renamed; ${links}.`, { type: 'success' });
            return true;
        }
        const what = folder
            ? `Moved "${folder.from.split('/').pop()}" (${moves.length} file${moves.length === 1 ? '' : 's'})`
            : `Moved to ${parentOf(moves[0].to) || 'the vault root'}`;
        toast(`${what}${links ? `, ${links}` : ''}.`, { type: 'success' });
        return true;
    }

    async deleteFile(path) {
        const ok = await confirmDialog(`Delete "${displayName(path)}"? It stays in the repo's git history.`, {
            confirmLabel: 'Delete',
            danger: true,
        });
        if (!ok) return;
        if (this.editorPath === path) {
            this.editor.save.cancel();
            this.editor = null;
            this.editorPath = null;
        }
        if (this.excalidrawPath === path) {
            this.excalidraw.unmount();
            this.excalidraw = null;
            this.excalidrawPath = null;
        }
        await this.sync.deleteLocal(path);
        await this.reloadFiles();
        location.hash = '#/';
    }

    // ------------------------------------------------------------ daily notes

    async dailySettings() {
        const saved = (await this.store.getMeta('settings')) || {};
        if (saved.dailyFormat)
            return {
                folder: saved.dailyFolder || '',
                format: saved.dailyFormat,
                template: saved.dailyTemplate || null,
            };
        let config = {};
        try {
            config = JSON.parse((await this.sync.text('.obsidian/daily-notes.json')) || '{}');
        } catch {
            config = {};
        }
        return detectDaily(
            this.files.map((f) => f.path),
            config,
        );
    }

    /** Today's daily note, created from the vault's template if it doesn't exist yet. */
    async ensureToday() {
        const settings = await this.dailySettings();
        const date = new Date();
        const path = dailyPath(date, settings);
        if (this.exists(path)) return { path, created: false };
        let text = '';
        if (settings.template) {
            const template = await this.sync.text(
                settings.template.endsWith('.md') ? settings.template : `${settings.template}.md`,
            );
            if (template != null)
                text = applyTemplate(template, { date, title: displayName(path), format: settings.format });
        }
        await this.sync.saveLocal(path, text);
        await this.reloadFiles();
        return { path, created: true };
    }

    async openToday() {
        const { path } = await this.ensureToday();
        this.editNext = path;
        this.focusEnd = true;
        location.hash = noteHref(path);
        if (parseRoute(location.hash).path === this.current?.path) this.route();
    }

    propertiesTable(data, path) {
        const entries = Object.entries(data).filter(
            ([key]) => !['tags', 'tag'].includes(key) && !key.startsWith('nosk-'),
        );
        if (!entries.length) return null;
        const value = (v) => {
            const items = Array.isArray(v) ? v : [v];
            return items.flatMap((item, i) => {
                const node = String(item).match(/^\[\[(.+)\]\]$/)
                    ? el('span', {
                          innerHTML: renderNote(String(item), { path, links: this.links }).html.replace(
                              /^<p>|<\/p>\s*$/g,
                              '',
                          ),
                      })
                    : document.createTextNode(String(item));
                return i ? [document.createTextNode(', '), node] : [node];
            });
        };
        return el(
            'dl',
            { className: 'kv properties' },
            ...entries.flatMap(([key, v]) => [el('dt', {}, key), el('dd', {}, ...value(v))]),
        );
    }

    scrollToFragment(body, fragment) {
        if (!fragment) return;
        const want = fragment.toLowerCase();
        const target = fragment.startsWith('^')
            ? (body
                  .querySelector(`[data-block-id="${CSS.escape(fragment.slice(1))}"]`)
                  ?.closest('p, li, blockquote, div') ?? null)
            : [...body.querySelectorAll('[data-heading]')].find((h) => h.dataset.heading === want);
        if (target) {
            target.scrollIntoView({ block: 'start' });
            target.classList.add('is-target');
        }
    }

    async showBacklinks(article, path, seq) {
        const hits = await this.search.backlinks(path);
        if (seq !== this.renderSeq || !hits.length) return;
        article.append(
            el(
                'section',
                { className: 'backlinks' },
                el('div', { className: 'eyebrow' }, `linked from ${hits.length}`),
                ...hits.map((hit) => el('a', { className: 'backlink', href: noteHref(hit.path) }, hit.name)),
            ),
        );
    }

    markShortcuts(root) {
        const mac = /Mac|iPhone|iPad/.test(navigator.platform || '');
        root.querySelectorAll('[data-kbd-mod]').forEach((kbd) => {
            kbd.textContent = kbd.textContent.replace('⌘', mac ? '⌘' : 'Ctrl+');
        });
    }

    // ------------------------------------------------------------ palettes & settings

    openSwitcher() {
        this.palette.open({
            anchor: $('main'),
            placeholder: 'Open a note…',
            sigil: '>',
            source: async (query) => {
                const files = query
                    ? await this.search.files(query)
                    : readRecent()
                          .map((path) => this.files.find((f) => f.path === path))
                          .filter(Boolean);
                return [
                    ...(this.graph?.commands(query) ?? []),
                    ...this.paperCommands(query),
                    ...this.templateCommands(query),
                    ...this.historyCommands(query),
                    ...this.captureCommands(query),
                    ...files.map((file) => ({
                        icon: file.kind === 'note' ? '·' : '◇',
                        label: displayName(file.path),
                        snippet: file.path.includes('/') ? file.path.slice(0, file.path.lastIndexOf('/')) : '',
                        kind: query ? '' : 'recent',
                        run: () => {
                            location.hash = noteHref(file.path);
                        },
                    })),
                ];
            },
        });
    }

    openSearch() {
        this.palette.open({
            anchor: $('main'),
            placeholder: 'Search all notes… (#tag to filter)',
            sigil: '?',
            debounceMs: 120,
            source: async (query) =>
                (await this.search.fullText(query)).map((result) => ({
                    // A hit inside a paper opens the PDF at its page.
                    icon: result.page ? '▤' : '·',
                    label: (result.page && this.papers?.titleOf(result.path)) || result.name,
                    snippet: result.page ? `p. ${result.page} · ${result.snippet}` : result.snippet,
                    run: () => {
                        location.hash = noteHref(result.path, result.page ? `page=${result.page}` : undefined);
                    },
                })),
        });
    }

    /** The vault section of Settings in the desktop app. */
    async localSettings(close, syncNow) {
        const git = this.connection.mode === 'git';
        const info = git ? await this.sync.api.git().catch(() => null) : null;
        const switchVault = el('button', { type: 'button', className: 'btn btn-ghost btn-sm' }, 'switch vault');
        switchVault.addEventListener('click', () => {
            close();
            this.switchVault();
        });
        const rescan = el('button', { type: 'button', className: 'btn btn-ghost btn-sm' }, 're-read the folder');
        rescan.addEventListener('click', () => {
            close();
            this.sync.pull({ force: true }).catch((error) => this.onSyncError(error));
        });
        const kv = [
            el('dt', {}, 'folder'),
            el('dd', {}, el('code', {}, this.connection.path)),
            el('dt', {}, 'mode'),
            el('dd', {}, git ? 'git repo (commits and syncs as you write)' : 'local folder'),
            el('dt', {}, 'files'),
            el('dd', {}, `${this.files.length}`),
        ];
        if (info) {
            kv.push(
                el('dt', {}, 'branch'),
                el('dd', {}, info.upstream ? `${info.branch} → ${info.upstream}` : `${info.branch} (no remote)`),
                el('dt', {}, 'status'),
                el(
                    'dd',
                    {},
                    [
                        info.dirty ? `${info.dirty} uncommitted` : 'all committed',
                        info.ahead ? `${info.ahead} to push` : '',
                        info.behind ? `${info.behind} to pull` : '',
                    ]
                        .filter(Boolean)
                        .join(' · '),
                ),
            );
        }
        return [
            el('dl', { className: 'kv' }, ...kv),
            el(
                'div',
                { className: 'modal__actions modal__actions--start' },
                ...(git ? [syncNow] : []),
                rescan,
                switchVault,
            ),
        ];
    }

    openSettings() {
        modal('Settings', async (body, close) => {
            const { owner, repo, branch, local } = this.connection;
            const pulledAt = await this.sync.pulledAt();
            const estimate = await navigator.storage?.estimate?.().catch(() => null);
            const themeButtons = ['system', 'dark', 'light'].map((value) => {
                const button = el(
                    'button',
                    { type: 'button', className: theme.get() === value ? 'is-active' : '' },
                    value,
                );
                button.addEventListener('click', () => {
                    theme.set(value);
                    themeButtons.forEach((b) => b.classList.toggle('is-active', b === button));
                    this.excalidraw?.setTheme(currentExcalidrawTheme());
                });
                return button;
            });
            const openInButtons = [
                ['edit', 'editing'],
                ['read', 'reading'],
            ].map(([value, label]) => {
                const button = el(
                    'button',
                    { type: 'button', className: (prefersReading() ? 'read' : 'edit') === value ? 'is-active' : '' },
                    label,
                );
                button.addEventListener('click', () => {
                    try {
                        localStorage.setItem(OPEN_IN_KEY, value);
                    } catch {
                        // Not remembered in private windows.
                    }
                    openInButtons.forEach((b) => b.classList.toggle('is-active', b === button));
                });
                return button;
            });
            const paletteButtons = PALETTES.map(({ id, label, swatch }) => {
                const button = el(
                    'button',
                    { type: 'button', className: theme.palette() === id ? 'is-active' : '' },
                    el('span', { className: 'theme-swatch', style: `--swatch: ${swatch}` }),
                    label,
                );
                button.addEventListener('click', () => {
                    theme.setPalette(id);
                    paletteButtons.forEach((b) => b.classList.toggle('is-active', b === button));
                });
                return button;
            });
            const syncNow = el('button', { type: 'button', className: 'btn btn-ghost btn-sm' }, 'sync now');
            syncNow.addEventListener('click', () =>
                this.sync.sync().then(
                    () => toast('Up to date', { type: 'success' }),
                    (error) => this.onSyncError(error),
                ),
            );
            // Daily notes: detected from the vault, adjustable here.
            const daily = await this.dailySettings();
            const folderInput = el('input', { value: daily.folder, placeholder: '(vault root)', spellcheck: false });
            const formatInput = el('input', { value: daily.format, placeholder: 'YYYY-MM-DD', spellcheck: false });
            const preview = el('p', { className: 'muted' });
            const showPreview = () => {
                const path = dailyPath(new Date(), {
                    folder: folderInput.value.trim(),
                    format: formatInput.value.trim() || 'YYYY-MM-DD',
                });
                preview.textContent = `Today: ${path}`;
            };
            folderInput.addEventListener('input', showPreview);
            formatInput.addEventListener('input', showPreview);
            showPreview();
            const saveDaily = el('button', { type: 'button', className: 'btn btn-ghost btn-sm' }, 'save');
            saveDaily.addEventListener('click', async () => {
                const settings = (await this.store.getMeta('settings')) || {};
                await this.store.setMeta('settings', {
                    ...settings,
                    dailyFolder: folderInput.value.trim().replace(/^\/+|\/+$/g, ''),
                    dailyFormat: formatInput.value.trim() || 'YYYY-MM-DD',
                    dailyTemplate: daily.template,
                });
                toast('Daily notes updated', { type: 'success' });
            });
            const redownload = el(
                'button',
                { type: 'button', className: 'btn btn-ghost btn-sm' },
                're-download everything',
            );
            redownload.addEventListener('click', async () => {
                close();
                await this.store.deleteMeta('head');
                this.sync.pull({ force: true }).catch((error) => this.onSyncError(error));
            });
            const token = el('button', { type: 'button', className: 'btn btn-ghost btn-sm' }, 'change token');
            token.addEventListener('click', () => {
                close();
                this.reconnect();
            });
            const disconnect = el(
                'button',
                { type: 'button', className: 'btn btn-danger btn-sm' },
                'disconnect this device',
            );
            disconnect.addEventListener('click', async () => {
                const unsynced = await this.sync.countPending();
                const warning = unsynced
                    ? ` ${unsynced} change${unsynced === 1 ? " hasn't" : "s haven't"} reached GitHub yet and will be lost.`
                    : ' Nothing on GitHub changes.';
                if (
                    !(await confirmDialog(`Remove the token and the downloaded vault from this device?${warning}`, {
                        confirmLabel: 'Disconnect',
                        danger: true,
                    }))
                )
                    return;
                close();
                this.sync.stop();
                this.papers?.stop();
                await this.store.clear();
                // What was read from the vault's PDFs is vault content too.
                await this.papers?.cache.clear().catch(() => {});
                this.connection = null;
                location.hash = '';
                this.showSetup();
            });
            const githubVault = () => [
                el(
                    'dl',
                    { className: 'kv' },
                    el('dt', {}, 'repo'),
                    el(
                        'dd',
                        {},
                        el(
                            'a',
                            {
                                href: `https://github.com/${owner}/${repo}`,
                                target: '_blank',
                                rel: 'noopener noreferrer',
                            },
                            `${owner}/${repo}`,
                        ),
                    ),
                    el('dt', {}, 'branch'),
                    el('dd', {}, branch),
                    el('dt', {}, 'files'),
                    el('dd', {}, `${this.files.length} on this device`),
                    el('dt', {}, 'synced'),
                    el('dd', {}, pulledAt ? formatRelativeTime(pulledAt) : 'never'),
                    estimate?.usage ? el('dt', {}, 'storage') : null,
                    estimate?.usage
                        ? el('dd', {}, `${(estimate.usage / 1024 / 1024).toFixed(1)} MB used by nosk in this browser`)
                        : null,
                ),
                el('div', { className: 'modal__actions modal__actions--start' }, syncNow, redownload, token),
            ];
            body.append(
                el('div', { className: 'section-label eyebrow' }, 'vault'),
                ...(local ? await this.localSettings(close, syncNow) : githubVault()),
                el('div', { className: 'section-label eyebrow' }, 'daily notes'),
                el(
                    'div',
                    { className: 'daily-settings' },
                    el('label', { className: 'field' }, el('span', { className: 'eyebrow' }, 'folder'), folderInput),
                    el(
                        'label',
                        { className: 'field' },
                        el('span', { className: 'eyebrow' }, 'name format'),
                        formatInput,
                    ),
                ),
                preview,
                el('div', { className: 'modal__actions modal__actions--start' }, saveDaily),
                ...(await papersSettings({ store: this.store, local })),
                ...(await templatesSettings({ store: this.store })),
                el('div', { className: 'section-label eyebrow' }, 'open notes in'),
                el('div', { className: 'segmented' }, ...openInButtons),
                el('div', { className: 'section-label eyebrow' }, 'theme'),
                el('div', { className: 'segmented' }, ...themeButtons),
                el('div', { className: 'section-label eyebrow' }, 'palette'),
                el('div', { className: 'segmented' }, ...paletteButtons),
                ...(local || isLocalApp() ? [] : phoneSettings(this.connection)),
                ...(local
                    ? []
                    : [
                          el('div', { className: 'section-label eyebrow' }, 'device'),
                          el(
                              'p',
                              { className: 'muted' },
                              'Disconnecting removes the token and the downloaded notes from this browser only.',
                          ),
                          el('div', { className: 'modal__actions modal__actions--start' }, disconnect),
                      ]),
            );
        });
    }
}

if (typeof window !== 'undefined' && document.getElementById('app')) {
    new VaultApp().start().catch((error) => {
        console.error(error);
        toast(`nosk failed to start: ${error.message}`, { type: 'error', timeout: 10_000 });
    });
}
