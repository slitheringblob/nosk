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
- **Find anything.** Jump to a note with `⌘O`, search every word with `/`, filter by `#tag`.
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

## Get started

1. Create a [fine-grained GitHub token](https://github.com/settings/personal-access-tokens/new)
   with access to **only your notes repo** and **Contents: Read and write**.
2. Open nosk in your browser.
3. Enter your notes repo (`you/your-notes`) under **vault repo** and paste the token. That's it.

## What's next

- **Templates**: start a note from your own templates folder.
- **History**: browse and restore any earlier version of a note from git.

## Run it yourself

nosk is a static site with no build step.

```bash
cd frontend && python3 -m http.server 3000   # open http://localhost:3000
cd frontend && npm install && npm test        # tests
```
