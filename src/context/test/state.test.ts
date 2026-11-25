import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { randomUUID } from 'node:crypto';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { ContextIndex } from '../ContextIndex';
import { ContextService } from '../ContextService';
import { estimateTokens } from '../retrieve';

async function fixture(run: (root: string, service: ContextService) => Promise<void>) {
    const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'codemap-state-')));
    try {
        await fs.writeFile(path.join(root, 'auth.ts'), 'export function authenticate(token: string) {\n return token.length > 0;\n}\n');
        await fs.writeFile(path.join(root, 'main.ts'), "import { authenticate } from './auth';\nexport const login = authenticate;\n");
        await run(root, new ContextService(new ContextIndex(root)));
    } finally { await fs.rm(root, { recursive: true, force: true }); }
}
const input = { title: 'Token validation', body: 'authenticate rejects empty tokens.', kind: 'finding' as const,
    sources: [{ path: 'auth.ts', start: 1, end: 3 }] };

test('deltas require explicit receipts, persist across instances and remain isolated between agents', async () => {
    await fixture(async (root, service) => {
        const a = await service.sessions.open('codex');
        const b = await service.sessions.open('claude');
        const first = JSON.parse(await service.context('authenticate', 2000, a.sessionId));
        const retry = JSON.parse(await service.context('authenticate', 2000, a.sessionId));
        assert.deepEqual(first.items, retry.items);
        assert.ok(first.items.length > 0);
        await assert.rejects(service.sessions.acknowledge(b.sessionId, first.receipt));
        await service.sessions.acknowledge(a.sessionId, first.receipt);
        await service.sessions.acknowledge(a.sessionId, first.receipt);
        const reconnected = new ContextService(new ContextIndex(root));
        const delta = JSON.parse(await reconnected.context('authenticate', 2000, a.sessionId));
        assert.deepEqual(delta.items, []);
        assert.equal(delta.unchanged, first.items.length);
        assert.equal(delta.receipt, undefined);
        assert.deepEqual(JSON.parse(await reconnected.context('authenticate', 2000, b.sessionId)).items, first.items);
    });
});

test('budgeted receipts acknowledge only delivered units; omitted facts arrive on the next request', async () => {
    await fixture(async (root, service) => {
        await fs.appendFile(path.join(root, 'auth.ts'), Array.from({ length: 16 }, (_, index) => `\nexport function authenticateStep${index}(token: string) { return token; }`).join(''));
        const { sessionId } = await service.sessions.open('codex');
        const firstText = await service.context('authenticate', 260, sessionId);
        const first = JSON.parse(firstText);
        assert.ok(estimateTokens(firstText) <= 260);
        assert.ok(first.items.length > 0);
        assert.ok(first.omitted > 0);
        await service.sessions.acknowledge(sessionId, first.receipt);
        const next = JSON.parse(await service.context('authenticate', 2000, sessionId));
        assert.ok(next.items.length > 0);
        assert.ok(next.items.every((item: string) => !first.items.includes(item)));
    });
});

test('source ranges, edits, deletions and compaction reset invalidate prior context', async () => {
    await fixture(async (root, service) => {
        const { sessionId } = await service.sessions.open('opencode');
        const source = JSON.parse(await service.source('auth.ts', 1, 3, 1000, sessionId));
        assert.match(source.items.join(''), /token.length/);
        await service.sessions.acknowledge(sessionId, source.receipt);
        assert.deepEqual(JSON.parse(await service.source('auth.ts', 1, 3, 1000, sessionId)).items, []);
        await fs.writeFile(path.join(root, 'auth.ts'), 'export function authenticate(token: string) {\n return token.length > 5;\n}\n');
        const edited = JSON.parse(await service.source('auth.ts', 1, 3, 1000, sessionId));
        assert.match(edited.items.join(''), /> 5/);
        assert.ok(edited.invalidated.includes('auth.ts'));
        await service.sessions.acknowledge(sessionId, edited.receipt);
        assert.equal(JSON.parse(await service.source('auth.ts', 1, 3, 1000, sessionId)).invalidated, undefined);
        await fs.rm(path.join(root, 'auth.ts'));
        const deleted = JSON.parse(await service.context('', 2000, sessionId));
        assert.ok(deleted.invalidated.includes('auth.ts'));
        const reset = await service.sessions.reset(sessionId);
        assert.notEqual(reset.sessionId, sessionId);
        await assert.rejects(service.context('', 2000, sessionId), /reset/);
        await assert.rejects(service.sessions.acknowledge(reset.sessionId, source.receipt));
        assert.ok(JSON.parse(await service.context('', 2000, reset.sessionId)).items.length > 0);
    });
});

test('concurrent acknowledgements survive; sessions reject forged and symlinked state', async () => {
    await fixture(async (root, service) => {
        const { sessionId } = await service.sessions.open('codex');
        const [a, b] = await Promise.all([service.source('auth.ts', 1, 1, 1000, sessionId), service.source('main.ts', 1, 1, 1000, sessionId)]);
        await Promise.all([service.sessions.acknowledge(sessionId, JSON.parse(a).receipt), service.sessions.acknowledge(sessionId, JSON.parse(b).receipt)]);
        assert.equal((await service.sessions.known(sessionId)).length, 2);
        await assert.rejects(service.sessions.acknowledge(sessionId, randomUUID()));
        await assert.rejects(service.sessions.known('../bad'), /Invalid ID/);
        const metaPath = path.join(root, '.codemap/sessions', sessionId, 'meta.json');
        await fs.rm(metaPath);
        await fs.symlink(path.join(root, 'auth.ts'), metaPath);
        await assert.rejects(service.sessions.known(sessionId), /Invalid context state/);
    });
});

test('changed reverse dependencies invalidate graph facts even when the target source hash is unchanged', async () => {
    await fixture(async (root, service) => {
        const { sessionId } = await service.sessions.open('codex');
        const first = JSON.parse(await service.context('auth.ts', 2000, sessionId));
        await service.sessions.acknowledge(sessionId, first.receipt);
        await fs.writeFile(path.join(root, 'new.ts'), "import { authenticate } from './auth';\nexport const another = authenticate;\n");
        const changed = JSON.parse(await service.context('auth.ts', 2000, sessionId));
        assert.ok(changed.invalidated.includes('auth.ts'));
        assert.match(changed.items.join(''), /new.ts/);
    });
});

test('shared memory is attributed, source-linked, stale on edits, redacted on exclusion and revision protected', async () => {
    await fixture(async (root, service) => {
        const a = await service.sessions.open('codex');
        const b = await service.sessions.open('claude');
        const snapshot = await service.index.refresh();
        const saved = await service.memory.put(input, a.sessionId, snapshot);
        const other = new ContextService(new ContextIndex(root));
        const record = await other.memory.get(saved.id, snapshot);
        assert.ok('author' in record && record.author === 'codex' && record.freshness === 'current');
        const context = JSON.parse(await other.context('Token validation', 2000, b.sessionId));
        assert.match(context.items.join(''), /rejects empty tokens/);
        await other.sessions.acknowledge(b.sessionId, context.receipt);
        const concurrent = await Promise.allSettled([
            service.memory.put({ ...input, body: 'First update' }, a.sessionId, snapshot, saved.id, 1),
            other.memory.put({ ...input, body: 'Second update' }, b.sessionId, snapshot, saved.id, 1)
        ]);
        assert.equal(concurrent.filter(result => result.status === 'fulfilled').length, 1);
        assert.equal(concurrent.filter(result => result.status === 'rejected').length, 1);
        const delta = JSON.parse(await other.context('Token validation', 2000, b.sessionId));
        assert.ok(delta.invalidated.includes(`memory:${saved.id}`));
        assert.match(delta.items.join(''), /update/);
        await fs.writeFile(path.join(root, 'auth.ts'), 'export const changed = true;');
        const changed = await service.index.refresh();
        assert.deepEqual(await other.memory.search('Token', changed), []);
        assert.equal((await other.memory.get(saved.id, changed) as { freshness: string }).freshness, 'stale');
        assert.equal((await other.memory.search('Token', changed, true)).length, 1);
        await fs.writeFile(path.join(root, '.codemapignore'), 'auth.ts\n');
        const excluded = await service.index.refresh();
        assert.deepEqual(await other.memory.search('', excluded, true), []);
        const redacted = await other.memory.get(saved.id, excluded);
        assert.ok('redacted' in redacted && redacted.redacted && !('body' in redacted));
        await assert.rejects(service.memory.put({ ...input, sources: [{ path: '../secret.ts', start: 1, end: 1 }] }, a.sessionId, excluded), /valid ranges/);
        await assert.rejects(service.memory.remove(saved.id, 1, a.sessionId), /conflict/);
        await service.memory.remove(saved.id, 2, a.sessionId);
        assert.ok((await service.memory.get(saved.id, excluded)).deleted);
    });
});

test('two independent MCP processes share memory while keeping their own receipts', async () => {
    await fixture(async (root) => {
        const connect = async () => {
            const client = new Client({ name: 'state-test', version: '1' });
            await client.connect(new StdioClientTransport({ command: process.execPath, args: [path.resolve(__dirname, '../cli.js'), 'serve', '--root', root], stderr: 'pipe' }));
            return client;
        };
        const a = await connect(), b = await connect();
        const call = async (client: Client, name: string, args: Record<string, unknown>) => {
            const result = await client.callTool({ name, arguments: args });
            assert.ok(!result.isError, JSON.stringify(result.content));
            return JSON.parse((result.content as Array<{ text: string }>)[0].text);
        };
        try {
            const sa = await call(a, 'codemap_session', { action: 'open', agent: 'codex' });
            const sb = await call(b, 'codemap_session', { action: 'open', agent: 'claude' });
            await call(a, 'codemap_memory', { action: 'put', sessionId: sa.sessionId, input });
            const context = await call(b, 'codemap_context', { query: 'Token validation', sessionId: sb.sessionId, budget: 2000 });
            assert.match(context.items.join(''), /rejects empty tokens/);
            assert.deepEqual((await call(b, 'codemap_context', { query: 'Token validation', sessionId: sb.sessionId, ackReceipt: context.receipt, budget: 2000 })).items, []);
            assert.ok((await call(a, 'codemap_context', { query: 'Token validation', sessionId: sa.sessionId, budget: 2000 })).items.length > 0);
        } finally { await a.close(); await b.close(); }
    });
});
