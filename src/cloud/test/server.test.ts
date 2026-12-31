import * as assert from 'node:assert/strict';
import { createHash, generateKeyPairSync, randomBytes, randomUUID, verify } from 'node:crypto';
import { once } from 'node:events';
import { promises as fs } from 'node:fs';
import { request as httpRequest } from 'node:http';
import type { AddressInfo } from 'node:net';
import * as os from 'node:os';
import * as path from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { create } from 'tar';
import { createCloudServer } from '../server';

async function fixture() {
    const temporary = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'codemap-cloud-')));
    const alpha = { id: 'alpha', root: path.join(temporary, 'alpha'), token: randomBytes(32).toString('hex') };
    const beta = { id: 'beta', root: path.join(temporary, 'beta'), token: randomBytes(32).toString('hex') };
    const state = path.join(temporary, 'state');
    await Promise.all([alpha.root, beta.root, state].map(directory => fs.mkdir(directory)));
    await fs.writeFile(path.join(alpha.root, 'main.ts'), 'export const workspace = "alpha-only";\n');
    await fs.writeFile(path.join(beta.root, 'main.ts'), 'export const workspace = "beta-only";\n');
    const env = { CODEMAP_STATE_DIR: state, CODEMAP_WORKSPACES: JSON.stringify([alpha, beta]) };
    return { alpha, beta, state, env, cleanup: () => fs.rm(temporary, { recursive: true, force: true }) };
}

async function withServer(env: NodeJS.ProcessEnv, run: (base: string) => Promise<void>, options?: Parameters<typeof createCloudServer>[1]) {
    const server = await createCloudServer(env, options);
    try {
        server.listen(0, '127.0.0.1');
        await once(server, 'listening');
        await run(`http://127.0.0.1:${(server.address() as AddressInfo).port}`);
    } finally {
        if (server.listening) {
            await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
        }
    }
}

async function connect(client: Client, base: string, { id, token }: { id: string; token: string }) {
    await client.connect(new StreamableHTTPClientTransport(new URL(`/workspaces/${id}/mcp`, base), {
        requestInit: { headers: { Authorization: `Bearer ${token}` } }
    }));
}

function toolText(result: Awaited<ReturnType<Client['callTool']>>): string {
    assert.ok(Array.isArray(result.content));
    const item = result.content[0];
    assert.equal(item?.type, 'text');
    return item.text;
}

test('readiness detects a missing mount and recovers while liveness stays up', async t => {
    const { alpha, env, cleanup } = await fixture();
    t.after(cleanup);
    await withServer(env, async base => {
        const probe = () => fetch(base + '/readyz?route=readyz');
        assert.deepEqual(await (await probe()).json(), { status: 'ready' });
        await fs.rename(alpha.root, alpha.root + '-offline');
        assert.equal((await probe()).status, 503);
        assert.equal((await fetch(base + '/healthz')).status, 200);
        await fs.rename(alpha.root + '-offline', alpha.root);
        assert.equal((await probe()).status, 200);
    });
});

test('cloud transport protects project source and preserves receipts and memory over restart', { timeout: 15_000 }, async t => {
    const { alpha, beta, state, env, cleanup } = await fixture();
    t.after(cleanup);
    let sessionId = '';
    let receipt = '';
    let memoryId = '';
    await withServer(env, async base => {
        const url = `${base}/workspaces/alpha/mcp`;
        const headers = { Authorization: `Bearer ${alpha.token}`, Accept: 'application/json, text/event-stream', 'Content-Type': 'application/json' };
        assert.deepEqual(await (await fetch(`${base}/healthz`)).json(), { status: 'ok' });
        assert.equal((await fetch(url, { method: 'POST' })).status, 401);
        assert.equal((await fetch(`${base}/workspaces/beta/mcp`, { method: 'POST', headers })).status, 401);
        assert.equal((await fetch(url, { method: 'POST', headers: { ...headers, Origin: 'https://example.com' } })).status, 403);
        assert.equal((await fetch(url, { headers })).status, 405);
        assert.equal((await fetch(url, { method: 'POST', headers, body: ' '.repeat(65 * 1024) })).status, 413);

        const writer = new Client({ name: 'alpha-writer', version: '1' });
        const other = new Client({ name: 'beta-reader', version: '1' });
        try {
            await Promise.all([connect(writer, base, alpha), connect(other, base, beta)]);
            assert.ok((await writer.listTools()).tools.some(tool => tool.name === 'codemap_context'));
            const packet = await writer.callTool({ name: 'codemap_context', arguments: { query: 'workspace' } });
            assert.equal(packet.isError, undefined, toolText(packet));
            const context = JSON.parse(toolText(packet));
            const pilot = await (await fetch(`${base}/workspaces/alpha/pilot`, { headers: { Authorization: `Bearer ${alpha.token}` } })).json();
            assert.ok(pilot.agentVerifiedAt);
            assert.match(context.items.join(' '), /alpha-only/);
            assert.doesNotMatch(toolText(packet), /beta-only/);
            ({ sessionId, receipt } = context);
            assert.ok(sessionId && receipt);

            const wrongSession = await other.callTool({ name: 'codemap_session', arguments: { action: 'ack', sessionId, receipt } });
            assert.equal(wrongSession.isError, true);
            assert.match(toolText(wrongSession), /Unknown session/);
            assert.deepEqual(await fs.readdir(path.join(state, 'beta', '.codemap')), []);
            const missingMemory = await writer.callTool({ name: 'codemap_memory', arguments: { action: 'get', id: randomUUID() } });
            assert.equal(missingMemory.isError, true);

            const memory = await writer.callTool({ name: 'codemap_memory', arguments: { action: 'put', sessionId,
                input: { title: 'Alpha decision', body: 'Private shared memory for alpha.', kind: 'decision',
                    sources: [{ path: 'main.ts', start: 1, end: 1 }] } } });
            assert.equal(memory.isError, undefined, toolText(memory));
            ({ id: memoryId } = JSON.parse(toolText(memory)));
            const saved = await writer.callTool({ name: 'codemap_context', arguments: { sessionId, capture: [
                { kind: 'requirement', title: 'Export retention', body: 'Exports must expire after seven days.' }
            ] } });
            assert.equal(saved.isError, undefined, toolText(saved));
            assert.equal(JSON.parse(toolText(saved)).entries[0].status, 'saved');

            const source = await other.callTool({ name: 'codemap_source', arguments: { path: 'main.ts', start: 1, end: 1 } });
            assert.match(toolText(source), /beta-only/);
            assert.doesNotMatch(toolText(source), /alpha-only/);
            const search = await other.callTool({ name: 'codemap_memory', arguments: { action: 'search' } });
            assert.equal(toolText(search), '[]');
        } finally {
            await Promise.all([writer.close(), other.close()]);
        }
    });

    await withServer(env, async base => {
        const reader = new Client({ name: 'alpha-reader', version: '1' });
        try {
            await connect(reader, base, alpha);
            const ack = await reader.callTool({ name: 'codemap_session', arguments: { action: 'ack', sessionId, receipt } });
            assert.equal(JSON.parse(toolText(ack)).acknowledged, receipt);
            const search = await reader.callTool({ name: 'codemap_memory', arguments: { action: 'search', query: 'Alpha decision' } });
            assert.equal(JSON.parse(toolText(search))[0].id, memoryId);
            const recalled = await reader.callTool({ name: 'codemap_context', arguments: { query: 'export retention' } });
            assert.match(toolText(recalled), /expire after seven days/);
            assert.match(toolText(recalled), /Uncited conversation context/);
            const url = `${base}/workspaces/alpha/memory?query=export%20retention`;
            assert.equal((await fetch(url)).status, 401);
            assert.equal((await fetch(url, { headers: { Authorization: `Bearer ${beta.token}` } })).status, 401);
            const browserNotes = await (await fetch(url, { headers: { Authorization: `Bearer ${alpha.token}` } })).json();
            assert.equal(browserNotes.notes.length, 1);
            assert.equal(browserNotes.notes[0].title, 'Export retention');
            assert.equal(browserNotes.notes[0].freshness, 'uncited');
        } finally {
            await reader.close();
        }
    });
    assert.deepEqual(await fs.readdir(alpha.root), ['main.ts']);
    assert.deepEqual(await fs.readdir(beta.root), ['main.ts']);
});

test('cloud configuration fails closed for duplicate credentials, overlapping source, and redirected state', async t => {
    const { alpha, beta, state, env, cleanup } = await fixture();
    t.after(cleanup);
    const configure = (...projects: Array<typeof alpha>) => createCloudServer({ ...env, CODEMAP_WORKSPACES: JSON.stringify(projects) });
    await assert.rejects(configure(alpha, { ...beta, token: alpha.token }), /unique/);
    await assert.rejects(configure(alpha, { ...beta, root: alpha.root }), /overlaps/);
    await assert.rejects(configure({ ...alpha, root: state }), /overlaps/);
    await fs.symlink(beta.root, path.join(state, alpha.id), 'dir');
    await assert.rejects(configure(alpha), /symlink/);
});

test('public assets negotiate gzip and revalidate while private data stays uncached', async t => {
    const { env, state, cleanup } = await fixture();
    t.after(cleanup);
    const assetsDir = path.join(state, 'public');
    await fs.mkdir(assetsDir);
    const cssFile = path.join(assetsDir, 'workbench.css');
    const css = '.example { color: #fff; }\n'.repeat(200);
    await fs.writeFile(cssFile, css);
    await withServer(env, async base => {
        const url = base + '/workbench.css';
        const raw = await fetch(url, { headers: { 'Accept-Encoding': 'identity' } });
        assert.equal(await raw.text(), css);
        const compressed = await fetch(url, { headers: { 'Accept-Encoding': 'gzip' } });
        assert.equal(compressed.headers.get('content-encoding'), 'gzip');
        assert.equal(await compressed.text(), css);
        assert.ok(Number(compressed.headers.get('content-length')) < Buffer.byteLength(css));
        assert.notEqual(raw.headers.get('etag'), compressed.headers.get('etag'));
        assert.equal(compressed.headers.get('vary'), 'Accept-Encoding');
        assert.match(compressed.headers.get('cache-control')!, /must-revalidate/);
        const unchanged = await fetch(url, { headers: { 'Accept-Encoding': 'gzip', 'If-None-Match': 'W/' + compressed.headers.get('etag') } });
        assert.equal(unchanged.status, 304);
        assert.equal(await unchanged.text(), '');
        assert.equal((await fetch(url, { headers: { 'Accept-Encoding': 'gzip;q=0' } })).headers.get('content-encoding'), null);
        await fs.writeFile(cssFile, css + '.updated { display: block; }');
        const changed = await fetch(url, { headers: { 'If-None-Match': raw.headers.get('etag')!, 'Accept-Encoding': 'identity' } });
        assert.equal(changed.status, 200);
        assert.match(await changed.text(), /updated/);
        const denied = await fetch(base + '/workspaces/alpha/network', { headers: { 'If-None-Match': '*' } });
        assert.equal(denied.status, 401);
        assert.equal(denied.headers.get('cache-control'), 'no-store');
    }, { assetsDir });
});

test('the graph workspace serves the dashboard and protects real maps and full source', async t => {
    const { alpha, beta, env, cleanup } = await fixture();
    t.after(cleanup);
    await fs.writeFile(path.join(alpha.root, 'main.py'), 'def build_order():\n    return "alpha-only"\n');
    await withServer(env, async base => {
        const root = await fetch(`${base}/?workspace=alpha`);
        assert.equal(root.status, 200);
        assert.match(root.headers.get('content-security-policy') ?? '', /frame-ancestors 'none'/);
        assert.match(await root.text(), /Dependency graph/);
        assert.match((await fetch(`${base}/workbench.js`)).headers.get('content-type') ?? '', /javascript/);
        assert.match((await fetch(`${base}/mobile.css`)).headers.get('content-type') ?? '', /text\/css/);

        const url = `${base}/workspaces/alpha/map?language=Python&q=build_order`;
        const headers = { Authorization: `Bearer ${alpha.token}` };
        assert.equal((await fetch(url)).status, 401);
        assert.equal((await fetch(url, { headers: { Authorization: `Bearer ${beta.token}` } })).status, 401);
        assert.equal((await fetch(url, { headers: { ...headers, Origin: 'https://elsewhere.example' } })).status, 403);
        const map = await (await fetch(url, { headers: { ...headers, Origin: base } })).json();
        assert.deepEqual(map.files, [{ path: 'main.py', language: 'Python', symbols: 1 }]);
        assert.equal(map.total, 2);
        assert.equal((await fetch(`${base}/workspaces/alpha/file?path=..%2Fbeta%2Fmain.ts`, { headers })).status, 404);
        const view = await (await fetch(`${base}/workspaces/alpha/file?path=main.py&line=2`, { headers })).json();
        assert.equal(view.declarations[0].name, 'build_order');
        assert.match(view.source, /2: +return "alpha-only"/);
        assert.doesNotMatch(view.source, /def build_order/);
        await fs.writeFile(path.join(alpha.root, 'main.py'), 'print(1)');
        for (const kind of ['file', 'map', 'impact', 'trace', 'network']) {
            assert.equal((await fetch(base + '/workspaces/alpha/' + kind + '?revision=' + map.revision, { headers })).status, 409);
        }
    }, { assetsDir: path.resolve(__dirname, '../../../src/cloud/web') });
});

test('workspace maps, filters, networks and source views expose all supported language families', async t => {
    const { alpha, env, cleanup } = await fixture();
    t.after(cleanup);
    const sources: Array<[string, string, string]> = [
        ['app.js', 'JavaScript', 'export function run() {}'], ['app.tsx', 'TypeScript', 'export const App = () => <h1>Hello</h1>;'],
        ['index.html', 'HTML', '<script src="./app.js"></script>'], ['style.css', 'CSS', '.app { color: red; }'],
        ['schema.sql', 'SQL', 'CREATE TABLE users (id INT);'], ['app.py', 'Python', 'def run():\n    pass'],
        ['App.java', 'Java', 'public class App {}'], ['run.sh', 'Shell', 'run() { echo hello; }'],
        ['App.cs', 'C#', 'public class App {}'], ['app.cpp', 'C++', 'int main() { return 0; }'],
        ['run.ps1', 'PowerShell', 'function Get-Value { return 1 }'], ['app.c', 'C', 'int main(void) { return 0; }'],
        ['app.php', 'PHP', '<?php function run() {}'], ['app.go', 'Go', 'package main\nfunc main() {}'],
        ['app.rs', 'Rust', 'pub fn run() {}'], ['App.kt', 'Kotlin', 'fun run() {}'],
        ['App.vue', 'Vue', '<script setup>import "./app.js";</script>'], ['App.svelte', 'Svelte', '<h1>Hello</h1>'],
        ['page.astro', 'Astro', '<h1>Hello</h1>'], ['Index.cshtml', 'Razor', '<h1>Hello</h1>']
    ];
    await Promise.all(sources.map(([name, , content]) => fs.writeFile(path.join(alpha.root, name), content)));
    await withServer(env, async base => {
        const headers = { Authorization: `Bearer ${alpha.token}` };
        const get = async (route: string) => {
            const response = await fetch(base + '/workspaces/alpha/' + route, { headers });
            assert.equal(response.status, 200, route);
            return response.json();
        };
        const network = await get('network');
        for (const [name, language] of sources) {
            const map = await get('map?' + new URLSearchParams({ language }));
            assert.ok(map.files.some((file: { path: string; language: string }) => file.path === name && file.language === language), name);
            assert.equal(network.languages[network.paths.indexOf(name)], language, name);
            const source = await get('file?' + new URLSearchParams({ path: name }));
            assert.equal(source.file.language, language, name);
            assert.match(source.source, /1:/);
        }
        const html = network.paths.indexOf('index.html');
        assert.deepEqual(network.imports[html].map((id: number) => network.paths[id]), ['app.js']);
    });
});

test('the file explorer lists paginated folders and files with scoped language filters', async t => {
    const { alpha, env, cleanup } = await fixture();
    t.after(cleanup);
    for (const folder of ['src', 'src/nested', 'src-other']) { await fs.mkdir(path.join(alpha.root, folder)); }
    await Promise.all([
        ...Array.from({ length: 101 }, (_, index) => fs.writeFile(path.join(alpha.root, `item${index}.ts`), 'export const item = 1;\n')),
        fs.writeFile(path.join(alpha.root, 'src/entry.ts'), 'export const entry = 1;\n'),
        fs.writeFile(path.join(alpha.root, 'src/nested/example.py'), 'def example():\n    pass\n'),
        fs.writeFile(path.join(alpha.root, 'src-other/other.py'), 'def other():\n    pass\n')
    ]);
    await withServer(env, async base => {
        const headers = { Authorization: `Bearer ${alpha.token}` };
        const list = async (query: string) => {
            const response = await fetch(`${base}/workspaces/alpha/map?${query}`, { headers });
            assert.equal(response.status, 200);
            return response.json();
        };
        const root = await list('folder=');
        assert.deepEqual(root.directories, [{ path: 'src', count: 2 }, { path: 'src-other', count: 1 }]);
        assert.equal(root.files.length, 98);
        assert.equal(root.files[2].path, 'item2.ts');
        assert.equal(root.next, 100);
        const remainder = await list('folder=&offset=100');
        assert.deepEqual(remainder.directories, []);
        assert.deepEqual(remainder.files.map((file: { path: string }) => file.path), ['item98.ts', 'item99.ts', 'item100.ts', 'main.ts']);
        assert.equal(remainder.next, undefined);
        const src = await list('folder=src&language=Python');
        assert.deepEqual(src.directories, [{ path: 'src/nested', count: 1 }]);
        assert.equal(src.matches, 1);
        assert.equal(src.counts.Python, 2);
        assert.deepEqual(src.files, []);
        const search = await list('q=other');
        assert.equal(search.directories, undefined);
        assert.equal(search.files[0].path, 'src-other/other.py');
        assert.equal((await fetch(`${base}/workspaces/alpha/map?folder=..`, { headers })).status, 400);
    });
});

test('repository network includes isolated files and every resolved edge without exposing source', async t => {
    const { alpha, beta, env, cleanup } = await fixture();
    t.after(cleanup);
    const names = Array.from({ length: 105 }, (_, i) => 'part' + i);
    await Promise.all(names.map(name => fs.writeFile(path.join(alpha.root, name + '.ts'),
        "export const value = 'private content';\n")));
    await fs.writeFile(path.join(alpha.root, 'hub.ts'), names.map(name => "import './" + name + "';").join('\n'));
    await withServer(env, async base => {
        const url = base + '/workspaces/alpha/network';
        const headers = { Authorization: 'Bearer ' + alpha.token };
        assert.equal((await fetch(url)).status, 401);
        assert.equal((await fetch(url, { headers: { Authorization: 'Bearer ' + beta.token } })).status, 401);
        assert.equal((await fetch(url, { headers: { ...headers, Origin: 'https://other.example' } })).status, 403);
        const graph = await (await fetch(url, { headers })).json();
        assert.equal(graph.paths.length, 107);
        assert.deepEqual(graph.imports[graph.paths.indexOf('main.ts')], []);
        assert.deepEqual(graph.imports[graph.paths.indexOf('hub.ts')].map((id: number) => graph.paths[id]).sort(),
            names.map(name => name + '.ts').sort());
        assert.doesNotMatch(JSON.stringify(graph), /private content|alpha-only/);
    });
});

test('import tracing returns the shortest directed path and cites the importing lines', async t => {
    const { alpha, env, cleanup } = await fixture();
    t.after(cleanup);
    await Promise.all([
        fs.writeFile(path.join(alpha.root, 'main.ts'), "export { middle } from './middle';\nexport { long } from './long';\n"),
        fs.writeFile(path.join(alpha.root, 'middle.ts'), "export { end as middle } from './end';\n"),
        fs.writeFile(path.join(alpha.root, 'long.ts'), "export { middle as long } from './middle';\n"),
        fs.writeFile(path.join(alpha.root, 'end.ts'), 'export const end = 1;\n')
    ]);
    await withServer(env, async base => {
        const route = `${base}/workspaces/alpha/trace`;
        const headers = { Authorization: `Bearer ${alpha.token}` };
        const forward = `${route}?from=main.ts&to=end.ts`;
        assert.equal((await fetch(forward)).status, 401);
        assert.deepEqual((await (await fetch(forward, { headers })).json()).steps,
            [{ path: 'main.ts', line: 1 }, { path: 'middle.ts', line: 1 }, { path: 'end.ts' }]);
        assert.equal((await (await fetch(`${route}?from=end.ts&to=main.ts`, { headers })).json()).steps, null);
        assert.equal((await fetch(`${route}?from=main.ts&to=missing.ts`, { headers })).status, 404);
    });
});

test('GitHub App sync pins the graph to a commit, keeps the previous graph during failures, and disconnects revoked repos',
    { timeout: 15_000 }, async t => {
    const { alpha, beta, env, cleanup } = await fixture();
    t.after(cleanup);
    const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
    const repository = { installationId: 12, repositoryId: 22, repository: 'example/alpha' };
    const config = { ...env, CODEMAP_WORKSPACES: JSON.stringify([{ id: alpha.id, token: alpha.token, github: repository }, beta]),
        CODEMAP_GITHUB_APP_ID: '1234', CODEMAP_GITHUB_SELF_SERVICE: '1', CODEMAP_GITHUB_CLIENT_ID: 'test-client',
        CODEMAP_GITHUB_APP_PRIVATE_KEY: privateKey.export({ type: 'pkcs8', format: 'pem' }).toString() };
    const first = 'a'.repeat(40), second = 'b'.repeat(40);
    const project = path.join(alpha.root, 'example-alpha');
    await fs.mkdir(project);
    await fs.writeFile(path.join(project, 'main.ts'), "// entry\nexport { shared } from './shared';\n");
    await fs.writeFile(path.join(project, 'shared.ts'), 'export const shared = "first revision";\n');
    await fs.symlink('shared.ts', path.join(project, 'alias.ts'));
    const makeArchive = async (name: string) => {
        const archive = path.join(alpha.root, name);
        await create({ cwd: alpha.root, file: archive, gzip: true }, ['example-alpha']);
        return await fs.readFile(archive);
    };
    const archiveA = await makeArchive('a.tgz');
    await fs.writeFile(path.join(project, 'shared.ts'), 'export const shared = "second revision";\n');
    const archiveB = await makeArchive('b.tgz');
    let head = first;
    let failure = 0;
    let minted = false;
    const request: typeof fetch = async (input, init) => {
        const url = new URL(String(input));
        const auth = new Headers(init?.headers).get('authorization');
        if (url.origin === 'https://codeload.github.com') {
            assert.equal(auth, null);
            if (failure === 500) { return new Response(null, { status: 500 }); }
            return new Response(new Uint8Array(url.pathname.endsWith(first) ? archiveA : archiveB));
        }
        assert.equal(url.origin, 'https://api.github.com');
        if (url.pathname === '/user/installations/12/repositories') {
            const repo = { id: 22, full_name: 'example/alpha', permissions: { pull: true } };
            return Response.json({ repositories: /^Bearer ghu_(member|teammate)$/.test(auth ?? '') ? [repo] : [] });
        }
        if (url.pathname === '/app/installations/12/access_tokens') {
            if (failure === 404) { return new Response(null, { status: 404 }); }
            assert.equal(init?.method, 'POST');
            assert.deepEqual(JSON.parse(String(init?.body)), { repository_ids: [22], permissions: { contents: 'read' } });
            const [header, claim, signature] = auth!.slice('Bearer '.length).split('.');
            assert.equal(JSON.parse(Buffer.from(claim, 'base64url').toString()).iss, '1234');
            assert.ok(verify('RSA-SHA256', Buffer.from(`${header}.${claim}`), publicKey, Buffer.from(signature, 'base64url')));
            minted = true;
            return Response.json({ token: 'installation-token' }, { status: 201 });
        }
        assert.equal(auth, 'Bearer installation-token');
        if (url.pathname === '/repos/example/alpha') { return Response.json({ id: 22, default_branch: 'main' }); }
        if (url.pathname === '/repos/example/alpha/commits/main') { return Response.json({ sha: head }); }
        assert.equal(url.pathname, `/repos/example/alpha/tarball/${head}`);
        return Response.redirect(`https://codeload.github.com/example/alpha/tar.gz/${head}`);
    };

    await withServer(config, async base => {
        const headers = { Authorization: `Bearer ${alpha.token}` };
        const member = { id: 'gh-12-22', token: 'ghu_member' };
        const teamHeaders = { Authorization: `Bearer ${member.token}` };
        const status = () => fetch(`${base}/workspaces/${member.id}/status`, { headers: teamHeaders }).then(response => response.json());
        const waitUntil = async (predicate: (value: { state: string; revision?: string }) => boolean) => {
            for (let i = 0; i < 200; i++) {
                const found = await status();
                if (predicate(found)) { return; }
                await delay(20);
            }
            assert.fail(JSON.stringify(await status()));
        };
        assert.deepEqual(await (await fetch(`${base}/github/config?route=github%2Fconfig`)).json(), { clientId: 'test-client' });
        const enroll = `${base}/github/workspaces?installationId=12&repository=example%2Falpha`;
        assert.equal((await fetch(enroll, { method: 'POST', headers: { Authorization: 'Bearer ghu_outsider' } })).status, 403);
        const enrolled = await (await fetch(enroll, { method: 'POST', headers: teamHeaders })).json();
        assert.equal(enrolled.mcp, `/workspaces/${member.id}/mcp`);
        assert.equal((await fetch(`${base}${enrolled.status}`, { headers })).status, 401);
        assert.equal((await fetch(`${base}${enrolled.status}`, { headers: { Authorization: 'Bearer ghu_outsider' } })).status, 401);
        await waitUntil(value => value.revision === first);
        assert.ok(minted);
        const client = new Client({ name: 'github-check', version: '1' });
        try {
            await connect(client, base, member);
            const source = (filePath: string) => client.callTool({ name: 'codemap_source', arguments: { path: filePath, start: 1, end: 1 } });
            const graph = await client.callTool({ name: 'codemap_graph', arguments: { path: 'shared.ts', direction: 'dependents' } });
            assert.match(JSON.parse(toolText(graph)).items[0], /main\.ts → shared\.ts\nmain\.ts:2 @/);
            const impact = await client.callTool({ name: 'codemap_context', arguments: { impact: { path: 'shared.ts' } } });
            assert.match(JSON.parse(toolText(impact)).items[0], /Dependent module main\.ts\nmain\.ts:2 @.+ → shared\.ts/);
            assert.equal((await source('alias.ts')).isError, true);
            assert.match(toolText(await source('shared.ts')), /first revision/);
            head = second;
            failure = 500;
            await waitUntil(value => value.state === 'stale' && value.revision === first);
            assert.match(toolText(await source('shared.ts')), /first revision/);
            failure = 0;
            await waitUntil(value => value.revision === second);
            assert.match(toolText(await source('shared.ts')), /second revision/);
            failure = 404;
            await waitUntil(value => value.state === 'disconnected');
            for (let i = 0; i < 100 && (await fetch(base + '/readyz')).ok; i++) { await delay(20); }
            assert.equal((await fetch(base + '/readyz')).status, 503);
            assert.equal((await fetch(`${base}${enrolled.mcp}`, { method: 'POST', headers: teamHeaders })).status, 503);
        } finally { await client.close(); }
    }, { request, pollMs: 30 });

    failure = 0;
    await withServer(config, async base => {
        const response = await fetch(`${base}/workspaces/gh-12-22/status`, { headers: { Authorization: 'Bearer ghu_teammate' } });
        assert.equal(response.status, 200);
        assert.equal((await response.json()).repository, 'example/alpha');
    }, { request, pollMs: 30 });
});

test('GitHub browser sign-in binds the callback to the browser and connects readable repositories without MCP credentials',
    { timeout: 15_000 }, async t => {
    const { alpha, env, cleanup } = await fixture();
    t.after(cleanup);
    const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
    const origin = 'https://codemap.example';
    const config = { ...env, CODEMAP_PUBLIC_ORIGIN: origin, CODEMAP_GITHUB_APP_SLUG: 'codemap-test', CODEMAP_GITHUB_APP_ID: '1234',
        CODEMAP_GITHUB_SELF_SERVICE: '1', CODEMAP_GITHUB_CLIENT_ID: 'test-client', CODEMAP_GITHUB_CLIENT_SECRET: 'test-secret',
        CODEMAP_GITHUB_APP_PRIVATE_KEY: privateKey.export({ type: 'pkcs8', format: 'pem' }).toString() };
    const checkout = path.join(alpha.root, 'checkout');
    await fs.mkdir(checkout);
    await fs.copyFile(path.join(alpha.root, 'main.ts'), path.join(checkout, 'main.ts'));
    const snapshot = path.join(alpha.root, 'checkout.tgz');
    await create({ cwd: alpha.root, file: snapshot, gzip: true }, ['checkout']);
    const archive = await fs.readFile(snapshot);
    const head = 'b'.repeat(40);
    const project = { id: 22, full_name: 'example/alpha', private: true, pushed_at: '2026-10-01T12:00:00Z', permissions: { pull: true, admin: false } };
    let challenge: string | null = null;
    let exchanges = 0;
    const request: typeof fetch = async (input, init) => {
        const url = new URL(String(input));
        const auth = new Headers(init?.headers).get('authorization');
        if (url.href === 'https://github.com/login/oauth/access_token') {
            exchanges++;
            assert.equal(init?.method, 'POST');
            const body = new URLSearchParams(String(init?.body));
            assert.equal(body.get('client_secret'), 'test-secret');
            assert.equal(body.get('redirect_uri'), `${origin}/github/ui/callback`);
            assert.equal(createHash('sha256').update(body.get('code_verifier')!).digest('base64url'), challenge);
            return Response.json({ access_token: 'ghu_member', expires_in: 3600 });
        }
        if (url.origin === 'https://codeload.github.com') { return new Response(new Uint8Array(archive)); }
        switch (url.pathname) {
            case '/user':
                assert.equal(auth, 'Bearer ghu_member');
                return Response.json({ login: 'octocat' });
            case '/user/installations':
                assert.equal(auth, 'Bearer ghu_member');
                return Response.json({ total_count: 2, installations: [{ id: 12, account: { login: 'example', type: 'Organization' } },
                    { id: 13, account: { login: 'suspended' }, suspended_at: '2026-10-10' }] });
            case '/user/installations/12/repositories':
                assert.equal(auth, 'Bearer ghu_member');
                return Response.json({ total_count: 2, repositories: [project,
                    { id: 23, full_name: 'example/restricted', permissions: { pull: false } }] });
            case '/app/installations/12/access_tokens':
                return Response.json({ token: 'installation-token' });
            case '/repos/example/alpha':
                return Response.json({ id: 22, default_branch: 'main' });
            case '/repos/example/alpha/commits/main':
                return Response.json({ sha: head });
            case `/repos/example/alpha/tarball/${head}`:
                return Response.redirect(`https://codeload.github.com/example/alpha/tar.gz/${head}`);
            default:
                assert.fail(`Unexpected GitHub API call ${url.href}`);
        }
    };
    await withServer(config, async base => {
        // Model an HTTPS reverse proxy forwarding the original Host over loopback HTTP.
        const request = (route: string, { method = 'GET', headers = {}, body }: { method?: string; headers?: Record<string, string>; body?: string } = {}) =>
            new Promise<Response>((resolve, reject) => {
                httpRequest(`${base}${route}`, { method, headers: { Host: 'codemap.example', ...headers } }, response => {
                    const resultHeaders = new Headers();
                    for (const [name, value] of Object.entries(response.headersDistinct)) {
                        for (const item of value ?? []) { resultHeaders.append(name, item); }
                    }
                    const chunks: Buffer[] = [];
                    response.on('data', chunk => chunks.push(chunk));
                    response.on('end', () => resolve(new Response(Buffer.concat(chunks), { status: response.statusCode, headers: resultHeaders })));
                    response.on('error', reject);
                }).on('error', reject).end(body);
            });
        const browser = (action: string, init?: Parameters<typeof request>[1]) => request(`/github/ui/${action}`, init);
        assert.equal((await fetch(`${base}/github/ui/session`)).status, 403);
        assert.equal((await browser('installations')).status, 401);
        const start = await browser('sign-in?repo=gh-12-22');
        assert.equal(start.status, 303);
        const authorize = new URL(start.headers.get('location')!);
        assert.equal(authorize.origin, 'https://github.com');
        assert.equal(authorize.searchParams.get('redirect_uri'), `${origin}/github/ui/callback`);
        assert.equal(authorize.searchParams.get('code_challenge_method'), 'S256');
        challenge = authorize.searchParams.get('code_challenge');
        const state = authorize.searchParams.get('state');
        const stateHeader = start.headers.getSetCookie()[0];
        assert.match(stateHeader, /HttpOnly; SameSite=Lax; Max-Age=600; Secure/);
        const callback = `callback?code=code&state=${state}`;
        assert.equal((await browser(callback)).headers.get('location'), '/?github=signin-error');
        assert.equal(exchanges, 0);
        const flowHeaders = { Cookie: stateHeader.split(';')[0] };
        const signedIn = await browser(callback, { headers: flowHeaders });
        assert.equal(signedIn.headers.get('location'), '/?github=signed-in&repo=gh-12-22');
        assert.equal(exchanges, 1);
        assert.equal((await browser(callback, { headers: flowHeaders })).headers.get('location'), '/?github=signin-error');
        assert.equal(exchanges, 1);
        const sessionHeader = signedIn.headers.getSetCookie().find(cookie => cookie.startsWith('__Host-codemap-github-session='))!;
        assert.match(sessionHeader, /HttpOnly; SameSite=Lax; Max-Age=3600; Secure/);
        assert.doesNotMatch(sessionHeader, /ghu_member/);
        const headers = { Cookie: sessionHeader.split(';')[0] };
        assert.deepEqual(await (await browser('session', { headers })).json(),
            { enabled: true, login: 'octocat', installUrl: 'https://github.com/apps/codemap-test/installations/new' });
        assert.equal((await browser('installed?installation_id=999', { headers })).headers.get('location'), '/?github=installed');
        assert.deepEqual(await (await browser('installations', { headers })).json(), { installations: [{ id: 12, account: 'example', type: 'Organization' }] });
        assert.deepEqual(await (await browser('repositories?installationId=12', { headers })).json(), {
            repositories: [{ id: 22, name: 'example/alpha', private: true, pushedAt: '2026-10-01T12:00:00Z', connected: false }]
        });
        const post = (action: string, Origin = origin) => browser(action, { method: 'POST', headers: { ...headers, Origin } });
        assert.equal((await post('connect?installationId=12&repositoryId=22', 'https://another.example')).status, 403);
        assert.equal((await post('connect?installationId=12&repositoryId=23')).status, 403);
        const connected = await post('connect?installationId=12&repositoryId=22');
        assert.equal(connected.status, 200);
        assert.deepEqual(await connected.json(), { id: 'gh-12-22', repository: 'example/alpha' });
        let map: Response | undefined;
        for (let attempt = 0; attempt < 50; attempt++) {
            map = await request('/workspaces/gh-12-22/map', { headers });
            if (map.ok) { break; }
            await map.body?.cancel();
            await delay(40);
        }
        assert.equal(map?.status, 200);
        assert.equal((await map!.json()).entry, 'main.ts');
        const pilotView = await (await request('/workspaces/gh-12-22/pilot', { headers })).json();
        assert.equal(pilotView.canManage, false);
        for (const resource of ['pilot', 'billing', 'execute']) {
            assert.equal((await request('/workspaces/gh-12-22/' + resource, { method: 'POST', headers: {
                ...headers, Origin: origin, 'Content-Type': 'application/json' }, body: '{}' })).status, 403);
        }
        assert.equal((await request('/workspaces/gh-12-22/mcp', { headers, method: 'POST' })).status, 401);
        assert.equal((await request('/workspaces/alpha/map', { headers })).status, 401);
        const dashboard = await (await browser('dashboard', { headers })).json();
        assert.equal(dashboard.repositories.length, 1);
        assert.equal(dashboard.repositories[0].id, 'gh-12-22');
        assert.equal((await post('reindex?workspace=gh-12-22')).status, 202);
        assert.equal((await post('agent-create?workspace=alpha')).status, 403);
        const grant = await (await post('agent-create?workspace=gh-12-22')).json();
        assert.match(grant.credential, /^cma_/);
        const agentHeaders = { Authorization: `Bearer ${grant.credential}` };
        assert.equal((await request('/workspaces/gh-12-22/map', { headers: agentHeaders })).status, 401);
        assert.equal((await request('/workspaces/alpha/mcp', { method: 'POST', headers: agentHeaders })).status, 401);
        assert.notEqual((await request('/workspaces/gh-12-22/mcp', { method: 'POST', headers: agentHeaders })).status, 401);
        const agent = new Client({ name: 'read-only-agent', version: '1' });
        try {
            await connect(agent, base, { id: 'gh-12-22', token: grant.credential });
            const saved = await agent.callTool({ name: 'codemap_context', arguments: { capture: [
                { kind: 'decision', title: 'Export format', body: 'Use CSV.' }
            ] } });
            assert.equal(saved.isError, true);
            assert.match(toolText(saved), /read-only/);
        } finally { await agent.close(); }
        assert.equal((await post(`agent-revoke?workspace=gh-12-22&id=${grant.id}`)).status, 200);
        assert.equal((await request('/workspaces/gh-12-22/mcp', { method: 'POST', headers: agentHeaders })).status, 401);
        assert.equal((await post('agent-create?workspace=gh-12-22&scope=memory-write')).status, 403);
        project.permissions.admin = true;
        assert.equal((await (await request('/workspaces/gh-12-22/pilot', { headers })).json()).canManage, true);
        assert.equal((await request('/workspaces/gh-12-22/pilot', { method: 'POST', headers: { ...headers, Origin: origin,
            'Content-Type': 'application/json' }, body: JSON.stringify({ action: 'component.save', data: { name: 'Service', root: '', owner: 'Team', docs: '', lifecycle: 'experimental' } }) })).status, 200);
        const second = await (await post('agent-create?workspace=gh-12-22&name=Helper&scope=memory-write')).json();
        const list = await (await browser('agents?workspace=gh-12-22', { headers })).json();
        assert.equal(list.agents.length, 1);
        assert.equal(list.agents[0].name, 'Helper');
        assert.equal(list.agents[0].write, true);
        project.permissions.admin = false;
        assert.equal((await post('disconnect?workspace=gh-12-22')).status, 403);
        assert.equal((await post('sign-out')).status, 200);
        assert.equal((await request('/workspaces/gh-12-22/mcp', { method: 'POST',
            headers: { Authorization: 'Bearer ' + second.credential } })).status, 401);
        assert.equal((await request('/workspaces/gh-12-22/map', { headers })).status, 401);
    }, { request });
});
