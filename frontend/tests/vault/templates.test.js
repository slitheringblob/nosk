import { describe, expect, it } from 'vitest';
import { NoteEditor } from '../../js/vault/editor.js';
import {
    addStarters,
    insertIntoEditor,
    listTemplates,
    noteFromTemplate,
    templateConfig,
} from '../../js/vault/templates.js';

const date = new Date(2026, 11, 27, 9, 5);

describe('templates', () => {
    it('reads the folder from Settings, then Obsidian, then the default', async () => {
        const store = (settings) => ({ getMeta: async () => settings });
        const sync = (json) => ({ text: async () => json });
        expect(
            await templateConfig({ store: store({ templatesFolder: '/T/' }), sync: sync('{"folder":"X"}') }),
        ).toEqual({
            folder: 'T',
            dateFormat: 'YYYY-MM-DD',
        });
        expect(
            await templateConfig({
                store: store({}),
                sync: sync('{"folder":"Meta/Templates","dateFormat":"DD.MM.YYYY"}'),
            }),
        ).toEqual({ folder: 'Meta/Templates', dateFormat: 'DD.MM.YYYY' });
        expect((await templateConfig({ store: store(null), sync: sync(null) })).folder).toBe('Templates');
    });

    it('lists the notes in the folder only', () => {
        const files = [
            { path: 'Templates/Meeting.md', kind: 'note' },
            { path: 'Templates/Experiment.md', kind: 'note' },
            { path: 'Templates/pic.png', kind: 'image' },
            { path: 'TemplatesOld/x.md', kind: 'note' },
        ];
        expect(listTemplates(files, 'Templates').map((t) => t.name)).toEqual(['Experiment', 'Meeting']);
    });

    it('makes a note: variables filled in, the template linked', () => {
        const text = noteFromTemplate('---\ntags: [meeting]\n---\n# {{title}} on {{date}}\n', {
            templatePath: 'Templates/Meeting.md',
            title: 'Standup',
            dateFormat: 'DD.MM.YYYY',
            date,
        });
        expect(text).toBe(
            '---\ntags: [meeting]\nnosk-template: "[[Templates/Meeting]]"\n---\n# Standup on 27.12.2026\n',
        );
    });

    it('adds the starter set, skipping names already taken', async () => {
        const saved = [];
        const written = await addStarters({
            sync: { saveLocal: async (path) => saved.push(path) },
            folder: 'Templates/',
            exists: (path) => path === 'Templates/Meeting.md',
        });
        expect(written).toHaveLength(4);
        expect(written).not.toContain('Templates/Meeting.md');
        expect(written).toContain('Templates/Research question.md');
    });

    it('inserts at the cursor, merges properties, and keeps the cursor out of the header', () => {
        const editor = new NoteEditor({ text: '---\ntags: [x]\n---\n# Plan\nmore', onChange: () => {} });
        document.body.append(editor.element);
        const area = editor.textarea;
        area.setSelectionRange(2, 2);
        insertIntoEditor(editor, '---\nstatus: open\ntags: [y]\n---\n- [ ] {{title}}\n', {
            title: 'Plan',
            dateFormat: '',
            date,
        });
        expect(area.value).toBe('---\ntags: [x]\nstatus: open\n---\n- [ ] Plan\n# Plan\nmore');
        editor.element.remove();
    });

    it('starts a template on a new line when the cursor is after text', () => {
        const editor = new NoteEditor({ text: 'notes here', onChange: () => {} });
        document.body.append(editor.element);
        editor.textarea.setSelectionRange(10, 10);
        insertIntoEditor(editor, '## {{date:D MMM}}\n', { title: 'x', dateFormat: '', date });
        expect(editor.textarea.value).toBe('notes here\n## 27 Dec\n');
        editor.element.remove();
    });
});
