import { Records } from './Records';
import { createCipheriv, createDecipheriv, randomBytes, randomUUID } from 'node:crypto';
import { promises as fs } from 'node:fs';
import * as path from 'node:path';
import { z } from 'zod';
import { setTimeout as delay } from 'node:timers/promises';
import { readJson, storageDirectory } from '../context/Store';

export interface AccountProfile { issuer: string; sub: string; name: string; email?: string; emailVerified: boolean }
const credentials = z.object({ token: z.string().min(1), refreshToken: z.string().optional(), expires: z.number(), refreshExpires: z.number().optional() });
const connection = z.object({ id: z.string().uuid(), login: z.string(), userId: z.number().int().positive(), sealed: z.string(), needsReconnect: z.boolean() });
const record = z.object({ version: z.literal(1), id: z.string().uuid(), issuer: z.string(), sub: z.string(), name: z.string(), email: z.string().optional(),
    emailVerified: z.boolean(), github: connection.optional() });
type Account = z.infer<typeof record>;
export type GitHubConnection = z.infer<typeof credentials> & { id: string; login: string; userId: number; needsReconnect: boolean };

/** Single-instance account repository. Identity uniqueness is (issuer, sub), never email. */
export class Accounts {
    private readonly records = new Map<string, Account>();
    private remote?: Records<Account>;
    private identityStore?: Records<string>;
    private refreshLocks?: Records<{ owner: string; expires: number }>;
    private readonly identities = new Map<string, string>();
    private pending: Promise<unknown> = Promise.resolve();
    private constructor(private directory: string, private key?: Buffer, private previous?: Buffer) {}
    get canStoreConnections() { return !!this.key; }

    static async open(stateRoot: string, secret?: string, env?: NodeJS.ProcessEnv, request: typeof fetch = fetch) {
        if (secret !== undefined && !/^[a-f0-9]{64}$/i.test(secret)) { throw new Error('CODEMAP_CONNECTIONS_KEY must contain 64 hex characters'); }
        const previous = env?.CODEMAP_PREVIOUS_CONNECTIONS_KEY;
        if (previous !== undefined && (!secret || !/^[a-f0-9]{64}$/i.test(previous))) { throw new Error('Invalid rotation configuration'); }
        const store = new Accounts(await storageDirectory(stateRoot, 'accounts'), secret ? Buffer.from(secret, 'hex') : undefined,
            previous ? Buffer.from(previous, 'hex') : undefined);
        if (env?.SUPABASE_URL) {
            store.remote = new Records<Account>('accounts', env, request);
            store.identityStore = new Records<string>('identities', env, request);
            store.refreshLocks = new Records('refresh-locks', env, request);
            return store;
        }
        for (const filename of await fs.readdir(store.directory)) {
            if (!/^[0-9a-f-]{36}\.json$/.test(filename)) { continue; }
            const account = record.parse(await readJson(path.join(store.directory, filename)));
            if (filename !== account.id + '.json') { throw new Error('Invalid stored account identity'); }
            const identity = JSON.stringify([account.issuer, account.sub]);
            if (store.identities.has(identity)) { throw new Error('Duplicate stored account identity'); }
            store.identities.set(identity, account.id); store.records.set(account.id, account);
            if (account.github) { await store.github(account.id); } // Detect missing/incorrect encryption keys at startup.
        }
        return store;
    }
    async profile(id: string) {
        const account = this.remote ? await this.remote.get(id) : this.records.get(id);
        return account && { issuer: account.issuer, sub: account.sub };
    }
    async withRefreshLock(id: string, operation: () => Promise<void>) {
        if (!this.refreshLocks) { return operation(); }
        const owner = randomUUID(), deadline = Date.now() + 15000;
        let acquired = false;
        while (!acquired && Date.now() < deadline) {
            const current = await this.refreshLocks.get(id);
            if (!current || current.expires <= Date.now()) {
                const lease = await this.refreshLocks.update(id, value => !value || value.expires <= Date.now() ? { owner, expires: Date.now() + 120000 } : value);
                acquired = lease.owner === owner;
            }
            if (!acquired) { await delay(150); }
        }
        if (!acquired) { throw new Error('GitHub refresh already in progress. Retry shortly.'); }
        try { await operation(); }
        finally { await this.refreshLocks.update(id, current => current?.owner === owner ? { owner, expires: 0 } : current!); }
    }

    private serialize<T>(operation: () => Promise<T>): Promise<T> {
        const result = this.pending.catch(() => {}).then(operation); this.pending = result; return result;
    }
    private async write(account: Account) {
        if (this.remote) { await this.remote.update(account.id, current => ({ ...account, github: current?.github })); return; }
        const temporary = path.join(this.directory, randomUUID() + '.tmp');
        try {
            await fs.writeFile(temporary, JSON.stringify(record.parse(account)), { flag: 'wx', mode: 0o600 });
            await fs.rename(temporary, path.join(this.directory, account.id + '.json'));
            this.records.set(account.id, account);
        } finally { await fs.rm(temporary, { force: true }); }
    }
    async ensure(profile: AccountProfile) {
        return this.serialize(async () => {
            const identity = JSON.stringify([profile.issuer, profile.sub]);
            const existing = this.identityStore ? await this.identityStore.update(identity, current => current || randomUUID()) : this.identities.get(identity);
            if (!existing && this.records.size >= 5000) { throw new Error('Account limit reached'); }
            const account: Account = { ...(this.remote && existing ? await this.remote.get(existing) : this.records.get(existing || '')), version: 1, id: existing || randomUUID(), ...profile };
            await this.write(account); this.identities.set(identity, account.id);
            return account.id;
        });
    }
    private seal(id: string, value: z.infer<typeof credentials>) {
        if (!this.key) { throw new Error('Configure CODEMAP_CONNECTIONS_KEY before connecting GitHub'); }
        const iv = randomBytes(12);
        const cipher = createCipheriv('aes-256-gcm', this.key, iv);
        cipher.setAAD(Buffer.from(id));
        const ciphertext = Buffer.concat([cipher.update(JSON.stringify(credentials.parse(value)), 'utf8'), cipher.final()]);
        return Buffer.concat([iv, cipher.getAuthTag(), ciphertext]).toString('base64');
    }
    async github(id: string): Promise<GitHubConnection | undefined> {
        const item = (this.remote ? await this.remote.get(id) : this.records.get(id))?.github;
        if (!item) { return; }
        if (!this.key) { throw new Error('Stored GitHub connections require CODEMAP_CONNECTIONS_KEY'); }
        let value: z.infer<typeof credentials>;
        try { value = this.unseal(id, item.sealed, this.key); }
        catch (error) {
            if (!this.previous) { throw error; }
            value = this.unseal(id, item.sealed, this.previous);
        }
        return { ...value, id: item.id, login: item.login, userId: item.userId, needsReconnect: item.needsReconnect };
    }
    private unseal(id: string, sealed: string, key: Buffer) {
        const data = Buffer.from(sealed, 'base64');
        const decipher = createDecipheriv('aes-256-gcm', key, data.subarray(0, 12));
        decipher.setAAD(Buffer.from(id)); decipher.setAuthTag(data.subarray(12, 28));
        const clear = Buffer.concat([decipher.update(data.subarray(28)), decipher.final()]);
        return credentials.parse(JSON.parse(clear.toString()));
    }
    async rotateStoredConnections() {
        if (!this.remote || !this.previous || !this.key) { throw new Error('Rotation requires shared storage and both keys'); }
        const previous = this.previous, primary = this.key;
        let verified = 0;
        for (const [id, account] of await this.remote.entries()) {
            if (!account.github) { continue; }
            await this.remote.update(id, current => {
                if (!current?.github) { return current!; }
                const github = current.github;
                try { this.unseal(id, github.sealed, primary); return current; }
                catch {
                    const sealed = this.seal(id, this.unseal(id, github.sealed, previous));
                    this.unseal(id, sealed, primary);
                    return { ...current, github: { ...github, sealed } };
                }
            });
            verified++;
        }
        return verified;
    }
    async connect(id: string, input: Omit<GitHubConnection, 'id' | 'needsReconnect'>, expected?: string) {
        return this.serialize(async () => {
            const account = this.remote ? await this.remote.get(id) : this.records.get(id);
            if (!account) { throw new Error('Unknown CodeMap account'); }
            if (expected && account.github?.id !== expected) { return false; }
            const value = { ...account, github: { id: expected || randomUUID(), login: input.login, userId: input.userId,
                sealed: this.seal(id, input), needsReconnect: false } };
            if (this.remote) {
                let updated = false;
                await this.remote.update(id, current => {
                    updated = !!current && (!expected || current.github?.id === expected);
                    return updated ? { ...current!, github: value.github } : current!;
                });
                return updated;
            }
            await this.write(value); return true;
        });
    }
    async reconnectRequired(id: string, expected: string) {
        await this.serialize(async () => {
            const account = this.remote ? await this.remote.get(id) : this.records.get(id);
            if (this.remote) { await this.remote.update(id, current => current?.github?.id === expected ? { ...current, github: { ...current.github, needsReconnect: true } } : current!); }
            else if (account?.github?.id === expected) { await this.write({ ...account, github: { ...account.github, needsReconnect: true } }); }
        });
    }
    async disconnect(id: string) {
        await this.serialize(async () => {
            const account = this.remote ? await this.remote.get(id) : this.records.get(id);
            if (this.remote) { await this.remote.update(id, current => ({ ...current!, github: undefined })); }
            else if (account) { await this.write({ ...account, github: undefined }); }
        });
    }
}
