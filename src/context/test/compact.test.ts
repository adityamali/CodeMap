import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { ContextIndex } from '../ContextIndex';
import { createContextServer } from '../server';
import { DesktopProject, connections, reportSchema } from '../../desktop/project';

test('compact toolkit exposes one tool for evidence, new memory, and reset', async () => {
    const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'codemap-compact-')));
    const client = new Client({ name: 'compact-test', version: '1' });
    const server = createContextServer(new ContextIndex(root), true);
    const [a, b] = InMemoryTransport.createLinkedPair();
    try {
        await fs.writeFile(path.join(root, 'auth.ts'), 'export function authenticate(token: string) { return token.length > 2; }');
        await server.connect(b); await client.connect(a);
        assert.deepEqual((await client.listTools()).tools.map(tool => tool.name), ['codemap_context']);
        const call = async (args: Record<string, unknown>) => {
            const result = await client.callTool({ name: 'codemap_context', arguments: args });
            assert.ok(!result.isError, JSON.stringify(result.content));
            return JSON.parse((result.content as Array<{ text: string }>)[0].text);
        };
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

test('desktop project scopes exclusions, receipts and connections to the selected local folder', async () => {
    const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'codemap-project-')));
    const project = new DesktopProject(root);
    try {
        await fs.writeFile(path.join(root, 'main.ts'), 'export const value = 1;');
        const first = await project.view(); assert.equal(first.snapshot.files.length, 1);
        await project.session(); assert.equal((await project.view()).sessions.length, 1);
        await project.setIgnores('main.ts\n'); assert.equal((await project.view()).snapshot.files.length, 0);
        await fs.rm(path.join(root, '.codemapignore')); await fs.symlink(path.join(root, 'main.ts'), path.join(root, '.codemapignore'));
        await assert.rejects(project.setIgnores('new contents'), /symlink/);
        const info = connections('C:\\Program Files\\CodeMap\\CodeMap.exe', 'C:\\Program Files\\CodeMap\\resources\\mcp\\context-cli.js', 'C:\\projects\\app', 'win32');
        assert.ok(info.commands.Codex.includes("'C:\\Program Files\\CodeMap\\CodeMap.exe'"));
        assert.ok(info.args.includes('--compact'));
        assert.equal(info.env.ELECTRON_RUN_AS_NODE, '1');
        assert.throws(() => reportSchema.parse({ comparisons: [{ task: 'fake', comparable: true, normalTokens: -1, contextTokens: 20 }] }));
    } finally { project.close(); await fs.rm(root, { recursive: true, force: true }); }
});
