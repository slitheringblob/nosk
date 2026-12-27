import { describe, expect, it } from 'vitest';
import { connectLink, onlyThisMachine, parseConnectLink, takeConnectLink } from '../../js/vault/connect-link.js';
import { qrSvg } from '../../js/vault/core.js';

const connection = { owner: 'me', repo: 'research-vault', branch: 'notes/main', token: 'github_pat_11AB_cd' };

describe('connect links', () => {
    it('carry the repo, branch and token in the fragment and read back', () => {
        const link = connectLink(connection, 'https://me.github.io/nosk/');
        expect(link).toBe('https://me.github.io/nosk/#connect&r=me/research-vault&b=notes%2Fmain&t=github_pat_11AB_cd');
        expect(parseConnectLink(new URL(link).hash)).toEqual(connection);
        expect(parseConnectLink('#connect&r=me/v&t=x')).toEqual({ owner: 'me', repo: 'v', branch: '', token: 'x' });
    });

    it('refuses anything that is not a whole connection', () => {
        expect(parseConnectLink('')).toBeNull();
        expect(parseConnectLink('#/n/Note.md')).toBeNull();
        expect(parseConnectLink('#connected&r=me/v&t=x')).toBeNull();
        expect(parseConnectLink('#connect&r=me&t=x')).toBeNull();
        expect(parseConnectLink('#connect&r=me/v/extra&t=x')).toBeNull();
        expect(parseConnectLink('#connect&r=me/v')).toBeNull();
    });

    it('are removed from the address bar as soon as they are read', () => {
        const replaced = [];
        const win = {
            location: { hash: '#connect&r=me/v&t=x', pathname: '/nosk/', search: '?a=1' },
            history: { replaceState: (...args) => replaced.push(args) },
        };
        expect(takeConnectLink(win)).toEqual({ owner: 'me', repo: 'v', branch: '', token: 'x' });
        expect(replaced).toEqual([[null, '', '/nosk/?a=1']]);
        // A note link is left alone.
        const other = {
            location: { hash: '#/n/A.md', pathname: '/', search: '' },
            history: { replaceState: () => replaced.push('x') },
        };
        expect(takeConnectLink(other)).toBeNull();
        expect(replaced).toHaveLength(1);
    });

    it('know when a phone cannot open this copy', () => {
        expect(onlyThisMachine('localhost')).toBe(true);
        expect(onlyThisMachine('127.0.0.1')).toBe(true);
        expect(onlyThisMachine('nosk.localhost')).toBe(true);
        expect(onlyThisMachine('me.github.io')).toBe(false);
    });
});

describe('QR codes', () => {
    it('draws a link as dark modules on white, and refuses what does not fit', () => {
        // 90 bytes: version 6 at level M, 41 modules plus a 4-module quiet zone on each side.
        const svg = qrSvg(connectLink(connection, 'https://me.github.io/nosk/'));
        expect(svg.startsWith('<svg xmlns="http://www.w3.org/2000/svg" class="qr" viewBox="0 0 49 49"')).toBe(true);
        expect(svg).toContain('fill="#fff"');
        expect(svg).toMatch(/<path fill="#000" d="M4 4h7v1h-7z/);
        expect(qrSvg('x'.repeat(3000))).toBe('');
    });
});
