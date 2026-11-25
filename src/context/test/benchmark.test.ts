import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import * as path from 'node:path';
import * as os from 'node:os';
import { grade, tasks, sumUsage } from '../agentBenchmark';

test('benchmark counts completed turns, keeps cached input separate, and does not double-count reasoning', () => {
    const usage = sumUsage([
        { type: 'turn.completed', usage: { input_tokens: 1000, cached_input_tokens: 800, output_tokens: 100, reasoning_output_tokens: 50 } },
        { type: 'turn.failed', usage: { input_tokens: 999999 } },
        { type: 'turn.completed', usage: { input_tokens: 2000, cached_input_tokens: 1200, output_tokens: 200, reasoning_output_tokens: 100 } }
    ]);
    assert.deepEqual(usage, { input_tokens: 3000, cached_input_tokens: 2000, output_tokens: 300, reasoning_output_tokens: 150 });
    assert.equal(usage.input_tokens + usage.output_tokens, 3300);
});

test('benchmark rejects correct-sounding claims without literal evidence at the cited source range', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'codemap-grade-'));
    try {
        await fs.mkdir(path.join(root, 'src/context'), { recursive: true });
        await fs.writeFile(path.join(root, 'src/context/ContextIndex.ts'), 'cached?.hash === digest\nfile.dependencies = resolved\nawait fs.rename(temporary, cachePath);');
        const facts = [
            { id: 'hash_reuse', answer: 'Matches the hash.', file: 'src/context/ContextIndex.ts', start: 1, end: 1, quote: 'cached?.hash === digest' },
            { id: 'dependencies', answer: 'Refreshes dependencies.', file: 'src/context/ContextIndex.ts', start: 2, end: 2, quote: 'file.dependencies = resolved' },
            { id: 'atomic_index', answer: 'Uses atomic rename.', file: 'src/context/ContextIndex.ts', start: 3, end: 3, quote: 'await fs.rename(temporary, cachePath);' }
        ];
        assert.ok((await grade(tasks[0], JSON.stringify({ facts }), root)).every(check => check.passed));
        facts[2].start = 1; facts[2].end = 1;
        assert.equal((await grade(tasks[0], JSON.stringify({ facts }), root))[2].passed, false);
        facts[0].quote = 'Invented hash evidence';
        assert.equal((await grade(tasks[0], JSON.stringify({ facts }), root))[0].passed, false);
        assert.ok((await grade(tasks[0], 'invalid JSON', root)).every(check => !check.passed));
    } finally { await fs.rm(root, { recursive: true, force: true }); }
});
