// Markdown highlighting for the editor. The editor is a plain textarea with transparent text over
// a copy of the same text drawn in colour (see NoteEditor), so the output here must contain every
// character of the input exactly once, in order: only <span> wrappers are added. Anything that
// would change a character's width (font size, padding) is off limits; colour, weight and
// backgrounds are fine because the font is monospaced in every weight.

const escapeHtml = (value) => value.replace(/[&<>]/g, (c) => (c === '&' ? '&amp;' : c === '<' ? '&lt;' : '&gt;'));
const span = (cls, html) => `<span class="${cls}">${html}</span>`;

// Inline syntax, tried left to right. Each entry: a sticky regex and how to draw a match.
const INLINE = [
    // `code`
    [/(`+)(?!`)([^\n]*?[^`\n])\1(?!`)/y, (m) => span('md-code', escapeHtml(m[0]))],
    // %%comment%%
    [/%%[^\n]*?%%/y, (m) => span('md-comment', escapeHtml(m[0]))],
    // [[link]], ![[embed]]
    [
        /(!?\[\[)([^[\]\n]+?)(\]\])/y,
        (m) => span('md-mark', escapeHtml(m[1])) + span('md-link', escapeHtml(m[2])) + span('md-mark', m[3]),
    ],
    // [text](url), ![alt](url)
    [
        /(!?\[)([^\]\n]*)(\]\()((?:<[^>\n]*>|[^)\s]*)(?:\s+"[^"\n]*")?)(\))/y,
        (m, inline) =>
            span('md-mark', escapeHtml(m[1])) +
            span('md-link', inline(m[2])) +
            span('md-mark', escapeHtml(m[3])) +
            span('md-url', escapeHtml(m[4])) +
            span('md-mark', m[5]),
    ],
    // bare URL
    [/https?:\/\/[^\s<>()[\]]*[^\s<>()[\].,;:!?'"*_~]/y, (m) => span('md-url', escapeHtml(m[0]))],
    // **strong**, __strong__
    [
        /(\*\*|__)(?=\S)([^\n]*?\S)\1/y,
        (m, inline) => span('md-mark', m[1]) + span('md-strong', inline(m[2])) + span('md-mark', m[1]),
    ],
    // ==highlight==
    [
        /(==)(?=\S)([^\n]*?\S)==/y,
        (m, inline) => span('md-mark', m[1]) + span('md-hl', inline(m[2])) + span('md-mark', m[1]),
    ],
    // ~~strike~~
    [
        /(~~)(?=\S)([^\n]*?\S)~~/y,
        (m, inline) => span('md-mark', m[1]) + span('md-del', inline(m[2])) + span('md-mark', m[1]),
    ],
    // *em*, _em_ (underscores only at word edges, like Obsidian)
    [
        /(\*)(?=[^\s*])([^\n*]*?[^\s*])\*(?!\*)|(?<![\p{L}\p{N}])(_)(?=[^\s_])([^\n_]*?[^\s_])_(?![\p{L}\p{N}])/uy,
        (m, inline) => {
            const marker = m[1] || m[3];
            return span('md-mark', marker) + span('md-em', inline(m[2] ?? m[4])) + span('md-mark', marker);
        },
    ],
    // $math$
    [/\$(?=\S)[^$\n]*?\S\$/y, (m) => span('md-math', escapeHtml(m[0]))],
    // #tag (not inside words, not a number)
    [/(?<![\p{L}\p{N}_&/#])#(?=[\p{L}\p{N}_/-]*[\p{L}_/-])[\p{L}\p{N}_/-]+/uy, (m) => span('md-tag', escapeHtml(m[0]))],
    // ^block-id at the end of a line
    [/\s\^[A-Za-z0-9-]+$/y, (m) => span('md-comment', escapeHtml(m[0]))],
];
// Characters that can start one of the patterns above; everything else is copied straight through.
const STARTS = /[`%[!h*_=~$#\s]/;

/** Highlight inline markdown in one line (or part of one). */
export function highlightInline(text, depth = 0) {
    if (depth > 3) return escapeHtml(text);
    const inline = (inner) => highlightInline(inner, depth + 1);
    let out = '';
    let plain = '';
    let i = 0;
    while (i < text.length) {
        let hit = null;
        if (STARTS.test(text[i])) {
            for (const [regex, draw] of INLINE) {
                regex.lastIndex = i;
                const match = regex.exec(text);
                if (match && match[0]) {
                    hit = [match, draw];
                    break;
                }
            }
        }
        if (!hit) {
            plain += text[i];
            i += 1;
            continue;
        }
        const [match, draw] = hit;
        out += escapeHtml(plain) + draw(match, inline);
        plain = '';
        i += match[0].length;
    }
    return out + escapeHtml(plain);
}

const HEADING = /^(#{1,6})(\s+)(.*)$/;
const FENCE = /^(\s*)(`{3,}|~{3,})(.*)$/;
const RULE = /^\s{0,3}([-*_])(?:\s*\1){2,}\s*$/;
const QUOTE = /^((?:\s*>)+\s?)(.*)$/;
const CALLOUT = /^(\[!)([^\]\n]+)(\][+-]?)(.*)$/;
const LIST = /^(\s*)([-*+]|\d+[.)])(\s+)(\[([^\]])\](?=\s|$))?(.*)$/;

function highlightBody(line) {
    const quote = line.match(QUOTE);
    if (quote) {
        const callout = quote[2].match(CALLOUT);
        const rest = callout
            ? span('md-mark', callout[1]) +
              span('md-callout', escapeHtml(callout[2])) +
              span('md-mark', escapeHtml(callout[3])) +
              span('md-callout-title', highlightInline(callout[4]))
            : highlightBody(quote[2]);
        return span('md-mark', escapeHtml(quote[1])) + rest;
    }
    const heading = line.match(HEADING);
    if (heading) {
        const level = heading[1].length;
        return span(`md-h md-h${level}`, span('md-mark', heading[1] + heading[2]) + highlightInline(heading[3]));
    }
    if (RULE.test(line)) return span('md-mark', escapeHtml(line));
    const item = line.match(LIST);
    if (item) {
        const [, indent, marker, gap, box, state, rest] = item;
        const done = state !== undefined && state !== ' ';
        return (
            escapeHtml(indent) +
            span('md-list', escapeHtml(marker)) +
            gap +
            (box !== undefined ? span(done ? 'md-task md-task--done' : 'md-task', escapeHtml(box)) : '') +
            (done ? span('md-done', highlightInline(rest)) : highlightInline(rest))
        );
    }
    return highlightInline(line);
}

/** The whole note as highlighted HTML (same characters, wrapped in spans). */
export function highlightMarkdown(text) {
    const lines = String(text).split('\n');
    const out = [];
    let fence = null;
    let frontmatter = lines[0] === '---';
    for (let n = 0; n < lines.length; n += 1) {
        const line = lines[n];
        if (frontmatter) {
            if (n > 0 && (line === '---' || line === '...')) {
                frontmatter = false;
                out.push(span('md-mark', line));
            } else if (n === 0) out.push(span('md-mark', line));
            else {
                const key = line.match(/^([\w -]+)(:)(.*)$/);
                out.push(
                    key
                        ? span('md-key', escapeHtml(key[1])) +
                              span('md-mark', ':') +
                              span('md-meta', highlightInline(key[3]))
                        : span('md-meta', highlightInline(line)),
                );
            }
            continue;
        }
        const marker = line.match(FENCE);
        if (fence) {
            if (marker && marker[2][0] === fence[0] && marker[2].length >= fence.length && !marker[3].trim()) {
                fence = null;
                out.push(span('md-fence', escapeHtml(line)));
            } else out.push(span('md-code-block', escapeHtml(line)));
            continue;
        }
        if (marker) {
            fence = marker[2];
            out.push(span('md-fence', escapeHtml(line)));
            continue;
        }
        out.push(highlightBody(line));
    }
    return out.join('\n');
}
