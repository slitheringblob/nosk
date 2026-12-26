import { describe, expect, it } from 'vitest';
import { captureLine, newNoteFolder, parseRoute } from '../../js/vault/app.js';
import { NoteEditor, linkAt } from '../../js/vault/editor.js';
import { highlightInline, highlightMarkdown } from '../../js/vault/highlight.js';

/** What the highlighted HTML shows: tags removed, entities decoded. */
const shown = (html) => {
    const div = document.createElement('div');
    div.innerHTML = html;
    return div.textContent;
};

describe('editor highlighting', () => {
    const samples = [
        '',
        '\n',
        'plain words',
        '---\ntitle: Plan\ntags: [a, b]\n---\n# Heading\n',
        '## Sub **bold** and *em* and _em_ and ==hl== and ~~gone~~',
        '- [ ] open task [[Note#Heading|alias]]\n- [x] done task\n  1. numbered',
        '> [!tip] Callout title\n> body with `code` and $x^2$',
        '```js\nconst a = "<b>&amp;</b>";\n```\nafter',
        'link [text](Folder/My%20note.md "t") and ![img](<a b.png>) and https://x.dev/a?b=1.',
        '#tag #123 a#b (#nested/tag) %%hidden%% end ^block-1',
        '***x*** **unclosed *odd* `tick ** <tag> & stuff',
        'emoji 📅 2026-12-01 ✅ and CJK 中文 ==混合==',
        '\t- tab indented\n\n---\n',
    ];

    it('keeps every character, in order (the copy must line up with the textarea)', () => {
        for (const text of samples) expect(shown(highlightMarkdown(text))).toBe(text);
    });

    it('marks headings, tasks, links, tags, code and frontmatter', () => {
        const html = highlightMarkdown(samples[3] + samples[5] + '\n' + samples[7] + '\n' + samples[9]);
        expect(html).toContain('<span class="md-h md-h1">');
        expect(html).toContain('<span class="md-key">title</span>');
        expect(html).toContain('<span class="md-task">[ ]</span>');
        expect(html).toContain('<span class="md-task md-task--done">[x]</span>');
        expect(html).toContain('<span class="md-link">Note#Heading|alias</span>');
        expect(html).toContain('<span class="md-code-block">const a = "&lt;b&gt;&amp;amp;&lt;/b&gt;";</span>');
        expect(html).toContain('<span class="md-tag">#tag</span>');
        expect(html).toContain('<span class="md-tag">#nested/tag</span>');
        expect(html).not.toContain('#123</span>');
        expect(html).not.toMatch(/md-tag">#b/);
    });

    it('treats a URL fragment as part of the URL, not a tag', () => {
        expect(highlightInline('see https://x.dev/page#section now')).toContain(
            '<span class="md-url">https://x.dev/page#section</span>',
        );
    });
});

describe('typing helpers', () => {
    const setup = (text, start, end = start) => {
        const editor = new NoteEditor({ text, onChange: () => {}, saveDelay: 10_000 });
        document.body.append(editor.element);
        editor.textarea.setSelectionRange(start, end);
        return editor;
    };
    const type = (editor, data, inputType = 'insertText') => {
        const event = new InputEvent('beforeinput', { data, inputType, cancelable: true, bubbles: true });
        editor.textarea.dispatchEvent(event);
        // What the browser would do when nothing intercepted the keystroke.
        if (!event.defaultPrevented) {
            const { selectionStart: s, selectionEnd: e, value } = editor.textarea;
            if (inputType === 'insertText') {
                editor.textarea.value = value.slice(0, s) + data + value.slice(e);
                editor.textarea.setSelectionRange(s + 1, s + 1);
            } else if (inputType === 'deleteContentBackward' && s > 0) {
                editor.textarea.value = value.slice(0, s - 1) + value.slice(e);
                editor.textarea.setSelectionRange(s - 1, s - 1);
            }
        }
        return editor.textarea;
    };
    const caretText = (area) => `${area.value.slice(0, area.selectionStart)}|${area.value.slice(area.selectionEnd)}`;

    it('closes brackets, steps over closers, and removes an empty pair on backspace', () => {
        const editor = setup('see ', 4);
        type(editor, '(');
        expect(caretText(editor.textarea)).toBe('see (|)');
        type(editor, 'x');
        type(editor, ')');
        expect(caretText(editor.textarea)).toBe('see (x)|');
        const pair = setup('a ', 2);
        type(pair, '[');
        type(pair, '[');
        expect(caretText(pair.textarea)).toBe('a [[|]]');
        type(pair, '', 'deleteContentBackward');
        expect(caretText(pair.textarea)).toBe('a [|]');
    });

    it("doesn't close a bracket typed right before a word", () => {
        const editor = setup('word', 0);
        type(editor, '(');
        expect(caretText(editor.textarea)).toBe('(|word');
    });

    it('closes ** and steps over the closing pair', () => {
        const editor = setup('make ', 5);
        type(editor, '*');
        type(editor, '*');
        expect(caretText(editor.textarea)).toBe('make **|**');
        for (const ch of 'big') type(editor, ch);
        type(editor, '*');
        type(editor, '*');
        expect(caretText(editor.textarea)).toBe('make **big**|');
        const list = setup('', 0);
        type(list, '*');
        type(list, ' ');
        expect(list.textarea.value).toBe('* ');
    });

    it('wraps a selection instead of replacing it', () => {
        const editor = setup('a word here', 2, 6);
        type(editor, '*');
        expect(editor.textarea.value).toBe('a *word* here');
        const hl = setup('a word', 2, 6);
        type(hl, '=');
        expect(hl.textarea.value).toBe('a ==word==');
    });

    it('turns a pasted URL over selected text into a link, and Ctrl/⌘+K makes one', () => {
        const editor = setup('read this now', 5, 9);
        const paste = new Event('paste', { cancelable: true });
        paste.clipboardData = { getData: () => 'https://example.com/post' };
        editor.textarea.dispatchEvent(paste);
        expect(editor.textarea.value).toBe('read [this](https://example.com/post) now');
        const k = setup('docs', 0, 4);
        k.textarea.dispatchEvent(new KeyboardEvent('keydown', { key: 'k', ctrlKey: true, cancelable: true }));
        expect(caretText(k.textarea)).toBe('[docs](|)');
    });

    it('finds the link under the caret', () => {
        const text = 'see [[Plan#Goals|the plan]] or [site](https://x.dev) or https://y.dev/a.\nnext';
        expect(linkAt(text, 8)).toEqual({ wikilink: 'Plan#Goals|the plan' });
        expect(linkAt(text, 33)).toEqual({ href: 'https://x.dev' });
        expect(linkAt(text, 60)).toEqual({ href: 'https://y.dev/a' });
        expect(linkAt(text, 2)).toBeNull();
    });
});

describe('capture and new notes', () => {
    it('turns a captured line into a list item or a task', () => {
        expect(captureLine('call the bank')).toBe('- call the bank');
        expect(captureLine('[] call the bank')).toBe('- [ ] call the bank');
        expect(captureLine('[ ]call')).toBe('- [ ] call');
        expect(captureLine('- already a list item')).toBe('- already a list item');
        expect(captureLine('## A heading')).toBe('## A heading');
    });

    it("follows Obsidian's new-note location", () => {
        expect(newNoteFolder('Projects/Plan.md', {})).toBe('');
        expect(newNoteFolder('Projects/Plan.md', { newFileLocation: 'current' })).toBe('Projects');
        expect(newNoteFolder('Plan.md', { newFileLocation: 'folder', newFileFolderPath: '/Inbox/' })).toBe('Inbox');
    });

    it('routes the home-screen shortcuts', () => {
        expect(parseRoute('#/today')).toEqual({ name: 'today' });
        expect(parseRoute('#/capture')).toEqual({ name: 'capture' });
    });
});
