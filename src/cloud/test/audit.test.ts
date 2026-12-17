import { test, type TestContext } from 'node:test';
import * as assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import * as os from 'node:os';
import * as path from 'node:path';
import { promises as fs } from 'node:fs';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { createContextServer, memoryPage } from '../../context/server';
import { ContextIndex } from '../../context/ContextIndex';
import { ContextService } from '../../context/ContextService';
import { GitHubApp } from '../github';
import { Enrollment } from '../Enrollment';
import { workspaceFile, workspaceMap } from '../Workbench';
import { dependencyMetrics, projectSources } from '../../services/ProjectGraph';

async function temporary(t: TestContext) {
    const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'codemap-regression-')));
    t.after(() => fs.rm(root, { recursive: true, force: true }));
    return root;
}

test('file paging reaches long Unicode lines and moves back one variable-size page', async t => {
    const root = await temporary(t);
    const index = new ContextIndex(root);
    const long = '🌀'.repeat(30000) + 'END';
    await fs.writeFile(path.join(root, 'line.md'), long);
    await fs.writeFile(path.join(root, 'many.md'), Array(250).fill('x'.repeat(610)).join('\n'));
    await fs.writeFile(path.join(root, 'symbols.ts'), Array.from({length: 105}, (_, i) => 'export const v' + i + ' = 1;').join('\n'));
    const snapshot = await index.refresh();
    const page = async (file: string, line = 1) => {
        const { body } = await workspaceFile(index, snapshot, new URLSearchParams({ path: file, line: String(line) }));
        if (body.source === undefined) { throw new Error(body.error); }
        return body;
    };
    assert.ok((await page('line.md')).source.endsWith(long));
    assert.equal((await page('many.md', 112)).previous, 75);
    assert.equal((await page('symbols.ts')).declarations.length, 105);
});

test('nested configs, inherited paths, config-only changes and coverage', async t => {
    const root = await temporary(t);
    await fs.writeFile(path.join(root, 'lib.rs'), 'fn f() {}');
    await fs.writeFile(path.join(root, 'huge.js'), 'x'.repeat(524289));
    await fs.writeFile(path.join(root, 'base.json'), '{"compilerOptions":{"strict":true}}');
    for (const folder of ['one', 'two']) {
        const dir = path.join(root, folder);
        await fs.mkdir(dir);
        await fs.writeFile(path.join(dir, 'tsconfig.json'), '{"extends":"../base.json","compilerOptions":{"baseUrl":".","paths":{"@lib/*":["./*"]}}}');
        await fs.writeFile(path.join(dir, 'a.ts'), "import { value } from '@lib/b';");
        await fs.writeFile(path.join(dir, 'b.ts'), 'export const value = 1;');
    }
    const index = new ContextIndex(root, root, true);
    const a = await index.refresh();
    assert.deepEqual(a.files.flatMap(file => file.dependencies), ['one/b.ts', 'two/b.ts']);
    await fs.writeFile(path.join(root, 'two/tsconfig.json'), '{}');
    const b = await index.refresh();
    assert.notEqual(a.revision, b.revision);
    assert.deepEqual(b.files.flatMap(file => file.dependencies), ['one/b.ts']);
    const coverage = workspaceMap(b, new URLSearchParams())!.coverage!;
    assert.equal(coverage.oversized, 1);
    assert.ok(coverage.unsupported >= 1);
    assert.equal(coverage.unresolved, 1);
});

test('GitHub picker, authorization beyond page ten, rename persistence, batched dashboard and cleanup', async t => {
    const root = await temporary(t);
    const key = generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({ format: 'pem', type: 'pkcs8' });
    let calls = 0, renamed = false, admin = false;
    const app = new GitHubApp('1', String(key), async url => {
        calls++;
        const page = Number(new URL(String(url)).searchParams.get('page'));
        return Response.json({ total_count: 1001, repositories: Array.from({ length: page <= 10 ? 100 : 1 }, (_, i) => {
            const id = (page - 1) * 100 + 1 + i;
            return { id, full_name: renamed && id === 1 ? 'foo/renamed' : 'foo/r' + id, permissions: { pull: true, admin } };
        }) });
    });
    assert.equal((await app.repositories(1, 'user', 11)).repositories[0].id, 1001);
    assert.equal((await app.accessibleRepository(1, 1001, 'user'))?.repositoryId, 1001);
    let store = await Enrollment.open(app, root);
    const id = (await store.enroll(1, 1, 'user'))!.id;
    await store.enroll(1, 2, 'user');
    renamed = true;
    await store.enroll(1, 1, 'user');
    store = await Enrollment.open(app, root);
    assert.equal(store.projects.get(id)?.repository.status().repository, 'foo/renamed');
    calls = 0;
    assert.equal((await store.dashboard('user')).repositories.length, 2);
    assert.equal(calls, 1);
    assert.equal(await store.disconnect(id, 'user'), 'denied');
    admin = true;
    assert.equal(await store.disconnect(id, 'user'), 'removed');
    assert.equal((await Enrollment.open(app, root)).projects.size, 1);
    await assert.rejects(fs.stat(path.join(root, '.codemap/github-enrollment/.codemap', id)), { code: 'ENOENT' });
});

test('MCP read grants reject both write paths and structured pages round-trip', async t => {
    const root = await temporary(t);
    await fs.writeFile(path.join(root, 'a.ts'), 'export const a = 1;');
    const index = new ContextIndex(root);
    let allowed = false;
    const server = createContextServer(index, false, { principal: 'member', canWrite: () => allowed });
    const client = new Client({ name: 'test', version: '1' });
    const [a, b] = InMemoryTransport.createLinkedPair();
    await server.connect(a);
    await client.connect(b);
    t.after(async () => { await client.close(); await server.close(); });
    const service = new ContextService(index);
    const { sessionId } = await service.sessions.open('unverified');
    const input = { kind: 'finding', title: 'title', body: '🌟'.repeat(1000), sources: [{ path: 'a.ts', start: 1, end: 1 }] };
    const put = () => client.callTool({ name: 'codemap_memory', arguments: { sessionId, action: 'put', input } });
    assert.equal((await put()).isError, true);
    assert.equal((await client.callTool({ name: 'codemap_context', arguments: { sessionId, remember: input } })).isError, true);
    allowed = true;
    assert.ok(!(await put()).isError);
    const records = await service.memory.search('', await index.refresh());
    assert.equal(records[0].principal, 'member');
    allowed = false;
    assert.equal((await client.callTool({ name: 'codemap_memory', arguments: {
        action: 'delete', id: records[0].id, sessionId, expectedRevision: 1 } })).isError, true);
    let cursor = 0, json = '';
    do {
        const text = memoryPage(records, 200, cursor);
        assert.ok(Buffer.byteLength(text) <= 800);
        const result = JSON.parse(text);
        json += result.chunk;
        cursor = result.nextCursor;
    } while (cursor);
    assert.deepEqual(JSON.parse(json), records);
});

test('graph metrics distinguish chain, fanout and cyclic components', () => {
    const metrics = (...lists: string[][]) => dependencyMetrics(lists.map((dependencies, i) => ({ id: String(i), dependencies })));
    assert.equal(metrics(['1'], ['2'], ['3'], []).dependencyDepth, 3);
    assert.equal(metrics(['1','2','3'], [], [], []).dependencyDepth, 1);
    assert.deepEqual(metrics(['1'], ['2'], ['0','3'], ['3']), { circularDependencies: 2, dependencyDepth: 1 });
});

test('analysis scope respects per-root exclusions, test settings and duplicate names', async t => {
    const roots = await Promise.all([temporary(t), temporary(t)]);
    for (const root of roots) {
        await fs.writeFile(path.join(root, 'a.ts'), "import './skip';");
        await fs.writeFile(path.join(root, 'skip.ts'), '');
        await fs.writeFile(path.join(root, 'a.test.ts'), '');
    }
    const files = await projectSources(roots.map((root, i) => ({ root, name: 'same', exclude: ['skip*'], tests: !!i })));
    assert.equal(files.length, 3);
    assert.equal(new Set(files.map(file => file.id)).size, 3);
    assert.deepEqual(files.flatMap(file => file.dependencies), []);
});

test('sync reuses immutable index, protects active readers and reconciles abandoned checkouts', async t => {
    const root = await temporary(t);
    const app = new GitHubApp('1', String(generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({
        format: 'pem', type: 'pkcs8'
    })), async () => Response.json({ total_count: 1, repositories: [
        { id: 1, full_name: 'example/test', permissions: { pull: true, admin: true } }
    ] }));
    const store = await Enrollment.open(app, root);
    const id = (await store.enroll(1, 1, 'user'))!.id;
    const repository = store.projects.get(id)!.repository;
    const directory = path.join(root, '.codemap/github-enrollment/.codemap', id, '.codemap/github');
    const abandoned = path.join(directory, '1-' + 'b'.repeat(40));
    await fs.mkdir(abandoned, { recursive: true });
    let downloads = 0;
    app.checkout = async () => ({ revision: 'a'.repeat(40), download: async dest => {
        downloads++;
        await fs.writeFile(path.join(dest, 'file.ts'), 'export const value = 1;');
    } });
    repository.queue();
    assert.equal(repository.status().state, 'queued');
    const signal = new AbortController().signal;
    const job = repository.sync(signal);
    assert.equal(repository.status().state, 'syncing');
    await job;
    await assert.rejects(fs.stat(abandoned), { code: 'ENOENT' });
    const checkout = repository.acquire()!;
    const snapshot = await checkout.index.refresh();
    await repository.sync(signal);
    for (let i = 0; i < 100; i++) { assert.equal(await checkout.index.refresh(), snapshot); }
    assert.equal(downloads, 1);
    assert.equal(await store.disconnect(id, 'user'), 'busy');
    checkout.release();
    assert.equal(await store.disconnect(id, 'user'), 'removed');
    assert.equal(repository.acquire(), undefined);
    await repository.sync(signal);
    await assert.rejects(fs.stat(directory), { code: 'ENOENT' });
});
