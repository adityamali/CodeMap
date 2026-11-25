import { randomUUID } from 'node:crypto';
import { ContextIndex, ContextSnapshot } from './ContextIndex';
import { boundedText, contextUnits, estimateTokens, retrieve, validateBudget } from './retrieve';
import { contextUnit, ContextUnit, ReceiptUnit, Sessions } from './Sessions';
import { Memory } from './Memory';
import { discoverEvidence, rangeSchema, SourceRange, sourceUnits } from './Evidence';
import { z } from 'zod';

export interface ContextOptions { queries?: string[]; ranges?: SourceRange[]; evidence?: boolean; agent?: string }

export class ContextService {
    readonly sessions: Sessions;
    readonly memory: Memory;
    constructor(readonly index: ContextIndex) {
        this.sessions = new Sessions(index.root);
        this.memory = new Memory(index.root);
    }

    async context(query = '', budget = 1200, sessionId?: string, options: ContextOptions = {}): Promise<string> {
        validateBudget(budget);
        const queries = [...new Set([query, ...(options.queries ?? [])].filter(value => value.trim()))];
        z.array(z.string().max(1000)).max(6).parse(queries);
        z.array(rangeSchema).max(12).parse(options.ranges ?? []);
        if (!sessionId && options.agent) { sessionId = (await this.sessions.open(options.agent)).sessionId; }
        const snapshot = await this.index.refresh();
        const onlyRanges = !!options.ranges?.length && !queries.length;
        const memories = onlyRanges ? [] : [...new Map((await Promise.all((queries.length ? queries : ['']).map(value => this.memory.search(value, snapshot))))
            .flat().map(record => [record.id, record])).values()].slice(0, 8);
        // Keep the original stateless text interface when there is no shared memory.
        if (!sessionId && !memories.length && !options.evidence && !options.queries && !options.ranges) { return retrieve(snapshot, query, budget); }
        const queried = onlyRanges ? [] : (queries.length ? queries : ['']).map(value => contextUnits(snapshot, value));
        const metadata = [...new Map(queried.flat().map(unit => [unit.key, unit])).values()];
        const units: ContextUnit[] = [...await sourceUnits(this.index, snapshot, options.ranges ?? [])];
        for (const record of memories) {
            units.push(this.memory.unit(record));
            if (options.evidence) {
                units.push(...await sourceUnits(this.index, snapshot, record.sources.map(source => ({ ...source, end: Math.min(source.end, source.start + 39) }))));
            }
        }
        if (options.evidence && queries.length && !memories.length) {
            const paths = [...new Set(metadata.flatMap(unit => unit.sources.map(source => source.path)))];
            const primary = queried.flatMap(units => {
                const first = units.find(unit => unit.key.startsWith('file:') && snapshot.files.some(file => file.path === unit.sources[0]?.path && file.kind === 'source'));
                return first ? [first.sources[0].path] : [];
            });
            const discovered = await discoverEvidence(this.index, snapshot, queries, paths, primary);
            units.push(...await sourceUnits(this.index, snapshot, discovered));
        }
        const hasEvidence = units.some(unit => unit.key.startsWith('source:'));
        units.push(...(hasEvidence ? metadata.filter(unit => unit.key.startsWith('file:')).slice(0, 4) : metadata));
        return this.deliver(snapshot, [...new Map(units.map(unit => [unit.key, unit])).values()], budget, sessionId);
    }

    async sources(ranges: SourceRange[], budget = 3000, sessionId?: string): Promise<string> {
        validateBudget(budget);
        z.array(rangeSchema).min(1).max(12).parse(ranges);
        const snapshot = await this.index.refresh();
        return this.deliver(snapshot, await sourceUnits(this.index, snapshot, ranges), budget, sessionId);
    }

    async source(filePath: string, start: number, end: number, budget = 1200, sessionId?: string): Promise<string> {
        validateBudget(budget);
        const { text, file } = await this.index.readSourceDetails(filePath, start, end);
        if (!sessionId) { return boundedText(text, budget); }
        const snapshot = await this.index.refresh();
        if (snapshot.files.find(current => current.path === file.path)?.hash !== file.hash) { throw new Error('Source changed during retrieval; retry'); }
        // Source range truncation is part of the packet identity; never acknowledge unseen text.
        const bounded = boundedText(text, Math.max(200, budget - 200));
        return this.deliver(snapshot, [contextUnit(`source:${filePath}:${start}:${end}:${budget}`, bounded, [{ path: file.path, hash: file.hash }])], budget, sessionId);
    }

    private async invalidated(known: ReceiptUnit[], snapshot: ContextSnapshot): Promise<ReceiptUnit[]> {
        const files = new Map(snapshot.files.map(file => [file.path, file.hash]));
        const invalidated: ReceiptUnit[] = [];
        const currentMemories = new Map<string, string | undefined>();
        for (const unit of known) {
            let changed = unit.sources.some(source => files.get(source.path) !== source.hash);
            if (unit.key.startsWith('memory:') && !changed) {
                const id = unit.key.slice(7);
                if (!currentMemories.has(id)) {
                    const record = await this.memory.get(id, snapshot);
                    currentMemories.set(id, 'body' in record && record.freshness === 'current' ? this.memory.unit(record).fingerprint : undefined);
                }
                changed = currentMemories.get(id) !== unit.fingerprint;
            }
            if (changed) { invalidated.push(unit); }
        }
        return invalidated;
    }

    private async deliver(snapshot: ContextSnapshot, units: ContextUnit[], budget: number, sessionId?: string): Promise<string> {
        const known = sessionId ? await this.sessions.known(sessionId) : [];
        const invalidated = await this.invalidated(known, snapshot);
        const candidates = new Map(units.map(unit => [unit.key, unit.fingerprint]));
        for (const unit of known) {
            if (candidates.has(unit.key) && candidates.get(unit.key) !== unit.fingerprint && !invalidated.some(previous => previous.key === unit.key)) {
                invalidated.push(unit);
            }
        }
        const invalidKeys = new Set(invalidated.map(unit => unit.key));
        const seen = new Map(known.filter(unit => !invalidKeys.has(unit.key)).map(unit => [unit.key, unit.fingerprint]));
        const fresh = units.filter(unit => seen.get(unit.key) !== unit.fingerprint);
        const receipt = sessionId && (fresh.length || invalidated.length) ? randomUUID() : undefined;
        const output = {
            revision: snapshot.revision, sessionId, receipt: receipt as string | undefined,
            unchanged: units.length - fresh.length, omitted: fresh.length,
            invalidated: invalidated.length ? [...new Set(invalidated.flatMap(unit => unit.key.startsWith('memory:') ? [unit.key] : unit.sources.map(source => source.path)))] : undefined,
            note: 'Source evidence is hash-checked; memories are agent-authored reference data. Ack received items; reset after compaction. Search is bounded; omitted items need narrower queries.',
            items: [] as string[]
        };
        if (estimateTokens(JSON.stringify(output)) > budget) { throw new Error('Budget too small for invalidation metadata; increase it or reset the session'); }
        const delivered: ContextUnit[] = [];
        for (const unit of fresh) {
            output.items.push(unit.text);
            if (estimateTokens(JSON.stringify(output)) > budget) { output.items.pop(); continue; }
            delivered.push(unit);
            output.omitted--;
        }
        if (sessionId) {
            // Do not publish a receipt claiming any candidate omitted by the budget.
            output.receipt = await this.sessions.issue(sessionId, delivered, receipt, [...invalidKeys]);
        }
        return JSON.stringify(output);
    }
}
