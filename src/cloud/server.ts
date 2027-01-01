import { enrolledWorkspaceId } from './WorkspaceId';
import { createHash, timingSafeEqual } from 'node:crypto';
import { promises as fs } from 'node:fs';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import * as path from 'node:path';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { z } from 'zod';
import { ContextIndex } from '../context/ContextIndex';
import { createContextServer } from '../context/server';
import { storageDirectory } from '../context/Store';
import { GitHubApp, GitHubRepository, githubRepositorySchema, githubUserToken, repositoryName } from './github';
import { Enrollment } from './Enrollment';
import { serveWorkbenchAsset, workspaceFile, workspaceMap, workspaceNetwork, workspaceTrace } from './Workbench';
import { ContextService } from '../context/ContextService';
import { ImpactScopeError, impactSchema } from '../context/Impact';
import { GitHubBrowser } from './GitHubBrowser';
import { reply } from './http';
import { Billing, BillingError } from './Billing';
import { AccessLog } from './AccessLog';
import { sharedState } from './SharedState';
import { Pilot, PilotError, pilotBody, importCoverage } from './Pilot';
import { NetGarageAuth } from './NetGarageAuth';

const slug = '[a-z0-9][a-z0-9-]{0,62}';
const workspaceRoute = new RegExp(`^/workspaces/(${slug})/(mcp|status|map|network|file|impact|trace|memory|pilot|billing|execute)$`);
const tokenPattern = /^[a-f0-9]{64}$/;
const workspaceIdentity = z.object({
    id: z.string().regex(new RegExp(`^${slug}$`)),
    token: z.string().regex(tokenPattern)
});
const workspaceConfig = z.array(z.union([
    workspaceIdentity.extend({ root: z.string().refine(root => path.isAbsolute(root)) }).strict(),
    workspaceIdentity.extend({ github: githubRepositorySchema }).strict()
]));
const enrollmentInput = z.object({ installationId: z.coerce.number().int().positive().safe(), repository: repositoryName });
const tokenHash = (token: string) => createHash('sha256').update(token).digest();

type Workspace = { credential: Buffer } & ({ index: ContextIndex } | { repository: GitHubRepository });

async function resolveDirectory(directory: string): Promise<string> {
    const resolved = await fs.realpath(directory);
    if (!(await fs.stat(resolved)).isDirectory()) { throw new Error(`${directory} must be a directory`); }
    return resolved;
}

function contains(parent: string, child: string): boolean {
    return parent === child || child.startsWith(parent.endsWith(path.sep) ? parent : parent + path.sep);
}

async function loadWorkspaces(env: NodeJS.ProcessEnv, request: typeof fetch) {
    const selfService = env.CODEMAP_GITHUB_SELF_SERVICE === '1';
    let raw: unknown;
    try { raw = JSON.parse(env.CODEMAP_WORKSPACES ?? (selfService ? '[]' : '')); }
    catch { throw new Error('CODEMAP_WORKSPACES must be a JSON array'); }
    const config = workspaceConfig.safeParse(raw);
    if (!config.success || (!selfService && !config.data.length)) {
        throw new Error('Each workspace requires a valid id, 64-character hex token, and either an absolute root or a GitHub repository');
    }
    if (selfService && config.data.some(workspace => enrolledWorkspaceId.test(workspace.id))) {
        throw new Error('Workspace IDs beginning with gh- or ghp- in the enrollment format are reserved');
    }
    if (!env.CODEMAP_STATE_DIR || !path.isAbsolute(env.CODEMAP_STATE_DIR)) {
        throw new Error('CODEMAP_STATE_DIR must be an absolute directory path');
    }
    if (new Set(config.data.map(workspace => workspace.id)).size !== config.data.length ||
        new Set(config.data.map(workspace => workspace.token)).size !== config.data.length) {
        throw new Error('Workspace IDs and tokens must be unique');
    }

    const stateDir = await resolveDirectory(env.CODEMAP_STATE_DIR);
    const app = selfService || config.data.some(workspace => 'github' in workspace) ?
        new GitHubApp(env.CODEMAP_GITHUB_APP_ID ?? '', env.CODEMAP_GITHUB_APP_PRIVATE_KEY ?? '', request) : undefined;
    const projects = await Promise.all(config.data.map(async workspace => 'root' in workspace ?
        { ...workspace, root: await resolveDirectory(workspace.root) } : workspace));
    const roots = [stateDir];
    for (const workspace of projects) {
        if (!('root' in workspace)) { continue; }
        const overlapping = roots.some(other => contains(other, workspace.root) || contains(workspace.root, other));
        if (overlapping) { throw new Error(`Workspace ${workspace.id} overlaps another project or the state directory`); }
        roots.push(workspace.root);
    }

    const workspaces = new Map<string, Workspace>();
    for (const workspace of projects) {
        const stateRoot = path.join(stateDir, workspace.id);
        await fs.mkdir(stateRoot, { recursive: true, mode: 0o700 });
        if ((await fs.realpath(stateRoot)) !== stateRoot) {
            throw new Error(`Workspace ${workspace.id} state directory must not be a symlink`);
        }
        await storageDirectory(stateRoot);
        const credential = tokenHash(workspace.token);
        if ('root' in workspace) {
            workspaces.set(workspace.id, { index: new ContextIndex(workspace.root, stateRoot), credential });
        } else {
            const { installationId, repositoryId } = workspace.github;
            const repositoryState = await storageDirectory(stateRoot, `github-${installationId}-${repositoryId}`);
            workspaces.set(workspace.id, { repository: new GitHubRepository(app!, workspace.github, repositoryState), credential });
        }
    }
    const enrollment = selfService ? await Enrollment.open(app!, stateDir, env) : undefined;
    return { workspaces, enrollment, stateDir };
}

function authenticated(request: IncomingMessage, workspace?: Workspace): workspace is Workspace {
    const token = request.headers.authorization?.match(/^Bearer ([a-f0-9]{64})$/i)?.[1];
    return !!workspace && !!token && timingSafeEqual(tokenHash(token), workspace.credential);
}

export async function createCloudServer(env: NodeJS.ProcessEnv = process.env, { request = fetch, pollMs = 60_000,
    assetsDir = path.join(__dirname, 'cloud-web'), waitUntil }: { request?: typeof fetch; pollMs?: number; assetsDir?: string;
        waitUntil?: (job: Promise<void>) => void } = {}) {
    const { workspaces, enrollment, stateDir } = await loadWorkspaces(env, request);
    const identity = await NetGarageAuth.configure(env, request);
    const billing = identity ? new Billing(env, request, !identity.organization) : undefined;
    if (enrollment && billing?.enabled) { enrollment.billing = billing; }
    const log = new AccessLog(env);
    const org = identity?.organization;
    if (org) { await log.record(org.id, 'startup', 'server'); }
    if (org && (!enrollment || workspaces.size)) { throw new Error('Organization deployments require exclusively enrolled repositories'); }
    const clientId = env.CODEMAP_GITHUB_CLIENT_ID;
    if (enrollment && !clientId?.match(/^[a-zA-Z0-9_.-]{1,128}$/)) {
        throw new Error('CODEMAP_GITHUB_CLIENT_ID is required for GitHub user sign-in');
    }
    const initialRepositories = [...workspaces.values()].flatMap(workspace => 'repository' in workspace ? [workspace.repository] : []);
    // Coalesce probes so a monitoring burst never triggers a tree walk or a sync.
    let pendingProbe: Promise<boolean> | undefined;
    async function storageReady() {
        const checks = [fs.access(stateDir, fs.constants.W_OK | fs.constants.X_OK)];
        for (const workspace of workspaces.values()) {
            if ('index' in workspace) {
                checks.push(fs.access(workspace.index.root, fs.constants.R_OK | fs.constants.X_OK));
                checks.push(fs.access(workspace.index.stateRoot, fs.constants.W_OK | fs.constants.X_OK));
            }
        }
        return (await Promise.allSettled(checks)).every(result => result.status === 'fulfilled');
    }
    const shutdown = new AbortController();
    const syncQueue = new Set<GitHubRepository>();
    let syncing: GitHubRepository | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const drain = async () => {
        if (syncing || shutdown.signal.aborted) { return; }
        for (const repository of syncQueue) {
            if (shutdown.signal.aborted) { return; }
            syncQueue.delete(repository);
            syncing = repository;
            await repository.sync(shutdown.signal).catch(() => console.error('CodeMap repository sync failed'));
            syncing = undefined;
        }
        if (!timer && !shutdown.signal.aborted) { timer = setTimeout(poll, pollMs).unref(); }
    };
    function poll() {
        timer = undefined;
        const enrolled = enrollment?.repositoriesForSync() ?? [];
        for (const repository of [...initialRepositories, ...enrolled]) {
            if (repository !== syncing) { repository.queue(); syncQueue.add(repository); }
        }
        void drain();
    }
    const indexWorkspace = async (id: string, force = false) => {
        const repository = enrollment?.projects.get(id)?.repository;
        if (!repository || repository === syncing) { return 'running'; }
        if (syncQueue.has(repository)) { return 'queued'; }
        if (force || !repository.status().revision) { await repository.requestRefresh(); if (!env.VERCEL) { syncQueue.add(repository); void drain(); } }
        return repository.status().state;
    };
    const githubBrowser = GitHubBrowser.configure(env, clientId, enrollment, request, indexWorkspace, !workspaces.size, async id => {
        const repository = enrollment?.projects.get(id)?.repository;
        if (!repository) { return; }
        // The billing guard must also work when source synchronization has failed.
        const service = new Pilot(new ContextIndex(repository.stateRoot, repository.stateRoot), id, env, request);
        return service.disconnectBlocker();
    }, identity);
    let inFlight = 0;
    let checkingAccess = 0;
    const pilots = new Map<string, Promise<void>>();
    async function pilot(index: ContextIndex, id: string) {
        const service = new Pilot(index, id, env, request);
        let value = pilots.get(index.stateRoot);
        if (!value) {
            value = service.recover();
            pilots.set(index.stateRoot, value);
            value.catch(() => { if (pilots.get(index.stateRoot) === value) { pilots.delete(index.stateRoot); } });
        }
        await value;
        return service;
    }
    const handle = async (request: IncomingMessage, response: ServerResponse) => {
        response.setHeader('Cache-Control', 'no-store');
        if (env.CODEMAP_RELEASE?.match(/^[a-f0-9]{40}$/)) { response.setHeader('X-CodeMap-Release', env.CODEMAP_RELEASE); }
        const [pathname, search] = (request.url ?? '').split('?', 2);
        if (pathname === '/healthz' && request.method === 'GET') { return reply(response, 200, { status: 'ok' }); }
        if (identity && request.method === 'GET' && (pathname === '/robots.txt' || pathname === '/sitemap.xml')) {
            const site = identity.origin.origin;
            const robots = pathname === '/robots.txt';
            response.writeHead(200, { 'Content-Type': (robots ? 'text/plain' : 'application/xml') + '; charset=utf-8' });
            response.end(robots
                ? `User-agent: *\nAllow: /\nDisallow: /workspaces/\nDisallow: /github/\nDisallow: /auth/sign-in\nSitemap: ${site}/sitemap.xml\n`
                : `<?xml version="1.0" encoding="UTF-8"?><urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9"><url><loc>${site}/</loc></url></urlset>`);
            return;
        }
        if (identity && billing && (pathname === '/billing/account' || pathname === '/billing/razorpay/webhook')) {
            return billing.handle(request, response, identity, pathname !== '/billing/account');
        }
        const route = pathname.match(workspaceRoute);
        // Static assets and sign-in requests do not need the hosted repository registry.
        if (env.SUPABASE_URL && enrollment && (route || pathname === '/readyz' || pathname.startsWith('/github/'))) {
            await enrollment.refresh();
        }
        if (pathname.startsWith('/auth/')) {
            if (identity) { return identity.handle(request, response, pathname, new URLSearchParams(search)); }
            if (pathname === '/auth/session' && request.method === 'GET') { return reply(response, 200, { enabled: false }); }
            return reply(response, 503, { error: 'Account sign in is not configured on this deployment' });
        }
        if (pathname.startsWith('/github/ui/')) {
            if (githubBrowser) { return githubBrowser.handle(request, response, pathname, new URLSearchParams(search)); }
            if (pathname === '/github/ui/session' && request.method === 'GET') { return reply(response, 200, { enabled: false }); }
            return reply(response, 404, { error: 'GitHub browser sign-in is unavailable' });
        }
        const action = route?.[2];
        const pilotRoute = action === 'pilot' || action === 'billing' || action === 'execute';
        const browserRead = action === 'network' || action === 'map' || action === 'file' || action === 'impact' || action === 'trace' || action === 'memory';
        const browserWorkspaceRead = browserRead || action === 'status' || pilotRoute;
        const origin = request.headers.origin;
        const sameHost = origin === `https://${request.headers.host}` || origin === `http://${request.headers.host}`;
        if ((origin !== undefined && (!browserWorkspaceRead || !sameHost)) || (browserWorkspaceRead && request.headers['sec-fetch-site'] === 'cross-site')) {
            return reply(response, 403, { error: 'Browser origins are not supported' });
        }
        const appAsset = ['/', '/index.html', '/workbench.js', '/effects.js', '/workbench.css', '/mobile.css', '/pages.css'].includes(pathname);
        if (identity && appAsset && !await identity.binding(request)) {
            if (request.method === 'GET' && (pathname === '/' || pathname === '/index.html')) {
                // Serve the public homepage directly. Workspace links still go through the login flow.
                if (pathname === '/' && [...new URLSearchParams(search).keys()].every(key => /^(utm_.*|gclid|fbclid)$/.test(key))) {
                    return identity.landing(response, billing?.offers(request));
                }
                const returnTo = search && search.length <= 1900 ? '/?' + search : '/?view=dashboard';
                response.writeHead(303, { Location: '/auth/login?returnTo=' + encodeURIComponent(returnTo) });
                response.end(); return;
            }
            return reply(response, 401, { code: 'sign_in_required', error: 'Sign in to CodeMap to continue' });
        }
        if (identity && appAsset) { response.setHeader('X-Robots-Tag', 'noindex'); }
        if (request.method === 'GET' && await serveWorkbenchAsset(pathname, assetsDir, response, request, !!identity)) { return; }
        if (pathname === '/readyz' && request.method === 'GET') {
            pendingProbe ??= storageReady().finally(() => { pendingProbe = undefined; });
            const storage = await pendingProbe;
            const required = initialRepositories.map(repo => repo.status());
            const optional = await Promise.all((enrollment?.repositoriesForSync() ?? []).map(repository =>
                repository.describe().catch(() => repository.status())));
            const ready = storage && required.every(repo => repo.revision);
            // One disconnected user repository must not take other tenants offline.
            const degraded = [...required, ...optional].some(repo => !repo.revision || repo.failure);
            return reply(response, ready ? 200 : 503, { status: !ready ? 'unavailable' : degraded ? 'degraded' : 'ready' });
        }
        if (enrollment && pathname === '/github/config' && request.method === 'GET') {
            return reply(response, 200, { clientId });
        }
        const bearer = request.headers.authorization?.match(/^Bearer (.+)$/i)?.[1];
        if (org && bearer && !bearer.startsWith('cma_')) { return reply(response, 403, { error: 'Use an organization connection' }); }
        const githubToken = bearer && githubUserToken.test(bearer) ? bearer : undefined;
        if (enrollment && request.url?.split('?', 1)[0] === '/github/workspaces') {
            if (request.method !== 'POST') {
                response.setHeader('Allow', 'POST');
                return reply(response, 405, { error: 'Method not allowed' });
            }
            if (identity) { return reply(response, 403, { error: 'Connect a repository in CodeMap and use an account-scoped agent connection.' }); }
            if (!githubToken) { return reply(response, 401, { error: 'A GitHub App user access token is required' }); }
            const query = new URLSearchParams(request.url.split('?')[1]);
            const input = enrollmentInput.safeParse({ installationId: query.get('installationId'), repository: query.get('repository') });
            if (!input.success) { return reply(response, 400, { error: 'Supply an installation ID and an owner/repository name' }); }
            const project = await enrollment.enroll(input.data.installationId, input.data.repository, githubToken)
                .catch(error => error instanceof BillingError ? error : null);
            if (project instanceof BillingError) { return reply(response, project.status, { error: project.message }); }
            if (project === null) { return reply(response, 503, { error: 'Repository enrollment is temporarily unavailable' }); }
            if (!project) { return reply(response, 403, { error: 'The GitHub user cannot read this installed repository' }); }
            await indexWorkspace(project.id);
            return reply(response, 200, { id: project.id, mcp: `/workspaces/${project.id}/mcp`, status: `/workspaces/${project.id}/status` });
        }
        if (!route) { return reply(response, 404, { error: 'Not found' }); }

        const user = org && !bearer && await identity!.user(request);
        const member = user ? await org!.member(user.sub) : undefined;
        if (org && !bearer && (!member?.allows(route[1]) || (pilotRoute && request.method === 'POST' && member.role !== 'admin'))) {
            return reply(response, user ? 403 : 401, { error: 'Organization access required', code: user ? 'organization_access_required' : 'sign_in_required' });
        }
        const workspace = workspaces.get(route[1]);
        const enrolled = enrollment?.projects.get(route[1]);
        let sessionToken: string | undefined;
        try { sessionToken = browserWorkspaceRead && request.headers.authorization === undefined ? await githubBrowser?.userToken(request) : undefined; }
        catch { return reply(response, 503, { error: 'GitHub connection refresh is temporarily unavailable. Try again shortly.' }); }
        const browserAccount = sessionToken ? await identity?.account(request) : undefined;
        let token = githubToken ?? sessionToken;
        let grant: { account?: string; principal: string; canWrite: () => boolean } | undefined;
        let allowed = authenticated(request, workspace);
        if (enrollment && enrolled && token) {
            if (checkingAccess >= 8) { return reply(response, 503, { error: 'CodeMap is busy checking repository access' }); }
            checkingAccess++;
            try {
                let access = await enrollment.authorize(route[1], token, browserAccount).catch(() => null);
                // Another function can rotate a GitHub user token after this request
                // read it. Retry against the latest saved connection before denying.
                if (access === false && sessionToken && githubBrowser) {
                    const latest = await githubBrowser.userToken(request, true).catch(() => null);
                    if (latest === null) { return reply(response, 503, { error: 'GitHub authorization is being renewed. Try again shortly; your saved repository is retained.' }); }
                    if (latest && latest !== token) { token = latest; access = await enrollment.authorize(route[1], latest, browserAccount).catch(() => null); }
                }
                if (access === null) { return reply(response, 503, { error: 'GitHub repository access could not be checked' }); }
                allowed = access;
            } finally { checkingAccess--; }
        }
        if (!allowed && action === 'mcp' && bearer?.startsWith('cma_') && githubBrowser) {
            if (checkingAccess >= 8) { return reply(response, 503, { error: 'CodeMap is busy checking access' }); }
            checkingAccess++;
            try { grant = await githubBrowser.agentAccess(route[1], bearer); allowed = !!grant; }
            finally { checkingAccess--; }
        }
        if (!allowed) {
            response.setHeader('WWW-Authenticate', 'Bearer realm="CodeMap"');
            if (!workspace && enrolledWorkspaceId.test(route[1]) && browserWorkspaceRead &&
                request.headers.authorization === undefined && identity) {
                const account = await identity.account(request);
                if (!account) { return reply(response, 401, { code: 'sign_in_required', error: 'Your CodeMap session expired. Sign in again; your saved repositories and maps are kept.' }); }
                if (!enrollment?.allows(route[1], account)) {
                    return reply(response, 404, { error: 'Workspace is unavailable to this NetGarage account. Connect it from your repository picker.' });
                }
                if (!token) { return reply(response, 401, { code: 'github_reconnect_required', error: 'GitHub authorization needs reconnecting. Your saved repositories and maps are kept.' }); }
                return reply(response, 403, { code: 'repository_access_required', error: 'GitHub no longer grants this account access to the repository. The saved map is retained; restore repository access to open it.' });
            }
            return reply(response, 401, { error: 'Invalid workspace credentials' });
        }
        const status = action === 'status';
        const method = action === 'mcp' || action === 'billing' || action === 'execute' ? 'POST' : 'GET';
        if (request.method !== method && !(action === 'pilot' && request.method === 'POST')) {
            response.setHeader('Allow', action === 'pilot' ? 'GET, POST' : method);
            return reply(response, 405, { error: 'Method not allowed' });
        }
        const actorId = grant?.principal ?? (sessionToken ? (await identity?.account(request)) ?? 'github-session' :
            'token-' + tokenHash(bearer!).toString('hex').slice(0, 16));
        if (!await log.admit(route[1], request.method + ' ' + action, actorId)) {
            response.setHeader('Retry-After', String(60 - Math.floor(Date.now() / 1000) % 60));
            return reply(response, 429, { error: 'Workspace request limit reached' });
        }
        const repository = enrolled?.repository ?? (workspace && 'repository' in workspace ? workspace.repository : undefined);
        if (env.VERCEL && repository) { await repository.ensure(shutdown.signal, waitUntil, status); }
        if (status) { return reply(response, 200, repository?.status() ?? { state: 'ready' }); }
        if (inFlight >= 8) {
            response.setHeader('Retry-After', '1');
            return reply(response, 503, { error: 'CodeMap is busy' });
        }

        const requestedRevision = browserRead && action !== 'memory' ? new URLSearchParams(search).get('revision') ?? undefined : undefined;
        const checkout = repository ? await repository.acquireRevision(requestedRevision) ?? repository.acquire() :
            workspace && 'index' in workspace ? { index: workspace.index, release() {} } : undefined;
        if (!checkout) {
            response.setHeader('Retry-After', '60');
            return reply(response, 503, { error: 'No repository revision is currently available' });
        }
        inFlight++;
        try {
            if (pilotRoute) {
                try {
                    const manage = (!member || member.role === 'admin') && (!enrolled || !!(token && await enrollment!.isAdmin(route[1], token, browserAccount)));
                    if (request.method === 'POST' && !manage) { return reply(response, 403, { error: 'Repository administrator access is required' }); }
                    const service = await pilot(checkout.index, route[1]);
                    const snapshot = await checkout.index.refresh();
                    if (request.method === 'GET') { return reply(response, 200, await service.view(snapshot, manage)); }
                    const input = await pilotBody(request);
                    const actor = enrolled ? (await githubBrowser?.userLogin(request)) ?? 'github-admin-token' : 'workspace-operator';
                    if (action === 'execute') {
                        const data = z.object({ id: z.string().uuid() }).strict().parse(input);
                        return reply(response, 200, await service.dispatch(data.id, snapshot, actor));
                    }
                    if (action === 'billing') {
                        const data = z.object({ action: z.enum(['refresh', 'checkout', 'portal', 'release']) }).strict().parse(input);
                        return reply(response, 200, await service.billing(data.action, actor));
                    }
                    return reply(response, 200, await service.mutate(input, snapshot, actor));
                } catch (error) {
                    if (error instanceof PilotError) { return reply(response, error.status, { error: error.message }); }
                    if (error instanceof z.ZodError) { return reply(response, 400, { error: error.issues.map(issue => issue.message).join('. ') }); }
                    throw error;
                }
            }
            if (browserRead) {
                const query = new URLSearchParams(search);
                const snapshot = await checkout.index.refresh();
                if (action !== 'memory' && query.has('revision') && query.get('revision') !== snapshot.revision) {
                    return reply(response, 409, { error: 'Index changed. Refresh the workspace to load the latest revision.' });
                }
                if (action === 'memory') {
                    const search = query.get('query') ?? '';
                    const offset = Number(query.get('offset') ?? 0);
                    if (search.length > 200 || !Number.isSafeInteger(offset) || offset < 0) {
                        return reply(response, 400, { error: 'Invalid project memory search' });
                    }
                    const service = new ContextService(checkout.index, { shared: sharedState(route[1], 'browser', env), canWrite: () => false });
                    const records = await service.memory.search(search, snapshot, true, offset, 21);
                    const notes = records.slice(0, 20).map(record => ({
                        id: record.id, title: record.title, kind: record.kind, body: record.body, author: record.author,
                        updated: record.updated, freshness: service.memory.freshness(record, snapshot),
                        sources: record.sources.map(({ path, start, end }) => ({ path, start, end }))
                    }));
                    return reply(response, 200, { revision: snapshot.revision, notes, next: records.length > 20 ? offset + 20 : undefined });
                }
                if (action === 'impact') {
                    const line = query.get('line');
                    const target = impactSchema.safeParse({ path: query.get('path'), symbol: query.get('symbol') ?? undefined,
                        line: line === null ? undefined : Number(line) });
                    if (!target.success) { return reply(response, 400, { error: 'Supply an indexed file and an optional symbol' }); }
                    const service = new ContextService(checkout.index, { shared: sharedState(route[1], 'browser', env), canWrite: () => false });
                    try { return reply(response, 200, JSON.parse(await service.impact(target.data, 2400, undefined, snapshot))); }
                    catch (error) {
                        if (!(error instanceof ImpactScopeError)) { throw error; }
                        return reply(response, 422, { error: error.message });
                    }
                }
                if (action === 'network') { return reply(response, 200, workspaceNetwork(snapshot)); }
                if (action === 'trace') {
                    const trace = workspaceTrace(snapshot, query);
                    return reply(response, trace.status, trace.body);
                }
                if (action === 'map') {
                    const map = workspaceMap(snapshot, query);
                    return map ? reply(response, 200, { ...map, importCoverage: importCoverage(snapshot), checkedAt: new Date().toISOString() }) : reply(response, 400, { error: 'Invalid file filter' });
                }
                const view = await workspaceFile(checkout.index, snapshot, query);
                return reply(response, view.status, view.body);
            }
            const server = createContextServer(checkout.index, false, { autoSession: true, graph: true,
                shared: sharedState(route[1], tokenHash(bearer!).toString('hex'), env),
                principal: grant?.principal, canWrite: grant?.canWrite ?? (() => !enrolled),
                beforeContext: billing?.enabled && enrolled && enrollment ? async () => {
                    const account = grant?.account ?? (githubToken ? await enrollment.billingActor(githubToken) : undefined);
                    if (!account) { throw new Error('Connect an account to use hosted context.'); }
                    await billing.consume(account);
                } : undefined,
                onContext: async () => { await (await pilot(checkout.index, route[1])).agentVerified(); } });
            const transport = new StreamableHTTPServerTransport({ enableJsonResponse: true, maxRequestBodySize: 64 * 1024 });
            try {
                await server.connect(transport);
                await transport.handleRequest(request, response);
            } finally { await server.close(); }
        } finally {
            inFlight--;
            checkout.release();
        }
    };

    const server = createServer({ headersTimeout: 10_000, requestTimeout: 15_000, connectionsCheckingInterval: 1000 }, (request, response) => {
        void handle(request, response).catch(() => {
            console.error('CodeMap request failed');
            if (!response.headersSent) {
                reply(response, 500, { jsonrpc: '2.0', id: null, error: { code: -32603, message: 'Internal server error' } });
            } else if (!response.writableEnded) {
                response.destroy();
            }
        });
    });
    if (!env.VERCEL && (initialRepositories.length || enrollment)) {
        server.once('listening', poll);
        server.once('close', () => { shutdown.abort(); clearTimeout(timer); });
    }
    return Object.assign(server, { handleRequest: handle });
}
