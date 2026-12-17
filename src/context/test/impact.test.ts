import * as assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { test, type TestContext } from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { ContextIndex } from '../ContextIndex';
import { createContextServer } from '../server';
import { ContextService } from '../ContextService';

async function fixture(t: TestContext) {
    const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'codemap-impact-')));
    t.after(() => fs.rm(root, { recursive: true, force: true }));
    const write = async (file: string, contents: string) => {
        const destination = path.join(root, file);
        await fs.mkdir(path.dirname(destination), { recursive: true });
        await fs.writeFile(destination, contents);
    };
    return { index: new ContextIndex(root), write };
}

test('impact distinguishes TypeScript call targets, aliased imports and test candidates', async t => {
    const { index, write } = await fixture(t);
    await write('tsconfig.json', JSON.stringify({ compilerOptions: { paths: { '@lib': ['./src/api.ts'] } } }));
    await write('src/auth.ts', 'export function verify() { return true; }\nexport function other() {}\n');
    await write('src/api.ts', "export { verify as validate, other } from './auth';\n");
    await write('src/login.ts', "import { validate as authenticate } from '@lib';\nexport function login() { return authenticate(); }\n");
    await write('src/shadow.ts', "import { other } from './auth';\nfunction verify() { return false; }\nother();\nverify();\n");
    await write('tests/auth.test.ts', "import * as api from '@lib';\napi.validate();\n");
    await write('tests/login.test.ts', "import { login } from '../src/login';\nlogin();\n");
    await write('tests/other.test.ts', "import { other } from '../src/auth';\nother();\n");
    await write('tests/ignored.test.ts', "import { verify } from '../src/auth';\nverify();\n");
    await write('.codemapignore', 'tests/ignored.test.ts\n');
    const service = new ContextService(index);
    const report = JSON.parse(await service.impact({ path: 'src/auth.ts', symbol: 'verify' }, 1200));
    const text = report.items.join('\n');
    assert.match(text, /Declaration verify\nsrc\/auth\.ts:1 @/);
    assert.match(text, /Test call api\.validate → verify\ntests\/auth\.test\.ts:2 @/);
    assert.match(text, /Call site authenticate → verify\nsrc\/login\.ts:2 @/);
    assert.match(text, /Test call chain tests\/login\.test\.ts\nlogin at tests\/login\.test\.ts:2 @.+\n→ authenticate at src\/login\.ts:2 @/);
    assert.match(text, /Test candidate via imports tests\/other\.test\.ts\ntests\/other\.test\.ts:1 @.+ → src\/auth\.ts/);
    assert.match(text, /Dependent module src\/shadow\.ts/);
    assert.doesNotMatch(text, /Call site verify → verify|ignored\.test\.ts/);
    const shallow = JSON.parse(await service.impact({ path: 'src/auth.ts', depth: 1 }, 1200));
    assert.doesNotMatch(shallow.items.join('\n'), /tests\/login\.test\.ts|Call site/);
    await assert.rejects(service.impact({ path: 'src/auth.ts', line: 1 }, 1200), /requires a symbol/);
    await assert.rejects(service.impact({ path: 'src/auth.ts', symbol: 'missing' }, 1200), /Symbol was not found/);
});

test('compact impact replies carry stale handoff warnings and invalidate acknowledged evidence', async t => {
    const { index, write } = await fixture(t);
    await write('src/auth.ts', 'export class Auth { verify() { return true; } }\n');
    await write('tests/auth.test.ts', "import { Auth } from '../src/auth';\nnew Auth().verify();\n");
    await write('src/obsolete.ts', 'export const obsolete = true;\n');
    const service = new ContextService(index);
    const initial = await index.refresh();
    const { sessionId: writer } = await service.sessions.open('writer');
    const handoff = { title: 'Verify an auth change', body: 'The old explanation must not be retrieved.', kind: 'handoff' as const,
        sources: [{ path: 'src/auth.ts', start: 1, end: 1 }] };
    const saved = await service.memory.put(handoff, writer, initial);
    await service.memory.put({ ...handoff, title: 'Redacted handoff', sources: [...handoff.sources, { path: 'src/obsolete.ts', start: 1, end: 1 }] }, writer, initial);
    const client = new Client({ name: 'impact-test', version: '1' });
    const server = createContextServer(index, true);
    const [incoming, outgoing] = InMemoryTransport.createLinkedPair();
    await server.connect(outgoing);
    await client.connect(incoming);
    t.after(async () => { await client.close(); await server.close(); });
    const call = async (extras: Record<string, unknown> = {}) => {
        const result = await client.callTool({ name: 'codemap_context', arguments: { impact: { path: 'src/auth.ts', symbol: 'Auth.verify' }, ...extras } });
        assert.ok(!result.isError && Array.isArray(result.content), JSON.stringify(result.content));
        return JSON.parse(result.content[0].text);
    };
    const first = await call();
    assert.match(first.items.join('\n'), /Test call new Auth\(\)\.verify → Auth\.verify/);
    assert.ok(first.receipt);
    const unchanged = await call({ sessionId: first.sessionId, ackReceipt: first.receipt });
    assert.deepEqual(unchanged.items, []);

    await write('src/auth.ts', 'export class Auth { verify() { return false; } }\n');
    await write('.codemapignore', 'src/obsolete.ts\n');
    const edited = await call({ sessionId: first.sessionId });
    const text = edited.items.join('\n');
    assert.ok(edited.invalidated.includes('src/auth.ts'));
    assert.match(text, /Recheck handoff .*Verify an auth change/);
    assert.match(text, /Changed citations: src\/auth\.ts:1-1/);
    assert.doesNotMatch(text, /old explanation|Redacted handoff|src\/obsolete\.ts/);
    await service.memory.put({ ...handoff, body: 'Reverified against the changed source.' }, writer, await index.refresh(), saved.id, saved.revision);
    const reverified = await call({ sessionId: first.sessionId, ackReceipt: edited.receipt });
    assert.ok(reverified.invalidated.includes(`memory:${saved.id}`));
    assert.deepEqual(reverified.items, []);
});
