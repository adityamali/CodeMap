import { enrolledWorkspaceId } from './WorkspaceId';
import { promises as fs } from 'node:fs';
import * as path from 'node:path';
import { storageDirectory, isMissing } from '../context/Store';
import { randomUUID } from 'node:crypto';

/** Server-only persistence. No browser Supabase credentials or public table policies. */
export class Records<T> {
    private memory = new Map<string, T>();
    private ready?: Promise<void>;
    private writes: Promise<void> = Promise.resolve();
    private async loadLocal() {
        if (!this.localRoot || this.remote) { return; }
        this.ready ??= (async () => {
            const directory = await storageDirectory(this.localRoot!, 'agent-connections');
            try { this.memory = new Map(JSON.parse(await fs.readFile(path.join(directory, 'records.json'), 'utf8'))); }
            catch (error) { if (!isMissing(error)) { throw error; } }
        })();
        await this.ready;
    }
    private async saveLocal() {
        if (!this.localRoot || this.remote) { return; }
        const write = this.writes.catch(() => {}).then(async () => {
            const directory = await storageDirectory(this.localRoot!, 'agent-connections');
            const temporary = path.join(directory, randomUUID() + '.tmp');
            try {
                await fs.writeFile(temporary, JSON.stringify([...this.memory]), { mode: 0o600, flag: 'wx' });
                await fs.rename(temporary, path.join(directory, 'records.json'));
            } finally { await fs.rm(temporary, { force: true }); }
        });
        this.writes = write; await write;
    }
    constructor(private namespace: string, private env: NodeJS.ProcessEnv = process.env, private request = fetch, private localRoot?: string) {
        if (!!env.SUPABASE_URL !== !!env.SUPABASE_SECRET_KEY) { throw new Error('Configure both Supabase server settings'); }
    }
    get remote() { return !!this.env.SUPABASE_URL; }
    private async query(method: string, query = '', body?: unknown, minimal = false) {
        const result = await this.request(`${this.env.SUPABASE_URL}/rest/v1/codemap_records?namespace=eq.${encodeURIComponent(this.namespace)}${query}`, {
            method, headers: { apikey: this.env.SUPABASE_SECRET_KEY!, 'Content-Type': 'application/json', Prefer: minimal ? 'return=minimal' : 'return=representation' },
            body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(15000), redirect: 'error'
        });
        if (!result.ok) { throw new Error(`CodeMap persistence unavailable (${result.status})`); }
        return result.status === 204 ? [] : await result.json() as Array<{ key: string; value: T; revision: string }>;
    }
    async insert(key: string, value: T): Promise<T> {
        if (!this.remote) { throw new Error('Shared storage required'); }
        return (await this.query('POST', '', { namespace: this.namespace, key, value, revision: randomUUID() }))[0].value;
    }
    async get(key: string): Promise<T | undefined> {
        if (!this.remote) { await this.loadLocal(); return this.memory.get(key); }
        return (await this.query('GET', `&key=eq.${encodeURIComponent(key)}&select=value`))[0]?.value;
    }
    async take(key: string): Promise<T | undefined> {
        if (!this.remote) { await this.loadLocal(); const value = this.memory.get(key); this.memory.delete(key); await this.saveLocal(); return value; }
        return (await this.query('DELETE', `&key=eq.${encodeURIComponent(key)}`))[0]?.value;
    }
    async delete(key: string) { await this.take(key); }
    async deletePrefix(prefix: string) {
        if (!/^[a-zA-Z0-9:-]+$/.test(prefix)) { throw new Error('Invalid record prefix'); }
        if (this.remote) { await this.query('DELETE', `&key=like.${encodeURIComponent(prefix + '*')}`, undefined, true); return; }
        await this.loadLocal();
        for (const key of this.memory.keys()) { if (key.startsWith(prefix)) { this.memory.delete(key); } }
        await this.saveLocal();
    }
    async entries(): Promise<Array<[string, T]>> {
        if (!this.remote) { await this.loadLocal(); return [...this.memory]; }
        const result: Array<[string, T]> = [];
        for (;;) {
            const page = await this.query('GET', '&select=key,value&order=key.asc&limit=200&offset=' + result.length);
            for (const row of page) { result.push([row.key, row.value]); }
            if (page.length < 200) { return result; }
        }
    }
    async clearWorkspaceData() {
        const [scope, workspace, extra] = this.namespace.split(':');
        if (!this.remote || !['memory', 'conversations', 'receipts'].includes(scope) || extra !== undefined ||
            !enrolledWorkspaceId.test(workspace ?? '')) { throw new Error('Invalid workspace scope'); }
        await this.query('DELETE', '', undefined, true);
    }
    async prune() {
        await this.loadLocal();
        const now = Date.now();
        if (this.remote) { await this.query('DELETE', `&expires=lte.${now}`, undefined, true); return; }
        for (const [key, value] of this.memory) {
            if (typeof value === 'object' && value && 'expires' in value && Number(value.expires) <= now) { this.memory.delete(key); }
        }
    }
    async set(key: string, value: T) { await this.update(key, () => value); }
    /** Optimistic concurrency keeps refresh/disconnect and simultaneous first sign-ins consistent. */
    async update(key: string, change: (current: T | undefined) => T): Promise<T> {
        if (!this.remote) { await this.loadLocal(); const value = change(this.memory.get(key)); this.memory.set(key, value); await this.saveLocal(); return value; }
        for (let attempt = 0; attempt < 8; attempt++) {
            const current = (await this.query('GET', `&key=eq.${encodeURIComponent(key)}&select=value,revision`))[0];
            const value = change(current?.value);
            const row = { namespace: this.namespace, key, value, revision: randomUUID(),
                expires: typeof value === 'object' && value && 'expires' in value ? Number(value.expires) : null };
            if (current) {
                if ((await this.query('PATCH', `&key=eq.${encodeURIComponent(key)}&revision=eq.${current.revision}`, row)).length) { return value; }
            } else {
                // A conflict is an expected first-write race. Retry through the read/CAS path.
                try { await this.query('POST', '', row); return value; }
                catch (error) { if (!(error instanceof Error) || !error.message.endsWith('(409)')) { throw error; } }
            }
        }
        throw new Error('Concurrent CodeMap update. Please retry.');
    }
}
