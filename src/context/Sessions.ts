import { promises as fs } from 'node:fs';
import * as path from 'node:path';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { digest, existingStorageDirectory, isMissing, publish, readJson, requireId, storageDirectory, uuidPattern } from './Store';

export const evidenceSchema = z.object({ path: z.string().min(1).max(1000), hash: z.string().regex(/^[a-f0-9]{64}$/) });
export const unitSchema = z.object({ key: z.string().max(1500), fingerprint: z.string(), sources: z.array(evidenceSchema),
    indexRevision: z.string().optional() });
export type ReceiptUnit = z.infer<typeof unitSchema>;
export interface ContextUnit extends ReceiptUnit { text: string }
const sessionSchema = z.object({ version: z.literal(1), id: z.string().uuid(), agent: z.string().min(1).max(100), root: z.string(), created: z.number() });
const receiptSchema = z.object({ version: z.literal(1), id: z.string().uuid(), sessionId: z.string().uuid(), units: z.array(unitSchema), invalidated: z.array(z.string()), created: z.number() });

export function contextUnit(key: string, text: string, sources: ReceiptUnit['sources']): ContextUnit {
    return { key, text, sources, fingerprint: digest(text) };
}

export class Sessions {
    constructor(private root: string, private shared?: import('./SharedState').SharedState) {}

    private active(value?: { owner: string; expires: number; retired?: boolean }) {
        if (!value || value.owner !== this.shared!.owner || value.expires <= Date.now() || value.retired) {
            throw new Error('Session unavailable; open a new session');
        }
    }

    async open(agent: string): Promise<{ sessionId: string; agent: string }> {
        agent = z.string().trim().min(1).max(100).parse(agent);
        const id = randomUUID();
        if (this.shared) {
            const { sessions, receipts, owner } = this.shared;
            await Promise.all([sessions.prune(), receipts.prune()]);
            await sessions.update(id, () => ({ owner, agent, expires: Date.now() + 86400000, receipts: [] }));
            return { sessionId: id, agent };
        }
        const directory = await storageDirectory(this.root, 'sessions', id);
        await publish(path.join(directory, 'meta.json'), { version: 1, id, agent, root: await fs.realpath(this.root), created: Date.now() });
        return { sessionId: id, agent };
    }

    async session(id: string) {
        requireId(id);
        if (this.shared) {
            const meta = await this.shared.sessions.get(id);
            this.active(meta);
            return { directory: '', agent: meta!.agent, remote: meta! };
        }
        let directory, meta;
        try {
            directory = await existingStorageDirectory(this.root, 'sessions', id);
            meta = sessionSchema.parse(await readJson(path.join(directory, 'meta.json')));
        }
        catch (error) { if (isMissing(error)) { throw new Error('Unknown session; open a new session'); } throw error; }
        if (meta.id !== id || meta.root !== await fs.realpath(this.root) || Date.now() - meta.created > 24 * 60 * 60 * 1000) {
            throw new Error('Session expired or belongs to another project location; open a new session');
        }
        try { await fs.lstat(path.join(directory, 'retired.json')); throw new Error('Session reset; use the new sessionId'); }
        catch (error) { if (!isMissing(error)) { throw error; } }
        return { directory, agent: meta.agent };
    }

    async known(id: string): Promise<ReceiptUnit[]> {
        const { directory, remote } = await this.session(id);
        if (remote && this.shared) {
            const units = new Map<string, ReceiptUnit>();
            const events = [];
            for (let offset = 0; offset < remote.receipts.length; offset += 8) {
                const batch = remote.receipts.slice(offset, offset + 8);
                for (const [i, data] of (await Promise.all(batch.map(key => this.shared!.receipts.get(id + ':' + key)))).entries()) {
                    if (data?.acknowledged) { events.push({ data, at: data.acknowledged, key: batch[i] }); }
                }
            }
            for (const { data } of events.sort((a, b) => a.at - b.at || a.key.localeCompare(b.key))) {
                data.invalidated.forEach(key => units.delete(key));
                for (const unit of data.units) { units.set(unit.key, unit); }
            }
            return [...units.values()];
        }
        const acknowledged = (await fs.readdir(directory)).filter(name => name.endsWith('.ack.json'));
        const units = new Map<string, ReceiptUnit>();
        const events = [];
        for (const name of acknowledged) {
            const receiptId = name.slice(0, -9);
            requireId(receiptId);
            const ack = z.object({ receipt: z.string().uuid(), acknowledged: z.number() }).parse(await readJson(path.join(directory, name)));
            if (ack.receipt !== receiptId) { throw new Error('Invalid acknowledgement'); }
            const receipt = receiptSchema.parse(await readJson(path.join(directory, `${receiptId}.json`)));
            if (receipt.id !== receiptId || receipt.sessionId !== id) { throw new Error('Receipt belongs to another session'); }
            events.push({ ...ack, data: receipt });
        }
        for (const event of events.sort((a, b) => a.acknowledged - b.acknowledged || a.receipt.localeCompare(b.receipt))) {
            event.data.invalidated.forEach(key => units.delete(key));
            for (const unit of event.data.units) { units.set(unit.key, unit); }
        }
        return [...units.values()];
    }

    async issue(id: string, units: ContextUnit[], receiptId = randomUUID(), invalidated: string[] = []): Promise<string | undefined> {
        if (!units.length && !invalidated.length) { return undefined; }
        requireId(receiptId);
        const { directory, remote } = await this.session(id);
        if (remote && this.shared) {
            await this.shared.sessions.update(id, current => {
                this.active(current);
                if (current!.receipts.length >= 256 || current!.receipts.includes(receiptId)) { throw new Error('Session receipt limit or duplicate'); }
                return { ...current!, receipts: [...current!.receipts, receiptId] };
            });
            await this.shared.receipts.update(id + ':' + receiptId, () => ({ expires: remote.expires, invalidated,
                units: units.map(({ key, fingerprint, sources, indexRevision }) => ({ key, fingerprint, sources, indexRevision })) }));
            return receiptId;
        }
        const count = (await fs.readdir(directory)).filter(name => uuidPattern.test(name.replace(/\.json$/, ''))).length;
        if (count >= 256) { throw new Error('Session receipt limit reached; reset the session'); }
        await publish(path.join(directory, `${receiptId}.json`), { version: 1, id: receiptId, sessionId: id,
            units: units.map(({ key, fingerprint, sources, indexRevision }) => ({ key, fingerprint, sources, indexRevision })), invalidated, created: Date.now() });
        return receiptId;
    }

    async acknowledge(id: string, receiptId: string): Promise<{ acknowledged: string }> {
        requireId(receiptId);
        const { directory, remote } = await this.session(id);
        if (remote && this.shared) {
            await this.shared.receipts.update(id + ':' + receiptId, current => {
                if (!current || !remote.receipts.includes(receiptId)) { throw new Error('Unknown receipt'); }
                return { ...current, acknowledged: current.acknowledged ?? Date.now() };
            });
            return { acknowledged: receiptId };
        }
        const receipt = receiptSchema.parse(await readJson(path.join(directory, `${receiptId}.json`)));
        if (receipt.sessionId !== id || receipt.id !== receiptId) { throw new Error('Receipt belongs to another session'); }
        try { await publish(path.join(directory, `${receiptId}.ack.json`), { receipt: receiptId, acknowledged: Date.now() }); }
        catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') { throw error; } }
        return { acknowledged: receiptId };
    }

    async reset(id: string): Promise<{ sessionId: string; agent: string }> {
        const { directory, agent } = await this.session(id);
        if (this.shared) {
            await this.shared.sessions.update(id, current => { this.active(current); return { ...current!, retired: true }; });
            return this.open(agent);
        }
        try { await publish(path.join(directory, 'retired.json'), { reset: Date.now() }); }
        catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') { throw error; } }
        return this.open(agent);
    }
}
