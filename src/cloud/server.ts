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

const slug = '[a-z0-9][a-z0-9-]{0,62}';
const workspaceRoute = new RegExp(`^/workspaces/(${slug})/(mcp|status|map|network|file|impact|trace)$`);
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
    if (selfService && config.data.some(workspace => /^gh-\d+-\d+$/.test(workspace.id))) {
        throw new Error('Workspace IDs of the form gh-<installation>-<repository> are reserved for GitHub enrollment');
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
    const enrollment = selfService ? await Enrollment.open(app!, stateDir) : undefined;
    return { workspaces, enrollment, stateDir };
}

function authenticated(request: IncomingMessage, workspace?: Workspace): workspace is Workspace {
    const token = request.headers.authorization?.match(/^Bearer ([a-f0-9]{64})$/i)?.[1];
    return !!workspace && !!token && timingSafeEqual(tokenHash(token), workspace.credential);
}

export async function createCloudServer(env: NodeJS.ProcessEnv = process.env, { request = fetch, pollMs = 60_000,
    assetsDir = path.join(__dirname, 'cloud-web') } = {}) {
    const { workspaces, enrollment, stateDir } = await loadWorkspaces(env, request);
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
        const enrolled = enrollment ? [...enrollment.projects.values()].map(project => project.repository) : [];
        for (const repository of [...initialRepositories, ...enrolled]) {
            if (repository !== syncing) { repository.queue(); syncQueue.add(repository); }
        }
        void drain();
    }
    const indexWorkspace = (id: string, force = false) => {
        const repository = enrollment?.projects.get(id)?.repository;
        if (!repository || repository === syncing) { return 'running'; }
        if (syncQueue.has(repository)) { return 'queued'; }
        if (force || !repository.status().revision) { repository.queue(); syncQueue.add(repository); void drain(); }
        return repository.status().state;
    };
    const githubBrowser = GitHubBrowser.configure(env, clientId, enrollment, request, indexWorkspace, !workspaces.size);
    let inFlight = 0;
    let checkingAccess = 0;
    const handle = async (request: IncomingMessage, response: ServerResponse) => {
        response.setHeader('Cache-Control', 'no-store');
        const [pathname, search] = (request.url ?? '').split('?', 2);
        if (pathname.startsWith('/github/ui/')) {
            if (githubBrowser) { return githubBrowser.handle(request, response, pathname, new URLSearchParams(search)); }
            if (pathname === '/github/ui/session' && request.method === 'GET') { return reply(response, 200, { enabled: false }); }
            return reply(response, 404, { error: 'GitHub browser sign-in is unavailable' });
        }
        const route = pathname.match(workspaceRoute);
        const action = route?.[2];
        const browserRead = action === 'network' || action === 'map' || action === 'file' || action === 'impact' || action === 'trace';
        const browserWorkspaceRead = browserRead || action === 'status';
        const origin = request.headers.origin;
        const sameHost = origin === `https://${request.headers.host}` || origin === `http://${request.headers.host}`;
        if ((origin !== undefined && (!browserWorkspaceRead || !sameHost)) || (browserWorkspaceRead && request.headers['sec-fetch-site'] === 'cross-site')) {
            return reply(response, 403, { error: 'Browser origins are not supported' });
        }
        if (request.method === 'GET' && await serveWorkbenchAsset(pathname, assetsDir, response)) { return; }
        if (request.url === '/healthz' && request.method === 'GET') {
            return reply(response, 200, { status: 'ok' });
        }
        if (request.url === '/readyz' && request.method === 'GET') {
            pendingProbe ??= storageReady().finally(() => { pendingProbe = undefined; });
            const storage = await pendingProbe;
            const required = initialRepositories.map(repo => repo.status());
            const optional = Array.from(enrollment?.projects.values() ?? [], project => project.repository.status());
            const ready = storage && required.every(repo => repo.revision);
            // One disconnected user repository must not take other tenants offline.
            const degraded = [...required, ...optional].some(repo => !repo.revision || repo.failure);
            return reply(response, ready ? 200 : 503, { status: !ready ? 'unavailable' : degraded ? 'degraded' : 'ready' });
        }
        if (enrollment && request.url === '/github/config' && request.method === 'GET') {
            return reply(response, 200, { clientId });
        }
        const bearer = request.headers.authorization?.match(/^Bearer (.+)$/i)?.[1];
        const githubToken = bearer && githubUserToken.test(bearer) ? bearer : undefined;
        if (enrollment && request.url?.split('?', 1)[0] === '/github/workspaces') {
            if (request.method !== 'POST') {
                response.setHeader('Allow', 'POST');
                return reply(response, 405, { error: 'Method not allowed' });
            }
            if (!githubToken) { return reply(response, 401, { error: 'A GitHub App user access token is required' }); }
            const query = new URLSearchParams(request.url.split('?')[1]);
            const input = enrollmentInput.safeParse({ installationId: query.get('installationId'), repository: query.get('repository') });
            if (!input.success) { return reply(response, 400, { error: 'Supply an installation ID and an owner/repository name' }); }
            const project = await enrollment.enroll(input.data.installationId, input.data.repository, githubToken).catch(() => null);
            if (project === null) { return reply(response, 503, { error: 'Repository enrollment is temporarily unavailable' }); }
            if (!project) { return reply(response, 403, { error: 'The GitHub user cannot read this installed repository' }); }
            indexWorkspace(project.id);
            return reply(response, 200, { id: project.id, mcp: `/workspaces/${project.id}/mcp`, status: `/workspaces/${project.id}/status` });
        }
        if (!route) { return reply(response, 404, { error: 'Not found' }); }

        const workspace = workspaces.get(route[1]);
        const enrolled = enrollment?.projects.get(route[1]);
        const sessionToken = browserWorkspaceRead && request.headers.authorization === undefined ? githubBrowser?.userToken(request) : undefined;
        const token = githubToken ?? sessionToken;
        let grant: { principal: string; canWrite: () => boolean } | undefined;
        let allowed = authenticated(request, workspace);
        if (enrollment && enrolled && token) {
            if (checkingAccess >= 8) { return reply(response, 503, { error: 'CodeMap is busy checking repository access' }); }
            checkingAccess++;
            try {
                const access = await enrollment.authorize(route[1], token).catch(() => null);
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
            return reply(response, 401, { error: 'Invalid workspace credentials' });
        }
        const status = action === 'status';
        const method = action === 'mcp' ? 'POST' : 'GET';
        if (request.method !== method) {
            response.setHeader('Allow', method);
            return reply(response, 405, { error: 'Method not allowed' });
        }
        const repository = enrolled?.repository ?? (workspace && 'repository' in workspace ? workspace.repository : undefined);
        if (status) { return reply(response, 200, repository?.status() ?? { state: 'ready' }); }
        if (inFlight >= 8) {
            response.setHeader('Retry-After', '1');
            return reply(response, 503, { error: 'CodeMap is busy' });
        }

        const checkout = repository ? repository.acquire() : workspace && 'index' in workspace ? { index: workspace.index, release() {} } : undefined;
        if (!checkout) {
            response.setHeader('Retry-After', '60');
            return reply(response, 503, { error: 'No repository revision is currently available' });
        }
        inFlight++;
        try {
            if (browserRead) {
                const query = new URLSearchParams(search);
                const snapshot = await checkout.index.refresh();
                if (query.has('revision') && query.get('revision') !== snapshot.revision) {
                    return reply(response, 409, { error: 'Index changed. Refresh the workspace to load the latest revision.' });
                }
                if (action === 'impact') {
                    const line = query.get('line');
                    const target = impactSchema.safeParse({ path: query.get('path'), symbol: query.get('symbol') ?? undefined,
                        line: line === null ? undefined : Number(line) });
                    if (!target.success) { return reply(response, 400, { error: 'Supply an indexed file and an optional symbol' }); }
                    const service = new ContextService(checkout.index);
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
                    return map ? reply(response, 200, map) : reply(response, 400, { error: 'Invalid file filter' });
                }
                const view = await workspaceFile(checkout.index, snapshot, query);
                return reply(response, view.status, view.body);
            }
            const server = createContextServer(checkout.index, false, { autoSession: true, graph: true,
                principal: grant?.principal, canWrite: grant?.canWrite ?? (() => !enrolled) });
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
    if (initialRepositories.length || enrollment) {
        server.once('listening', poll);
        server.once('close', () => { shutdown.abort(); clearTimeout(timer); });
    }
    return server;
}
