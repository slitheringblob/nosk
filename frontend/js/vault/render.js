// Obsidian-flavoured markdown to HTML. The Blood core renders it (core/render.blood: Blood's md
// plus [[wikilinks]], ![[embeds]], #tags, ==highlights==, %%comments%%, $math$, citations and
// query blocks, then a sanitizing rebuild); renderNote() returns that HTML. hydrate() then fills
// in what needs the DOM or the vault (images, embedded notes, callouts, math, code highlighting).
import { highlightCode, renderMath } from '../markdown.js';
import { renderMarkdown } from './core.js';
import { isExcalidrawFile, renderExcalidrawSvg } from './excalidraw.js';
import { displayName } from './links.js';
import { hydratePdfEmbed } from './pdf-embed.js';
import { hydrateData } from './data-view.js';

/** Hash route of a vault file, optionally scrolled to a heading or block. */
export function noteHref(path, fragment) {
    return `#/n/${encodeURIComponent(path)}${fragment ? `?h=${encodeURIComponent(fragment)}` : ''}`;
}

// ---------------------------------------------------------------- frontmatter

const unquote = (value) => {
    const v = value.trim();
    return /^(['"]).*\1$/.test(v) ? v.slice(1, -1) : v;
};

/** Just enough YAML for Obsidian properties: scalars, inline [lists] and "- item" lists. */
export function parseFrontmatter(source) {
    const data = {};
    let listKey = null;
    for (const line of source.split(/\r?\n/)) {
        if (!line.trim() || line.trim().startsWith('#')) continue;
        const item = line.match(/^\s+-\s*(.*)$/) || (listKey && line.match(/^-\s*(.*)$/));
        if (item && listKey) {
            data[listKey].push(unquote(item[1]));
            continue;
        }
        const pair = line.match(/^([^\s:][^:]*):\s*(.*)$/);
        if (!pair) {
            listKey = null;
            continue;
        }
        const key = pair[1].trim();
        const value = pair[2].trim();
        if (!value) {
            data[key] = [];
            listKey = key;
        } else if (value.startsWith('[') && value.endsWith(']')) {
            data[key] = value.slice(1, -1).split(',').map(unquote).filter(Boolean);
            listKey = null;
        } else {
            data[key] = unquote(value);
            listKey = null;
        }
    }
    for (const [key, value] of Object.entries(data)) if (Array.isArray(value) && !value.length) data[key] = '';
    return data;
}

/** { data, body } with the leading `---` block split off. */
export function splitFrontmatter(text) {
    const match = String(text ?? '').match(/^---\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/);
    if (!match) return { data: {}, body: String(text ?? ''), hasFrontmatter: false };
    return { data: parseFrontmatter(match[1]), body: text.slice(match[0].length), hasFrontmatter: true };
}

const TAG_RE = /(?:^|[\s(])#([\p{L}\p{N}_\-/]*[\p{L}_\-/][\p{L}\p{N}_\-/]*)/gu;

/** Tags from frontmatter (`tags`/`tag`) and #tags in the body, outside code. */
export function noteTags(text) {
    const { data, body } = splitFrontmatter(text);
    const tags = new Set();
    for (const key of ['tags', 'tag']) {
        const value = data[key];
        const list = Array.isArray(value) ? value : String(value || '').split(/[,\s]+/);
        list.map((t) => t.replace(/^#/, '').trim()).forEach((t) => t && tags.add(t));
    }
    const prose = body.replace(/```[\s\S]*?```/g, '').replace(/`[^`\n]*`/g, '');
    for (const match of prose.matchAll(TAG_RE)) tags.add(match[1]);
    return [...tags];
}

// ---------------------------------------------------------------- rendering

/**
 * The vault of notes citations and query blocks read (a CoreVault getter; the app sets it), or
 * null: then [@key] stays text and query blocks show as code.
 */
let notesVault = null;
export function useCoreVault(get) {
    notesVault = get;
}

/** True when a note has a query block (it then needs the core vault, and re-renders on changes). */
export const hasQuery = (text) => /^\s*(```|~~~)\s*(dataview|query)\b/im.test(String(text || ''));

/**
 * Parse Obsidian image alias/alt text for optional trailing `|width` or `|widthxheight`:
 *   "200"           → { alt: '', width: '200', height: null }
 *   "200x100"       → { alt: '', width: '200', height: '100' }
 *   "caption|200"   → { alt: 'caption', width: '200', height: null }
 *   "caption"       → { alt: 'caption', width: null, height: null }
 */
export function parseImageAlias(raw) {
    const value = String(raw || '').trim();
    if (!value) return { alt: '', width: null, height: null };
    const parts = value.split('|').map((p) => p.trim());
    const last = parts[parts.length - 1];
    const size = last.match(/^(\d+)(?:x(\d+))?$/);
    if (size) {
        return {
            alt: parts.slice(0, -1).join(' | '),
            width: size[1],
            height: size[2] || null,
        };
    }
    return { alt: value, width: null, height: null };
}

const today = () => {
    const d = new Date();
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
};

/**
 * Render a note's markdown. Returns { html, data, body }; html is safe to assign to innerHTML.
 * A note that cites works ends with their reference list, unless `references` is false.
 */
export function renderNote(text, { path = '', links = null, references = true } = {}) {
    const { data, body } = splitFrontmatter(text);
    const { html } = renderMarkdown(body, {
        path,
        links: links?.vault ?? null,
        data: notesVault?.() ?? null,
        references,
        today: today(),
    });
    return { html, data, body };
}

/** The part of a note under one heading (for ![[Note#Heading]]), or the whole body. */
export function sectionOf(body, fragment) {
    if (!fragment || fragment.startsWith('^')) return body;
    const lines = body.split('\n');
    const want = fragment.trim().toLowerCase();
    const start = lines.findIndex((line) => {
        const match = line.match(/^(#{1,6})\s+(.*?)\s*#*$/);
        return match && match[2].trim().toLowerCase() === want;
    });
    if (start < 0) return body;
    const level = lines[start].match(/^#+/)[0].length;
    let end = lines.length;
    for (let i = start + 1; i < lines.length; i += 1) {
        const match = lines[i].match(/^(#{1,6})\s/);
        if (match && match[1].length <= level) {
            end = i;
            break;
        }
    }
    return lines.slice(start, end).join('\n');
}

// ---------------------------------------------------------------- hydrate

const CALLOUT_COLORS = {
    note: 'blue',
    info: 'blue',
    todo: 'blue',
    abstract: 'cyan',
    summary: 'cyan',
    tldr: 'cyan',
    tip: 'cyan',
    hint: 'cyan',
    important: 'cyan',
    success: 'green',
    check: 'green',
    done: 'green',
    question: 'amber',
    help: 'amber',
    faq: 'amber',
    warning: 'amber',
    caution: 'amber',
    attention: 'amber',
    failure: 'rose',
    fail: 'rose',
    missing: 'rose',
    danger: 'rose',
    error: 'rose',
    bug: 'rose',
    example: 'violet',
    quote: 'muted',
    cite: 'muted',
};

/** > [!type]± Title  →  a styled (optionally foldable) callout box. */
function upgradeCallouts(root) {
    for (const quote of [...root.querySelectorAll('blockquote')]) {
        const first = quote.firstElementChild;
        const lead = first?.tagName === 'P' ? first.firstChild : null;
        // [!type], [!type|metadata] (Obsidian passes the metadata on to CSS), then + or - to fold.
        const match =
            lead?.nodeType === Node.TEXT_NODE
                ? lead.textContent.match(/^\[!([\w-]+)(?:\|([^\]]*))?\]([+-]?)[ \t]*/)
                : null;
        if (!match) continue;
        const type = match[1].toLowerCase();
        const fold = match[3];
        lead.textContent = lead.textContent.slice(match[0].length);
        const title = document.createElement(fold ? 'summary' : 'div');
        title.className = 'callout__title';
        // The title is everything on the first line, up to the first line break.
        while (first.firstChild && first.firstChild.nodeName !== 'BR') title.append(first.firstChild);
        if (first.firstChild?.nodeName === 'BR') first.firstChild.remove();
        if (first.firstChild?.nodeType === Node.TEXT_NODE)
            first.firstChild.textContent = first.firstChild.textContent.replace(/^\n/, '');
        if (!title.textContent.trim()) title.textContent = type[0].toUpperCase() + type.slice(1);
        if (!first.childNodes.length || !first.textContent.trim()) first.remove();
        const box = document.createElement(fold ? 'details' : 'div');
        box.className = 'callout';
        box.dataset.callout = type;
        if (match[2]?.trim()) box.dataset.calloutMetadata = match[2].trim();
        box.dataset.color = CALLOUT_COLORS[type] || 'blue';
        if (fold === '+') box.open = true;
        const content = document.createElement('div');
        content.className = 'callout__content';
        content.append(...quote.childNodes);
        box.append(title, content);
        quote.replaceWith(box);
    }
}

/** GFM tasks get a class; Obsidian's extra states ([/], [-], [>] ...) are shown as markers. */
function upgradeTasks(root) {
    root.querySelectorAll('li').forEach((item) => {
        const box = item.querySelector(':scope > input[type="checkbox"], :scope > p > input[type="checkbox"]');
        if (box) {
            item.classList.add('task');
            if (box.checked) item.classList.add('is-done');
            item.closest('ul, ol')?.classList.add('task-list');
            return;
        }
        const lead =
            item.firstChild?.nodeType === Node.TEXT_NODE
                ? item.firstChild
                : item.querySelector(':scope > p')?.firstChild;
        const match = lead?.nodeType === Node.TEXT_NODE && lead.textContent.match(/^\[([^\]\s])\]\s/);
        if (!match) return;
        lead.textContent = lead.textContent.slice(match[0].length);
        item.classList.add(
            'task',
            `task--${{ '/': 'doing', '-': 'cancelled', '>': 'deferred', '!': 'important', '?': 'question' }[match[1]] || 'other'}`,
        );
        item.prepend(
            Object.assign(document.createElement('span'), { className: 'task__marker', textContent: `[${match[1]}]` }),
        );
        item.closest('ul, ol')?.classList.add('task-list');
    });
}

function decorateCode(root) {
    root.querySelectorAll('pre > code').forEach((code) => {
        const lang = [...code.classList].find((c) => c.startsWith('language-'))?.slice(9) || '';
        const pre = code.parentElement;
        if (lang) pre.dataset.lang = lang;
        if (lang === 'dataview' || lang === 'dataviewjs' || lang === 'tasks' || lang === 'query') {
            pre.classList.add('is-query');
            pre.dataset.lang = `${lang} · runs in Obsidian`;
            return;
        }
        if (lang === 'mermaid') return;
        highlightCode(code, lang);
    });
}

/** Fill in images, embeds, Excalidraw drawings, math and code highlighting for rendered note HTML inside `root`. */
export async function hydrate(root, { path, links, sync, depth = 0, excalidrawRuntime = null } = {}) {
    upgradeCallouts(root);
    upgradeTasks(root);
    decorateCode(root);
    root.querySelectorAll('.math-inline, .math-block').forEach((node) => {
        renderMath(node, node.dataset.tex, node.classList.contains('math-block'));
    });
    root.querySelectorAll('h1, h2, h3, h4, h5, h6').forEach((heading) => {
        heading.dataset.heading = heading.textContent.trim().toLowerCase();
    });
    const jobs = [];

    const hydrateExcalidrawBox = (box, target) => {
        const label = displayName(target).replace(/\.excalidraw$/i, '');
        const header = Object.assign(document.createElement('a'), {
            className: 'excalidraw-embed__title',
            href: noteHref(target),
            textContent: `✎ ${label}`,
        });
        const stage = Object.assign(document.createElement('div'), {
            className: 'excalidraw-embed__stage',
            textContent: 'rendering diagram…',
        });
        if (box.dataset.width) stage.style.maxWidth = `${box.dataset.width}px`;
        if (box.dataset.height) stage.style.maxHeight = `${box.dataset.height}px`;
        box.replaceChildren(header, stage);
        if (depth >= 2 || target === path) {
            stage.textContent = '';
            return;
        }
        jobs.push(
            (async () => {
                const text = await sync?.text(target);
                if (text == null) {
                    stage.classList.add('is-missing');
                    stage.textContent = "Drawing hasn't been downloaded yet. It will load when you're online.";
                    return;
                }
                const { svg } = await renderExcalidrawSvg(text, {
                    path: target,
                    links,
                    sync,
                    runtime: excalidrawRuntime,
                });
                stage.replaceChildren(svg);
            })().catch((error) => {
                stage.classList.add('is-missing');
                stage.textContent = `Couldn't render Excalidraw drawing (${error?.message || 'error'}).`;
            }),
        );
    };

    root.querySelectorAll('img[data-vault-src]').forEach((img) => {
        jobs.push(
            (sync ? sync.blobUrl(img.dataset.vaultSrc) : Promise.resolve(null))
                .then((url) => {
                    if (url) img.src = url;
                    else throw new Error('missing');
                })
                .catch(() => {
                    img.classList.add('is-missing');
                    img.alt = `${img.alt || 'image'} (not downloaded yet; it loads when you're online)`;
                }),
        );
    });

    root.querySelectorAll('.excalidraw-embed[data-excalidraw]').forEach((box) => {
        hydrateExcalidrawBox(box, box.dataset.excalidraw);
    });

    // ```chart blocks and ![[data.csv]] embeds: the core parses the CSV and draws the SVG.
    jobs.push(hydrateData(root, { path, links, sync, noteHref }));

    // ![[paper.pdf#page=3]]: drawn when it scrolls into view, so the note doesn't wait for it.
    root.querySelectorAll('.pdf-embed[data-pdf]').forEach((box) => hydratePdfEmbed(box, { sync, noteHref }));

    root.querySelectorAll('.note-embed[data-embed]').forEach((box) => {
        const target = box.dataset.embed;
        const header = Object.assign(document.createElement('a'), {
            className: 'note-embed__title',
            href: noteHref(target, box.dataset.fragment || null),
            textContent: `⧉ ${displayName(target)}${box.dataset.fragment ? ` › ${box.dataset.fragment}` : ''}`,
        });
        box.append(header);
        if (depth >= 2 || target === path) return;
        jobs.push(
            (async () => {
                const text = await sync?.text(target);
                if (text == null) return;
                // Notes with `excalidraw-plugin: parsed` frontmatter (even without `.excalidraw.md` suffix)
                // render as diagrams instead of dumping raw compressed JSON.
                if (isExcalidrawFile(target, text)) {
                    box.className = 'excalidraw-embed';
                    box.dataset.excalidraw = target;
                    hydrateExcalidrawBox(box, target);
                    return;
                }
                const { body } = splitFrontmatter(text);
                const section = sectionOf(body, box.dataset.fragment);
                const content = document.createElement('div');
                content.className = 'note-embed__body rendered';
                content.innerHTML = renderNote(section, { path: target, links, references: false }).html;
                box.append(content);
                await hydrate(content, { path: target, links, sync, depth: depth + 1, excalidrawRuntime });
            })().catch(() => {}),
        );
    });
    await Promise.all(jobs);
}
