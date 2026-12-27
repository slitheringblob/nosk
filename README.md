# nosk

**Your markdown notes, on every device.**

nosk opens a folder of markdown notes straight from its GitHub repo, in any browser: laptop,
desktop or phone. Nothing to install, no subscription, no server. Your notes stay plain files in a
repo you own. If that folder is an Obsidian vault, Obsidian keeps working exactly as before.

![nosk showing a note with properties, a callout, tasks and code](docs/screenshot.png)

## What it does

- **Write anywhere.** Notes open ready to type, with light markdown highlighting, list
  continuation, `[[link]]` suggestions, auto-closing brackets and `**`, and a formatting bar on
  your phone. Paste a URL over text to make a link, or `Ctrl+click` a link to follow it. Add a
  line to today's note straight from the home screen, or long-press the installed app for
  shortcuts to Today and Capture. Create, rename and delete notes, drag files and folders around
  the sidebar (every link to them keeps working), and open today's note in the daily
  format your notes already use.
- **Safe to edit anywhere.** Changes are saved on your device instantly and committed to GitHub a
  few seconds later. If the same note changed somewhere else meanwhile, both edits are merged; if
  the same lines changed, yours are kept and the others are saved next to them. Nothing is lost.
- **Instant, and offline.** The first visit downloads your notes in seconds. After that it opens
  from your device and checks GitHub for changes with a single request. No signal? Keep reading
  and writing; edits sync when you're back.
- **Reads Obsidian's syntax too.** Wikilinks and aliases, embedded notes and images, callouts,
  tasks (including custom states), tags, highlights, math, code, properties and backlinks.
- **Read and annotate PDFs.** PDFs open in a reader with find, zoom and dark pages. Select text
  to highlight it or add a comment; every highlight is listed beside the pages. Link to a page
  with `[[paper.pdf#page=3]]`, or show it in a note with `![[paper.pdf#page=3]]`.
- **Keep a paper library.** nosk reads every PDF in the vault and works out the paper: title,
  authors, year, DOI or arXiv id, and abstract. Papers (`Alt+P`) lists them all. One click writes
  a literature note with those as properties, a citekey, and links to the PDF and its highlights;
  on the desktop, a PDF you drop into the folder gets its note by itself. Search covers the text
  of every paper, and a hit opens the PDF at its page.
- **Cite as you write.** Type `@` for a menu of your papers (by citekey, author or title) and get
  `[@vaswani2017attention]`. Reading view shows "(Vaswani et al., 2017)", linked to the paper's
  note, and ends the note with its References. Import a Zotero or Google Scholar `.bib`, export
  `references.bib` for LaTeX or pandoc.
- **Start from a template.** `Alt+T` makes a note from any note in `Templates/` (or the folder
  Obsidian's Templates plugin uses), filling in `{{title}}`, `{{date}}` and `{{time}}`; the editor's
  ⎘ button inserts one at the cursor and merges its properties into the note's. With no templates
  yet, nosk offers a starter set: research question, experiment, literature note, meeting, weekly
  review. A note made from a template links it (`nosk-template`), so the template's backlinks list
  every note made from it.
- **Query your notes.** A ` ```dataview ` (or ` ```query `) block is a live table, list or task
  list built from your notes' properties: `TABLE year, status FROM #paper WHERE status != "read"
  SORT year DESC`. It's Dataview's language, so the queries already in an Obsidian vault work.
  Results update as notes change, and ticking a task in the results ticks it in its note.
- **Analyse data.** A CSV or TSV opens as a table you can sort and filter, with a chart of any
  columns. A ` ```chart ` block draws a line, bar or scatter chart in a note, from a vault CSV
  or from data written in the block; `![[results.csv]]` shows a table. Charts redraw when the
  CSV changes, so a training run's log updates its note as it writes.
- **Go back in time.** `Alt+H` (or History in a file's menu) lists a note's earlier versions,
  shows what changed since each one, and restores any of them as a new edit. In git mode and on
  GitHub the versions are commits; in a local folder nosk keeps its own copy each time you save
  over a note (at most every 10 minutes, the newest 100), outside the vault.
- **Attach anything.** Paste or drop files on a note, or use the editor's ▣ button: images and
  CSV tables show inline, PDFs and other files become links, and a dropped paper joins Papers.
- **Capture the web (desktop).** `Alt+W` saves an article from a link as a markdown note in
  `Clippings/`, with its title, author, date, site and source as properties and the page's
  menus, sidebars and comments left out. Images stay links to the site.
- **Find anything.** Jump to a note with `⌘O`, search every word (in notes and papers) with `/`,
  filter by `#tag`.
- **See how it connects.** The graph view (`Alt+G`) draws every note and link, with tags,
  attachments and unresolved links if you want them; drag, zoom, pinch, search, click to open.
  `Alt+L` shows the open note's neighbourhood beside it. Thousands of notes stay smooth.
- **Your folders, as they are.** The sidebar mirrors the repo's folders, with a filter that
  matches as you type.
- **Private by design.** Your token stays in your browser and only ever talks to
  `api.github.com`. No accounts, no analytics, nothing in between.
- **Feels like an app on your phone.** Add it to your home screen and it opens full-screen.

<table>
  <tr>
    <td width="50%"><img src="docs/editing.png" alt="Editing a daily note in nosk, with markdown highlighting and [[link]] suggestions open"></td>
    <td width="50%"><img src="docs/search.png" alt="Full-text search across every note in nosk's purple theme"></td>
  </tr>
  <tr>
    <td align="center"><sub>Notes open ready to type, with highlighting and <code>[[link]]</code> suggestions</sub></td>
    <td align="center"><sub>Search every note, here in the purple theme</sub></td>
  </tr>
</table>

<p align="center"><img src="docs/phone.png" alt="nosk on a phone, editing a note" width="300"></p>

## PDF highlights are notes

Highlights and comments on `Papers/paper.pdf` are saved in `Papers/paper.pdf.annotations.md`, a
plain note next to it. (The name keeps the `.pdf`, so `[[paper.pdf]]` still means only the PDF.)
They sync like any note, show up in search and backlinks, read fine in Obsidian, and move with the
PDF when you rename it. Each highlight is a callout in the format the Obsidian PDF++ plugin uses,
so PDF++ draws them too:

```markdown
> [!PDF|yellow] [[paper.pdf#page=3&selection=4,0,6,12&color=yellow|p. 3]]
> > The quoted text.
>
> Your comment, in markdown.
```

`selection=` marks the passage (text items and character offsets on that page). If it no longer
fits the page, nosk finds the quote instead. Edit the note by hand as you like: everything else in
it is left alone, and a highlight nosk can't place is still listed, never lost.

## Papers

nosk reads each PDF once per device, with pdf.js in the background, and keeps what it found. The
core then works out what paper it is: the PDF's title if it's a real one (not "Microsoft Word -
final.docx"), otherwise the biggest text on page 1; authors from the PDF, or from the names under
the title; the year from the arXiv id, a copyright or "published" line, or the file's date; the
DOI or arXiv id; and the abstract. On the desktop every PDF is read. In the browser a PDF is read
when you open it, or all at once from Papers, so your phone doesn't download your whole library.

A literature note is a plain note, so it syncs, links, and shows in the graph like any other:

```markdown
---
title: "Attention Is All You Need"
authors:
  - "Ashish Vaswani"
  - "Noam Shazeer"
year: 2017
arxiv: "1706.03762"
citekey: vaswani2017attention
pdf: "[[Papers/attention.pdf]]"
status: unread
added: 2026-12-27
tags:
  - paper
---
```

…followed by a byline, links to the PDF and its highlights, the abstract, and a `## Notes`
heading for you. Citekeys follow Better BibTeX (`vaswani2017attention`) and stay unique in the
vault. A note counts as a paper's note when its `pdf` property links that PDF, so you can write
or rename them yourself.

Settings → papers picks the folder for these notes (next to each PDF by default) and whether new
PDFs get one by themselves. **Online lookups** (off by default) fill in clean titles, authors and
abstracts from Crossref or DataCite when a note is written; turning them on sends each paper's
DOI to that service, and nothing else ever leaves your device.

## Queries

Write a query in a ` ```dataview ` or ` ```query ` block; reading view (`Ctrl+E`) shows the answer.

```
TABLE year, status, rating AS "★" FROM #paper AND -#archived WHERE year >= 2018 SORT year DESC LIMIT 20
LIST FROM [[Transformers]]                      notes linking to Transformers
TASK FROM "Projects" WHERE !completed           open tasks, tickable
```

- **FROM** `#tag` (nested tags included), `"folder"`, `[[note]]` (notes linking to it),
  `outgoing([[note]])`, combined with `and`, `or`, `-`.
- **Fields:** properties, Dataview inline fields (`rating:: 4`, `[mood:: good]`), and `file.name`,
  `file.path`, `file.folder`, `file.link`, `file.tags`, `file.outlinks`, `file.inlinks`,
  `file.size`, `file.day`; in TASK queries `text`, `completed`, `status`, `line`.
- **WHERE / SORT** use `= != < > <= >=`, `and`, `or`, `!`, `+ - * /` and `contains`, `icontains`,
  `length`, `lower`, `upper`, `default`, `number`, `round`, `join`, `startswith`, `endswith`,
  `choice`, `date(today)`, `nonnull`.
- Not supported yet: `GROUP BY`, `FLATTEN`, `CALENDAR`, DataviewJS and inline `= ...` queries.

## Charts

````
```chart
file: "[[runs/results.csv]]"
type: line                  line, bar or scatter (default: line for a number x, else bar)
x: epoch                    a column name or number (default: the first column)
y: train_loss, val_loss     default: every number column
title: Loss by epoch
```
````

Leave out `file:` and write the CSV inside the block after a blank line. In the CSV viewer,
**copy as chart block** writes the block for the chart on screen. Lines and bars show up to 8
series, scatter up to 3; hover a point or bar for its value, and open **data** under a chart for
the numbers. Numbers like `1,234`, `12%` and `1e-3` are read as numbers.

## Citations

Citations use pandoc's syntax, so a draft written in nosk goes straight to pandoc or Quarto:

| You write | Reading view shows |
|---|---|
| `[@vaswani2017attention]` | (Vaswani et al., 2017) |
| `[see @vaswani2017attention, p. 3; @he2016deep]` | (see Vaswani et al., 2017, p. 3; He et al., 2016) |
| `@he2016deep showed` | He et al. (2016) showed |

A citekey is a literature note's `citekey` property. Each citation links to that note (whose
backlinks then list everywhere it's cited), and a note that cites ends with a **References** list,
APA style, with DOIs and arXiv ids as links. A key no note has is marked in red; a bare `@word` that
isn't a citekey (an email, an @handle) is left alone. In the editor, `@` opens a menu of your
papers: in running text it writes `[@key]`, inside brackets just the key. A quote copied from a PDF
ends with `[@key, p. 4]` when the paper has a note.

Papers → **import .bib** turns a BibTeX file (Zotero, Better BibTeX, Google Scholar, JabRef) into
literature notes, one per entry the vault doesn't have yet (matched by citekey, DOI or arXiv id). It
keeps the file's citekeys, decodes LaTeX (`{\"u}`, `\c{c}`, `--`), and links a PDF already in the
vault when Zotero's `file` field names it. **export .bib** writes every literature note to
`references.bib` at the top of the vault.

## On your desktop

nosk also runs as a desktop app on Linux: it opens a folder on your disk in its own window, with
no GitHub needed. Keep the folder local, or make it a git repo and nosk commits and syncs it as you
write. See [desktop/README.md](desktop/README.md).

```bash
sudo apt install ./nosk_0.1.0_amd64.deb     # or: desktop/install.sh, no root
nosk ~/notes
```

## Get started

1. Create a [fine-grained GitHub token](https://github.com/settings/personal-access-tokens/new)
   with access to **only your notes repo** and **Contents: Read and write**.
2. Open nosk in your browser.
3. Enter your notes repo (`you/your-notes`) under **vault repo** and paste the token. That's it.
4. On your phone, skip the typing: on the laptop open **Settings → another device → show QR
   code**, scan it with the phone's camera, check the repo name and tap **connect vault**. The
   code holds your token, so it asks first and hides itself after a minute. The token travels in
   the link's `#fragment`, which browsers never send to a server, and nosk wipes it from the
   address bar as soon as it reads it.

## What's next

The roadmap is built. Next is deciding whether the interface itself moves to Blood (its `ui.web`
renderer) once that handles text input well on phones; until then the screen is plain HTML and
JS on top of the Blood core.

## Run it yourself

nosk is a static site with no build step. Its logic lives in a [Blood](https://github.com/anomalyco/blood)
core (`core/`), compiled to `frontend/nosk.wasm` and committed with the site.

```bash
cd frontend && python3 -m http.server 3000   # open http://localhost:3000
cd frontend && npm install && npm test        # tests
cd core && blood test                         # the core's tests
cd frontend && npm run core                   # rebuild nosk.wasm after changing core/
cd desktop && blood test && blood build . --release -o build/nosk   # the desktop app
desktop/package.sh                            # .deb and tarball in desktop/dist/
```
