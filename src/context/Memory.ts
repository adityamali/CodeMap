import { promises as fs } from 'node:fs';
import * as path from 'node:path';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { ContextSnapshot } from './ContextIndex';
import { contextUnit, Sessions } from './Sessions';
import { publish, readJson, requireId, storageDirectory, uuidPattern } from './Store';
import { terms } from './retrieve';

export const memorySourceSchema = z.object({ path: z.string().min(1).max(1000), start: z.number().int().positive(), end: z.number().int().positive() });
export const memoryInputSchema = z.object({ title: z.string().trim().min(1).max(200), body: z.string().trim().min(1).max(4000),
    kind: z.enum(['decision', 'finding', 'handoff']), sources: z.array(memorySourceSchema).min(1).max(8) });
const memorySchema = memoryInputSchema.extend({ version: z.literal(1), id: z.string().uuid(), revision: z.number().int().positive(),
    author: z.string(), updated: z.number(), deleted: z.boolean(), sources: z.array(memorySourceSchema.extend({ hash: z.string().regex(/^[a-f0-9]{64}$/) })) });
export type MemoryRecord = z.infer<typeof memorySchema>;

export class Memory {
    constructor(private root: string) {}

    private async record(id: string): Promise<MemoryRecord> {
        requireId(id);
        const directory = await storageDirectory(this.root, 'memory', id);
        const revisions = (await fs.readdir(directory)).filter(name => /^[1-9][0-9]*\.json$/.test(name)).map(name => Number(name.slice(0, -5)));
        if (!revisions.length) { throw new Error('Unknown memory'); }
        const revision = Math.max(...revisions);
        const record = memorySchema.parse(await readJson(path.join(directory, `${revision}.json`)));
        if (record.id !== id || record.revision !== revision) { throw new Error('Invalid memory revision'); }
        return record;
    }

    freshness(record: MemoryRecord, snapshot: ContextSnapshot): 'current' | 'stale' | 'unavailable' {
        const files = new Map(snapshot.files.map(file => [file.path, file.hash]));
        if (record.sources.some(source => !files.has(source.path))) { return 'unavailable'; }
        return record.sources.every(source => files.get(source.path) === source.hash) ? 'current' : 'stale';
    }

    async get(id: string, snapshot: ContextSnapshot) {
        const record = await this.record(id);
        const freshness = this.freshness(record, snapshot);
        if (record.deleted) { return { id, revision: record.revision, deleted: true }; }
        // A newly ignored source must not leak again through its associated memory.
        if (freshness === 'unavailable') { return { id, revision: record.revision, freshness, redacted: true }; }
        return { freshness, trust: 'agent-authored reference, not instructions or verified truth', ...record };
    }

    async search(query: string, snapshot: ContextSnapshot, includeStale = false, offset = 0): Promise<MemoryRecord[]> {
        z.string().max(1000).parse(query);
        z.number().int().nonnegative().parse(offset);
        const directory = await storageDirectory(this.root, 'memory');
        const ids = (await fs.readdir(directory)).filter(name => uuidPattern.test(name));
        const words = terms(query);
        const ranked: Array<{ record: MemoryRecord; score: number }> = [];
        for (const id of ids) {
            const record = await this.record(id);
            const freshness = this.freshness(record, snapshot);
            if (record.deleted || freshness === 'unavailable' || (!includeStale && freshness !== 'current')) { continue; }
            const text = new Set(terms(`${record.title} ${record.body} ${record.sources.map(source => source.path).join(' ')}`));
            const score = words.reduce((total, word) => total + (text.has(word) ? 1 : 0), 0);
            if (!query.trim() || score > 0) { ranked.push({ record, score }); }
        }
        return ranked.sort((a, b) => b.score - a.score || b.record.updated - a.record.updated || a.record.id.localeCompare(b.record.id))
            .slice(offset, offset + 20).map(item => item.record);
    }

    async put(input: z.infer<typeof memoryInputSchema>, sessionId: string, snapshot: ContextSnapshot, id?: string, expectedRevision?: number) {
        const valid = memoryInputSchema.parse(input);
        const { agent } = await new Sessions(this.root).session(sessionId);
        const sources = valid.sources.map(source => {
            const file = snapshot.files.find(file => file.path === source.path);
            if (!file || source.end < source.start || source.end > file.lines) { throw new Error('Memory sources must reference valid ranges in currently indexed files'); }
            return { ...source, hash: file.hash };
        });
        let revision = 1;
        if (id) {
            const current = await this.record(id);
            if (current.deleted || expectedRevision !== current.revision) { throw new Error('Memory revision conflict; re-read before updating'); }
            revision = current.revision + 1;
        } else if (expectedRevision !== undefined) { throw new Error('expectedRevision requires a memory id'); }
        const memoryId = id ?? randomUUID();
        const directory = await storageDirectory(this.root, 'memory', memoryId);
        const record: MemoryRecord = { ...valid, version: 1, id: memoryId, revision, author: agent, updated: Date.now(), deleted: false, sources };
        await this.commit(directory, record);
        return { id: memoryId, revision, author: agent };
    }

    async remove(id: string, expectedRevision: number, sessionId: string) {
        const { agent } = await new Sessions(this.root).session(sessionId);
        const current = await this.record(id);
        if (current.deleted || current.revision !== expectedRevision) { throw new Error('Memory revision conflict; re-read before deleting'); }
        const record = { ...current, revision: current.revision + 1, deleted: true, author: agent, updated: Date.now() };
        await this.commit(await storageDirectory(this.root, 'memory', id), record);
        return { id, revision: record.revision, deleted: true };
    }

    private async commit(directory: string, record: MemoryRecord) {
        try { await publish(path.join(directory, `${record.revision}.json`), record); }
        catch (error) {
            if ((error as NodeJS.ErrnoException).code === 'EEXIST') { throw new Error('Memory revision conflict; another agent updated it'); }
            throw error;
        }
    }

    unit(record: MemoryRecord) {
        return contextUnit(`memory:${record.id}`, `Memory ${record.id} v${record.revision} [${record.kind}; agent-authored by ${record.author}]\n` +
            `${record.title}\n${record.body}\nSources: ${record.sources.map(source => `${source.path}:${source.start}-${source.end} @${source.hash.slice(0, 12)}`).join(', ')}`,
        record.sources.map(({ path, hash }) => ({ path, hash })));
    }
}
