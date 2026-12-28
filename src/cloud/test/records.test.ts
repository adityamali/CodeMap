import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import { Records } from '../Records';

function database() {
    const rows = new Map<string, { key: string; value: unknown; revision: string; namespace: string; expires?: number }>();
    const request: typeof fetch = async (input, init) => {
        const url = new URL(String(input));
        const namespace = url.searchParams.get('namespace')!.slice(3);
        const key = url.searchParams.get('key')?.slice(3);
        const revision = url.searchParams.get('revision')?.slice(3);
        const expiry = url.searchParams.get('expires')?.slice(4);
        const entries = [...rows].filter(([, r]) => r.namespace === namespace && (key === undefined || r.key === key) &&
            (revision === undefined || r.revision === revision) && (expiry === undefined || Number(r.expires ?? Infinity) <= Number(expiry)));
        const method = init?.method || 'GET';
        if (method === 'GET') { return Response.json(entries.map(([, r]) => structuredClone(r))); }
        if (method === 'DELETE') { for (const [k] of entries) { rows.delete(k); } return Response.json(entries.map(([, r]) => r)); }
        const row = JSON.parse(String(init?.body));
        if (method === 'POST') {
            const id = namespace + ':' + row.key;
            if (rows.has(id)) { return new Response('', { status: 409 }); }
            rows.set(id, row); return Response.json([row]);
        }
        for (const [id] of entries) { rows.set(id, row); }
        return Response.json(entries.map(() => row));
    };
    const env = { SUPABASE_URL: 'https://fixture.supabase.co', SUPABASE_SECRET_KEY: 'fixture-server-key' };
    return { store: <T>(scope = 'test') => new Records<T>(scope, env, request) };
}

test('two instances share records and only one can consume an OAuth transaction', async () => {
    const db = database(), first = db.store<{ verifier: string }>(), second = db.store<{ verifier: string }>();
    await first.set('flow', { verifier: 'browser-bound-fixture' });
    assert.deepEqual(await second.get('flow'), { verifier: 'browser-bound-fixture' });
    const results = await Promise.all([first.take('flow'), second.take('flow')]);
    assert.equal(results.filter(Boolean).length, 1);
    assert.equal(await first.get('flow'), undefined);
});

test('compare-and-swap preserves concurrent writes and isolates namespaces', async () => {
    const db = database(), a = db.store<number>(), b = db.store<number>(), other = db.store<number>('another');
    await Promise.all(Array.from({ length: 6 }, (_, i) => (i % 2 ? a : b).update('count', current => (current || 0) + 1)));
    assert.equal(await a.get('count'), 6);
    assert.equal(await other.get('count'), undefined);
});

test('expired sessions are pruned while active sessions remain', async () => {
    const store = database().store<{ expires: number }>();
    await store.set('expired', { expires: Date.now() - 1 });
    await store.set('active', { expires: Date.now() + 60000 });
    await store.prune();
    assert.deepEqual((await store.entries()).map(([key]) => key), ['active']);
});
