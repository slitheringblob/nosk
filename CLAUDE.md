# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Project Overview

**nosk** is a task and notes management system designed to sync seamlessly across devices.

It is moving to a git-backed, serverless design: a static app (GitHub Pages) that reads and writes
an Obsidian vault in a GitHub repo. Its logic is being rewritten in Blood (`core/`, compiled to
`frontend/nosk.wasm`); `core/README.md` has the plan and what has moved so far. Read
`project_plan/GIT_BACKED_PLAN.md` first; milestone 1 (vault reading and editing) lives in
`frontend/index.html` + `frontend/js/vault/`. The Linux desktop app is `desktop/` (Blood; see
`desktop/README.md`). The earlier FastAPI + block-editor build is still
in `backend/` and `frontend/legacy.html`; its plan is `project_plan/PROJECT_PLAN.md` ("Status &
Revisions" section).

## Project Goals

- Create a system for managing tasks and notes
- Enable cross-device synchronization
- Provide a seamless user experience across platforms

## Development Setup

```bash
cd frontend && python -m http.server 3000                                 # vault app on :3000
cd frontend && npm test                                                   # vitest + jsdom
cd core && blood test                                                     # the Blood core's tests
cd core && blood check && blood lint                                      # Blood finish gate
cd frontend && npm run core                                               # rebuild nosk.wasm (needs wasm-ld / $BLOOD_WASM_LD)
cd desktop && blood test && blood check && blood lint                     # desktop app
cd desktop && blood build . --release -o build/nosk                       # then: build/nosk ~/notes --app-dir ../frontend
desktop/package.sh                                                        # .deb + tarball in desktop/dist/
# legacy server build:
cd backend && source venv/bin/activate && uvicorn app.main:app --reload   # API on :8000
cd backend && source venv/bin/activate && pytest                          # backend tests
cd backend && source venv/bin/activate && alembic upgrade head            # migrations
cd backend && source venv/bin/activate && black app tests alembic --line-length 100
# legacy app: same static server, open /legacy.html
cd frontend && npm run format                                             # prettier
cd frontend && npm run vendor                                             # refresh lib/ from node_modules
```

## Architecture: vault mode (`frontend/js/vault/`)

- **The Blood core decides; JS moves bytes.** `core/*.blood` holds links, merge, daily notes,
  frontmatter/tags, search and highlighting; `js/vault/core.js` loads `nosk.wasm` (top-level
  await) and wraps its exports. `links.js`, `merge.js`, `daily.js`, `search.js` and
  `highlight.js` are thin wrappers that keep their old interfaces, so the vitest suite checks
  the core. Port a module the same way: Blood with `*_tests.blood`, an export in
  `core/abi.blood`, a wrapper in `core.js`, then the JS module delegates. Rebuild and commit
  `nosk.wasm` after any `.blood` change. The core keeps a copy of the vault (`CoreVault`), which
  `VaultSearch` refreshes from the store after `invalidate()`. The CSP needs
  `'wasm-unsafe-eval'` for WebAssembly.
- **The repo is the source of truth.** `github.js` talks to api.github.com directly (CORS) with a
  fine-grained token stored in IndexedDB. Never add a server dependency.
- **Pull** (`sync.js`): branch head → if changed, recursive tree → download only blobs whose sha
  changed. Text comes ~50 files per GraphQL request (`blobTexts`); binaries download on first
  view (`blobUrl`) and are cached by sha. The head is recorded last so interrupted pulls resume.
  The decisions are core `sync.blood`: what is tracked and its kind (`kindOf`, `isTracked`),
  what a pull fetches (`planPull`), how a pending edit moves onto the pull (`rebaseEdit`, which
  merges with `merge3`), commit messages and conflict-copy names. `sync.js` does the IO.
- **Local edits** go to the `pending` store (`sync.saveLocal/deleteLocal/moveLocal`); the UI
  reads `sync.files()` / `sync.text()`, which overlay pending on GitHub's copy. Never write
  `files` directly: it must always mirror GitHub.
- **Writes** go through `GitHub.commit` (GraphQL `createCommitOnBranch`) with `expectedHead`; a
  moved branch is a 409 and nothing is written. `runPush` then pulls, rebases pending edits with
  `merge3` (overlaps: ours kept, theirs saved as a conflict copy) and retries. Never write with
  the contents API (no optimistic concurrency).
- **Moves** (rename, drag in the tree, Move to…, folder moves) all go through `app.moveFiles`,
  which rewrites `[[wikilinks]]` and `[markdown](links)` vault-wide (`rewriteLinks`, core
  `moves.blood`; a link is only changed when it no longer names the same file exactly) and
  saves everything with one `sync.moveLocal`. Moved binaries are pending rows with `blobSha`
  (no text); their bytes are sent as base64 at push. `movedFrom` only shapes the commit message.
- Pull, push and local edits run one at a time through `sync.exclusive()`; open editors flush
  via `sync.beforeSync` before each sync.
- **Editor** (`editor.js`): a plain textarea with transparent text over a highlighted copy
  (`highlight.js`). The two must lay out identically: any CSS that affects glyph positions goes
  on both selectors, and the highlighter may only wrap text in `<span>`s (colour/weight/style),
  never add or drop characters (tested in `writing.test.js`). Typing helpers use `beforeinput`
  so they work with phone keyboards; edits go through `replace()` to keep undo. The text
  decisions (list continuation, task/heading/list/indent transforms, the link under the caret)
  are core `editing.blood`; caret offsets cross as UTF-8 bytes (`linkAtLine`). The tree's order
  and filter are core too (`treeOrder`, `treeFilter`): `VaultTree` keeps the order it gets.
- **New notes** are created at once as `Untitled.md` and held out of pushes (`sync.hold`) until
  they get a name or text (`app.keepDraft`); left empty, they're deleted (`app.discardDraft`).
  Notes open in editing view; only focus the editor on a fine pointer or an explicit "write"
  action (today, new, capture), so phones don't pop the keyboard on every note.
- **Rendering** (core `render.blood`, `dom.blood`; `render.js`): three passes in the core.
  `protect` turns Obsidian syntax into placeholders (U+E000 n U+E001) outside fences and code
  spans, and adds a hard break to each line; Blood's `md` renders GFM with raw HTML; `rebuild`
  parses that HTML (`nosk.dom`) and writes it out again: allowlisted elements and attributes
  only, URLs checked (`scheme_of` ignores whitespace like browsers do), vault links and images
  resolved, ```chart/```query blocks filled, placeholders replaced (by their source text in code
  and attributes). Never emit text or attributes unescaped there. `renderNote` passes the
  `LinkIndex`'s vault and, through `useCoreVault()` (set in `app.js`), the notes' vault for
  citations and queries. `hydrate()` then adds images, embeds, callouts, math, highlighting.
  marked and DOMPurify are only loaded by `legacy.html`.
- **Papers** (`papers.js`, `papers-view.js`, core `papers.blood`): `PaperLibrary` reads each PDF
  with pdf.js (text per page, page-1 lines with font sizes) and caches the result in IndexedDB
  (`nosk-papers`, keyed by blob sha, else path + version; bump `READER` to read everything
  again). The core decides what paper it is (`readPaper`) and writes literature notes
  (`paperNote`); a note belongs to the PDF its `pdf` property links (`paperNotes`). Page text
  goes into the core vault (`setPaper`, pages joined by `\f`), so full-text hits carry a page.
  Desktop reads every PDF and notes new ones on `changed`; the browser reads on open or on
  request. Crossref/DataCite lookups are opt-in (`papersLookup`) and the only outside calls.
- **Citations** (core `cite.blood`, `bibtex.blood`): pandoc syntax. The core vault indexes each
  note's `citekey` property (first path wins) and resolves, formats (`citeAt`), lists
  (`citeRefs`) and suggests (`citeSuggest`) citations; citations are also `Cite` links, so
  backlinks and the graph see them. The core renderer formats them with the notes' vault
  (`useCoreVault()`) and appends a References section; `showFile` loads the core vault first when the
  note has an `@`. A bare `@word` is a citation only when a note has that citekey. BibTeX
  import/export is `importBibtex`/`bibtex` on `CoreVault`, driven from the Papers view.
- **Templates** (`templates.js`, core `templates.blood`): the folder is Settings →
  `templatesFolder`, else `.obsidian/templates.json`, else `Templates`. The core fills variables
  (`daily.apply_template`) and merges frontmatter (`templateNote`, `templateInsert`); a note made
  from a template gets `nosk-template: "[[path]]"`. Wikilinks in properties count as links
  (`vault.blood` `links_of`), so backlinks and the graph see them.
- **Queries** (core `query.blood`): Dataview's language (TABLE/LIST/TASK, FROM, WHERE, SORT,
  LIMIT). The core renderer runs ```dataview/```query blocks on the notes' vault
  (`useCoreVault()`); cells are markdown, rendered inline. A note with a query re-renders on any vault
  change (`showingQuery`), keeping reading view; ticking a TASK result rewrites that line of
  its note (`toggleQueryTask`, which re-checks the line first).
- **Data** (`data-view.js`, `css/data.css`, core `data.blood` on Blood's `csv` package): the
  core parses CSV (`csvTable`) and draws charts as SVG (`chartSvg`) with classes, not colours:
  series colours are `--chart-s1..8` in `data.css`, validated for both themes; keep their
  order. `render.js` turns ```chart blocks and `![[x.csv]]` into placeholders that `hydrate`
  fills (`hydrateData`); `showFile` opens .csv/.tsv in `showCsv`. Notes with charts re-render
  when a CSV changes (`showingData`).
- **History** (`history-view.js`; core `merge.line_diff`; desktop `history.blood`): both sync
  classes have `history(path)` and `versionText(version)`. GitHub: the commits API filtered by
  path, text by GraphQL `object(expression: "sha:path")`. Desktop git mode: `git log --follow`;
  folder mode: `Snapshots` taken before each `PUT /api/file`, stored under the data folder
  (`~/.local/share/nosk/history/<vault hash>/`), never in the vault. Restore is a normal save.
- **Web capture** (core `capture.blood`; desktop `fetch_page`): the desktop server fetches the
  page (`POST /api/capture`, outside the state lock; the client refuses private/loopback
  addresses), the core turns HTML into a note (`capturePage`: tolerant tokenizer, main content
  by paragraph score, class/id junk words, absolute URLs). The browser build can't fetch other
  sites (CORS), so the command is desktop-only (`sync.fetchPage`).
- **QR connect** (`connect-link.js`, core `qr.blood`): Settings → another device shows the
  connection as a QR code (byte mode, level M, dark on white) for a link whose fragment is
  `#connect&r=owner/repo&b=branch&t=token`. `start()` and the `hashchange` handler take it
  out of the address bar first (`takeConnectLink`, `history.replaceState`), then only fill in the
  connect form: a scanned link never connects or switches vaults by itself. Not shown on desktop.
- **CSP** in `index.html` forbids inline/eval scripts; keep scripts in files.
- **Deploy**: `frontend/scripts/collect-site.sh` copies an explicit file list (used by
  `.github/workflows/pages.yml` and the desktop packages); add new shell files there and to
  `sw.js` `SHELL` (bump its `VERSION` when the shell changes).

## Architecture: desktop app (`desktop/`)

- **Same app, different sync.** The Blood program serves `frontend/` plus a vault API on
  127.0.0.1 and opens a Chromium `--app` window. It injects `<meta name="nosk-desktop">` into
  `index.html`; `app.start()` then uses `LocalSync` (`js/vault/local.js`) instead of
  `VaultSync`. `LocalSync` keeps `VaultSync`'s interface (`files/text/entry/saveLocal/
  moveLocal/pull/push/hold`...), so the UI code is shared; when the UI needs sync internals, add
  a method to both rather than reaching into `this.store`. `this.github` is null on desktop.
- **The disk is the source of truth.** Saves are written through at once (atomic temp + rename);
  there is no pending store. `pull` asks `/api/changes?since=` (the server's change log, fed by
  its own writes and the inotify watcher) and ignores echoes of its own saves.
- **Modes:** `folder` (files only) and `git` (`git.blood`: commit all but held paths, fetch,
  merge, conflict copies like `merge3`'s, push with retries). Git runs synchronously inside the
  request, so a sync blocks other API calls until it's done.
- **Security:** API calls need the `nosk_key` cookie, `X-Nosk: 1`, a loopback `Host`, and a
  same-origin `Origin`/`Sec-Fetch-Site`. All vault paths go through `desk.paths.clean`; never
  touch the filesystem with an unchecked path. Raw files get `Content-Security-Policy: sandbox`
  (except PDFs, which Chrome won't render sandboxed).

## Architecture: legacy server build

- **Local-first**: the browser writes to IndexedDB (`js/storage.js`) and queues idempotent ops in
  an outbox. `js/sync-client.js` batches pushes (`/api/sync/push`), pulls by cursor
  (`/api/sync/pull`), and listens on `/api/sync/live` for change notifications and presence.
- **One mutation path on the server**: REST endpoints and sync push both call
  `app/services/{page,component}_service.py`, which bump `page.version` and append to
  `sync_operations` via `app/services/oplog.py`. Never write pages/components without going
  through these services, or other devices won't hear about it.
- **Conflicts are per entity**: an op conflicts only when another device changed the same block
  or page after the client's base version (`oplog.concurrent_change`).
- **Nesting**: `components.parent_id` + `slot`; `pages.component_ids` is the single flat order.
- **Data migrations**: a migration that changes existing rows (not just adds empty columns) must
  bump `DATA_EPOCH` in `app/services/sync_service.py`, or devices keep their stale local copies.
- **Components** (`frontend/js/components/`): each block subclasses `BaseComponent`, declares
  static metadata, and is registered in `registry.js`. Content schemas must match
  `backend/app/schemas/component_content.py` (unknown fields are rejected).
- **Conversions** are implemented twice and must stay in sync:
  `backend/app/services/conversion.py` and `frontend/js/component-converter.js`.
- **Design system**: terminal-style tokens in `frontend/css/main.css` (`:root` dark,
  `[data-theme="light"]`); monospace, square corners, amber accent.

## Key Implementation Areas

When developing features, focus on:

- **Data Model**: Task and note structures, relationships, metadata (timestamps, tags, categories)
- **Sync Engine**: Conflict resolution, versioning, offline queue management
- **Storage Layer**: Local persistence and sync state management
- **API/Protocol**: Communication format between devices and any backend services
