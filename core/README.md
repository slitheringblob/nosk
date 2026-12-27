# nosk core

nosk's logic, written in [Blood](https://github.com/anomalyco/blood) and compiled to WebAssembly
(`frontend/nosk.wasm`). The browser code only moves bytes in and out
(`frontend/js/vault/core.js`). The core holds every decision about a vault: how links resolve,
how edits merge, where daily notes go, what search finds, how the editor highlights, and how the
graph of notes is built and laid out, and what paper a PDF is.

| File | What it decides |
|---|---|
| `links.blood` | Obsidian link resolution (`[[Name]]`, `[[Folder/Name]]`, relative markdown links), outgoing links |
| `merge.blood` | Three-way line merge (yours wins on overlap) and git blob shas |
| `daily.blood` | Daily-note formats (moment tokens), detecting the vault's real format, templates |
| `note.blood` | Frontmatter (Obsidian properties) and tags |
| `vault.blood` | The core's copy of the vault, with its link index and per-note docs (links resolved once, kept across edits) |
| `search.blood` | Quick switcher, full-text search with snippets, tags, backlinks |
| `highlight.blood` | The editor's highlighted copy of a note (same characters, wrapped in spans) |
| `graph.blood` | The graph view's nodes and edges: notes, attachments, tags, unresolved links, folder and tag groups, a note's neighbourhood (Blood's `graph` package) |
| `layout.blood` | Force-directed layout: springs, Barnes–Hut repulsion, pinning for drags |
| `papers.blood` | Paper ingest: what paper a PDF is (title, authors, year, DOI, arXiv id, abstract) from its metadata and page-1 text, citekeys, literature notes, which note belongs to which PDF |
| `cite.blood` | Pandoc citations (`[see @key, p. 3; -@b]`, `@key`): finding them, resolving citekeys to notes, author-date formatting, the reference list, the `@` menu |
| `templates.blood` | Templates: filling in a template for a new note (with `nosk-template`), inserting one (properties merged), the starter set |
| `query.blood` | Dataview-style queries: lexer, parser, evaluator over properties, inline fields and `file.*`; TABLE, LIST and TASK answers |
| `data.blood` | CSV/TSV tables (Blood's `csv` package), number detection, ```chart specs, SVG line/bar/scatter charts |
| `qr.blood` | QR codes (byte mode, level M, versions 1-40) as SVG, for moving a GitHub connection to a phone |
| `sync.blood` | GitHub sync decisions: tracked files and kinds, what a pull fetches, rebasing pending edits (with `merge3`), commit messages, conflict-copy names |
| `moves.blood` | Fixing `[[links]]` and markdown links after files move |
| `render.blood` | Notes to safe HTML: Obsidian syntax protected, Blood's `md` for GFM, a sanitizing rebuild with links, embeds, citations, queries and charts resolved |
| `dom.blood` | A tolerant HTML tree (used by capture and by the renderer's rebuild) |
| `capture.blood` | Web capture: tolerant HTML tokenizer and tree, main-content pick, HTML to markdown, page properties, URL resolution |
| `editing.blood` | Editor decisions (list continuation, line transforms, link under the caret) and the tree's natural order and filter |
| `bibtex.blood` | BibTeX in and out: parsing (macros, `#`, months), LaTeX to Unicode, names, import as literature notes (deduped), export |
| `abi.blood` | The WebAssembly exports `core.js` calls |

## Build and test

Install Blood (`blood --version` should print 0.0.25 or later), plus `wasm-ld` from LLVM's `lld`.
Point `BLOOD_WASM_LD` at `wasm-ld` if it isn't on `PATH`.

```bash
cd core && blood test                       # the core's own tests
cd core && blood check && blood lint        # before committing
cd frontend && npm run core                 # rebuild frontend/nosk.wasm
cd frontend && npm test                     # the app's tests, now running on the core
```

`frontend/nosk.wasm` is committed, so the site still deploys without a build step. Rebuild and
commit it whenever a `.blood` file changes.

## The rewrite

The app moves into Blood one module at a time. The JS module keeps its interface and becomes a
wrapper, and the existing frontend tests check that nothing changed. Before each JS original was
replaced, its Blood port was run against it on the repo's markdown plus 20,000 generated strings
(highlighter, outgoing links, date formats), with byte-identical results.

Measured in Node against the JS originals:

- **Editor highlighting:** 4.5x faster (a 200 KB note: 15 ms in JS, 3.4 ms in the core). This
  runs on every keystroke.
- **Link resolution:** 1.5x faster over 5,000 files.
- **Merging:** the JS gave up on notes past about 2,000 changed lines and kept your whole version.
  The core matches lines with Blood's `diff` package at any size, so the other device's edits
  still merge.
- **Graph** (5,000 notes, 20,000 links): the whole graph in one call, 5–7 ms (after an edit about
  6 ms). Backlinks went from 258 ms to 0.3 ms: links are resolved once per note and kept until
  the set of paths changes. The layout runs about 4 ms a tick against 5 ms for the same
  algorithm in JS (V8), so it settles in about 0.9 s; the app runs it in a worker.
- **Papers:** a 53-page paper is read in about 0.5 s (pdf.js, in its worker); working out what
  paper it is takes the core under 3 ms.

Done:

1. Links, merge, daily notes, frontmatter and tags, search (notes and the text of papers, with
   page numbers), highlighting, the graph view, paper ingest, citations and BibTeX, templates,
   queries, CSV and charts, history diffs, web capture, QR codes.
2. **Rendering:** markdown to HTML with Blood's `md` package plus nosk's Obsidian extensions,
   rebuilt from an allowlist. marked and DOMPurify are gone.
3. **Tree and editor:** tree order and filter, list continuation, task/heading/list/indent
   transforms, the link under the caret.
4. **Sync planning:** what a pull fetches, rebasing pending edits with `merge3`, conflict-copy
   names, commit messages, rewriting links on moves. JS keeps only `fetch` and IndexedDB.

Next:

5. **Shell:** keep a thin DOM host, or move the UI to Blood's `ui.web` once its text input works
   well on phones. `displayName` and `parseLinkTarget` stay in JS for the tree's and hydrate's
   hot loops; they move if the shell does.

The desktop app (`desktop/`) is Blood too: a native program that serves this same app and a file
API for a vault on disk, in local-folder or git mode. See `desktop/README.md`.
