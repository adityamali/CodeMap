import { createPrivateKey, sign, type KeyObject } from 'node:crypto';
import { promises as fs } from 'node:fs';
import * as path from 'node:path';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type { ReadableStream } from 'node:stream/web';
import { createGunzip } from 'node:zlib';
import { extract } from 'tar';
import { z } from 'zod';
import { ContextIndex } from '../context/ContextIndex';
import { isMissing, storageDirectory } from '../context/Store';

export const repositoryName = z.string().regex(/^[a-zA-Z0-9-]{1,39}\/[-a-zA-Z0-9_.]{1,100}$/).refine(value => !/\/\.{1,2}$/.test(value));
export const githubRepositorySchema = z.object({
    installationId: z.number().int().positive().safe(),
    repositoryId: z.number().int().positive().safe(),
    repository: repositoryName
}).strict();
export type Repository = z.infer<typeof githubRepositorySchema>;
export const githubUserToken = /^ghu_[a-zA-Z0-9_.=-]{1,512}$/;
const sha = z.string().regex(/^[a-f0-9]{40}$/);
const tokenSchema = z.object({ token: z.string().min(1) });
const repoSchema = z.object({ id: z.number(), default_branch: z.string().min(1) });
const commitSchema = z.object({ sha });
const accessibleRepos = z.object({ total_count: z.number().int().nonnegative().optional(), repositories: z.array(z.object({
    id: z.number().int().positive().safe(), full_name: repositoryName, private: z.boolean().optional(),
    permissions: z.object({ pull: z.boolean(), admin: z.boolean().optional() }) })) });
const installations = z.object({ total_count: z.number().int().nonnegative(), installations: z.array(z.object({ id: z.number().int().positive().safe(),
    account: z.object({ login: z.string() }).nullable(), suspended_at: z.string().nullable().optional() })) });
const api = 'https://api.github.com';
const mib = 1024 * 1024;

export class GitHubError extends Error {
    constructor(readonly status: number, readonly rateLimited: boolean) { super(`GitHub returned HTTP ${status}`); }

    get disconnected() { return !this.rateLimited && [301, 307, 401, 403, 404, 410, 422].includes(this.status); }
}

function check(response: Response, status?: number): void {
    if (status === undefined ? response.ok : response.status === status) { return; }
    const rateLimited = response.headers.get('x-ratelimit-remaining') === '0' || response.headers.has('retry-after');
    void response.body?.cancel().catch(() => undefined);
    throw new GitHubError(response.status, rateLimited);
}

function limitArchive(bytes: number): Transform {
    let received = 0;
    return new Transform({ transform(chunk: Buffer, _encoding, callback) {
        received += chunk.length;
        callback(received > bytes ? new Error('Archive exceeds the size limit') : null, chunk);
    } });
}

async function extractArchive(response: Response, destination: string, signal: AbortSignal): Promise<void> {
    if (!response.body) { throw new Error('GitHub archive is empty'); }
    let entries = 0;
    const files = extract({ cwd: destination, strip: 1, strict: true, preserveOwner: false, noMtime: true,
        filter(filePath, entry) {
            if (++entries > 20_000) { return false; }
            const segments = filePath.replace(/\/$/, '').split('/');
            const valid = segments.every(segment => segment.length > 0 && segment !== '.' && segment !== '..' &&
                !/[\\:\x00-\x1f]/.test(segment) && !['.git', '.codemap'].includes(segment.toLowerCase()));
            return valid && (('type' in entry && entry.type === 'Directory') ||
                ('type' in entry && (entry.type === 'File' || entry.type === 'OldFile') && entry.size <= 2 * mib));
        }
    });
    await pipeline(Readable.fromWeb(response.body as ReadableStream<Uint8Array>), limitArchive(64 * mib), createGunzip(),
        limitArchive(128 * mib), files, { signal });
    if (entries > 20_000) { throw new Error('Archive exceeds the file count limit'); }
}

export class GitHubApp {
    private readonly key: KeyObject;

    constructor(private readonly id: string, pem: string, private readonly request: typeof fetch = fetch) {
        if (!/^\d+$/.test(id)) { throw new Error('CODEMAP_GITHUB_APP_ID must be the numeric GitHub App ID'); }
        try { this.key = createPrivateKey(pem); }
        catch { throw new Error('CODEMAP_GITHUB_APP_PRIVATE_KEY must contain a valid RSA private key'); }
        if (this.key.asymmetricKeyType !== 'rsa') { throw new Error('The GitHub App requires an RSA private key'); }
    }

    private jwt(): string {
        const encode = (value: object) => Buffer.from(JSON.stringify(value)).toString('base64url');
        const now = Math.floor(Date.now() / 1000);
        const input = `${encode({ typ: 'JWT', alg: 'RS256' })}.${encode({ iss: this.id, iat: now - 60, exp: now + 540 })}`;
        return `${input}.${sign('RSA-SHA256', Buffer.from(input), this.key).toString('base64url')}`;
    }

    private call(endpoint: string, token: string, signal: AbortSignal, options: RequestInit = {}): Promise<Response> {
        return this.request(`${api}${endpoint}`, { ...options, redirect: 'manual', signal, headers: {
            Accept: 'application/vnd.github+json', Authorization: `Bearer ${token}`, 'X-GitHub-Api-Version': '2026-03-10',
            'User-Agent': 'CodeMap', ...options.headers
        } });
    }

    async user(token: string) {
        const response = await this.call('/user', token, AbortSignal.timeout(10_000));
        check(response);
        return z.object({ login: z.string().min(1).max(100) }).parse(await response.json());
    }

    async installations(token: string, page: number) {
        const response = await this.call(`/user/installations?per_page=100&page=${page}`, token, AbortSignal.timeout(10_000));
        check(response);
        const data = installations.parse(await response.json());
        return { installations: data.installations.flatMap(item => item.account && !item.suspended_at ?
            [{ id: item.id, account: item.account.login }] : []), next: data.total_count > page * 100 ? page + 1 : undefined };
    }

    async repositories(installationId: number, token: string, page: number) {
        const data = await this.repositoryPage(installationId, token, page, AbortSignal.timeout(10_000));
        return { repositories: data.repositories.flatMap(repo => repo.permissions.pull ?
            [{ id: repo.id, name: repo.full_name, private: repo.private }] : []),
            next: (data.total_count === undefined ? data.repositories.length === 100 : data.total_count > page * 100) ? page + 1 : undefined };
    }

    private async repositoryPage(installationId: number, token: string, page: number, signal: AbortSignal) {
        const response = await this.call(`/user/installations/${installationId}/repositories?per_page=100&page=${page}`, token, signal);
        check(response);
        return accessibleRepos.parse(await response.json());
    }

    async *readable(installationId: number, token: string) {
        const signal = AbortSignal.timeout(30_000);
        for (let page = 1; ; page++) {
            const { repositories, total_count } = await this.repositoryPage(installationId, token, page, signal);
            for (const item of repositories) {
                if (item.permissions.pull) {
                    yield { repo: { installationId, repositoryId: item.id, repository: item.full_name }, admin: !!item.permissions.admin };
                }
            }
            if (repositories.length < 100 || (total_count !== undefined && total_count <= page * 100)) { return; }
        }
    }

    async accessibleRepository(installationId: number, repository: string | number, token: string, requireAdmin = false): Promise<Repository | undefined> {
        try {
            for await (const { repo, admin } of this.readable(installationId, token)) {
                if (typeof repository === 'number' ? repo.repositoryId === repository :
                    repo.repository.toLowerCase() === repository.toLowerCase()) {
                    return !requireAdmin || admin ? repo : undefined;
                }
            }
        } catch (error) {
            if (error instanceof GitHubError && !error.rateLimited && [401, 403, 404].includes(error.status)) { return; }
            throw error;
        }
    }

    async checkout(repo: Repository, signal: AbortSignal) {
        const tokenResponse = await this.call(`/app/installations/${repo.installationId}/access_tokens`, this.jwt(), signal, {
            method: 'POST', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ repository_ids: [repo.repositoryId], permissions: { contents: 'read' } })
        });
        check(tokenResponse);
        const { token } = tokenSchema.parse(await tokenResponse.json());
        const endpoint = `/repos/${repo.repository}`;
        const repoResponse = await this.call(endpoint, token, signal);
        check(repoResponse);
        const metadata = repoSchema.parse(await repoResponse.json());
        if (metadata.id !== repo.repositoryId) { throw new GitHubError(404, false); }
        const head = await this.call(`${endpoint}/commits/${encodeURIComponent(metadata.default_branch)}`, token, signal);
        check(head);
        const { sha: revision } = commitSchema.parse(await head.json());
        return { revision, download: async (destination: string) => {
            const redirect = await this.call(`${endpoint}/tarball/${revision}`, token, signal);
            check(redirect, 302);
            const location = new URL(redirect.headers.get('location') ?? '');
            if (location.origin !== 'https://codeload.github.com' || location.username || location.password) {
                throw new Error('GitHub returned an unexpected archive host');
            }
            await redirect.body?.cancel();
            const archive = await this.request(location, { signal, redirect: 'error' });
            check(archive);
            await extractArchive(archive, destination, signal);
        } };
    }
}

interface Checkout { revision: string; index: ContextIndex; readers: number }

export class GitHubRepository {
    private current?: Checkout;
    private state: 'pending' | 'syncing' | 'ready' | 'stale' | 'disconnected' | 'error' = 'pending';
    private readonly versions = new Map<string, Checkout>();
    private checkedAt?: string;

    constructor(private readonly app: GitHubApp, private readonly repo: Repository, private readonly stateRoot: string) {}

    private retired = false;
    private queued = false;
    private busy = false;
    private failure?: string;

    queue() { this.queued = true; }

    restore() { this.retired = false; }

    retire() {
        if (this.busy || [...this.versions.values()].some(item => item.readers)) { return false; }
        this.retired = true;
        return true;
    }

    status() { return { state: this.queued ? 'queued' : this.state, failure: this.failure, repository: this.repo.repository, revision: this.current?.revision, checkedAt: this.checkedAt }; }

    acquire() {
        const checkout = this.current;
        if (this.retired || !checkout) { return; }
        checkout.readers++;
        return { index: checkout.index, release: () => { checkout.readers--; } };
    }

    async sync(shutdown: AbortSignal): Promise<void> {
        if (this.retired || this.busy) { return; }
        this.queued = false;
        this.busy = true;
        try { await this.update(shutdown); }
        finally { this.busy = false; }
    }

    private async update(shutdown: AbortSignal) {
        this.failure = undefined;
        this.state = 'syncing';
        const signal = AbortSignal.any([shutdown, AbortSignal.timeout(60_000)]);
        try {
            const { revision, download } = await this.app.checkout(this.repo, signal);
            let next = this.versions.get(revision);
            if (!next) {
                const directory = await storageDirectory(this.stateRoot, 'github');
                const target = path.join(directory, `${this.repo.repositoryId}-${revision}`);
                const existing = await fs.lstat(target).catch(error => { if (!isMissing(error)) { throw error; } });
                if (existing && !existing.isDirectory()) { throw new Error('Invalid checkout directory'); }
                if (!existing) {
                    const temporary = await fs.mkdtemp(path.join(directory, 'incoming-'));
                    try {
                        await download(temporary);
                        await fs.rename(temporary, target);
                    } finally { await fs.rm(temporary, { recursive: true, force: true }); }
                }
                const index = new ContextIndex(target, this.stateRoot, true, true);
                await index.refresh();
                next = { revision, index, readers: 0 };
                this.versions.set(revision, next);
            }
            this.current = next;
            this.state = 'ready';
        } catch (error) {
            this.failure = error instanceof GitHubError ? 'GitHub HTTP ' + error.status +
                (error.rateLimited ? ' · rate limited' : ' · check installation access') :
                error instanceof Error && error.message.includes('limit') ? 'Repository exceeds archive limits' :
                    signal.aborted ? 'Sync timed out or stopped' : 'Checkout or indexing failed. Retry sync.';
            if (error instanceof GitHubError && error.disconnected) {
                this.current = undefined;
                this.state = 'disconnected';
            } else {
                this.state = this.current ? 'stale' : 'error';
            }
        }
        this.checkedAt = new Date().toISOString();
        // Reconcile abandoned checkouts left behind by an earlier process.
        const directory = await storageDirectory(this.stateRoot, 'github');
        for (const name of await fs.readdir(directory)) {
            if (/^incoming-[a-zA-Z0-9]{6}$/.test(name) ||
                (name.startsWith(this.repo.repositoryId + '-') && /^\d+-[a-f0-9]{40}$/.test(name) &&
                    !this.versions.has(name.split('-')[1]))) {
                await fs.rm(path.join(directory, name), { recursive: true, force: true });
            }
        }
        for (const [revision, old] of this.versions) {
            if (old === this.current || old.readers) { continue; }
            await fs.rm(old.index.root, { recursive: true, force: true });
            this.versions.delete(revision);
        }
    }
}
