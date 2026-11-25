import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import * as path from 'node:path';
import * as os from 'node:os';
import { ContextService } from '../ContextService';
import { ContextIndex } from '../ContextIndex';
import { estimateTokens } from '../retrieve';

test('one call opens a session, batches discovery and returns literal source evidence with shared memory', async () => {
    const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'codemap-batch-')));
    try {
        await fs.writeFile(path.join(root, 'access.ts'), 'export function validateAccess(token: string) {\n if (!token) { throw new Error("Missing token"); }\n return token.length > 2;\n}\n');
        await fs.writeFile(path.join(root, 'cache.ts'), 'export function cacheResult(key: string) {\n return key.toLowerCase();\n}\n');
        const service = new ContextService(new ContextIndex(root));
        const firstText = await service.context('', 3000, undefined, { agent: 'codex', evidence: true, queries: ['validateAccess token', 'cacheResult key'] });
        const first = JSON.parse(firstText);
        assert.ok(first.sessionId && first.receipt);
        assert.match(first.items.join('\n'), /Missing token/);
        assert.match(first.items.join('\n'), /toLowerCase/);
        assert.ok(estimateTokens(firstText) <= 3000);
        await service.memory.put({ title: 'Access validation', kind: 'finding', body: 'Missing tokens throw an error.', sources: [{ path: 'access.ts', start: 1, end: 4 }] }, first.sessionId, await service.index.refresh());
        const reader = JSON.parse(await service.context('Access validation', 3000, undefined, { agent: 'claude', evidence: true }));
        assert.match(reader.items.join('\n'), /agent-authored by codex/);
        assert.match(reader.items.join('\n'), /2:  if \(!token\)/);
        assert.notEqual(reader.sessionId, first.sessionId);
        const ranges = [{ path: 'access.ts', start: 1, end: 4 }, { path: 'cache.ts', start: 1, end: 3 }];
        const batch = JSON.parse(await service.sources(ranges, 3000, reader.sessionId));
        assert.equal(batch.items.length, 2);
        await service.sessions.acknowledge(reader.sessionId, batch.receipt);
        assert.equal(JSON.parse(await service.sources(ranges, 3000, reader.sessionId)).items.length, 0);
        await assert.rejects(service.sources([...ranges, { path: '../outside.ts', start: 1, end: 1 }]), /not in the current index/);
        await fs.writeFile(path.join(root, 'access.ts'), 'export const changed = true;');
        const changed = JSON.parse(await service.context('Access validation', 3000, undefined, { evidence: true }));
        assert.doesNotMatch(changed.items.join('\n'), /Missing tokens throw/);
        assert.doesNotMatch(changed.items.join('\n'), /Missing token/);
    } finally { await fs.rm(root, { recursive: true, force: true }); }
});
