import { enrolledWorkspaceId } from './WorkspaceId';
import { AccessLog } from './AccessLog';
import { BillingError } from './Billing';
import { Records } from './Records';
import { createHash, randomBytes } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { z } from 'zod';
import type { Enrollment } from './Enrollment';
import { GitHubError, githubUserToken } from './github';
import { reply } from './http';
import type { NetGarageAuth } from './NetGarageAuth';

const prefix = '/github/ui';
const maxFlowAge = 10 * 60;
const maxSessionAge = 8 * 60 * 60;
const noncePattern = /^[a-zA-Z0-9_-]{43}$/;
const nonce = () => randomBytes(32).toString('base64url');
const positive = z.coerce.number().int().positive().safe();
const oauthReply = z.object({ access_token: z.string().regex(githubUserToken), expires_in: z.number().int().positive().optional(),
    refresh_token: z.string().min(1).max(2000).optional(), refresh_token_expires_in: z.number().int().positive().optional() });

interface Session { userId?: number; token: string; login: string; expires: number; identity?: string; account?: string; connection?: string }
interface AgentGrant { workspace: string; login: string; token: string; expires?: number; name: string; write: boolean; lastUsed?: number;
    identity?: string; account?: string; connection?: string; generation?: string; githubUserId?: number; persistent?: boolean; revoked?: boolean }
const usableGrant = (grant?: AgentGrant) => !!grant && !grant.revoked && (grant.persistent === true || (grant.expires ?? 0) > Date.now());
interface Flow { verifier: string; expires: number; workspace?: string; identity?: string }

function readCookie(request: IncomingMessage, name: string): string | undefined {
    const value = request.headers.cookie?.split(';').map(part => part.trim()).find(part => part.startsWith(`${name}=`))?.slice(name.length + 1);
    return value && noncePattern.test(value) ? value : undefined;
}

export class GitHubBrowser {
    private readonly flows: Records<Flow>;
    private readonly sessions: Records<Session>;
    private readonly callback: string;
    private readonly stateCookie: string;
    private readonly sessionCookie: string;
    private readonly installUrl: string;
    private active = 0;
    private readonly refreshing = new Map<string, Promise<void>>();
    private readonly agents: Records<AgentGrant>;

    async agentAccess(workspace: string, credential: string) {
        const key = createHash('sha256').update(credential).digest('hex');
        const grant = await this.agents.get(key);
        if (!usableGrant(grant) || !grant || grant.workspace !== workspace) { return; }
        const org = this.identity?.organization;
        const membership = async () => {
            if (!org || !grant.account) { return; }
            const profile = await this.identity!.accounts.profile(grant.account);
            if (profile?.issuer !== org.issuer) { return; }
            return org.member(profile.sub);
        };
        const valid = async () => {
            if (org) {
                const member = await membership();
                if (!member?.allows(workspace) || member.role === 'viewer' || member.generation !== grant.generation) { return false; }
            } else if (grant.generation) { return false; }
            const current = await this.agents.get(key);
            if (!usableGrant(current) || current?.account !== grant.account || current?.connection !== grant.connection) { return false; }
            if (!this.identity) { return !grant.persistent; }
            if (!grant.account) { return false; }
            const linked = await this.identity.accounts.github(grant.account);
            if (!linked) { return false; }
            if (grant.persistent) { return !!grant.githubUserId && linked.userId === grant.githubUserId; }
            return linked.id === grant.connection && !!grant.identity && await this.identity.isActive(grant.identity);
        };
        if (!await valid()) { return; }
        if (grant.account) { await this.refreshAccount(grant.account); }
        const connection = grant.account ? await this.identity?.accounts.github(grant.account) : undefined;
        if (connection && (connection.needsReconnect || connection.expires <= Date.now())) { return; }
        const token = connection?.token ?? grant.token;
        if (!await this.enrollment.authorize(workspace, token, grant.account) || !await valid()) { return; }
        const write = grant.write && (!org || (await membership())?.role === 'admin') && await this.enrollment.isAdmin(workspace, token, grant.account);
        if (!await valid()) { return; }
        grant.lastUsed = Date.now();
        await this.agents.update(key, current => current ? { ...current, lastUsed: grant.lastUsed } : { ...grant, persistent: false, revoked: true, expires: 0 });
        return { account: grant.account, principal: grant.login, canWrite: () => write && usableGrant(grant) };
    }

    private constructor(private readonly origin: URL, private readonly clientId: string, private readonly secret: string, slug: string,
        private readonly enrollment: Enrollment, private readonly fetch: typeof globalThis.fetch,
        private readonly onConnect: (id: string, force?: boolean) => string | Promise<string>, private readonly browserOnly: boolean,
        private readonly beforeDisconnect?: (id: string) => Promise<string | undefined>, private readonly identity?: NetGarageAuth, private env: NodeJS.ProcessEnv = {}) {
        this.flows = new Records<Flow>('github-flows', env, fetch);
        this.sessions = new Records<Session>('github-sessions', env, fetch);
        this.agents = new Records('agents', env, fetch, identity ? env.CODEMAP_STATE_DIR : undefined);
        this.callback = `${origin.origin}${prefix}/callback`;
        const cookiePrefix = origin.protocol === 'https:' ? '__Host-codemap' : 'codemap';
        this.stateCookie = `${cookiePrefix}-github-state`;
        this.sessionCookie = `${cookiePrefix}-github-session`;
        this.installUrl = `https://github.com/apps/${slug}/installations/new`;
    }

    static configure(env: NodeJS.ProcessEnv, clientId: string | undefined, enrollment: Enrollment | undefined, fetch: typeof globalThis.fetch,
        onConnect: (id: string, force?: boolean) => string | Promise<string>, browserOnly: boolean,
        beforeDisconnect?: (id: string) => Promise<string | undefined>, identity?: NetGarageAuth): GitHubBrowser | undefined {
        const { CODEMAP_PUBLIC_ORIGIN: url, CODEMAP_GITHUB_CLIENT_SECRET: secret, CODEMAP_GITHUB_APP_SLUG: slug } = env;
        if (!secret && !slug && !clientId && !enrollment) { return; }
        if (url === undefined && secret === undefined && slug === undefined) { return; }
        if (!url || !secret || !slug || !/^[a-z0-9][a-z0-9-]{0,99}$/.test(slug) || !clientId || !enrollment) {
            throw new Error('Browser sign-in requires GitHub self-service, a client secret, an App slug, and CODEMAP_PUBLIC_ORIGIN');
        }
        if (identity && !identity.accounts.canStoreConnections) { throw new Error('NetGarage GitHub connections require a persistent CODEMAP_CONNECTIONS_KEY'); }
        const origin = new URL(url);
        const local = origin.protocol === 'http:' && ['127.0.0.1', 'localhost', '[::1]'].includes(origin.hostname);
        if ((!local && origin.protocol !== 'https:') || origin.username || origin.password || origin.pathname !== '/' || origin.search || origin.hash) {
            throw new Error('CODEMAP_PUBLIC_ORIGIN must be an HTTPS origin or HTTP loopback origin');
        }
        if (identity && !identity.organization) { enrollment.isolateAccounts(); }
        return new GitHubBrowser(origin, clientId, secret, slug, enrollment, fetch, onConnect, browserOnly, beforeDisconnect, identity, env);
    }

    acceptsHost(request: IncomingMessage): boolean { return request.headers.host === this.origin.host; }

    private async session(request: IncomingMessage): Promise<Session | undefined> {
        if (!this.acceptsHost(request)) { return; }
        if (this.identity) {
            const account = await this.identity.account(request), identity = await this.identity.binding(request);
            const connection = account ? await this.identity.accounts.github(account) : undefined;
            if (!account || !identity || !connection || connection.needsReconnect || connection.expires <= Date.now()) { return; }
            return { userId: connection.userId, account, identity, token: connection.token, login: connection.login, expires: connection.expires, connection: connection.id };
        }
        const id = readCookie(request, this.sessionCookie);
        if (!id) { return; }
        const session = await this.sessions.get(id);
        if (session && session.expires > Date.now()) { return session; }
        await this.sessions.delete(id);
    }

    async userToken(request: IncomingMessage, afterAccessFailure = false) {
        const account = await this.identity?.account(request);
        if (account) {
            if (afterAccessFailure) { await this.identity!.accounts.withRefreshLock(account, async () => {}); }
            await this.refreshAccount(account);
        }
        return (await this.session(request))?.token;
    }
    async userLogin(request: IncomingMessage): Promise<string | undefined> { return (await this.session(request))?.login; }

    private async refreshAccount(account: string) {
        const store = this.identity?.accounts;
        const connection = await store?.github(account);
        if (!connection || connection.needsReconnect || connection.expires > Date.now() + 30000) { return; }
        let pending = this.refreshing.get(account);
        if (!pending) {
            pending = store!.withRefreshLock(account, async () => {
                const current = await store!.github(account);
                if (!current || current.id !== connection.id || current.token !== connection.token) { return; }
                if (!connection.refreshToken || (connection.refreshExpires !== undefined && connection.refreshExpires <= Date.now())) {
                    await store!.reconnectRequired(account, connection.id); return;
                }
                const response = await this.fetch('https://github.com/login/oauth/access_token', { method: 'POST', redirect: 'error', signal: AbortSignal.timeout(10000),
                    headers: { Accept: 'application/json' }, body: new URLSearchParams({ client_id: this.clientId, client_secret: this.secret,
                        grant_type: 'refresh_token', refresh_token: connection.refreshToken }) });
                const raw = await response.json().catch(() => undefined);
                if (raw?.error) {
                    if (['bad_refresh_token', 'expired_refresh_token', 'invalid_refresh_token', 'invalid_grant'].includes(raw.error)) {
                        await store!.reconnectRequired(account, connection.id); return;
                    }
                    throw new Error('GitHub refresh temporarily unavailable');
                }
                if (!response.ok) { throw new Error('GitHub refresh temporarily unavailable'); }
                const result = oauthReply.parse(raw);
                await store!.connect(account, { login: connection.login, userId: connection.userId, token: result.access_token,
                    expires: Date.now() + (result.expires_in ?? maxSessionAge) * 1000, refreshToken: result.refresh_token ?? current.refreshToken,
                    refreshExpires: result.refresh_token_expires_in ? Date.now() + result.refresh_token_expires_in * 1000 : current.refreshExpires }, connection.id);
            }).finally(() => { this.refreshing.delete(account); });
            this.refreshing.set(account, pending);
        }
        await pending;
    }

    private cookie(name: string, value: string, age: number): string {
        const secure = this.origin.protocol === 'https:' ? '; Secure' : '';
        return `${name}=${value}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${age}${secure}`;
    }

    private redirect(response: ServerResponse, location: string, cookies: string[] = []): void {
        if (cookies.length) { response.setHeader('Set-Cookie', cookies); }
        response.writeHead(303, { Location: location });
        response.end();
    }

    private async begin(request: IncomingMessage, response: ServerResponse, query: URLSearchParams): Promise<void> {
        await this.flows.prune();
        if ((await this.flows.entries()).length >= 200) { return reply(response, 503, { error: 'Sign-in is busy. Try again shortly.' }); }
        const state = nonce(), verifier = nonce();
        const workspace = query.get('repo');
        await this.flows.set(state, { verifier, expires: Date.now() + maxFlowAge * 1000,
            workspace: workspace && enrolledWorkspaceId.test(workspace) ? workspace : undefined, identity: await this.identity?.binding(request) });
        const login = new URL('https://github.com/login/oauth/authorize');
        login.search = new URLSearchParams({ client_id: this.clientId, redirect_uri: this.callback, state, scope: 'offline_access',
            code_challenge: createHash('sha256').update(verifier).digest('base64url'), code_challenge_method: 'S256' }).toString();
        this.redirect(response, login.href, [this.cookie(this.stateCookie, state, maxFlowAge)]);
    }

    private async end(request: IncomingMessage, response: ServerResponse): Promise<void> {
        const id = readCookie(request, this.sessionCookie);
        if (id) { await this.sessions.delete(id); }
        response.setHeader('Set-Cookie', this.cookie(this.sessionCookie, '', 0));
    }

    private async complete(request: IncomingMessage, response: ServerResponse, query: URLSearchParams): Promise<void> {
        const state = query.get('state'), code = query.get('code');
        // A callback from a different browser must not consume the original browser's state.
        if (!state || state !== readCookie(request, this.stateCookie)) { return this.redirect(response, '/?github=signin-error'); }
        const flow = await this.flows.take(state);
        const clearState = this.cookie(this.stateCookie, '', 0);
        if (!flow || flow.expires <= Date.now() || !code || !/^[a-zA-Z0-9_-]{1,512}$/.test(code) ||
            (this.identity && flow.identity !== await this.identity.binding(request))) {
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
            if (this.identity && (!flow.identity || flow.identity !== await this.identity.binding(request))) { throw new Error('Account changed'); }
            await this.sessions.prune();
            await this.end(request, response);
            const location = flow.workspace ? `/?github=signed-in&repo=${flow.workspace}` : '/?github=signed-in';
            if (this.identity) {
                const account = await this.identity.account(request);
                if (!account || !user.id) { throw new Error('Account identity missing'); }
                await this.identity.accounts.connect(account, { login: user.login, userId: user.id, token: credentials.access_token,
                    expires: Date.now() + (credentials.expires_in ?? maxSessionAge) * 1000, refreshToken: credentials.refresh_token,
                    refreshExpires: credentials.refresh_token_expires_in ? Date.now() + credentials.refresh_token_expires_in * 1000 : undefined });
                return this.redirect(response, location, [clearState, this.cookie(this.sessionCookie, '', 0)]);
            }
            if ((await this.sessions.entries()).length >= 500) { throw new Error('GitHub session capacity reached'); }
            const id = nonce();
            const age = Math.min(credentials.expires_in ?? maxSessionAge, maxSessionAge);
            await this.sessions.set(id, { token: credentials.access_token, login: user.login, expires: Date.now() + age * 1000, identity: flow.identity });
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
        const method = ['disconnect', 'connect', 'sign-out', 'reindex', 'agent-create', 'agent-revoke', 'agent-renew'].includes(action) ? 'POST' : 'GET';
        if (request.method !== method) { return reply(response, 405, { error: 'Method not allowed' }); }
        if (this.identity && !await this.identity.binding(request) && action !== 'session') {
            return reply(response, 401, { error: 'Sign in to CodeMap before connecting GitHub' });
        }
        if (action === 'sign-in') { return this.begin(request, response, query); }
        if (action === 'installed') { return this.redirect(response, '/?github=installed'); }
        if (method === 'POST' && this.env.SUPABASE_URL) {
            const actor = await this.identity?.account(request);
            const target = query.get('workspace') ?? '';
            if (actor) {
                await new AccessLog(this.env, this.fetch).record(enrolledWorkspaceId.test(target) ? target : 'account',
                    'request.' + action, actor);
            }
        }
        if (action === 'sign-out') {
            const token = (await this.session(request))?.token;
            for (const [id, grant] of await this.agents.entries()) { if (grant.token === token) { await this.agents.delete(id); } }
            const account = await this.identity?.account(request);
            if (account) { await this.identity!.accounts.disconnect(account); }
            await this.end(request, response);
            return reply(response, 200, { signedOut: true });
        }
        const account = await this.identity?.account(request);
        const org = this.identity?.organization;
        const user = org && await this.identity!.user(request);
        const member = user && await org!.member(user.sub);
        if (org && action !== 'session') {
            const workspace = query.get('workspace');
            const denied = !member || (workspace !== null && !member.allows(workspace)) ||
                (['disconnect', 'connect'].includes(action) && member.role !== 'admin') ||
                (['reindex', 'agent-create', 'agent-renew'].includes(action) && member.role === 'viewer') ||
                (action === 'agent-create' && query.get('scope') === 'memory-write' && member.role !== 'admin');
            if (denied) { return reply(response, 403, { error: 'Organization access required' }); }
        }
        // Owners can revoke even when GitHub is unavailable or needs reconnection.
        if (action === 'agent-revoke' && account) {
            const key = query.get('id') ?? '', workspace = query.get('workspace') ?? '';
            const grant = await this.agents.get(key);
            if (grant?.account === account && grant.workspace === workspace) {
                await this.agents.update(key, current => ({ ...(current || grant), persistent: false, revoked: true, expires: 0 }));
            }
            return reply(response, 200, { revoked: true });
        }
        try { if (account) { await this.refreshAccount(account); } }
        catch { return reply(response, 503, { error: 'GitHub connection refresh is temporarily unavailable. Try again shortly.' }); }
        const session = await this.session(request);
        if (action === 'session') {
            const linked = account ? await this.identity?.accounts.github(account) : undefined;
            return reply(response, 200, { enabled: true, login: session?.login, installUrl: this.installUrl, browserOnly: this.browserOnly || undefined,
                connectedLogin: linked?.login, needsReconnect: linked ? linked.needsReconnect || linked.expires <= Date.now() : undefined });
        }
        if (this.active >= (action === 'dashboard' ? 4 : 8)) { return reply(response, 503, { error: 'GitHub setup is busy. Try again shortly.' }); }
        this.active++;
        try {
            if (action === 'callback') { return await this.complete(request, response, query); }
            if (!session) { return reply(response, 401, { error: 'Sign in with GitHub to continue' }); }
            if (action === 'dashboard') {
                const dashboard = await this.enrollment.dashboard(session.token, session.account);
                if (member) {
                    dashboard.repositories = dashboard.repositories.filter(repo => member.allows(repo.id))
                        .map(repo => ({ ...repo, admin: repo.admin && member.role === 'admin' }));
                }
                return reply(response, 200, dashboard);
            }
            if (action === 'disconnect') {
                const id = query.get('workspace') ?? '';
                if (!await this.enrollment.isAdmin(id, session.token, session.account)) { return reply(response, 403, { error: 'GitHub repository admin access required' }); }
                const blocker = await this.beforeDisconnect?.(id);
                if (blocker) { return reply(response, 409, { error: blocker }); }
                const result = await this.enrollment.disconnect(id, session.token, session.account);
                if (result === 'denied') { return reply(response, 403, { error: 'GitHub repository admin access required' }); }
                if (result === 'busy') { return reply(response, 409, { error: 'Workspace in use. Retry after active requests or sync finish.' }); }
                for (const [key, grant] of await this.agents.entries()) { if (grant.workspace === id) { await this.agents.delete(key); } }
                return reply(response, 200, { removed: true });
            }
            if (['reindex', 'agent-create', 'agent-revoke', 'agent-renew', 'agents'].includes(action)) {
                const id = query.get('workspace') ?? '';
                if (!await this.enrollment.authorize(id, session.token, session.account)) { return reply(response, 403, { error: 'Repository access is required' }); }

                if (action === 'reindex') {
                    const state = await this.onConnect(id, true);
                    return reply(response, 202, { state });
                }
                if (action === 'agent-create') {
                    if ((await this.agents.entries()).filter(([, item]) => !item.revoked).length >= 500) { return reply(response, 503, { error: 'Agent connection limit reached' }); }
                    const name = (query.get('name') ?? 'Agent').trim();
                    if (!name || name.length > 60) { return reply(response, 400, { error: 'Choose a name up to 60 characters' }); }
                    const write = query.get('scope') === 'memory-write';
                    if (write && !await this.enrollment.isAdmin(id, session.token, session.account)) {
                        return reply(response, 403, { error: 'Shared memory changes require repository admin access' });
                    }
                    const current = await this.session(request);
                    if (!current || current.token !== session.token || current.identity !== session.identity || current.connection !== session.connection) {
                        return reply(response, 401, { error: 'Account or GitHub connection changed. Try again.' });
                    }
                    const credential = 'cma_' + nonce();
                    const key = createHash('sha256').update(credential).digest('hex');
                    const persistent = !!(this.identity && session.account && session.connection && session.userId);
                    await this.agents.set(key, { generation: member?.generation, persistent, githubUserId: session.userId, name, write, workspace: id, login: session.login, token: session.account ? '' : session.token, expires: persistent ? undefined : session.expires,
                        identity: persistent ? undefined : session.identity, account: session.account, connection: session.connection });
                    return reply(response, 201, { credential, id: key, persistent, expires: persistent ? undefined : session.expires,
                        endpoint: this.origin.origin + '/workspaces/' + id + '/mcp' });
                }
                const owned = (grant: AgentGrant | undefined) => !!grant && (session.account ? grant.account === session.account : !grant.account && grant.login === session.login);
                if (action === 'agent-renew') {
                    const key = query.get('id') ?? '';
                    const grant = await this.agents.get(key);
                    if (grant?.generation !== member?.generation || !owned(grant) || grant!.workspace !== id || grant!.revoked || !session.account || !session.connection || !session.userId) {
                        return reply(response, 404, { error: 'Connection unavailable. Create a new connection.' });
                    }
                    if (grant!.write && !await this.enrollment.isAdmin(id, session.token, session.account)) {
                        return reply(response, 403, { error: 'Repository admin access is required to retain memory writes.' });
                    }
                    const value = await this.agents.update(key, current => current && !current.revoked ? {
                        ...current, persistent: true, githubUserId: session.userId, identity: undefined, expires: undefined, token: '', connection: session.connection
                    } : { ...grant!, persistent: false, revoked: true, expires: 0 });
                    if (value.revoked) { return reply(response, 404, { error: 'Connection revoked.' }); }
                    return reply(response, 200, { persistent: true });
                }
                if (action === 'agent-revoke') {
                    const key = query.get('id') ?? '';
                    const grant = await this.agents.get(key);
                    if (grant?.workspace === id && owned(grant)) { await this.agents.update(key, current => ({ ...(current || grant), persistent: false, revoked: true, expires: 0 })); }
                    return reply(response, 200, { revoked: true });
                }
                return reply(response, 200, { agents: (await this.agents.entries()).flatMap(([key, grant]) =>
                    grant.workspace === id && owned(grant) && !grant.revoked ? [{ id: key, name: grant.name, write: grant.write, lastUsed: grant.lastUsed, expires: grant.expires, persistent: grant.persistent === true, canPersist: !!session.account }] : []) });
            }
            const page = positive.safeParse(query.get('page') ?? 1);
            if (!page.success) { return reply(response, 400, { error: 'Invalid page' }); }
            if (action === 'installations') {
                const result = await this.enrollment.app.installations(session.token, page.data);
                if (member) { result.installations = result.installations.filter(item => member.allows('gh-' + item.id + '-0')); }
                return reply(response, 200, result);
            }
            if (action !== 'repositories' && action !== 'connect') { return reply(response, 404, { error: 'Not found' }); }
            const installation = positive.safeParse(query.get('installationId'));
            if (!installation.success) { return reply(response, 400, { error: 'Choose a GitHub installation' }); }
            if (member && !member.allows('gh-' + installation.data + '-0')) { return reply(response, 403, { error: 'Installation outside your teams' }); }
            if (action === 'repositories') {
                const result = await this.enrollment.app.repositories(installation.data, session.token, page.data);
                const repositories = result.repositories.map(repo => {
                    const workspace = this.enrollment.connectedWorkspace(installation.data, repo.id, session.account);
                    return { ...repo, workspace, connected: !!workspace, canConnect: member ? member.role === 'admin' : undefined };
                });
                return reply(response, 200, { ...result, repositories });
            }
            const repo = positive.safeParse(query.get('repositoryId'));
            if (!repo.success) { return reply(response, 400, { error: 'Choose a repository' }); }
            const workspace = await this.enrollment.enroll(installation.data, repo.data, session.token, session.account);
            if (!workspace) { return reply(response, 403, { error: 'You need read access to this installed repository' }); }
            await this.onConnect(workspace.id);
            return reply(response, 200, workspace);
        } catch (error) {
            if (error instanceof BillingError) { return reply(response, error.status, { error: error.message }); }
            if (error instanceof GitHubError && !error.rateLimited) {
                if (error.status === 401) {
                    if (session?.account && session.connection) {
                        let replaced = false;
                        await this.identity!.accounts.withRefreshLock(session.account, async () => {
                            const latest = await this.identity!.accounts.github(session.account!);
                            replaced = !!latest && latest.token !== session.token;
                            if (!replaced) { await this.identity!.accounts.reconnectRequired(session.account!, session.connection!); }
                        });
                        if (replaced) { return reply(response, 503, { error: 'GitHub authorization was renewed. Retry this action; your connection is still saved.' }); }
                    }
                    await this.end(request, response); return reply(response, 401, { error: 'Reconnect GitHub to continue' });
                }
                if (error.status === 403 || error.status === 404) { return reply(response, 403, { error: 'This installation is unavailable to your GitHub account' }); }
            }
            return reply(response, 503, { error: 'GitHub is temporarily unavailable. Try again shortly.' });
        } finally { this.active--; }
    }
}
