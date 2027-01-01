import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import { createServer, request as httpRequest } from 'node:http';
import type { AddressInfo } from 'node:net';
import { promises as fs } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { NetGarageAuth } from '../NetGarageAuth';
import { GitHubBrowser } from '../GitHubBrowser';
import { GitHubApp } from '../github';
import { createCloudServer } from '../server';
import { Records } from '../Records';
import { recordsDatabase } from './fixtures/records';
import { Enrollment } from '../Enrollment';
import { create as createTar } from 'tar';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';

const issuer = 'https://auth.netgarage.in/api/oidc';
const origin = 'https://codemap.example';
const keys = generateKeyPairSync('rsa', { modulusLength: 2048 });
const wrongKey = generateKeyPairSync('rsa', { modulusLength: 2048 });
const env = { NETGARAGE_AUTH_CLIENT_ID: 'codemap-test', NETGARAGE_AUTH_CLIENT_SECRET: 'test-server-secret', CODEMAP_PUBLIC_ORIGIN: origin };
const cookie = (response: Response, part: string) => response.headers.getSetCookie().find(value => value.startsWith(part + '='))?.split(';')[0];

async function fixture(directoryDb?: ReturnType<typeof recordsDatabase>, fullApp = false, hostedRepos = false) {
    const issuer = directoryDb ? 'https://org.example/oidc' : 'https://auth.netgarage.in/api/oidc';
    let archive: Buffer | undefined;
    const revision = 'a'.repeat(40);
    let exchanges = 0, githubExchanges = 0, refreshes = 0;
    let refreshGate: Promise<void> | undefined;
    let refreshReply: object | undefined;
    const codes = new Map<string, { nonce: string; challenge: string; subject: string; fault?: string }>();
    const provider: typeof fetch = async (input, init) => {
        const url = new URL(String(input));
        if (directoryDb && url.origin === directoryDb.env.SUPABASE_URL) { return directoryDb.request(input, init); }
        if (url.pathname.endsWith('/.well-known/openid-configuration')) {
            return Response.json({ issuer, authorization_endpoint: issuer + '/authorize', token_endpoint: issuer + '/token',
                userinfo_endpoint: issuer + '/userinfo', jwks_uri: issuer + '/jwks', response_types_supported: ['code'],
                id_token_signing_alg_values_supported: ['RS256'], token_endpoint_auth_methods_supported: ['client_secret_basic'] });
        }
        if (url.pathname.endsWith('/token')) {
            exchanges++;
            const authorization = new Headers(init?.headers).get('authorization');
            assert.ok(authorization); assert.ok(authorization.startsWith('Basic '));
            assert.deepEqual(Buffer.from(authorization.slice(6), 'base64').toString().split(':').map(value => decodeURIComponent(value)), ['codemap-test', 'test-server-secret']);
            const body = new URLSearchParams(String(init?.body));
            const code = codes.get(body.get('code')!); assert.ok(code);
            assert.equal(body.get('redirect_uri'), origin + '/auth/callback');
            assert.equal(createHash('sha256').update(body.get('code_verifier')!).digest('base64url'), code.challenge);
            if (code.fault === 'exchange') { return Response.json({ error: 'invalid_grant' }, { status: 400 }); }
            const time = Math.floor(Date.now() / 1000);
            const claims = { iss: code.fault === 'issuer' ? 'https://wrong.example' : issuer,
                aud: code.fault === 'audience' ? 'another-client' : 'codemap-test', sub: code.subject, iat: time,
                exp: code.fault === 'expired' ? time - 600 : time + 300, nonce: code.fault === 'nonce' ? 'wrong' : code.nonce };
            const encoded = Buffer.from(JSON.stringify({ alg: 'RS256', kid: 'test' })).toString('base64url') + '.' + Buffer.from(JSON.stringify(claims)).toString('base64url');
            const signature = sign('RSA-SHA256', Buffer.from(encoded), code.fault === 'signature' ? wrongKey.privateKey : keys.privateKey).toString('base64url');
            return Response.json({ access_token: code.subject + ':' + (code.fault || ''), token_type: 'Bearer', expires_in: 300, id_token: encoded + '.' + signature });
        }
        if (url.pathname.endsWith('/jwks')) { return Response.json({ keys: [{ ...keys.publicKey.export({ format: 'jwk' }), kid: 'test', alg: 'RS256', use: 'sig' }] }); }
        if (url.pathname.endsWith('/userinfo')) {
            const token = new Headers(init?.headers).get('authorization')!.split(' ')[1].split(':');
            return Response.json({ sub: token[1] === 'subject' ? 'someone-else' : token[0], name: token[0], email: 'person@netgarage.in', email_verified: false });
        }
        if (url.origin === 'https://github.com') {
            if (new URLSearchParams(String(init?.body)).get('grant_type') === 'refresh_token') {
                refreshes++; await refreshGate;
                if (refreshReply) { return Response.json(refreshReply); }
                return Response.json({ access_token: 'ghu_refreshed', expires_in: 28800, refresh_token: 'refresh-rotated', refresh_token_expires_in: 15552000 });
            }
            githubExchanges++; return Response.json({ access_token: 'ghu_test', expires_in: 28800, refresh_token: 'refresh-test', refresh_token_expires_in: 15552000 });
        }
        if (archive) {
            if (url.origin === 'https://codeload.github.com') { return new Response(new Uint8Array(archive)); }
            if (url.pathname === '/app/installations/1/access_tokens') { return Response.json({ token: 'installation-token' }); }
            if (url.pathname === '/repos/team/repo') { return Response.json({ id: 2, default_branch: 'main' }); }
            if (url.pathname === '/repos/team/repo/commits/main') { return Response.json({ sha: revision }); }
            if (url.pathname === '/repos/team/repo/tarball/' + revision) { return Response.redirect('https://codeload.github.com/team/repo/' + revision); }
        }
        if (url.pathname === '/user') { return Response.json({ login: 'github-person', id: 42 }); }
        if (url.pathname.endsWith('/repositories')) { return Response.json({ total_count: 1, repositories: [{ id: 2, full_name: 'team/repo', permissions: { pull: true, admin: true } }] }); }
        throw new Error('Unexpected provider endpoint');
    };
    const directory = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'codemap-identity-')));
    const configuredEnv = { ...env, ...(directoryDb ? { ...directoryDb.env, CODEMAP_ORGANIZATION: 'north',
        CODEMAP_OIDC_ISSUER: issuer, CODEMAP_REQUIRE_AUTH: '1' } : {}), CODEMAP_STATE_DIR: directory, CODEMAP_CONNECTIONS_KEY: 'a'.repeat(64) };
    let auth = (await NetGarageAuth.configure(configuredEnv, provider))!;
    const app = new GitHubApp('1', String(keys.privateKey.export({ format: 'pem', type: 'pkcs8' })), provider);
    const enrollment = await Enrollment.open(app, directory);
    await enrollment.enroll(1, 2, 'ghu_test');
    let github = GitHubBrowser.configure({ ...configuredEnv, CODEMAP_GITHUB_CLIENT_SECRET: 'github-secret', CODEMAP_GITHUB_APP_SLUG: 'codemap',
        CODEMAP_GITHUB_SELF_SERVICE: '1' }, 'github-client', enrollment, provider, () => 'ready', true, undefined, auth)!;
    const root = path.join(directory, 'repo'), stateDir = path.join(directory, 'state');
    if (fullApp) { await fs.mkdir(root); await fs.mkdir(stateDir); }
    if (hostedRepos) {
        const checkout = path.join(directory, 'checkout');
        await fs.mkdir(checkout);
        await fs.writeFile(path.join(checkout, 'index.ts'), 'export const status = "ready";\n');
        const file = path.join(directory, 'checkout.tgz');
        await createTar({ cwd: directory, file, gzip: true }, ['checkout']);
        archive = await fs.readFile(file);
        Object.assign(configuredEnv, { CODEMAP_GITHUB_SELF_SERVICE: '1', CODEMAP_GITHUB_CLIENT_ID: 'github-client',
            CODEMAP_GITHUB_CLIENT_SECRET: 'github-secret', CODEMAP_GITHUB_APP_SLUG: 'codemap', CODEMAP_GITHUB_APP_ID: '1',
            CODEMAP_GITHUB_APP_PRIVATE_KEY: keys.privateKey.export({ format: 'pem', type: 'pkcs8' }).toString() });
        // An unowned record represents a workspace created before account isolation.
        const old = await Enrollment.open(app, stateDir);
        await old.enroll(1, 2, 'ghu_test');
    }
    const cloud = fullApp ? await createCloudServer({ ...configuredEnv, CODEMAP_STATE_DIR: stateDir,
        CODEMAP_WORKSPACES: JSON.stringify([{ id: 'private', root, token: 'a'.repeat(64) }]) },
        { request: provider, assetsDir: path.resolve('src/cloud/web') }) : undefined;
    const server = createServer((request, response) => {
        if (cloud) { void cloud.handleRequest(request, response).catch(() => { response.writeHead(500); response.end(); }); return; }
        const url = new URL(request.url!, origin);
        const pending = url.pathname.startsWith('/auth/') ? auth.handle(request, response, url.pathname, url.searchParams) :
            github.handle(request, response, url.pathname, url.searchParams);
        void pending.catch(() => { response.writeHead(500); response.end(); });
    });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const call = (route: string, cookie = '', method = 'GET', requestOrigin?: string, host = 'codemap.example') => new Promise<Response>((resolve, reject) => {
        httpRequest(base + route, { method, headers: { Host: host, ...(cookie ? { Cookie: cookie } : {}),
            ...(requestOrigin ? { Origin: requestOrigin } : {}) } }, response => {
            const headers = new Headers(); for (const [name, values] of Object.entries(response.headersDistinct)) { for (const value of values || []) { headers.append(name, value); } }
            const chunks: Buffer[] = [];
            response.on('data', chunk => chunks.push(chunk)); response.on('end', () => resolve(new Response(Buffer.concat(chunks), { status: response.statusCode, headers })));
        }).on('error', reject).end();
    });
    async function login(subject = 'alice', old = '', fault?: string, returnTo = '/?view=dashboard') {
        const start = await call('/auth/sign-in?returnTo=' + encodeURIComponent(returnTo), old);
        assert.equal(start.status, 303);
        const url = new URL(start.headers.get('location')!);
        assert.equal(url.searchParams.get('scope'), 'openid profile email');
        assert.equal(url.searchParams.get('code_challenge_method'), 'S256');
        assert.equal(url.searchParams.get('redirect_uri'), origin + '/auth/callback');
        const state = url.searchParams.get('state')!;
        codes.set(state, { nonce: url.searchParams.get('nonce')!, challenge: url.searchParams.get('code_challenge')!, subject, fault });
        const flowCookie = cookie(start, '__Host-codemap-oidc-flow')!;
        const route = '/auth/callback?state=' + state + '&code=' + state;
        return { start, state, flowCookie, route, finish: () => call(route, [old, flowCookie].filter(Boolean).join('; ')) };
    }
    return { base, get auth() { return auth; }, get github() { return github; }, directory, call, login,
        setRefreshReply(value?: object) { refreshReply = value; },
        holdRefresh() { let release!: () => void; refreshGate = new Promise<void>(resolve => { release = resolve; }); return () => { refreshGate = undefined; release(); }; },
        async restart() {
            auth = (await NetGarageAuth.configure(configuredEnv, provider))!;
            github = GitHubBrowser.configure({ ...configuredEnv, CODEMAP_GITHUB_CLIENT_SECRET: 'github-secret', CODEMAP_GITHUB_APP_SLUG: 'codemap',
                CODEMAP_GITHUB_SELF_SERVICE: '1' }, 'github-client', enrollment, provider, () => 'ready', true, undefined, auth)!;
        }, get exchanges() { return exchanges; }, get githubExchanges() { return githubExchanges; }, get refreshes() { return refreshes; }, async close() {
        server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); await fs.rm(directory, { recursive: true, force: true });
    } };
}

test('NetGarage validates OIDC, rotates host-only sessions, isolates identity and signs out locally', async t => {
    const f = await fixture(); t.after(() => f.close());
    assert.deepEqual(await (await f.call('/auth/session')).json(), { enabled: true });
    const flow = await f.login();
    assert.match(flow.start.headers.get('set-cookie')!, /HttpOnly; SameSite=Lax; Max-Age=600; Secure/);
    assert.equal((await f.call(flow.route)).headers.get('location'), '/?auth=error');
    assert.equal(f.exchanges, 0);
    const response = await flow.finish();
    assert.equal(response.headers.get('location'), '/?view=dashboard');
    const first = cookie(response, '__Host-codemap-session')!;
    assert.ok(first); assert.doesNotMatch(response.headers.get('set-cookie')!, /Domain=/);
    const session = await (await f.call('/auth/session', first)).json();
    assert.equal(session.user.sub, 'alice'); assert.equal(session.user.issuer, issuer); assert.equal(session.user.emailVerified, false);
    assert.equal((await flow.finish()).headers.get('location'), '/?auth=error'); assert.equal(f.exchanges, 1);
    const second = cookie(await (await f.login('bob', first)).finish(), '__Host-codemap-session')!;
    assert.notEqual(first, second);
    assert.equal((await (await f.call('/auth/session', first)).json()).user, undefined);
    assert.equal((await (await f.call('/auth/session', second)).json()).user.sub, 'bob');
    assert.notEqual(session.user.id, (await (await f.call('/auth/session', second)).json()).user.id);
    assert.equal((await f.call('/auth/sign-out', second, 'POST', 'https://other.example')).status, 403);
    assert.equal((await f.call('/auth/sign-out', second, 'GET')).status, 405);
    assert.equal((await f.call('/auth/sign-out', second, 'POST', origin)).status, 200);
    assert.equal((await (await f.call('/auth/session', second)).json()).user, undefined);
    assert.equal((await f.call('/auth/session', '', 'GET', undefined, 'evil.example')).status, 403);
});

test('temporary GitHub refresh errors preserve the saved connection and omitted refresh fields retain renewal', async t => {
    const f = await fixture(); t.after(() => f.close());
    const browser = cookie(await (await f.login()).finish(), '__Host-codemap-session')!;
    const start = await f.call('/github/ui/sign-in', browser);
    const state = new URL(start.headers.get('location')!).searchParams.get('state');
    const flowCookie = cookie(start, '__Host-codemap-github-state')!;
    await f.call('/github/ui/callback?state=' + state + '&code=test', browser + '; ' + flowCookie);
    const account = (await (await f.call('/auth/session', browser)).json()).user;
    const original = (await f.auth.accounts.github(account.id))!;
    await f.auth.accounts.connect(account.id, { ...original, expires: 0 }, original.id);
    f.setRefreshReply({ error: 'temporarily_unavailable' });
    assert.equal((await f.call('/github/ui/session', browser)).status, 503);
    assert.equal((await f.auth.accounts.github(account.id))?.needsReconnect, false);
    f.setRefreshReply({ access_token: 'ghu_refreshed', expires_in: 28800 });
    assert.equal((await f.call('/github/ui/session', browser)).status, 200);
    const renewed = (await f.auth.accounts.github(account.id))!;
    assert.equal(renewed.refreshToken, original.refreshToken);
    assert.equal(renewed.refreshExpires, original.refreshExpires);
    assert.equal(renewed.needsReconnect, false);
});

test('NetGarage rejects incorrect token signatures, claims, UserInfo identity and failed exchanges', async t => {
    const f = await fixture(); t.after(() => f.close());
    for (const fault of ['signature', 'nonce', 'audience', 'issuer', 'expired', 'subject', 'exchange']) {
        const response = await (await f.login('alice', '', fault)).finish();
        assert.equal(response.headers.get('location'), '/?auth=error', fault);
        assert.equal(cookie(response, '__Host-codemap-session'), undefined, fault);
    }
    assert.equal(f.exchanges, 7);
});

test('NetGarage transaction expiry, unsafe redirects and incomplete configuration fail safely', async t => {
    const f = await fixture(); t.after(() => f.close());
    const flow = await f.login();
    const original = Date.now;
    try { Date.now = () => original() + 601000; assert.equal((await flow.finish()).headers.get('location'), '/?auth=error'); }
    finally { Date.now = original; }
    assert.equal(f.exchanges, 0);
    assert.equal((await (await f.login('alice', '', undefined, '//evil.example')).finish()).headers.get('location'), '/?view=dashboard');
    await assert.rejects(NetGarageAuth.configure({ CODEMAP_REQUIRE_AUTH: '1' }));
    await assert.rejects(NetGarageAuth.configure({ ...env, CODEMAP_PUBLIC_ORIGIN: 'http://codemap.example' }));
    await assert.rejects(NetGarageAuth.configure({ ...env, NETGARAGE_AUTH_ISSUER: 'https://evil.example' }));
});

test('GitHub links belong to persistent CodeMap accounts while sessions and grants stay isolated', async t => {
    const f = await fixture(); t.after(() => f.close());
    assert.equal((await f.call('/github/ui/sign-in')).status, 401);
    const alice = cookie(await (await f.login()).finish(), '__Host-codemap-session')!;
    const start = await f.call('/github/ui/sign-in', alice);
    const state = new URL(start.headers.get('location')!).searchParams.get('state');
    const flowCookie = cookie(start, '__Host-codemap-github-state')!;
    const linked = await f.call('/github/ui/callback?state=' + state + '&code=test', alice + '; ' + flowCookie);
    const githubCookie = cookie(linked, '__Host-codemap-github-session')!; assert.ok(githubCookie);
    const combined = alice + '; ' + githubCookie;
    assert.equal((await (await f.call('/github/ui/session', combined)).json()).login, 'github-person');
    const aliceWorkspace = (await (await f.call('/github/ui/connect?installationId=1&repositoryId=2', combined, 'POST', origin)).json()).id;
    assert.match(aliceWorkspace, /^ghp-/);
    const grant = await (await f.call('/github/ui/agent-create?workspace=' + aliceWorkspace, combined, 'POST', origin)).json(); assert.ok(grant.credential);
    assert.ok(await f.github.agentAccess(aliceWorkspace, grant.credential));
    assert.equal(grant.persistent, true);
    assert.equal(grant.expires, undefined);
    assert.equal(await f.github.agentAccess('gh-9-9', grant.credential), undefined);
    // A second GitHub callback initiated by Alice must not bind to Bob's application session.
    const pending = await f.call('/github/ui/sign-in', combined);
    const pendingState = new URL(pending.headers.get('location')!).searchParams.get('state');
    const pendingCookie = cookie(pending, '__Host-codemap-github-state')!;
    const bob = cookie(await (await f.login('bob', alice)).finish(), '__Host-codemap-session')!;
    assert.equal((await (await f.call('/github/ui/session', bob + '; ' + githubCookie)).json()).login, undefined);
    assert.ok(await f.github.agentAccess(aliceWorkspace, grant.credential), 'Changing browser accounts must not revoke Alice’s persistent connection');
    const rejected = await f.call('/github/ui/callback?state=' + pendingState + '&code=other', bob + '; ' + pendingCookie);
    assert.equal(rejected.headers.get('location'), '/?github=signin-error');
    assert.equal(f.githubExchanges, 1);
    const bobStart = await f.call('/github/ui/sign-in', bob);
    const bobState = new URL(bobStart.headers.get('location')!).searchParams.get('state');
    const bobLinked = await f.call('/github/ui/callback?state=' + bobState + '&code=bob', bob + '; ' + cookie(bobStart, '__Host-codemap-github-state'));
    const bobCookies = bob + '; ' + cookie(bobLinked, '__Host-codemap-github-session');
    assert.deepEqual((await (await f.call('/github/ui/dashboard', bobCookies)).json()).repositories, []);
    const bobWorkspace = (await (await f.call('/github/ui/connect?installationId=1&repositoryId=2', bobCookies, 'POST', origin)).json()).id;
    assert.notEqual(aliceWorkspace, bobWorkspace);
    assert.equal((await f.call('/github/ui/agents?workspace=' + aliceWorkspace, bobCookies)).status, 403);
    const bobGrant = await (await f.call('/github/ui/agent-create?workspace=' + bobWorkspace, bobCookies, 'POST', origin)).json();
    assert.ok(await f.github.agentAccess(bobWorkspace, bobGrant.credential));
    await f.call('/github/ui/agent-revoke?workspace=' + aliceWorkspace + '&id=' + grant.id, bobCookies, 'POST', origin);
    assert.ok(await f.github.agentAccess(aliceWorkspace, grant.credential), 'Another CodeMap account cannot revoke Alice’s credential even with the same GitHub login');
    await f.call('/auth/sign-out', bobCookies, 'POST', origin);
    assert.ok(await f.github.agentAccess(bobWorkspace, bobGrant.credential), 'Browser logout must not revoke a persistent agent connection');
    assert.equal((await (await f.call('/github/ui/session', bobCookies)).json()).login, undefined);
    const bobReturn = cookie(await (await f.login('bob')).finish(), '__Host-codemap-session')!;
    assert.equal((await (await f.call('/github/ui/session', bobReturn)).json()).login, 'github-person');
    const bobAccount = (await (await f.call('/auth/session', bobReturn)).json()).user;
    const stored = (await f.auth.accounts.github(bobAccount.id))!;
    await f.auth.accounts.connect(bobAccount.id, { ...stored, expires: Date.now() - 1000 }, stored.id);
    assert.ok(await f.github.agentAccess(bobWorkspace, bobGrant.credential), 'An agent request refreshes expired GitHub access automatically');
    await Promise.all([f.call('/github/ui/session', bobReturn), f.call('/github/ui/session', bobReturn)]);
    assert.equal(f.refreshes, 1);
    assert.equal((await f.auth.accounts.github(bobAccount.id))?.token, 'ghu_refreshed');
    await f.call('/github/ui/sign-out', bobReturn, 'POST', origin);
    assert.equal((await (await f.call('/auth/session', bobReturn)).json()).user.id, bobAccount.id);
    assert.equal((await (await f.call('/github/ui/session', bobReturn)).json()).connectedLogin, undefined);
    await f.restart();
    let restored = cookie(await (await f.login('alice')).finish(), '__Host-codemap-session')!;
    assert.equal((await (await f.call('/github/ui/session', restored)).json()).login, 'github-person');
    assert.ok(await f.github.agentAccess(aliceWorkspace, grant.credential), 'Persistent grants survive a fresh server instance');
    await f.call('/github/ui/agent-revoke?workspace=' + aliceWorkspace + '&id=' + grant.id, restored, 'POST', origin);
    assert.equal(await f.github.agentAccess(aliceWorkspace, grant.credential), undefined);
    assert.equal((await f.call('/github/ui/agent-renew?workspace=' + aliceWorkspace + '&id=' + grant.id, restored, 'POST', origin)).status, 404);
    await f.restart();
    assert.equal(await f.github.agentAccess(aliceWorkspace, grant.credential), undefined, 'Revocation survives another server instance');
    assert.equal(f.githubExchanges, 2, 'CodeMap login must not require another GitHub authorization');
    restored = cookie(await (await f.login('alice')).finish(), '__Host-codemap-session')!;
    const accountDir = path.join(f.directory, '.codemap', 'accounts');
    for (const name of await fs.readdir(accountDir)) {
        const raw = await fs.readFile(path.join(accountDir, name), 'utf8');
        assert.ok(!raw.includes('ghu_test') && !raw.includes('refresh-test'));
    }
    const aliceId = (await (await f.call('/auth/session', restored)).json()).user.id;
    const aliceConnection = (await f.auth.accounts.github(aliceId))!;
    await f.auth.accounts.connect(aliceId, { ...aliceConnection, expires: Date.now() - 1000 }, aliceConnection.id);
    const release = f.holdRefresh();
    const pendingRefresh = f.call('/github/ui/session', restored);
    for (let i = 0; i < 100 && f.refreshes < 2; i++) { await new Promise(resolve => setTimeout(resolve, 2)); }
    assert.equal(f.refreshes, 2);
    await f.call('/github/ui/sign-out', restored, 'POST', origin);
    release(); await pendingRefresh;
    assert.equal((await f.auth.accounts.github(aliceId)), undefined, 'In-flight refresh must not restore a disconnected connection');
});

test('legacy credentials upgrade in place, renew without a browser session and resume after GitHub reconnection', async t => {
    const f = await fixture(); t.after(() => f.close());
    const signIn = async () => cookie(await (await f.login('alice')).finish(), '__Host-codemap-session')!;
    let browser = await signIn();
    const link = async () => {
        const start = await f.call('/github/ui/sign-in', browser);
        const state = new URL(start.headers.get('location')!).searchParams.get('state');
        const response = await f.call('/github/ui/callback?state=' + state + '&code=test', browser + '; ' + cookie(start, '__Host-codemap-github-state'));
        assert.equal(response.status, 303);
    };
    await link();
    const workspace = (await (await f.call('/github/ui/connect?installationId=1&repositoryId=2', browser, 'POST', origin)).json()).id;
    const grant = await (await f.call('/github/ui/agent-create?workspace=' + workspace, browser, 'POST', origin)).json();
    const file = path.join(f.directory, '.codemap', 'agent-connections', 'records.json');
    const records = JSON.parse(await fs.readFile(file, 'utf8'));
    const legacy = records.find(([key]: [string]) => key === grant.id)[1];
    delete legacy.persistent; delete legacy.githubUserId;
    legacy.identity = browser.split('=')[1]; legacy.expires = Date.now() + 60000;
    await fs.writeFile(file, JSON.stringify(records), { mode: 0o600 });
    await f.restart(); browser = await signIn();
    assert.equal(await f.github.agentAccess(workspace, grant.credential), undefined);
    const renew = await f.call('/github/ui/agent-renew?workspace=' + workspace + '&id=' + grant.id, browser, 'POST', origin);
    assert.equal(renew.status, 200);
    assert.ok(await f.github.agentAccess(workspace, grant.credential), 'Upgrade keeps the copied credential usable');
    const clock = Date.now;
    try {
        Date.now = () => clock() + 9 * 60 * 60 * 1000;
        assert.ok(await f.github.agentAccess(workspace, grant.credential), 'Expired browser and GitHub access tokens do not expire the agent connection');
        assert.equal(f.refreshes, 1);
        await f.restart();
        assert.ok(await f.github.agentAccess(workspace, grant.credential), 'Renewed authorization persists across instances');
    } finally { Date.now = clock; }
    browser = await signIn();
    await f.call('/github/ui/sign-out', browser, 'POST', origin);
    assert.equal(await f.github.agentAccess(workspace, grant.credential), undefined);
    await link();
    assert.ok(await f.github.agentAccess(workspace, grant.credential), 'Reconnecting the same GitHub identity restores the saved agent setup');
    const account = (await (await f.call('/auth/session', browser)).json()).user;
    const connection = (await f.auth.accounts.github(account.id))!;
    await f.auth.accounts.reconnectRequired(account.id, connection.id);
    assert.equal((await f.call('/github/ui/agent-revoke?workspace=' + workspace + '&id=' + grant.id, browser, 'POST', origin)).status, 200,
        'Revocation works even when GitHub authorization needs reconnection');
    assert.equal(await f.github.agentAccess(workspace, grant.credential), undefined);
});

test('customer OIDC rejects unprovisioned users and revokes browser and persistent agent access together', async t => {
    const db = recordsDatabase(), store = new Records('organization-directory', db.env, db.request);
    const policy = { issuer: 'https://org.example/oidc', teams: [{ name: 'ops', installations: [1] }],
        members: [{ subject: 'alice', role: 'developer', generation: crypto.randomUUID(), teams: ['ops'] }] };
    await store.set('north', policy);
    const f = await fixture(db); t.after(() => f.close());
    assert.equal((await (await f.login('unknown')).finish()).headers.get('location'), '/?auth=error');
    const browser = cookie(await (await f.login()).finish(), '__Host-codemap-session')!;
    assert.ok(browser);
    const start = await f.call('/github/ui/sign-in', browser);
    const state = new URL(start.headers.get('location')!).searchParams.get('state');
    await f.call('/github/ui/callback?state=' + state + '&code=test', browser + '; ' + cookie(start, '__Host-codemap-github-state'));
    const create = '/github/ui/agent-create?workspace=gh-1-2';
    assert.equal((await f.call(create + '&scope=memory-write', browser, 'POST', origin)).status, 403);
    assert.equal((await f.call('/github/ui/agents?workspace=gh-2-2', browser)).status, 403);
    const grant = await (await f.call(create, browser, 'POST', origin)).json();
    assert.ok(await f.github.agentAccess('gh-1-2', grant.credential));
    await store.set('north', { ...policy, members: [] });
    assert.equal(await f.github.agentAccess('gh-1-2', grant.credential), undefined);
    assert.equal((await (await f.call('/auth/session', browser)).json()).user, undefined);
});

test('the workspace and every app asset require a session, including after logout and cached requests', async t => {
    const f = await fixture(undefined, true); t.after(() => f.close());
    assert.equal((await f.call('/billing/account')).status, 401);
    assert.equal((await f.call('/billing/account', '', 'POST', 'https://foreign.example')).status, 403);
    assert.equal((await f.call('/billing/razorpay/webhook')).status, 405);
    const home = await f.call('/');
    assert.equal(home.status, 200);
    assert.equal(home.headers.get('x-robots-tag'), 'index, follow');
    const page = await home.text();
    assert.ok(page.includes('rel="canonical" href="' + origin + '/"'));
    assert.ok(!page.includes('/workbench.js'));
    assert.ok((await (await f.call('/robots.txt')).text()).includes('Sitemap: ' + origin + '/sitemap.xml'));
    assert.ok((await (await f.call('/sitemap.xml')).text()).includes('<loc>' + origin + '/</loc>'));
    for (const path of ['/?workspace=private', '/index.html']) {
        const response = await f.call(path);
        assert.equal(response.status, 303);
        assert.match(response.headers.get('location')!, /^\/auth\/login\?/);
        assert.equal(await response.text(), '');
    }
    for (const path of ['/workbench.js', '/workbench.css', '/mobile.css', '/pages.css']) {
        const response = await f.call(path);
        assert.equal(response.status, 401);
        assert.equal((await response.json()).code, 'sign_in_required');
        assert.match(response.headers.get('cache-control')!, /no-store/);
    }
    const login = await f.call('/auth/login?returnTo=https://evil.example');
    assert.equal(login.status, 200);
    assert.equal(login.headers.get('x-robots-tag'), 'noindex, follow');
    assert.match(await login.text(), /Sign in or create an account/);
    const destination = '/?repo=gh-1-2&file=src%2Fmain.ts';
    const failed = await (await f.login('alice', '', 'exchange', destination)).finish();
    assert.equal(failed.headers.get('location'), '/auth/login?error=1&returnTo=' + encodeURIComponent(destination));
    const retry = await f.call(failed.headers.get('location')!);
    const html = await retry.text();
    assert.match(html, /Sign-in didn’t finish/);
    assert.ok(html.includes('/auth/sign-in?returnTo=' + encodeURIComponent(destination)));
    assert.equal((await (await f.login('alice', '', undefined, destination)).finish()).headers.get('location'), destination);
    assert.equal((await f.call('/healthz')).status, 200);
    const session = cookie(await (await f.login()).finish(), '__Host-codemap-session')!;
    for (const path of ['/', '/index.html', '/workbench.js', '/workbench.css', '/mobile.css', '/pages.css']) {
        const response = await f.call(path, session);
        assert.equal(response.status, 200);
        assert.match(response.headers.get('cache-control')!, /private, no-store/);
        assert.match(response.headers.get('vary')!, /Cookie/);
    }
    assert.deepEqual(await (await f.call('/billing/account', session)).json(), { enabled: false });
    assert.equal((await f.call('/billing/account', session, 'POST', 'https://foreign.example')).status, 403);
    assert.equal((await f.call('/auth/login', session)).status, 303);
    assert.equal((await f.call('/auth/sign-out', session, 'POST', origin)).status, 200);
    assert.equal((await f.call('/', session)).status, 200);
    assert.equal((await f.call('/workbench.js', session)).status, 401);
    assert.equal((await f.call('/%69ndex.html')).status, 404);
    assert.equal((await f.call('/api/index')).status, 404);
});

test('two NetGarage accounts with the same GitHub login get private workspaces and Agent Memory', async t => {
    const f = await fixture(undefined, true, true);
    t.after(() => f.close());
    async function signIn(subject: string) {
        const session = cookie(await (await f.login(subject)).finish(), '__Host-codemap-session')!;
        const start = await f.call('/github/ui/sign-in', session);
        const state = new URL(start.headers.get('location')!).searchParams.get('state');
        const linked = await f.call('/github/ui/callback?state=' + state + '&code=test',
            session + '; ' + cookie(start, '__Host-codemap-github-state'));
        assert.ok(cookie(linked, '__Host-codemap-github-session'));
        assert.equal((await (await f.call('/github/ui/session', session)).json()).login, 'github-person');
        return session;
    }
    const [alice, bob] = await Promise.all([signIn('alice'), signIn('bob')]);
    const dashboard = async (session: string) => {
        const response = await f.call('/github/ui/dashboard', session);
        assert.equal(response.status, 200);
        return (await response.json()).repositories.map((row: { id: string }) => row.id);
    };
    const connect = async (session: string) => {
        const response = await f.call('/github/ui/connect?installationId=1&repositoryId=2', session, 'POST', origin);
        assert.equal(response.status, 200);
        const { id } = await response.json();
        assert.match(id, /^ghp-[a-f0-9]{40}$/);
        return id as string;
    };
    assert.deepEqual(await dashboard(alice), []);
    assert.equal((await f.call('/workspaces/gh-1-2/memory', alice)).status, 404);
    const aliceWorkspace = await connect(alice);
    assert.deepEqual(await dashboard(alice), [aliceWorkspace]);
    assert.deepEqual(await dashboard(bob), []);
    const bobWorkspace = await connect(bob);
    assert.notEqual(aliceWorkspace, bobWorkspace);
    assert.equal(await connect(alice), aliceWorkspace);
    assert.deepEqual(await dashboard(bob), [bobWorkspace]);

    const pathFor = (id: string, endpoint: string) => '/workspaces/' + id + '/' + endpoint;
    const otherWorkspace = await f.call(pathFor(aliceWorkspace, 'memory'), bob);
    const missingWorkspace = await f.call(pathFor('ghp-' + '0'.repeat(40), 'memory'), bob);
    assert.equal(otherWorkspace.status, missingWorkspace.status);
    assert.deepEqual(await otherWorkspace.json(), await missingWorkspace.json());
    for (const endpoint of ['status', 'map', 'file?path=index.ts', 'memory', 'pilot']) {
        assert.equal((await f.call(pathFor(aliceWorkspace, endpoint), bob)).status, 404);
    }
    for (const action of ['disconnect', 'reindex', 'agent-create']) {
        assert.equal((await f.call('/github/ui/' + action + '?workspace=' + aliceWorkspace, bob, 'POST', origin)).status, 403);
    }
    const grant = await (await f.call('/github/ui/agent-create?workspace=' + aliceWorkspace + '&scope=memory-write', alice, 'POST', origin)).json();
    assert.ok(grant.credential);
    const client = new Client({ name: 'privacy-test', version: '1' });
    try {
        await client.connect(new StreamableHTTPClientTransport(new URL(pathFor(aliceWorkspace, 'mcp'), f.base), {
            requestInit: { headers: { Authorization: 'Bearer ' + grant.credential } }
        }));
        const result = await client.callTool({ name: 'codemap_context', arguments: {
            capture: [{ title: 'Private Alice decision', body: 'Alice can see this note.', kind: 'decision' }]
        } });
        assert.equal(result.isError, undefined);
    } finally { await client.close(); }
    const ownNotes = await f.call(pathFor(aliceWorkspace, 'memory'), alice);
    assert.equal(ownNotes.status, 200);
    assert.equal((await ownNotes.json()).notes[0].title, 'Private Alice decision');
    const otherNotes = await f.call(pathFor(bobWorkspace, 'memory'), bob);
    assert.equal(otherNotes.status, 200);
    assert.deepEqual((await otherNotes.json()).notes, []);
    assert.equal((await f.call('/github/ui/disconnect?workspace=' + bobWorkspace, bob, 'POST', origin)).status, 200);
    assert.deepEqual(await dashboard(bob), []);
    assert.deepEqual(await dashboard(alice), [aliceWorkspace]);
    assert.equal((await f.call(pathFor(aliceWorkspace, 'memory'), alice)).status, 200);
});
