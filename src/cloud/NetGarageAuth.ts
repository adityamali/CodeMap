import { Organization } from './Organization';
import type { Price } from './Pricing';
import { loginPage } from './Login';
import { Records } from './Records';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { reply } from './http';
import { Accounts } from './Accounts';

const defaultIssuer = 'https://auth.netgarage.in/api/oidc';
const flowSeconds = 600;
const sessionSeconds = 8 * 60 * 60;
const noncePattern = /^[a-zA-Z0-9_-]{43}$/;
async function oidcClient() { return import(/* webpackMode: "eager" */ 'openid-client'); }
type Client = Awaited<ReturnType<typeof oidcClient>>;
type Configuration = InstanceType<Client['Configuration']>;
interface User { id: string; issuer: string; sub: string; name: string; email?: string; emailVerified: boolean }
interface Session { generation?: string; user: User; expires: number }
interface Flow { verifier: string; state: string; nonce: string; expires: number; returnTo: string; previous?: string }

function cookieValue(request: IncomingMessage, name: string) {
    const value = request.headers.cookie?.split(';').map(part => part.trim()).find(part => part.startsWith(name + '='))?.slice(name.length + 1);
    return value && noncePattern.test(value) ? value : undefined;
}
/** Product identity only. Repository permissions and workspace credentials remain separate. */
export class NetGarageAuth {
    private readonly flows: Records<Flow>;
    private readonly sessions: Records<Session>;
    private readonly sessionCookie: string;
    private readonly flowCookie: string;
    readonly callback: string;
    private pending?: Promise<Configuration>;
    private active = 0;
    readonly organization?: Organization;
    private readonly issuer: string;

    private constructor(readonly origin: URL, private clientId: string, private secret: string,
        private request: typeof fetch, private client: Client, readonly accounts: Accounts, private env: NodeJS.ProcessEnv) {
        this.issuer = env.CODEMAP_OIDC_ISSUER ?? defaultIssuer;
        if (env.CODEMAP_ORGANIZATION !== undefined) { this.organization = new Organization(env, this.issuer, request); }
        this.flows = new Records<Flow>('oidc-flows', env, request);
        this.sessions = new Records<Session>('sessions', env, request);
        const prefix = origin.protocol === 'https:' ? '__Host-codemap-' : 'codemap-';
        this.sessionCookie = prefix + 'session';
        this.flowCookie = prefix + 'oidc-flow';
        this.callback = origin.origin + '/auth/callback';
    }

    static async configure(env: NodeJS.ProcessEnv, request = fetch) {
        const { NETGARAGE_AUTH_CLIENT_ID: id, NETGARAGE_AUTH_CLIENT_SECRET: secret, NETGARAGE_AUTH_ISSUER: configuredIssuer,
            CODEMAP_PUBLIC_ORIGIN: origin } = env;
        if (env.CODEMAP_OIDC_ISSUER !== undefined) {
            const url = new URL(env.CODEMAP_OIDC_ISSUER);
            if (!env.CODEMAP_ORGANIZATION || url.protocol !== 'https:' || url.username || url.password || url.search || url.hash) {
                throw new Error('Custom identity providers require an HTTPS issuer and an organization directory');
            }
        }
        if (env.CODEMAP_ORGANIZATION !== undefined && (!id || !secret || env.CODEMAP_REQUIRE_AUTH !== '1')) {
            throw new Error('Organization deployments require product authentication');
        }
        if (!id && !secret && !configuredIssuer && env.CODEMAP_REQUIRE_AUTH !== '1') { return; }
        if (!id?.trim() || !secret?.trim() || !origin || (configuredIssuer && configuredIssuer !== defaultIssuer)) {
            throw new Error('NetGarage authentication requires a client ID, server secret, CODEMAP_PUBLIC_ORIGIN and the supported NetGarage issuer');
        }
        const url = new URL(origin);
        const loopback = url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
        if ((!loopback && url.protocol !== 'https:') || url.username || url.password || url.pathname !== '/' || url.search || url.hash) {
            throw new Error('CODEMAP_PUBLIC_ORIGIN must be an HTTPS origin or an HTTP loopback origin');
        }
        if (!env.CODEMAP_STATE_DIR) { throw new Error('NetGarage accounts require CODEMAP_STATE_DIR'); }
        return new NetGarageAuth(url, id, secret, request, await oidcClient(), await Accounts.open(env.CODEMAP_STATE_DIR, env.CODEMAP_CONNECTIONS_KEY, env, request), env);
    }

    landing(response: ServerResponse, offers: Price[] = []) {
        return loginPage(response, '/?view=dashboard', this.origin.origin, false, this.issuer === defaultIssuer, true, offers);
    }

    private configuration() {
        this.pending ??= this.client.discovery(new URL(this.issuer), this.clientId, { id_token_signed_response_alg: 'RS256' },
            this.client.ClientSecretBasic(this.secret), {
                execute: [this.client.enableNonRepudiationChecks],
                [this.client.customFetch]: (input, init) => {
                    const url = new URL(String(input));
                    if (url.protocol !== 'https:' || url.origin !== new URL(this.issuer).origin) { throw new Error('Unexpected identity endpoint'); }
                    return this.request(input, { ...init, body: init.body as BodyInit, redirect: 'error', signal: AbortSignal.timeout(10000) });
                }
            }).catch(error => { this.pending = undefined; throw error; });
        return this.pending;
    }

    async binding(request: IncomingMessage) {
        if (request.headers.host !== this.origin.host) { return; }
        const id = cookieValue(request, this.sessionCookie);
        return id && await this.isActive(id) ? id : undefined;
    }
    async isActive(id: string) {
        const session = await this.sessions.get(id);
        if (session && session.expires > Date.now() && session.user.issuer === this.issuer) {
            if (!this.organization) { return !session.generation; }
            const member = await this.organization.member(session.user.sub);
            if (member && member.generation === session.generation) { return true; }
        }
        if (session) { await this.sessions.delete(id); }
        return false;
    }
    async user(request: IncomingMessage) {
        const id = await this.binding(request);
        return id ? (await this.sessions.get(id))?.user : undefined;
    }
    async account(request: IncomingMessage) { return (await this.user(request))?.id; }
    private cookie(name: string, value: string, seconds: number) {
        return `${name}=${value}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${seconds}${this.origin.protocol === 'https:' ? '; Secure' : ''}`;
    }
    private redirect(response: ServerResponse, location: string, cookies: string[] = []) {
        if (cookies.length) { response.setHeader('Set-Cookie', cookies); }
        response.writeHead(303, { Location: location }); response.end();
    }
    private returnPath(value: string | null) {
        if (!value || !value.startsWith('/') || value.startsWith('//') || value.includes('\\')) { return '/?view=dashboard'; }
        const url = new URL(value, this.origin);
        return url.origin === this.origin.origin && url.pathname === '/' ? url.pathname + url.search : '/?view=dashboard';
    }

    async handle(request: IncomingMessage, response: ServerResponse, pathname: string, query: URLSearchParams) {
        response.setHeader('Referrer-Policy', 'no-referrer');
        if (request.headers.host !== this.origin.host) { return reply(response, 403, { error: 'Open CodeMap at its configured address' }); }
        const expected = pathname === '/auth/sign-out' ? 'POST' : 'GET';
        if (request.method !== expected) { response.setHeader('Allow', expected); return reply(response, 405, { error: 'Method not allowed' }); }
        if ((expected === 'POST' && request.headers.origin !== this.origin.origin) ||
            (expected === 'GET' && request.headers.origin !== undefined && request.headers.origin !== this.origin.origin)) {
            return reply(response, 403, { error: 'Start this action from CodeMap' });
        }
        if (pathname === '/auth/login') {
            if (await this.binding(request)) { return this.redirect(response, this.returnPath(query.get('returnTo'))); }
            const target = new URL(this.returnPath(query.get('returnTo')), this.origin);
            const failed = target.searchParams.get('auth') === 'error' || query.get('error') === '1';
            target.searchParams.delete('auth');
            return loginPage(response, target.search ? '/' + target.search : '/?view=dashboard', this.origin.origin, failed, this.issuer === defaultIssuer);
        }
        if (pathname === '/auth/session') { return reply(response, 200, { enabled: true, user: await this.user(request) }); }
        if (pathname === '/auth/sign-out') {
            const id = cookieValue(request, this.sessionCookie); if (id) { await this.sessions.delete(id); }
            const flow = cookieValue(request, this.flowCookie); if (flow) { await this.flows.delete(flow); }
            response.setHeader('Set-Cookie', [this.cookie(this.sessionCookie, '', 0), this.cookie(this.flowCookie, '', 0)]);
            return reply(response, 200, { signedOut: true });
        }
        if (!['/auth/sign-in', '/auth/callback'].includes(pathname)) { return reply(response, 404, { error: 'Not found' }); }
        if (this.active >= 8) { return reply(response, 503, { error: 'Sign in is busy. Try again shortly.' }); }
        this.active++;
        try {
            if (pathname === '/auth/sign-in') {
                await this.flows.prune();
                if ((await this.flows.entries()).length >= 200) { return reply(response, 503, { error: 'Sign in is busy. Try again shortly.' }); }
                const config = await this.configuration();
                const state = this.client.randomState(), nonce = this.client.randomNonce(), verifier = this.client.randomPKCECodeVerifier();
                const challenge = await this.client.calculatePKCECodeChallenge(verifier);
                const url = this.client.buildAuthorizationUrl(config, { redirect_uri: this.callback, scope: 'openid profile email', state, nonce,
                    code_challenge: challenge, code_challenge_method: 'S256', response_type: 'code' });
                await this.flows.set(state, { state, nonce, verifier, returnTo: this.returnPath(query.get('returnTo')),
                    previous: await this.binding(request), expires: Date.now() + flowSeconds * 1000 });
                return this.redirect(response, url.href, [this.cookie(this.flowCookie, state, flowSeconds)]);
            }
            const state = query.get('state');
            if (!state || state !== cookieValue(request, this.flowCookie)) { return this.redirect(response, '/?auth=error'); }
            const flow = await this.flows.take(state);
            const clear = this.cookie(this.flowCookie, '', 0);
            if (!flow || flow.expires <= Date.now() || flow.previous !== await this.binding(request)) { return this.redirect(response, '/?auth=error', [clear]); }
            try {
                const config = await this.configuration();
                const currentUrl = new URL(this.callback); currentUrl.search = query.toString();
                const tokens = await this.client.authorizationCodeGrant(config, currentUrl, { expectedState: flow.state, expectedNonce: flow.nonce,
                    pkceCodeVerifier: flow.verifier, idTokenExpected: true });
                const issuer = this.issuer;
                const claims = tokens.claims();
                if (!claims?.sub || claims.iss !== issuer) { throw new Error('Identity missing'); }
                const member = await this.organization?.member(claims.sub);
                if (this.organization && !member) { throw new Error('Organization membership required'); }
                const profile = await this.client.fetchUserInfo(config, tokens.access_token, claims.sub);
                if (flow.previous !== await this.binding(request)) { throw new Error('Account changed'); }
                await this.sessions.prune();
                if ((await this.sessions.entries()).length >= 500) { throw new Error('Session capacity reached'); }
                const id = this.client.randomState();
                const userProfile = { issuer, sub: claims.sub, name: typeof profile.name === 'string' ? profile.name : claims.sub,
                    email: typeof profile.email === 'string' ? profile.email : undefined, emailVerified: profile.email_verified === true };
                const user: User = { ...userProfile, id: await this.accounts.ensure(userProfile) };
                if (flow.previous !== await this.binding(request)) { throw new Error('Account changed'); }
                const previous = cookieValue(request, this.sessionCookie); if (previous) { await this.sessions.delete(previous); }
                await this.sessions.set(id, { user, generation: member?.generation, expires: Date.now() + sessionSeconds * 1000 });
                return this.redirect(response, flow.returnTo, [clear, this.cookie(this.sessionCookie, id, sessionSeconds)]);
            } catch {
                const retry = flow.returnTo === '/?view=dashboard' ? '/?auth=error' :
                    '/auth/login?error=1&returnTo=' + encodeURIComponent(flow.returnTo);
                return this.redirect(response, retry, [clear]);
            }
        } catch { return reply(response, 503, { error: 'Sign in is temporarily unavailable. Please try again.' }); }
        finally { this.active--; }
    }
}
