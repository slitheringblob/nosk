import { describe, expect, it } from 'vitest';
import { capturePage } from '../../js/vault/core.js';
import { LocalApi, LocalSync } from '../../js/vault/local.js';

const PAGE = `<html><head><title>Notes on RL | Lab Blog</title><meta property="og:site_name" content="Lab Blog">
<meta name="author" content="Kim"></head><body><nav><a href="/">Home</a></nav>
<article><h1>Notes on RL</h1><p>Reinforcement learning trains an agent from rewards, which is slow, noisy and, frankly, magical.</p>
<p>See <a href="/ppo">PPO</a> for a stable method that clips its updates.</p></article></body></html>`;

describe('web capture', () => {
    it('turns a page into a note with properties and a file name', () => {
        const note = capturePage(PAGE, 'https://lab.example/notes-on-rl', '2026-12-27');
        expect(note.title).toBe('Notes on RL');
        expect(note.fileName).toBe('Notes on RL');
        expect(note.text).toContain('source: "https://lab.example/notes-on-rl"');
        expect(note.text).toContain('author: "Kim"');
        expect(note.text).toContain('See [PPO](https://lab.example/ppo) for a stable method');
        expect(note.text).not.toContain('Home');
        expect(note.words).toBeGreaterThan(20);
    });

    it('reports why the desktop app could not fetch a page', async () => {
        const api = new LocalApi({ fetch: async () => ({ ok: true, json: async () => ({}) }) });
        api.capture = async () => ({ url: 'http://127.0.0.1/', error: 'That address is on this computer' });
        const sync = new LocalSync({ api });
        await expect(sync.fetchPage('http://127.0.0.1/')).rejects.toThrow(/on this computer/);
        api.capture = async (url) => ({ url, html: '<p>hi</p>' });
        expect(await sync.fetchPage('https://x.example/')).toEqual({ url: 'https://x.example/', html: '<p>hi</p>' });
    });
});
