import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { ContextIndex } from '../ContextIndex';
import { boundedText, estimateTokens, retrieve } from '../retrieve';
import { createContextServer } from '../server';
import { connectionGuide } from '../connections';

async function fixture(run: (root: string, index: ContextIndex) => Promise<void>) {
    const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'codemap-')));
    const write = async (name: string, content: string) => {
        await fs.mkdir(path.dirname(path.join(root, name)), { recursive: true });
        await fs.writeFile(path.join(root, name), content);
    };
    try {
        await write('src/auth.ts', 'export function authenticate(token: string): boolean {\n return token.length > 0;\n}\n');
        await write('src/ui/auth.ts', 'export const login = (user: string) => user;');
        await write('src/main.ts', "import { authenticate } from './auth';\nexport { login } from './ui/auth';\nexport const allowed = authenticate('test');\n");
        await write('README.md', '# Authentication\nToken validation belongs to the auth module.');
        await run(root, new ContextIndex(root));
    } finally { await fs.rm(root, { recursive: true, force: true }); }
}

test('indexes signatures and distinct file IDs, resolves imports, and returns bounded graph context', async () => {
    await fixture(async (_root, index) => {
        const snapshot = await index.refresh();
        assert.equal(snapshot.files.length, 4);
        assert.deepEqual(snapshot.files.find(file => file.path === 'src/main.ts')?.dependencies, ['src/auth.ts', 'src/ui/auth.ts']);
        const symbol = snapshot.files.find(file => file.path === 'src/auth.ts')!.symbols[0];
        assert.equal(symbol.signature, 'export function authenticate(token: string): boolean');
        assert.deepEqual([symbol.start, symbol.end], [1, 3]);
        const context = retrieve(snapshot, 'authenticate', 500);
        assert.match(context, /src\/auth.ts/);
        assert.match(context, /src\/main.ts/);
        assert.ok(estimateTokens(context) <= 500);
        assert.doesNotMatch(context, /return token.length/);
        assert.match(retrieve(snapshot, 'not_existing_symbol'), /No matches/);
        assert.match(retrieve(snapshot, 'the and'), /No matches/);
    });
});

test('content hashes reuse parses and refresh edits, deletions, and newly ignored files', async () => {
    await fixture(async (root, index) => {
        const first = await index.refresh();
        const cached = await new ContextIndex(root).refresh();
        assert.equal(cached.parsed, 0);
        assert.equal(cached.reused, first.files.length);
        assert.equal(cached.revision, first.revision);
        await fs.writeFile(path.join(root, 'src/auth.ts'), 'export function authorize() {}');
        await fs.rm(path.join(root, 'src/ui/auth.ts'));
        const changed = await index.refresh();
        assert.equal(changed.parsed, 1);
        assert.notEqual(changed.revision, first.revision);
        assert.deepEqual(changed.files.find(file => file.path === 'src/main.ts')?.dependencies, ['src/auth.ts']);
        assert.match(await index.readSource('src/auth.ts', 1, 1), /authorize/);
        await fs.writeFile(path.join(root, '.codemapignore'), 'src/auth.ts\n');
        assert.ok(!(await index.refresh()).files.some(file => file.path === 'src/auth.ts'));
        await assert.rejects(index.readSource('src/auth.ts', 1, 1), /not in the current index/);
    });
});

test('warm refresh reuses the snapshot and detects a same-size edit with its mtime restored', async () => {
    await fixture(async (root, index) => {
        const file = path.join(root, 'src/auth.ts');
        const cache = path.join(root, '.codemap/index.json');
        await fs.utimes(file, 1_700_000_000, 1_700_000_000);
        const first = await index.refresh();
        retrieve(first, 'authenticate');
        const cacheBefore = await fs.stat(cache, { bigint: true });
        const warm = await index.refresh();
        const cacheAfter = await fs.stat(cache, { bigint: true });
        assert.equal(warm.files, first.files);
        assert.equal(warm.parsed, 0);
        assert.equal(cacheAfter.ino, cacheBefore.ino);
        assert.equal(cacheAfter.mtimeNs, cacheBefore.mtimeNs);

        const content = await fs.readFile(file, 'utf8');
        await fs.writeFile(file, content.replace('authenticate', 'verifySecret'));
        await fs.utimes(file, 1_700_000_000, 1_700_000_000);
        const changed = await index.refresh();
        assert.equal(changed.parsed, 1);
        assert.notEqual(changed.revision, first.revision);
        assert.match(retrieve(changed, 'verifySecret'), /verifySecret/);
        assert.doesNotMatch(retrieve(first, 'verifySecret'), /src\/auth\.ts/);
    });
});

test('indexed retrieval finds inflected terms and partial identifiers and prioritizes exact paths', async () => {
    await fixture(async (root, index) => {
        await fs.writeFile(path.join(root, 'rules.ts'), 'export const accountPolicies = true;');
        await fs.writeFile(path.join(root, 'src/ui/auth.ts'), 'export const auth = true;');
        const snapshot = await index.refresh();
        assert.match(retrieve(snapshot, 'policy'), /rules\.ts/);
        assert.match(retrieve(snapshot, 'countpol'), /rules\.ts/);
        const exact = retrieve(snapshot, 'src/auth.ts');
        assert.ok(exact.indexOf('\nsrc/auth.ts @') > 0);
        assert.ok(exact.indexOf('\nsrc/ui/auth.ts @') > exact.indexOf('\nsrc/auth.ts @'));
    });
});

test('honors nested ignores and excludes credentials, symlinks, generated and oversized files', async () => {
    await fixture(async (root, index) => {
        await fs.mkdir(path.join(root, 'node_modules'));
        await fs.writeFile(path.join(root, 'node_modules/leak.ts'), 'export const leak = true;');
        await fs.writeFile(path.join(root, '.env.md'), 'secret');
        await fs.writeFile(path.join(root, 'secrets.ts'), 'secret');
        await fs.writeFile(path.join(root, '.gitignore'), 'ignored.ts\n');
        await fs.writeFile(path.join(root, 'ignored.ts'), 'secret');
        await fs.writeFile(path.join(root, 'src/.gitignore'), 'hidden.ts\n');
        await fs.writeFile(path.join(root, 'src/hidden.ts'), 'secret');
        await fs.writeFile(path.join(root, 'src/huge.ts'), 'x'.repeat(512 * 1024 + 1));
        await fs.symlink(path.join(root, 'src/auth.ts'), path.join(root, 'alias.ts'));
        const snapshot = await index.refresh();
        assert.equal(snapshot.files.length, 4);
        assert.equal(snapshot.skipped, 1);
        await assert.rejects(index.readSource('../outside.ts', 1, 1), /not in the current index/);
        await assert.rejects(index.readSource('alias.ts', 1, 1), /not in the current index/);
        await assert.rejects(index.readSource('src/auth.ts', 0, 1), /valid/);
        await assert.rejects(index.readSource('src/auth.ts', 1, 201), /200/);
        await assert.rejects(index.readSource('src/auth.ts', 100, 100), /File has/);
    });
});

test('resolves tsconfig aliases, require, dynamic imports, index modules and re-exports', async () => {
    await fixture(async (root, index) => {
        await fs.writeFile(path.join(root, 'tsconfig.json'), JSON.stringify({ compilerOptions: { baseUrl: '.', paths: { '@/*': ['src/*'] } } }));
        await fs.mkdir(path.join(root, 'src/util'));
        await fs.writeFile(path.join(root, 'src/util/index.ts'), 'export const helper = 1;');
        await fs.writeFile(path.join(root, 'src/main.ts'), "const auth = require('@/auth');\nconst lazy = import('./util');\nexport * from './ui/auth';");
        const before = await index.refresh();
        assert.deepEqual(before.files.find(file => file.path === 'src/main.ts')?.dependencies,
            ['src/auth.ts', 'src/ui/auth.ts', 'src/util/index.ts']);
        await fs.writeFile(path.join(root, 'tsconfig.json'), JSON.stringify({ compilerOptions: { baseUrl: '.', paths: { '@/*': ['src/ui/*'] } } }));
        const after = await index.refresh();
        assert.deepEqual(after.files.find(file => file.path === 'src/main.ts')?.dependencies, ['src/ui/auth.ts', 'src/util/index.ts']);
        assert.equal(after.parsed, 0);
        assert.deepEqual(before.files.find(file => file.path === 'src/main.ts')?.dependencies, ['src/auth.ts', 'src/ui/auth.ts', 'src/util/index.ts']);
    });
});

test('rejects symlinked caches and recovers invalid JSON caches', async () => {
    await fixture(async (root, index) => {
        await index.refresh();
        await fs.writeFile(path.join(root, '.codemap/index.json'), '{broken');
        assert.equal((await index.refresh()).files.length, 4);
        await fs.rm(path.join(root, '.codemap'), { recursive: true });
        await fs.symlink(path.join(root, 'src'), path.join(root, '.codemap'));
        await assert.rejects(index.refresh(), /not a symlink/);
    });
});

test('bounds unicode output and rejects invalid budgets', () => {
    for (const budget of [200, 500, 1200]) {
        const output = boundedText('🚀漢字'.repeat(2000), budget);
        assert.ok(estimateTokens(output) <= budget);
        assert.ok(!output.includes('\uFFFD'));
        assert.match(output, /Output limited/);
    }
    for (const budget of [-1, 0, 199, 8001, NaN, Infinity, 1200.1]) {
        assert.throws(() => boundedText('text', budget), /budget/);
    }
});

test('includes source filenames containing lock and excludes declaration files', async () => {
    await fixture(async (root, index) => {
        await fs.writeFile(path.join(root, 'src/clock.ts'), 'export const clock = 1;');
        await fs.writeFile(path.join(root, 'src/types.d.mts'), 'export declare const declaration: string;');
        const snapshot = await index.refresh();
        assert.ok(snapshot.files.some(file => file.path === 'src/clock.ts'));
        assert.ok(!snapshot.files.some(file => file.path.endsWith('.d.mts')));
    });
});

test('MCP client initializes, discovers four tools, retrieves context, and gets validation errors', async () => {
    await fixture(async (_root, index) => {
        const server = createContextServer(index);
        const client = new Client({ name: 'codemap-test', version: '1' });
        const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
        try {
            await server.connect(serverTransport);
            await client.connect(clientTransport);
            const list = await client.listTools();
            assert.deepEqual(list.tools.map(tool => tool.name), ['codemap_context', 'codemap_source', 'codemap_session', 'codemap_memory']);
            const result = await client.callTool({ name: 'codemap_context', arguments: { query: 'authenticate', budget: 500 } });
            assert.match(JSON.stringify(result.content), /authenticate/);
            const source = await client.callTool({ name: 'codemap_source', arguments: { path: 'src/auth.ts', start: 1, end: 3 } });
            assert.match(JSON.stringify(source.content), /return token.length/);
            const invalid = await client.callTool({ name: 'codemap_source', arguments: { path: '../secret.ts', start: 1, end: 3 } });
            assert.equal(invalid.isError, true);
            const budget = await client.callTool({ name: 'codemap_context', arguments: { budget: 1 } });
            assert.equal(budget.isError, true);
        } finally { await client.close(); await server.close(); }
    });
});

test('connection guide preserves paths with spaces and shell metacharacters as literal arguments', () => {
    const guide = connectionGuide("/project's folder/$(touch no)", '/install path/context-cli.js');
    assert.ok(guide.includes("'/project'\\''s folder/$(touch no)'"));
    assert.ok(guide.includes(JSON.stringify(['/install path/context-cli.js', 'serve', '--compact', '--root', "/project's folder/$(touch no)"], null, 2)));
});

test('standalone CLI serves MCP over stdio without the VS Code runtime', async () => {
    await fixture(async (root) => {
        const client = new Client({ name: 'codemap-stdio-test', version: '1' });
        const transport = new StdioClientTransport({ command: process.execPath,
            args: [path.resolve(__dirname, '../cli.js'), 'serve', '--root', root], stderr: 'pipe' });
        try {
            await client.connect(transport);
            const result = await client.callTool({ name: 'codemap_context', arguments: { query: 'authenticate' } });
            assert.match(JSON.stringify(result.content), /src\/auth.ts/);
        } finally { await client.close(); }
    });
});
