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

test('compact capture reuses conversation notes across agent sessions', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'codemap-capture-'));
    const index = new ContextIndex(root);
    const client = new Client({ name: 'capture-test', version: '1' });
    const server = createContextServer(index, true);
    const [a, b] = InMemoryTransport.createLinkedPair();
    try {
        await fs.writeFile(path.join(root, 'worker.ts'), 'export const concurrency = 4;\n');
        await server.connect(b); await client.connect(a);
        const invoke = (args: Record<string, unknown>) => client.callTool({ name: 'codemap_context', arguments: args });
        const call = async (args: Record<string, unknown>) => {
            const result = await invoke(args);
            assert.ok(!result.isError, JSON.stringify(result.content));
            return JSON.parse((result.content as Array<{ text: string }>)[0].text);
        };
        const capture = [
            { kind: 'requirement', title: 'Export retention', body: 'Support agreed to keep exports for seven days.' },
            { kind: 'investigation', title: 'Export worker concurrency', body: 'Higher concurrency exceeded the queue quota.',
                sources: [{ path: 'worker.ts', start: 1, end: 1 }] }
        ];
        const invalid = await invoke({ capture: [capture[0], { ...capture[1], sources: [{ path: 'missing.ts', start: 1, end: 1 }] }] });
        assert.equal(invalid.isError, true);
        const results = await Promise.all([call({ agent: 'codex', capture }), call({ agent: 'claude', capture })]);
        for (let index = 0; index < capture.length; index++) {
            assert.equal(results[0].entries[index].id, results[1].entries[index].id);
            assert.deepEqual(results.map(result => result.entries[index].status).sort(), ['existing', 'saved']);
        }
        const reader = await call({ queries: ['export retention', 'worker concurrency'] });
        const notes = reader.items.filter((item: string) => item.startsWith('Memory '));
        assert.equal(notes.length, 2);
        assert.match(notes.join('\n'), /seven days[\s\S]*Uncited conversation context/);
        assert.match(notes.join('\n'), /queue quota[\s\S]*Sources: worker.ts:1-1/);
        assert.match(reader.items.join('\n'), /1: export const concurrency/);
        const next = await call({ query: 'export retention', sessionId: reader.sessionId, ackReceipt: reader.receipt });
        assert.ok(!next.invalidated && !next.items.some((item: string) => item.includes('seven days')));
        await fs.writeFile(path.join(root, 'worker.ts'), 'export const concurrency = 8;\n');
        const afterEdit = await call({ query: 'export retention' });
        assert.match(afterEdit.items.join('\n'), /seven days/);
        assert.doesNotMatch(afterEdit.items.join('\n'), /queue quota/);
    } finally { await client.close(); await server.close(); await fs.rm(root, { recursive: true, force: true }); }
});
