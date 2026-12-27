// Copies the browser builds of third-party libraries from node_modules into lib/.
// lib/ is committed so the app runs from any static file server without npm.
import { cpSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build, transform } from 'esbuild';
const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const modules = join(root, 'node_modules');
const lib = join(root, 'lib');

const files = [
    ['marked/marked.min.js', 'marked.min.js'],
    ['dompurify/dist/purify.min.js', 'purify.min.js'],
    ['@highlightjs/cdn-assets/highlight.min.js', 'highlight.min.js'],
    ['@highlightjs/cdn-assets/styles/github.min.css', 'highlight-github.min.css'],
    ['@highlightjs/cdn-assets/styles/github-dark.min.css', 'highlight-github-dark.min.css'],
    ['katex/dist/katex.min.js', 'katex/katex.min.js'],
    ['katex/dist/katex.min.css', 'katex/katex.min.css'],
    ['katex/dist/fonts', 'katex/fonts'],
    ['lz-string/libs/lz-string.min.js', 'lz-string.min.js'],
    ['@excalidraw/excalidraw/dist/prod/index.css', 'excalidraw/index.css'],
];

// Every supported browser loads woff2, so the larger fallback formats are dropped.
const dropFontExtensions = ['.ttf', '.woff'];

rmSync(lib, { recursive: true, force: true });
for (const [from, to] of files) {
    const target = join(lib, to);
    mkdirSync(dirname(target), { recursive: true });
    cpSync(join(modules, from), target, { recursive: true });
}
const fontDir = join(lib, 'katex/fonts');
for (const name of readdirSync(fontDir)) {
    if (dropFontExtensions.some((ext) => name.endsWith(ext))) rmSync(join(fontDir, name));
}

// Bundle @excalidraw/excalidraw + React into a lazy-loaded ESM module.
const excalidrawDir = join(lib, 'excalidraw');
mkdirSync(excalidrawDir, { recursive: true });
await build({
    entryPoints: [join(root, 'scripts/excalidraw-entry.js')],
    outfile: join(excalidrawDir, 'bundle.js'),
    bundle: true,
    format: 'esm',
    platform: 'browser',
    target: ['es2022'],
    minify: true,
    define: {
        'process.env.NODE_ENV': '"production"',
    },
    plugins: [
        {
            name: 'slim-excalidraw',
            setup(b) {
                // Mermaid-to-Excalidraw pulls in mermaid + cytoscape (~3.5 MB); skip it.
                b.onResolve({ filter: /^@excalidraw\/mermaid-to-excalidraw$/ }, () => ({
                    path: 'mermaid-stub',
                    namespace: 'stub',
                }));
                // Keep English locale only (other 50+ locale chunks add ~1.6 MB).
                b.onResolve({ filter: /^\.\/locales\/.*\.(js|json)$/ }, (args) =>
                    /\/en[.-]/.test(args.path) ? null : { path: 'empty-locale', namespace: 'stub' },
                );
                b.onLoad({ filter: /.*/, namespace: 'stub' }, (args) => ({
                    contents:
                        args.path === 'empty-locale'
                            ? 'export default {};'
                            : 'export const parseMermaidToExcalidraw = async () => { throw new Error("Mermaid import is not bundled"); };',
                }));
            },
        },
    ],
});

// Copy core Excalidraw fonts (omit 13 MB Xiaolai CJK subsets to keep the repo lean).
const excalidrawFontsSrc = join(modules, '@excalidraw/excalidraw/dist/prod/fonts');
const excalidrawFontsDst = join(excalidrawDir, 'fonts');
for (const family of readdirSync(excalidrawFontsSrc)) {
    if (family === 'Xiaolai') continue;
    cpSync(join(excalidrawFontsSrc, family), join(excalidrawFontsDst, family), { recursive: true });
}

// pdf.js (js/vault/pdf-view.js): the library, its worker, and the viewer component (continuous
// scrolling, text layer, find). The "legacy" build, which also runs on older Safari and Chrome
// (phones); the viewer ships unminified, so it's minified here. CMaps, the standard fonts, ICC
// profiles and the wasm image decoders are only fetched by PDFs that need them.
const pdfjsSrc = join(modules, 'pdfjs-dist');
const pdfjsDst = join(lib, 'pdfjs');
mkdirSync(pdfjsDst, { recursive: true });
for (const name of ['legacy/build/pdf.min.mjs', 'legacy/build/pdf.worker.min.mjs', 'LICENSE']) {
    cpSync(join(pdfjsSrc, name), join(pdfjsDst, name.split('/').pop()));
}
for (const dir of ['cmaps', 'standard_fonts', 'iccs', 'legacy/web/images']) {
    cpSync(join(pdfjsSrc, dir), join(pdfjsDst, dir.split('/').pop()), { recursive: true });
}
// The wasm decoders (JPEG 2000, JBIG2, colour profiles) and their licences; the no-wasm
// fallbacks and QuickJS (PDF scripting, which nosk leaves off) stay out.
mkdirSync(join(pdfjsDst, 'wasm'), { recursive: true });
for (const name of readdirSync(join(pdfjsSrc, 'wasm'))) {
    if (name.startsWith('quickjs') || name.includes('QUICKJS') || name.endsWith('.js')) continue;
    cpSync(join(pdfjsSrc, 'wasm', name), join(pdfjsDst, 'wasm', name));
}
const minified = async (path, loader) =>
    (await transform(readFileSync(join(pdfjsSrc, path), 'utf8'), { loader, minify: true, legalComments: 'inline' }))
        .code;
writeFileSync(join(pdfjsDst, 'pdf_viewer.min.mjs'), await minified('legacy/web/pdf_viewer.mjs', 'js'));
writeFileSync(join(pdfjsDst, 'pdf_viewer.css'), await minified('legacy/web/pdf_viewer.css', 'css'));

console.log(`Vendored ${files.length} entries + Excalidraw ESM bundle + pdf.js into lib/`);
