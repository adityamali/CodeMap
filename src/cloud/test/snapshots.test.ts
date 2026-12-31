import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import * as path from 'node:path';
import * as os from 'node:os';
import { randomBytes } from 'node:crypto';
import { ContextIndex } from '../../context/ContextIndex';
import { GitHubApp, GitHubRepository } from '../github';
import { RepositorySnapshots, repositoryKey } from '../RepositorySnapshots';
import { repositoryPreview } from '../RepositoryPreview';
import { recordsDatabase } from './fixtures/records';

const repo = { installationId: 1, repositoryId: 2, repository: 'team/repo' };
const key = repositoryKey(repo);
async function directory(t: { after: (cleanup: () => Promise<unknown>) => void }) {
    const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'codemap-snapshots-')));
    t.after(() => fs.rm(root, { recursive: true, force: true })); return root;
}
const signal = () => new AbortController().signal;

test('a fresh function restores exact generated graph and sources without contacting GitHub', async t => {
    const root = await directory(t), cold = await directory(t), db = recordsDatabase();
    await fs.mkdir(path.join(root, 'rself-pilot/src/domains'), { recursive: true });
    await fs.writeFile(path.join(root, 'rself-pilot/src/domains/orb.ts'), 'export function orb() { return 1; }\n');
    await fs.writeFile(path.join(root, 'main.ts'), 'import "./rself-pilot/src/domains/orb";\n');
    await fs.writeFile(path.join(root, '.env'), 'DO_NOT_PERSIST=this-secret\n');
    const index = new ContextIndex(root), original = await index.refresh();
    await new RepositorySnapshots(db.env, db.request).save(key, 'a'.repeat(40), index, Date.now());
    await fs.rm(root, { recursive: true, force: true });
    let githubCalls = 0;
    const app = { checkout: async () => { githubCalls++; throw new Error('GitHub offline'); } } as unknown as GitHubApp;
    const repository = new GitHubRepository(app, repo, cold, new RepositorySnapshots(db.env, db.request));
    const coldStatus = await repository.describe();
    assert.ok('preview' in coldStatus);
    assert.deepEqual(coldStatus.preview, { files: 2, imports: 1, language: 'TypeScript', columns: 2, arcs: [[0, 1, 1]] });
    await repository.ensure(signal());
    const warmStatus = await repository.describe();
    assert.ok('preview' in warmStatus);
    assert.deepEqual(warmStatus.preview, coldStatus.preview);
    const lease = repository.acquire()!;
    assert.ok(lease);
    assert.deepEqual((await lease.index.refresh()).files, original.files);
    assert.equal((await lease.index.refresh()).revision, original.revision);
    assert.match(await lease.index.readSource('rself-pilot/src/domains/orb.ts', 1, 1), /return 1/);
    assert.equal(githubCalls, 0);
    assert.equal(repository.status().persisted, true);
    assert.deepEqual((await lease.index.refresh()).files.find(file => file.path === 'main.ts')?.dependencies, ['rself-pilot/src/domains/orb.ts']);
    await assert.rejects(lease.index.readSource('.env', 1, 1), /not in the current index/);
    lease.release();
});

test('concurrent first requests await a single complete checkout instead of failing early', async t => {
    const root = await directory(t), db = recordsDatabase();
    let release!: () => void, checkouts = 0, downloads = 0;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const app = { checkout: async () => {
        checkouts++; await gate;
        return { revision: 'a'.repeat(40), download: async (target: string) => { downloads++; await fs.writeFile(path.join(target, 'file.ts'), 'export const value = 1;'); } };
    } } as unknown as GitHubApp;
    const repository = new GitHubRepository(app, repo, root, new RepositorySnapshots(db.env, db.request));
    const requests = Array.from({ length: 6 }, () => repository.ensure(signal()).then(() => {
        const lease = repository.acquire(); assert.ok(lease); lease.release();
    }));
    await new Promise(resolve => setTimeout(resolve, 10));
    release(); await Promise.all(requests);
    assert.equal(checkouts, 1); assert.equal(downloads, 1);
});

test('active refresh is throttled, refresh requests survive instances and pinned old files stay readable', async t => {
    const db = recordsDatabase(), firstRoot = await directory(t), nextRoot = await directory(t);
    let commit = 'a'.repeat(40), content = 'export const value = 1;', calls = 0;
    const app = { checkout: async () => {
        calls++;
        return { revision: commit, download: (target: string) => fs.writeFile(path.join(target, 'file.ts'), content) };
    } } as unknown as GitHubApp;
    const firstStore = new RepositorySnapshots(db.env, db.request);
    const first = new GitHubRepository(app, repo, firstRoot, firstStore);
    await first.ensure(signal());
    const old = first.acquire()!, revision = (await old.index.refresh()).revision;
    old.release();
    for (let i = 0; i < 4; i++) { await first.ensure(signal()); }
    assert.equal(calls, 1);
    commit = 'b'.repeat(40); content = 'export const value = 2;';
    await new Promise(resolve => setTimeout(resolve, 2));
    await firstStore.requestRefresh(key);
    const second = new GitHubRepository(app, repo, nextRoot, new RepositorySnapshots(db.env, db.request));
    await second.ensure(signal());
    assert.equal(calls, 2);
    const current = second.acquire()!;
    assert.match(await current.index.readSource('file.ts', 1, 1), /value = 2/); current.release();
    const pinned = (await second.acquireRevision(revision))!;
    assert.match(await pinned.index.readSource('file.ts', 1, 1), /value = 1/); pinned.release();
    assert.equal(second.status().revision, commit, 'reading an old graph must not roll back the current commit');
});

test('a failed update retains the durable last-good source instead of losing the repository', async t => {
    const root = await directory(t), cold = await directory(t), db = recordsDatabase();
    await fs.writeFile(path.join(root, 'file.ts'), 'export const value = 1;');
    const storage = new RepositorySnapshots(db.env, db.request);
    await storage.save(key, 'a'.repeat(40), new ContextIndex(root), Date.now() - 6 * 60_000);
    const app = { checkout: async () => { throw new Error('Network unavailable'); } } as unknown as GitHubApp;
    const repository = new GitHubRepository(app, repo, cold, storage);
    await repository.ensure(signal());
    assert.equal(repository.status().state, 'stale');
    const lease = repository.acquire()!;
    assert.match(await lease.index.readSource('file.ts', 1, 1), /value = 1/); lease.release();
    assert.equal((await storage.head(key))?.current.revision, 'a'.repeat(40));
});

test('saved maps respond while a hosted refresh continues in a retained background task', async t => {
    const source = await directory(t), state = await directory(t), db = recordsDatabase();
    await fs.writeFile(path.join(source, 'file.ts'), 'export const value = 1;');
    const store = new RepositorySnapshots(db.env, db.request);
    await store.save(key, 'a'.repeat(40), new ContextIndex(source), Date.now() - 6 * 60_000);
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const app = { checkout: async () => {
        await gate;
        return { revision: 'b'.repeat(40), download: (target: string) => fs.writeFile(path.join(target, 'file.ts'), 'export const value = 2;') };
    } } as unknown as GitHubApp;
    const repository = new GitHubRepository(app, repo, state, store), background: Promise<void>[] = [];
    await repository.ensure(signal(), job => background.push(job));
    assert.equal(background.length, 1);
    const lease = repository.acquire()!;
    assert.match(await lease.index.readSource('file.ts', 1, 1), /value = 1/);
    release(); await Promise.all(background);
    assert.equal(repository.status().revision, 'b'.repeat(40));
    assert.match(await lease.index.readSource('file.ts', 1, 1), /value = 1/, 'existing readers keep their pinned source');
    lease.release();
});

test('different functions share a refresh lease and the waiting function restores the published result', async t => {
    const firstRoot = await directory(t), secondRoot = await directory(t), db = recordsDatabase();
    let calls = 0;
    const app = { checkout: async () => {
        calls++; await new Promise(resolve => setTimeout(resolve, 30));
        return { revision: 'a'.repeat(40), download: (target: string) => fs.writeFile(path.join(target, 'file.ts'), 'export const value = 1;') };
    } } as unknown as GitHubApp;
    const first = new GitHubRepository(app, repo, firstRoot, new RepositorySnapshots(db.env, db.request));
    const second = new GitHubRepository(app, repo, secondRoot, new RepositorySnapshots(db.env, db.request));
    await Promise.all([first.ensure(signal()), second.ensure(signal())]);
    assert.equal(calls, 1);
    for (const repository of [first, second]) {
        const lease = repository.acquire()!; assert.ok(lease);
        assert.match(await lease.index.readSource('file.ts', 1, 1), /value = 1/); lease.release();
    }
});

test('large snapshots span bounded records and a failed publication never replaces the current head', async t => {
    const root = await directory(t), cold = await directory(t), db = recordsDatabase();
    for (let i = 0; i < 3; i++) { await fs.writeFile(path.join(root, i + '.md'), randomBytes(200000).toString('base64')); }
    const store = new RepositorySnapshots(db.env, db.request), index = new ContextIndex(root);
    await store.save(key, 'a'.repeat(40), index, Date.now());
    assert.ok((await store.head(key))!.current.chunks > 1);
    const restored = (await new RepositorySnapshots(db.env, db.request).restore(key, cold))!;
    assert.equal((await restored.index.refresh()).revision, (await index.refresh()).revision);
    await fs.writeFile(path.join(root, 'changed.ts'), 'export const updated = 2;');
    db.fail('repository-snapshots');
    await assert.rejects(store.save(key, 'b'.repeat(40), index, Date.now() + 1), /persistence unavailable/);
    assert.equal((await store.head(key))?.current.revision, 'a'.repeat(40));
    db.fail();
    await store.remove(key);
    assert.equal(await store.restore(key, cold), undefined);
});

test('corrupt persisted source chunks are rejected before they can be served', async t => {
    const root = await directory(t), cold = await directory(t), db = recordsDatabase();
    await fs.writeFile(path.join(root, 'file.ts'), 'export const value = 1;');
    const store = new RepositorySnapshots(db.env, db.request);
    await store.save(key, 'a'.repeat(40), new ContextIndex(root), Date.now());
    const chunk = [...db.rows.values()].find(row => row.namespace === 'repository-source-chunks')!;
    chunk.value.data = Buffer.from('incorrect data').toString('base64');
    await assert.rejects(store.restore(key, cold), /checksum/);
});

test('repository previews bound the diagram and omit paths and source data', () => {
    const paths = Array.from({ length: 60 }, (_, i) => 'private-name-' + i + '.ts');
    const preview = repositoryPreview(paths.map(path => ({ path, dependencies: paths.filter(other => other !== path) })));
    assert.equal(preview.files, 60);
    assert.equal(preview.imports, 60 * 59);
    assert.equal(preview.arcs.length, 40);
    assert.equal(preview.columns, 28);
    assert.ok(!JSON.stringify(preview).includes('private-name'));
    assert.deepEqual(repositoryPreview([]).arcs, []);
});
