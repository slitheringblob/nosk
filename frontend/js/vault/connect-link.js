// Moving a GitHub connection to another device with a QR code. The link's fragment holds the
// repo, branch and token: browsers never send a fragment to a server, and the app removes it
// from the address bar (and its history entry) as soon as it reads it. A scanned link only
// fills in the connect form; nothing connects until the person checks the repo and confirms.

import { confirmDialog } from '../ui.js';
import { el } from '../utils.js';
import { qrSvg } from './core.js';

const HIDE_AFTER_MS = 60_000;

/** The link another device opens to connect to this vault, for this copy of nosk. */
export function connectLink({ owner, repo, branch, token }, base = location.origin + location.pathname) {
    const e = encodeURIComponent;
    return `${base}#connect&r=${e(owner)}/${e(repo)}${branch ? `&b=${e(branch)}` : ''}&t=${e(token)}`;
}

/** The connection in a link's fragment ({ owner, repo, branch, token }), or null. */
export function parseConnectLink(hash) {
    const fragment = String(hash || '').replace(/^#/, '');
    if (!/^connect(&|$)/.test(fragment)) return null;
    const params = new URLSearchParams(fragment);
    const parts = (params.get('r') || '').split('/');
    const token = (params.get('t') || '').trim();
    if (parts.length !== 2 || !parts[0] || !parts[1] || !token) return null;
    return { owner: parts[0], repo: parts[1], branch: (params.get('b') || '').trim(), token };
}

/** Read a connection from the address bar and remove it from there: the connection or null. */
export function takeConnectLink(win = window) {
    const { hash, pathname, search } = win.location;
    if (!/^#connect(&|$)/.test(hash || '')) return null;
    win.history.replaceState(null, '', pathname + search);
    return parseConnectLink(hash);
}

/** True when a phone can't open links to this copy of nosk (it runs on this machine). */
export function onlyThisMachine(hostname = location.hostname) {
    return /^(localhost|127(\.\d+){3}|\[::1\]|::1)$/i.test(hostname) || hostname.endsWith('.localhost');
}

/** The settings section that shows the QR code for a GitHub connection. */
export function phoneSettings(connection) {
    const area = el('div', { className: 'qr-area' });
    const show = el('button', { type: 'button', className: 'btn btn-ghost btn-sm' }, 'show QR code');
    let timer = 0;
    const hide = () => {
        clearTimeout(timer);
        area.replaceChildren();
        show.hidden = false;
    };
    show.addEventListener('click', async () => {
        const ok = await confirmDialog(
            'The code holds your access token. Anyone who scans or photographs it can read and change this repo. Show it?',
            { confirmLabel: 'Show code' },
        );
        if (!ok) return;
        const svg = qrSvg(connectLink(connection));
        if (!svg) return;
        const code = el('div', { className: 'qr-code' });
        // The core's SVG holds only rectangles and a path: no text from the vault or the link.
        code.innerHTML = svg;
        const close = el('button', { type: 'button', className: 'btn btn-ghost btn-sm' }, 'hide');
        close.addEventListener('click', hide);
        area.replaceChildren(
            code,
            el(
                'p',
                { className: 'muted' },
                "Scan it with your phone's camera and open the link; check the repo there, then connect. The code hides in a minute.",
            ),
            el('div', { className: 'modal__actions modal__actions--start' }, close),
        );
        show.hidden = true;
        timer = setTimeout(hide, HIDE_AFTER_MS);
    });
    return [
        el('div', { className: 'section-label eyebrow' }, 'another device'),
        el(
            'p',
            { className: 'muted' },
            onlyThisMachine()
                ? 'This copy of nosk runs on this machine, so a phone can’t open its link. Open nosk from GitHub Pages to show a code that works.'
                : 'Connect your phone to this vault by scanning a code instead of typing the token.',
        ),
        el('div', { className: 'modal__actions modal__actions--start' }, show),
        area,
    ];
}
