// Templates: notes in the templates folder (Settings, else Obsidian's templates.json, else
// "Templates"). The core fills in {{date}}, {{time}} and {{title}} and merges properties.

import { el } from '../utils.js';
import { toast } from '../ui.js';
import { templateInsert, templateNote, templateStarters } from './core.js';
import { displayName } from './links.js';

export const DEFAULT_FOLDER = 'Templates';

const trimSlashes = (path) => String(path || '').replace(/^\/+|\/+$/g, '');

/** Where templates live, and the date/time formats Obsidian's Templates plugin was set to. */
export async function templateConfig({ sync, store }) {
    const saved = (await store.getMeta('settings')) || {};
    let obsidian = {};
    try {
        obsidian = JSON.parse((await sync.text('.obsidian/templates.json')) || '{}');
    } catch {
        obsidian = {};
    }
    return {
        folder: trimSlashes(saved.templatesFolder || obsidian.folder || DEFAULT_FOLDER),
        dateFormat: obsidian.dateFormat || 'YYYY-MM-DD',
    };
}

/** The template notes in `folder`, sorted by name: [{ path, name }]. */
export function listTemplates(files, folder) {
    const prefix = `${trimSlashes(folder)}/`;
    return files
        .filter((f) => f.kind === 'note' && f.path.startsWith(prefix))
        .map((f) => ({ path: f.path, name: displayName(f.path) }))
        .sort((a, b) => a.name.localeCompare(b.name));
}

/** Write the starter templates into `folder` (skipping names already taken): the paths written. */
export async function addStarters({ sync, folder, exists }) {
    const written = [];
    for (const { name, text } of templateStarters()) {
        const path = `${trimSlashes(folder)}/${name}`;
        if (exists(path)) continue;
        await sync.saveLocal(path, text);
        written.push(path);
    }
    return written;
}

/** A new note's text from a template. */
export function noteFromTemplate(templateText, { templatePath, title, dateFormat, date = new Date() }) {
    return templateNote(templateText, {
        date,
        title,
        format: dateFormat,
        link: templatePath.replace(/\.md$/i, ''),
    });
}

/** The UTF-16 length of the first `bytes` UTF-8 bytes of `text`. */
function lengthOfBytes(text, bytes) {
    return new TextDecoder().decode(new TextEncoder().encode(text).subarray(0, bytes)).length;
}

/** Insert a template into an open editor at its cursor, merging properties into the header. */
export function insertIntoEditor(editor, templateText, { title, dateFormat, date = new Date() }) {
    const area = editor.textarea;
    const before = area.value;
    const { headerBytes, header, body } = templateInsert(before, templateText, { date, title, format: dateFormat });
    const oldHeader = lengthOfBytes(before, headerBytes);
    // Never inside the properties block: the body goes after it.
    let at = Math.max(area.selectionStart, oldHeader);
    // On a line with text, the template starts on the next line.
    const lineStart = before.lastIndexOf('\n', at - 1) + 1;
    const text = at > lineStart && before.slice(lineStart, at).trim() ? `\n${body}` : body;
    editor.replace(at, at, text);
    at += text.length;
    if (header !== before.slice(0, oldHeader)) {
        editor.replace(0, oldHeader, header, [at - oldHeader + header.length, at - oldHeader + header.length]);
    }
}

/** The Templates section of Settings. */
export async function templatesSettings({ store }) {
    const saved = (await store.getMeta('settings')) || {};
    const folder = el('input', { value: saved.templatesFolder || '', placeholder: DEFAULT_FOLDER, spellcheck: false });
    const save = el('button', { type: 'button', className: 'btn btn-ghost btn-sm' }, 'save');
    save.addEventListener('click', async () => {
        const settings = (await store.getMeta('settings')) || {};
        await store.setMeta('settings', { ...settings, templatesFolder: trimSlashes(folder.value) });
        toast('Template settings saved', { type: 'success' });
    });
    return [
        el('div', { className: 'section-label eyebrow' }, 'templates'),
        el('label', { className: 'field' }, el('span', { className: 'eyebrow' }, 'templates folder'), folder),
        el('div', { className: 'modal__actions modal__actions--start' }, save),
    ];
}
