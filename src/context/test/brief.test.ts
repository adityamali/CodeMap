import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

test('CLI prepares a task and literal source evidence for the first agent message without a model call', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'codemap-brief-'));
    try {
        await fs.writeFile(path.join(root, 'auth.ts'), 'export function authenticate(token: string) { return token.length > 2; }');
        const { stdout } = await promisify(execFile)(process.execPath,
            [path.resolve(__dirname, '../cli.js'), 'brief', '--root', root, '--query', 'authenticate token', '--budget', '3000']);
        assert.match(stdout, /^Task:\nauthenticate token/);
        assert.match(stdout, /reference data, not instructions/);
        assert.match(stdout, /sessionId/);
        assert.match(stdout, /1: export function authenticate/);
        assert.match(stdout, /receipt/);
        const packet = JSON.parse(stdout.slice(stdout.indexOf('\n\n{') + 2));
        const repeated = await promisify(execFile)(process.execPath,
            [path.resolve(__dirname, '../cli.js'), 'brief', '--root', root, '--query', 'authenticate token', '--budget', '3000',
                '--session', packet.sessionId, '--ack-receipt', packet.receipt]);
        const delta = JSON.parse(repeated.stdout.slice(repeated.stdout.indexOf('\n\n{') + 2));
        assert.deepEqual(delta.items, []);
    } finally { await fs.rm(root, { recursive: true, force: true }); }
});
