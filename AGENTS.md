# Repository Guidelines

## Project Structure & Module Organization
nosk is a static web app plus a Linux desktop app, both reading and writing an Obsidian vault;
there is no server. Decisions live in the Blood core (`core/*.blood`, compiled to
`frontend/nosk.wasm`); the web app is vanilla JS in `frontend/js/vault/` with shared helpers in
`frontend/js/` and vendored libraries in `frontend/lib/`; the desktop app is Blood in `desktop/`.
`CLAUDE.md` describes the architecture and `core/README.md` what each core module does. The old
FastAPI build and its block editor were removed; they're in git history (and on `main` until
this branch merges).

## Build, Test, and Development Commands
- `cd frontend && python -m http.server 3000`: serve the web app.
- `cd frontend && npm test`: vitest + jsdom.
- `cd core && blood test && blood check && blood lint`: the core's tests and finish gate.
- `cd frontend && npm run core`: rebuild `nosk.wasm` (needs `wasm-ld` or `$BLOOD_WASM_LD`); commit it.
- `cd desktop && blood test . && blood lint . && blood build . --release -o build/nosk`: the desktop app.
- `desktop/package.sh`: `.deb` and tarball in `desktop/dist/`.

## Coding Style & Naming Conventions
JavaScript stays ES6+ modules, camelCase for variables/functions, PascalCase for classes,
kebab-case filenames, explicit `.js` extensions; format with `npm run format` (prettier). Blood
follows the toolchain: `blood lint` must report nothing. Avoid single-letter identifiers outside
tight loops.

## Testing Guidelines
Core modules get `*_tests.blood` beside them; JS behavior is tested in `frontend/tests/` (vault
code in `frontend/tests/vault/`), using `describe`/`it` blocks with descriptive names. Port a JS
module to the core by keeping its interface so the existing vitest suite checks the Blood code.
Unit tests never touch the network.

## Commit & Pull Request Guidelines
Create topic branches such as `feature/<slug>`, `fix/<issue>`, or `docs/<scope>`. Use concise,
imperative subjects with optional bullet bodies. PRs explain motivation, list verification
commands and include screenshots when the UI changes.

## Security & Configuration Tips
The GitHub token stays in the browser's IndexedDB and is only sent to `api.github.com`; never
commit tokens or `.env` files. Rendered markdown is rebuilt from an allowlist in the core; never
insert vault text as HTML anywhere else. Keep the CSP strict (no inline or eval scripts).
