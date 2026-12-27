# nosk desktop

nosk as a desktop app for Linux. It opens a vault on your disk in its own window, with the same
app you get in the browser. Built for Ubuntu (22.04 or newer, x86_64).

## Install

From a release, either:

```bash
sudo apt install ./nosk_0.1.0_amd64.deb
```

or, without root (installs into `~/.local`):

```bash
tar xf nosk-0.1.0-linux-x86_64.tar.gz && nosk-0.1.0/install.sh
```

Then open **nosk** from your applications, or run `nosk ~/notes`.

nosk shows its window in a Chromium-family browser it finds on the machine (Chromium, Google
Chrome, Edge, Brave or Vivaldi), in app mode and with its own profile: no tabs or address bar,
and nothing shared with your everyday browsing. Git mode needs `git`.

To build the packages yourself you need [Blood](https://github.com/anomalyco/blood) and
`dpkg-deb`:

```bash
desktop/package.sh     # desktop/dist/nosk_VERSION_amd64.deb and nosk-VERSION-linux-x86_64.tar.gz
desktop/install.sh     # or build and install for this user straight from the checkout
```

## Vaults

A vault is a folder of markdown notes (an Obsidian vault works as is). Each one opens in one of
two modes, picked when you open it:

- **Local folder.** nosk reads and writes the files directly. Nothing leaves the machine. Edits
  made by other programs (Obsidian, vim, a sync tool) show up within a second.
- **Git repo.** The same, and nosk also commits your edits and syncs with the repo's remote a few
  seconds after you stop typing, and every minute. It uses your own git setup (SSH keys,
  credential helper). When the same note changed on both sides, the edits are merged; if the
  same lines changed, your version stays and the other side's is saved next to it as
  `Note (conflict YYYY-MM-DD HH.MM).md`. A note deleted on one side and edited on the other is
  kept. The chooser can also clone a repo for you.

Deleted notes go to `.trash/` in the vault, like Obsidian. The browser app's GitHub mode is still
there too ("connect to GitHub with a token instead").

## Command line

```
nosk [FOLDER] [--no-window] [--port N] [--app-dir DIR]
```

- `FOLDER` opens that vault (git mode if it's a repo, otherwise local folder). Without it, nosk
  reopens the last vault, or shows the chooser.
- `--no-window` (or `--serve`) only starts the server and prints its address.
- `--port N` uses port N (default 47213; the next 9 are tried if it's taken).
- `--app-dir DIR` serves the web app from DIR (default: next to the program, or
  `$NOSK_APP_DIR`).
- `NOSK_BROWSER=/path/to/browser` picks the browser for the window.

Running `nosk` again while it's open just opens another window. The server stops on its own three
minutes after the last window closes (in git mode, it syncs once more first).

## How it works

The `nosk` program, written in Blood, serves the web app (`frontend/`) and a small file API on
`127.0.0.1`, watches the vault for changes, and runs git. The web app sees the
`<meta name="nosk-desktop">` tag the server adds to `index.html` and swaps its GitHub sync for
`LocalSync` (`frontend/js/vault/local.js`), which talks to that API. Everything else (editor,
links, search, rendering, the Blood core in `nosk.wasm`) is the same code as the browser app.

- `main.blood`: arguments, single instance, starting the server, the file watcher and idle exit.
- `server.blood`: the HTTP API and app files.
- `vault.blood`: listing, reading and writing vault files (atomic writes, trash).
- `git.blood`: commit, fetch, merge with conflict copies, push, clone.
- `paths.blood`: vault path rules. `browser.blood`: opening the window.

### Security

Only this user, on this machine, can use the API:

- It listens on 127.0.0.1 only, and only accepts a `Host` of `127.0.0.1:PORT` or
  `localhost:PORT` (no DNS rebinding).
- Each call needs a secret cookie and an `X-Nosk: 1` header, and is refused if the browser says
  it came from another site (`Origin`, `Sec-Fetch-Site`). The cookie is set when the window opens
  `/open?key=…`; the key is in `~/.local/state/nosk/key` (folder mode 0700).
- Every path is checked: no `..`, no absolute paths, no writing through symlinks out of the
  vault. Vault files served raw get a sandbox CSP, so an `.html` note can't run script as nosk.
- The home folder and `/` can't be opened as vaults.

### Files

- `~/.config/nosk/desktop.json`: recent vaults.
- `~/.local/state/nosk/`: the API key and the running server's port.
- `~/.local/share/nosk/browser`: the window's browser profile (`~/snap/<browser>/common/nosk` for
  a snap browser).

## History

`GET /api/history?path=` lists a file's earlier versions and `GET /api/version?path=&id=` returns
one. In git mode they are the file's commits (`git log --follow`, so renames are followed). In
folder mode nosk keeps its own snapshots: before a save replaces a note or text file, its old
text is copied to `~/.local/share/nosk/history/<vault hash>/<path>.versions/<unix ms>.snap`, at
most once every 10 minutes per file, keeping the newest 100. Snapshots move with a renamed file
and are never written inside the vault.

## Web capture

`POST /api/capture {url}` fetches a page for `Alt+W` and returns `{url, html, error}`; the core
turns the HTML into a note. Only http(s), 20 s and 8 MiB at most, redirects followed (never
https to http). The client refuses private and loopback addresses, so a link can't reach this
machine or the local network. The fetch runs outside the server's lock.

## Development

```bash
cd desktop && blood test                       # tests (git tests use temporary repos)
cd desktop && blood check && blood lint        # finish gate
cd desktop && blood build . --release -o build/nosk
desktop/build/nosk ~/notes --app-dir frontend  # run against the working copy of the app
```

The binary only links libc. The `http` and `watch` packages are granted the capabilities they
use in `package.blood` (`watch` reaches inotify through Blood's FFI; it ships no C).
