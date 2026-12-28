import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { Accounts } from '../Accounts';
import { recordsDatabase } from './fixtures/records';

test('simultaneous functions wait for token rotation and observe the persisted replacement', async t => {
    const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'codemap-refresh-')));
    t.after(() => fs.rm(root, { recursive: true, force: true }));
    const db = recordsDatabase();
    const first = await Accounts.open(root, 'a'.repeat(64), db.env, db.request);
    const second = await Accounts.open(root, 'a'.repeat(64), db.env, db.request);
    const id = await first.ensure({ issuer: 'https://example.com', sub: 'alice', name: 'Alice', emailVerified: true });
    await first.connect(id, { login: 'alice', userId: 1, token: 'ghu_original', refreshToken: 'original-refresh', expires: 0 });
    let release!: () => void, entered!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const started = new Promise<void>(resolve => { entered = resolve; });
    const rotate = first.withRefreshLock(id, async () => {
        entered(); await gate;
        const current = (await first.github(id))!;
        await first.connect(id, { ...current, token: 'ghu_replacement', expires: Date.now() + 10000 }, current.id);
    });
    await started;
    let observed: string | undefined;
    const waiting = second.withRefreshLock(id, async () => { observed = (await second.github(id))?.token; });
    await new Promise(resolve => setTimeout(resolve, 10));
    assert.equal(observed, undefined);
    release(); await Promise.all([rotate, waiting]);
    assert.equal(observed, 'ghu_replacement');
});

test('key rotation preserves connection identity and works after retiring the previous key', async t => {
    const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'codemap-rotate-')));
    t.after(() => fs.rm(root, { recursive: true, force: true }));
    const db = recordsDatabase();
    const first = await Accounts.open(root, 'a'.repeat(64), db.env, db.request);
    const id = await first.ensure({ issuer: 'https://example.com', sub: 'alice', name: 'Alice', emailVerified: false });
    await first.connect(id, { login: 'alice', userId: 1, token: 'fixture', expires: 10 });
    const before = await first.github(id);
    const next = await Accounts.open(root, 'b'.repeat(64), { ...db.env, CODEMAP_PREVIOUS_CONNECTIONS_KEY: 'a'.repeat(64) }, db.request);
    assert.deepEqual(await next.github(id), before);
    await next.rotateStoredConnections();
    await next.rotateStoredConnections();
    await assert.rejects(first.github(id));
    assert.deepEqual(await (await Accounts.open(root, 'b'.repeat(64), db.env, db.request)).github(id), before);
});
