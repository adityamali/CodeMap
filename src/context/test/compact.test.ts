import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { ContextIndex } from '../ContextIndex';
import { createContextServer } from '../server';

test('compact toolkit exposes one tool for evidence, new memory, and reset', async () => {
    const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'codemap-compact-')));
    const client = new Client({ name: 'compact-test', version: '1' });
    const server = createContextServer(new ContextIndex(root), true);
    const [a, b] = InMemoryTransport.createLinkedPair();
    try {
        await fs.writeFile(path.join(root, 'auth.ts'), 'export function authenticate(token: string) { return token.length > 2; }');
        await server.connect(b); await client.connect(a);
        assert.match(client.getInstructions() ?? '', /Start project exploration/);
        assert.deepEqual((await client.listTools()).tools.map(tool => tool.name), ['codemap_context']);
        const call = async (args: Record<string, unknown>) => {
            const result = await client.callTool({ name: 'codemap_context', arguments: args });
            assert.ok(!result.isError, JSON.stringify(result.content));
            return JSON.parse((result.content as Array<{ text: string }>)[0].text);
        };
        const automatic = await call({ query: 'authenticate' });
        const separate = await call({ query: 'authenticate' });
        assert.ok(automatic.sessionId && automatic.receipt);
        assert.notEqual(automatic.sessionId, separate.sessionId);
        assert.deepEqual((await call({ query: 'authenticate', sessionId: automatic.sessionId, ackReceipt: automatic.receipt })).items, []);
        const first = await call({ agent: 'codex', query: 'authenticate', evidence: true });
        assert.match(first.items.join(''), /token.length/);
        const saved = await call({ sessionId: first.sessionId, ackReceipt: first.receipt, remember: { title: 'Token validation', kind: 'finding', body: 'Rejects short tokens.', sources: [{ path: 'auth.ts', start: 1, end: 1 }] } });
        assert.equal(saved.revision, 1);
        const reader = await call({ agent: 'claude', query: 'Token validation', evidence: true });
        assert.match(reader.items.join(''), /agent-authored by codex/);
        assert.match(reader.items.join(''), /1: export function/);
        assert.notEqual((await call({ sessionId: reader.sessionId, reset: true })).sessionId, reader.sessionId);
        const invalid = await client.callTool({ name: 'codemap_context', arguments: { remember: { title: 'Invalid', body: 'No author session', kind: 'finding', sources: [{ path: 'auth.ts', start: 1, end: 1 }] } } });
        assert.equal(invalid.isError, true);
    } finally { await client.close(); await server.close(); await fs.rm(root, { recursive: true, force: true }); }
});
