import { promises as fs } from 'node:fs';
import * as path from 'node:path';
import { randomUUID } from 'node:crypto';
import { gzip, gunzip } from 'node:zlib';
import { promisify } from 'node:util';
import { setTimeout as delay } from 'node:timers/promises';
import { z } from 'zod';
import { ContextIndex, parserVersion, storedSnapshot } from '../context/ContextIndex';
import { digest, storageDirectory } from '../context/Store';
import { repositoryPreview, previewSchema } from './RepositoryPreview';
import { Records } from './Records';

const compress = promisify(gzip), decompress = promisify(gunzip);
const chunkSize = 512 * 1024, maxCompressed = 48 * 1024 * 1024, maxDecoded = 192 * 1024 * 1024;
const manifestSchema = z.object({ preview: previewSchema.optional(), version: z.literal(1), revision: z.string().regex(/^[a-f0-9]{40}$/),
    indexRevision: z.string().regex(/^[a-f0-9]{16}$/), parserVersion: z.number().int(), generation: z.string().uuid(),
    chunks: z.number().int().min(1).max(96), hash: z.string().regex(/^[a-f0-9]{64}$/), savedAt: z.number(), checkedAt: z.number() });
type Manifest = z.infer<typeof manifestSchema>;
type Head = { current: Manifest; previous: Manifest[]; requestedAt?: number };
type Chunk = { data: string; expires?: number };
export const repositoryKey = (repo: { installationId: number; repositoryId: number }) => `gh-${repo.installationId}-${repo.repositoryId}`;
const validPath = (name: string) => name.length <= 1000 && !/[\\:\x00-\x1f]/.test(name) &&
    name.split('/').every(part => !!part && part !== '.' && part !== '..' && !['.git', '.codemap'].includes(part.toLowerCase()));

/** Private server records hold compressed indexed sources + their exact generated graph.
 * Chunking respects the existing 1 MiB record limit; no public storage URL or new schema.
 * Publish the head only after every immutable chunk has been stored successfully.
 */
export class RepositorySnapshots {
    private heads: Records<Head>;
    private chunks: Records<Chunk>;
    private locks: Records<{ owner: string; expires: number }>;
    constructor(env: NodeJS.ProcessEnv, request: typeof fetch = fetch) {
        this.heads = new Records('repository-snapshots', env, request);
        this.chunks = new Records('repository-source-chunks', env, request);
        this.locks = new Records('repository-refresh-locks', env, request);
    }
    async refresh(key: string, operation: () => Promise<void>, waitForOther: boolean) {
        const owner = randomUUID(), deadline = Date.now() + 25000;
        let waited = false;
        do {
            const held = await this.locks.get(key);
            if (!held || held.expires <= Date.now()) {
                if (waited) { return false; } // The other function finished; restore what it published.
                const lease = await this.locks.update(key, current => !current || current.expires <= Date.now() ?
                    { owner, expires: Date.now() + 180000 } : current);
                if (lease.owner === owner) {
                    try { await operation(); }
                    finally { await this.locks.update(key, current => current?.owner === owner ? { owner, expires: 0 } : current!); }
                    return true;
                }
            }
            if (!waitForOther) { return false; }
            waited = true;
            await delay(200);
        } while (Date.now() < deadline);
        return false;
    }
    async head(key: string) { return this.heads.get(key); }
    async requestRefresh(key: string) {
        const current = await this.heads.get(key);
        if (current) { await this.heads.update(key, value => ({ ...(value ?? current), requestedAt: Date.now() })); }
    }
    async checked(key: string, revision: string, checkedAt: number) {
        await this.heads.update(key, value => {
            if (!value) { throw new Error('Stored repository snapshot disappeared'); }
            return value.current.revision === revision ? { ...value, current: { ...value.current, checkedAt },
                requestedAt: (value.requestedAt ?? 0) > checkedAt ? value.requestedAt : undefined } : value;
        });
    }
    async save(key: string, revision: string, index: ContextIndex, checkedAt: number) {
        const snapshot = await index.refresh();
        const existing = await this.heads.get(key);
        if (existing?.current.revision === revision && existing.current.indexRevision === snapshot.revision) {
            await this.checked(key, revision, checkedAt); return;
        }
        const sources: Array<[string, string]> = [];
        let bytes = 0;
        for (let start = 0; start < snapshot.files.length; start += 16) {
            const batch = await Promise.all(snapshot.files.slice(start, start + 16).map(async file => {
                if (!validPath(file.path)) { throw new Error('Invalid snapshot path'); }
                const { content } = await index.readContent(file.path, snapshot);
                return [file.path, content] as [string, string];
            }));
            for (const item of batch) { bytes += Buffer.byteLength(item[1]); sources.push(item); }
            if (bytes > 128 * 1024 * 1024) { throw new Error('Snapshot exceeds source size limit'); }
        }
        const encoded = Buffer.from(JSON.stringify({ snapshot, sources }));
        if (encoded.length > maxDecoded) { throw new Error('Snapshot exceeds decoded size limit'); }
        const packed = await compress(encoded);
        if (packed.length > maxCompressed) { throw new Error('Snapshot exceeds compressed size limit'); }
        const manifest: Manifest = { preview: repositoryPreview(snapshot.files), version: 1, revision, indexRevision: snapshot.revision, parserVersion, generation: randomUUID(),
            chunks: Math.ceil(packed.length / chunkSize), hash: digest(packed.toString('base64')), savedAt: Date.now(), checkedAt };
        const prefix = key + ':' + manifest.generation + ':';
        let published = false;
        try {
            for (let start = 0; start < manifest.chunks; start += 6) {
                await Promise.all(Array.from({ length: Math.min(6, manifest.chunks - start) }, (_, offset) => {
                    const position = start + offset;
                    return this.chunks.set(prefix + position, { data: packed.subarray(position * chunkSize, (position + 1) * chunkSize).toString('base64'),
                        expires: Date.now() + 24 * 60 * 60 * 1000 });
                }));
            }
            // Current and two previous graph versions never expire. Abandoned uploads
            // and superseded versions are pruned after a grace period for readers.
            for (let i = 0; i < manifest.chunks; i++) { await this.chunks.update(prefix + i, value => ({ data: value!.data })); }
            let retired: Manifest[] = [], selected = false;
            await this.heads.update(key, current => {
                selected = !current || current.current.checkedAt <= checkedAt;
                if (!selected) { return current!; }
                const previous = current ? [current.current, ...current.previous] : [];
                retired = previous.slice(2);
                return { current: manifest, previous: previous.slice(0, 2),
                    requestedAt: (current?.requestedAt ?? 0) > checkedAt ? current?.requestedAt : undefined };
            });
            published = selected;
            if (!published) { retired = [manifest]; }
            for (const old of retired) {
                for (let i = 0; i < old.chunks; i++) {
                    await this.chunks.update(key + ':' + old.generation + ':' + i, value => {
                        if (!value) { throw new Error('Stored snapshot chunk disappeared'); }
                        return { ...value, expires: Date.now() + 24 * 60 * 60 * 1000 };
                    });
                }
            }
            await this.chunks.prune();
        } catch (error) {
            let known = true;
            const head = await this.heads.get(key).catch(() => { known = false; return undefined; });
            if (published || head?.current.generation === manifest.generation) { console.warn('Repository snapshot saved; cleanup will retry later'); return; }
            if (!known) { throw error; } // Do not expire chunks if publication outcome is unknown.
            for (let i = 0; i < manifest.chunks; i++) {
                const value = await this.chunks.get(prefix + i).catch(() => undefined);
                if (value) { await this.chunks.set(prefix + i, { ...value, expires: Date.now() + 24 * 60 * 60 * 1000 }).catch(() => {}); }
            }
            throw error;
        }
    }
    async restore(key: string, stateRoot: string, indexRevision?: string) {
        const head = await this.heads.get(key);
        if (!head) { return; }
        const raw = indexRevision ? [head.current, ...head.previous].find(item => item.indexRevision === indexRevision) : head.current;
        if (!raw) { return; }
        const manifest = manifestSchema.parse(raw);
        const parts: Buffer[] = [];
        for (let start = 0; start < manifest.chunks; start += 6) {
            const batch = await Promise.all(Array.from({ length: Math.min(6, manifest.chunks - start) }, (_, offset) =>
                this.chunks.get(key + ':' + manifest.generation + ':' + (start + offset))));
            for (const item of batch) {
                if (!item || item.data.length > Math.ceil(chunkSize / 3) * 4) { throw new Error('Stored snapshot is incomplete'); }
                parts.push(Buffer.from(item.data, 'base64'));
            }
        }
        const packed = Buffer.concat(parts);
        if (packed.length > maxCompressed || digest(packed.toString('base64')) !== manifest.hash) { throw new Error('Stored snapshot checksum failed'); }
        const decoded = JSON.parse((await decompress(packed, { maxOutputLength: maxDecoded })).toString('utf8'));
        const snapshot = storedSnapshot(decoded.snapshot);
        if (snapshot.revision !== manifest.indexRevision || !Array.isArray(decoded.sources) || decoded.sources.length !== snapshot.files.length) {
            throw new Error('Stored snapshot does not match its graph');
        }
        const directory = await storageDirectory(stateRoot, 'snapshots');
        const temporary = await fs.mkdtemp(path.join(directory, 'restoring-'));
        try {
            for (let i = 0; i < snapshot.files.length; i++) {
                const [name, content] = decoded.sources[i];
                const file = snapshot.files[i];
                if (name !== file.path || !validPath(name) || typeof content !== 'string' || Buffer.byteLength(content) > 512 * 1024 || digest(content) !== file.hash) {
                    throw new Error('Stored source does not match its graph');
                }
                const target = path.join(temporary, name);
                await fs.mkdir(path.dirname(target), { recursive: true, mode: 0o700 });
                await fs.writeFile(target, content, { mode: 0o600, flag: 'wx' });
            }
            const target = path.join(directory, manifest.generation + '-' + randomUUID());
            await fs.rename(temporary, target);
            return { revision: manifest.revision, index: await ContextIndex.fromSnapshot(target, stateRoot, snapshot),
                checkedAt: manifest.checkedAt, parserVersion: manifest.parserVersion, requestedAt: head.requestedAt };
        } finally { await fs.rm(temporary, { recursive: true, force: true }); }
    }
    async remove(key: string) {
        await this.heads.delete(key);
        await this.chunks.deletePrefix(key + ':');
    }
}
