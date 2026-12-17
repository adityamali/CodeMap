import { createHash, randomBytes } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { z } from 'zod';
import type { Enrollment } from './Enrollment';
import { GitHubError, githubUserToken } from './github';
import { reply } from './http';

const prefix = '/github/ui';
const maxFlowAge = 10 * 60;
const maxSessionAge = 8 * 60 * 60;
const noncePattern = /^[a-zA-Z0-9_-]{43}$/;
const nonce = () => randomBytes(32).toString('base64url');
const positive = z.coerce.number().int().positive().safe();
const oauthReply = z.object({ access_token: z.string().regex(githubUserToken), expires_in: z.number().int().positive().optional() });

interface Session { token: string; login: string; expires: number }
interface Flow { verifier: string; expires: number; workspace?: string }

function prune<T extends { expires: number }>(entries: Map<string, T>): void {
    const now = Date.now();
    for (const [id, entry] of entries) { if (entry.expires <= now) { entries.delete(id); } }
}

function readCookie(request: IncomingMessage, name: string): string | undefined {
    const value = request.headers.cookie?.split(';').map(part => part.trim()).find(part => part.startsWith(`${name}=`))?.slice(name.length + 1);
    return value && noncePattern.test(value) ? value : undefined;
}

export class GitHubBrowser {
    private readonly flows = new Map<string, Flow>();
    private readonly sessions = new Map<string, Session>();
    private readonly callback: string;
    private readonly stateCookie: string;
    private readonly sessionCookie: string;
    private readonly installUrl: string;
    private active = 0;
    private readonly agents = new Map<string, { workspace: string; login: string; token: string; expires: number; name: string; write: boolean; lastUsed?: number }>();

    async agentAccess(workspace: string, credential: string) {
        const key = createHash('sha256').update(credential).digest('hex');
        const grant = this.agents.get(key);
        if (!grant || grant.workspace !== workspace || grant.expires <= Date.now()) { return; }
        const valid = () => this.agents.get(key) === grant && grant.expires > Date.now();
        if (!await this.enrollment.authorize(workspace, grant.token) || !valid()) { return; }
        const write = grant.write && await this.enrollment.isAdmin(workspace, grant.token);
        if (!valid()) { return; }
        grant.lastUsed = Date.now();
        return { principal: grant.login, canWrite: () => write && valid() };
    }

    private constructor(private readonly origin: URL, private readonly clientId: string, private readonly secret: string, slug: string,
        private readonly enrollment: Enrollment, private readonly fetch: typeof globalThis.fetch,
        private readonly onConnect: (id: string, force?: boolean) => string, private readonly browserOnly: boolean) {
        this.callback = `${origin.origin}${prefix}/callback`;
        const cookiePrefix = origin.protocol === 'https:' ? '__Host-codemap' : 'codemap';
        this.stateCookie = `${cookiePrefix}-github-state`;
        this.sessionCookie = `${cookiePrefix}-github-session`;
        this.installUrl = `https://github.com/apps/${slug}/installations/new`;
    }

    static configure(env: NodeJS.ProcessEnv, clientId: string | undefined, enrollment: Enrollment | undefined, fetch: typeof globalThis.fetch,
        onConnect: (id: string, force?: boolean) => string, browserOnly: boolean): GitHubBrowser | undefined {
        const { CODEMAP_PUBLIC_ORIGIN: url, CODEMAP_GITHUB_CLIENT_SECRET: secret, CODEMAP_GITHUB_APP_SLUG: slug } = env;
        if (url === undefined && secret === undefined && slug === undefined) { return; }
        if (!url || !secret || !slug || !/^[a-z0-9][a-z0-9-]{0,99}$/.test(slug) || !clientId || !enrollment) {
            throw new Error('Browser sign-in requires GitHub self-service, a client secret, an App slug, and CODEMAP_PUBLIC_ORIGIN');
        }
        const origin = new URL(url);
        const local = origin.protocol === 'http:' && ['127.0.0.1', 'localhost', '[::1]'].includes(origin.hostname);
        if ((!local && origin.protocol !== 'https:') || origin.username || origin.password || origin.pathname !== '/' || origin.search || origin.hash) {
            throw new Error('CODEMAP_PUBLIC_ORIGIN must be an HTTPS origin or HTTP loopback origin');
        }
        return new GitHubBrowser(origin, clientId, secret, slug, enrollment, fetch, onConnect, browserOnly);
    }

    acceptsHost(request: IncomingMessage): boolean { return request.headers.host === this.origin.host; }

    private session(request: IncomingMessage): Session | undefined {
        if (!this.acceptsHost(request)) { return; }
        const id = readCookie(request, this.sessionCookie);
        if (!id) { return; }
        const session = this.sessions.get(id);
        if (session && session.expires > Date.now()) { return session; }
        this.sessions.delete(id);
    }

    userToken(request: IncomingMessage): string | undefined { return this.session(request)?.token; }

    private cookie(name: string, value: string, age: number): string {
        const secure = this.origin.protocol === 'https:' ? '; Secure' : '';
        return `${name}=${value}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${age}${secure}`;
    }

    private redirect(response: ServerResponse, location: string, cookies: string[] = []): void {
        if (cookies.length) { response.setHeader('Set-Cookie', cookies); }
        response.writeHead(303, { Location: location });
        response.end();
    }

    private begin(response: ServerResponse, query: URLSearchParams): void {
        prune(this.flows);
        if (this.flows.size >= 200) { return reply(response, 503, { error: 'Sign-in is busy. Try again shortly.' }); }
        const state = nonce(), verifier = nonce();
        const workspace = query.get('repo');
        this.flows.set(state, { verifier, expires: Date.now() + maxFlowAge * 1000,
            workspace: workspace && /^gh-\d{1,16}-\d{1,16}$/.test(workspace) ? workspace : undefined });
        const login = new URL('https://github.com/login/oauth/authorize');
        login.search = new URLSearchParams({ client_id: this.clientId, redirect_uri: this.callback, state, scope: 'offline_access',
            code_challenge: createHash('sha256').update(verifier).digest('base64url'), code_challenge_method: 'S256' }).toString();
        this.redirect(response, login.href, [this.cookie(this.stateCookie, state, maxFlowAge)]);
    }

    private end(request: IncomingMessage, response: ServerResponse): void {
        const id = readCookie(request, this.sessionCookie);
        if (id) { this.sessions.delete(id); }
        response.setHeader('Set-Cookie', this.cookie(this.sessionCookie, '', 0));
    }

    private async complete(request: IncomingMessage, response: ServerResponse, query: URLSearchParams): Promise<void> {
        const state = query.get('state'), code = query.get('code');
        // A callback from a different browser must not consume the original browser's state.
        if (!state || state !== readCookie(request, this.stateCookie)) { return this.redirect(response, '/?github=signin-error'); }
        const flow = this.flows.get(state);
        this.flows.delete(state);
        const clearState = this.cookie(this.stateCookie, '', 0);
        if (!flow || flow.expires <= Date.now() || !code || !/^[a-zA-Z0-9_-]{1,512}$/.test(code)) {
            return this.redirect(response, '/?github=signin-error', [clearState]);
        }
        try {
            const result = await this.fetch('https://github.com/login/oauth/access_token', { method: 'POST',
                headers: { Accept: 'application/json' }, redirect: 'error', signal: AbortSignal.timeout(10_000),
                body: new URLSearchParams({ client_id: this.clientId, client_secret: this.secret, code,
                    redirect_uri: this.callback, code_verifier: flow.verifier }) });
            if (!result.ok) { throw new Error('GitHub token exchange failed'); }
            const credentials = oauthReply.parse(await result.json());
            const user = await this.enrollment.app.user(credentials.access_token);
            prune(this.sessions);
            this.end(request, response);
            if (this.sessions.size >= 500) { throw new Error('GitHub session capacity reached'); }
            const id = nonce();
            const age = Math.min(credentials.expires_in ?? maxSessionAge, maxSessionAge);
            this.sessions.set(id, { token: credentials.access_token, login: user.login, expires: Date.now() + age * 1000 });
            const location = flow.workspace ? `/?github=signed-in&repo=${flow.workspace}` : '/?github=signed-in';
            this.redirect(response, location, [clearState, this.cookie(this.sessionCookie, id, age)]);
        } catch { this.redirect(response, '/?github=signin-error', [clearState]); }
    }

    async handle(request: IncomingMessage, response: ServerResponse, pathname: string, query: URLSearchParams): Promise<void> {
        response.setHeader('Referrer-Policy', 'no-referrer');
        if (!this.acceptsHost(request)) { return reply(response, 403, { error: 'Open CodeMap at its configured address' }); }
        if (request.method === 'POST' ? request.headers.origin !== this.origin.origin :
            request.headers.origin !== undefined && request.headers.origin !== this.origin.origin) {
            return reply(response, 403, { error: 'Open GitHub setup from CodeMap' });
        }
        const action = pathname.slice(prefix.length + 1);
        const method = ['disconnect', 'connect', 'sign-out', 'reindex', 'agent-create', 'agent-revoke'].includes(action) ? 'POST' : 'GET';
        if (request.method !== method) { return reply(response, 405, { error: 'Method not allowed' }); }
        if (action === 'sign-in') { return this.begin(response, query); }
        if (action === 'installed') { return this.redirect(response, '/?github=installed'); }
        if (action === 'sign-out') {
            const token = this.session(request)?.token;
            for (const [id, grant] of this.agents) { if (grant.token === token) { this.agents.delete(id); } }
            this.end(request, response);
            return reply(response, 200, { signedOut: true });
        }
        const session = this.session(request);
        if (action === 'session') {
            return reply(response, 200, { enabled: true, login: session?.login, installUrl: this.installUrl, browserOnly: this.browserOnly || undefined });
        }
        if (this.active >= (action === 'dashboard' ? 4 : 8)) { return reply(response, 503, { error: 'GitHub setup is busy. Try again shortly.' }); }
        this.active++;
        try {
            if (action === 'callback') { return await this.complete(request, response, query); }
            if (!session) { return reply(response, 401, { error: 'Sign in with GitHub to continue' }); }
            if (action === 'dashboard') {
                return reply(response, 200, await this.enrollment.dashboard(session.token));
            }
            if (action === 'disconnect') {
                const id = query.get('workspace') ?? '';
                const result = await this.enrollment.disconnect(id, session.token);
                if (result === 'denied') { return reply(response, 403, { error: 'GitHub repository admin access required' }); }
                if (result === 'busy') { return reply(response, 409, { error: 'Workspace in use. Retry after active requests or sync finish.' }); }
                for (const [key, grant] of this.agents) { if (grant.workspace === id) { this.agents.delete(key); } }
                return reply(response, 200, { removed: true });
            }
            if (['reindex', 'agent-create', 'agent-revoke', 'agents'].includes(action)) {
                const id = query.get('workspace') ?? '';
                if (!await this.enrollment.authorize(id, session.token)) { return reply(response, 403, { error: 'Repository access is required' }); }
                prune(this.agents);
                if (action === 'reindex') {
                    const state = this.onConnect(id, true);
                    return reply(response, 202, { state });
                }
                if (action === 'agent-create') {
                    if (this.agents.size >= 500) { return reply(response, 503, { error: 'Agent connection limit reached' }); }
                    const name = (query.get('name') ?? 'Agent').trim();
                    if (!name || name.length > 60) { return reply(response, 400, { error: 'Choose a name up to 60 characters' }); }
                    const write = query.get('scope') === 'memory-write';
                    if (write && !await this.enrollment.isAdmin(id, session.token)) {
                        return reply(response, 403, { error: 'Shared memory changes require repository admin access' });
                    }
                    if (session !== this.session(request)) { return reply(response, 401, { error: 'Sign in again to continue' }); }
                    const credential = 'cma_' + nonce();
                    const key = createHash('sha256').update(credential).digest('hex');
                    this.agents.set(key, { name, write, workspace: id, login: session.login, token: session.token, expires: session.expires });
                    return reply(response, 201, { credential, id: key, expires: session.expires,
                        endpoint: this.origin.origin + '/workspaces/' + id + '/mcp' });
                }
                if (action === 'agent-revoke') {
                    const key = query.get('id') ?? '';
                    const grant = this.agents.get(key);
                    if (grant?.workspace === id && grant.login === session.login) { this.agents.delete(key); }
                    return reply(response, 200, { revoked: true });
                }
                return reply(response, 200, { agents: [...this.agents].flatMap(([key, grant]) =>
                    grant.workspace === id && grant.login === session.login ? [{ id: key, name: grant.name, write: grant.write, lastUsed: grant.lastUsed, expires: grant.expires }] : []) });
            }
            const page = positive.safeParse(query.get('page') ?? 1);
            if (!page.success) { return reply(response, 400, { error: 'Invalid page' }); }
            if (action === 'installations') { return reply(response, 200, await this.enrollment.app.installations(session.token, page.data)); }
            if (action !== 'repositories' && action !== 'connect') { return reply(response, 404, { error: 'Not found' }); }
            const installation = positive.safeParse(query.get('installationId'));
            if (!installation.success) { return reply(response, 400, { error: 'Choose a GitHub installation' }); }
            if (action === 'repositories') {
                const result = await this.enrollment.app.repositories(installation.data, session.token, page.data);
                const repositories = result.repositories.map(repo => ({ ...repo, connected: this.enrollment.projects.has(`gh-${installation.data}-${repo.id}`) }));
                return reply(response, 200, { ...result, repositories });
            }
            const repo = positive.safeParse(query.get('repositoryId'));
            if (!repo.success) { return reply(response, 400, { error: 'Choose a repository' }); }
            const workspace = await this.enrollment.enroll(installation.data, repo.data, session.token);
            if (!workspace) { return reply(response, 403, { error: 'You need read access to this installed repository' }); }
            this.onConnect(workspace.id);
            return reply(response, 200, workspace);
        } catch (error) {
            if (error instanceof GitHubError && !error.rateLimited) {
                if (error.status === 401) { this.end(request, response); return reply(response, 401, { error: 'Sign in again to continue' }); }
                if (error.status === 403 || error.status === 404) { return reply(response, 403, { error: 'This installation is unavailable to your GitHub account' }); }
            }
            return reply(response, 503, { error: 'GitHub is temporarily unavailable. Try again shortly.' });
        } finally { this.active--; }
    }
}
