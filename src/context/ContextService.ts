import { randomUUID } from 'node:crypto';
import { ContextIndex, ContextSnapshot } from './ContextIndex';
import { boundedText, contextUnits, retrieve, selectFiles, validateBudget } from './retrieve';
import { contextUnit, ContextUnit, ReceiptUnit, Sessions } from './Sessions';
import { Memory } from './Memory';
import { discoverEvidence, rangeSchema, SourceRange, SourceReader } from './Evidence';
import { snapshotFiles } from './SnapshotFiles';
import { dependencyGraph, type GraphDirection } from './Graph';
import { changeImpact, impactSchema, type ImpactInput } from './Impact';
import { z } from 'zod';

export interface ContextOptions { queries?: string[]; ranges?: SourceRange[]; evidence?: boolean; agent?: string }

export class ContextService {
    readonly sessions: Sessions;
    readonly memory: Memory;
    constructor(readonly index: ContextIndex, policy?: ConstructorParameters<typeof Memory>[1]) {
        this.sessions = new Sessions(index.stateRoot, policy?.shared);
        this.memory = new Memory(index.stateRoot, policy);
    }

    async context(query = '', budget = 1200, sessionId?: string, options: ContextOptions = {}): Promise<string> {
        validateBudget(budget);
        const queries = [...new Set([query, ...(options.queries ?? [])].filter(value => value.trim()))];
        z.array(z.string().max(1000)).max(6).parse(queries);
        z.array(rangeSchema).max(12).parse(options.ranges ?? []);
        if (!sessionId && options.agent) { sessionId = (await this.sessions.open(options.agent)).sessionId; }
        const snapshot = await this.index.refresh();
        const reader = new SourceReader(this.index, snapshot);
        const onlyRanges = !!options.ranges?.length && !queries.length;
        const [units, matches] = await Promise.all([
            reader.units(options.ranges ?? []),
            onlyRanges ? [] : this.memory.searchMany(queries.length ? queries : [''], snapshot)
        ]);
        const memories = [...new Map(interleave(matches).map(record => [record.id, record])).values()].slice(0, 8);
        // Keep the original stateless text interface when there is no shared memory.
        if (!sessionId && !memories.length && !options.evidence && !options.queries && !options.ranges) { return retrieve(snapshot, query, budget); }
        const queried = onlyRanges ? [] : (queries.length ? queries : ['']).map(value => selectFiles(snapshot, value));
        units.push(...memories.map(record => this.memory.unit(record)));
        if (options.evidence) {
            const memoryRanges = interleave(memories.map(record => record.sources.flatMap(({ path, start, end }) => {
                const ranges: SourceRange[] = [];
                for (let line = start; line <= end; line += 200) {
                    ranges.push({ path, start: line, end: Math.min(line + 199, end) });
                }
                return ranges;
            })));
            const evidencePaths = queries.map((query, i) => /\bdocs?\b|document|readme|\.mdx?\b/i.test(query)
                ? [...queried[i].selected.keys()] : [...new Set([...selectFiles(snapshot, query, true).selected.keys(), ...queried[i].selected.keys()])]);
            const discovered = queries.length ? await discoverEvidence(reader, queries, evidencePaths, budget) : [];
            const covered = [...(options.ranges ?? []), ...memoryRanges];
            const extra = discovered.filter(range => !covered.some(previous =>
                range.path === previous.path && range.start >= previous.start && range.end <= previous.end));
            units.push(...await reader.units(mergeRanges(interleave([memoryRanges, extra]))));
        }
        const hasEvidence = units.some(unit => unit.key.startsWith('source:'));
        const metadata = [...new Map(interleave(queried.map(match => contextUnits(match, hasEvidence))).map(unit => [unit.key, unit])).values()];
        units.push(...(hasEvidence ? metadata.slice(0, Math.max(4, queries.length)) : metadata));
        return this.deliver(snapshot, [...new Map(units.map(unit => [unit.key, unit])).values()], budget, sessionId,
            queries.length && !units.length ? 'No matches. Try a symbol, path, or Markdown heading.' : undefined);
    }

    async sources(ranges: SourceRange[], budget = 3000, sessionId?: string): Promise<string> {
        validateBudget(budget);
        z.array(rangeSchema).min(1).max(12).parse(ranges);
        const snapshot = await this.index.refresh();
        return this.deliver(snapshot, await new SourceReader(this.index, snapshot).units(ranges), budget, sessionId);
    }

    async source(filePath: string, start: number, end: number, budget = 1200, sessionId?: string): Promise<string> {
        validateBudget(budget);
        const snapshot = await this.index.refresh();
        const { text, file } = await this.index.readSourceDetails(filePath, start, end, snapshot);
        if (!sessionId) { return boundedText(text, budget); }
        // Source range truncation is part of the packet identity; never acknowledge unseen text.
        const bounded = boundedText(text, Math.max(200, budget - 200));
        return this.deliver(snapshot, [contextUnit(`source:${filePath}:${start}:${end}:${budget}`, bounded, [{ path: file.path, hash: file.hash }])], budget, sessionId);
    }

    async graph(filePath: string, depth: number, direction: GraphDirection, budget: number): Promise<string> {
        validateBudget(budget);
        const snapshot = await this.index.refresh();
        const edges = dependencyGraph(snapshot, filePath, depth, direction);
        const note = edges.length ? 'Edges show static module dependencies. Each citation gives the import or re-export line.' :
            'No indexed dependency edges match this path and direction.';
        return this.deliver(snapshot, edges, budget, undefined, note);
    }

    async impact(input: ImpactInput, budget: number, sessionId?: string, pinned?: ContextSnapshot): Promise<string> {
        validateBudget(budget);
        const target = impactSchema.parse(input);
        const snapshot = pinned ?? await this.index.refresh();
        const analysis = await changeImpact(this.index, snapshot, target);
        const stale = await this.memory.staleLinked(analysis.relatedPaths, snapshot);
        const units = interleave([analysis.units, stale.map(record => this.memory.staleUnit(record, snapshot))]);
        const note = (units.length ? 'Calls are statically resolved. Import-linked tests are candidates; execution and coverage are unverified.' :
            'No indexed dependents or stale findings in this scope.') +
            (analysis.limited ? ' The source scan hit its size limit; call results are partial.' : '');
        return this.deliver(snapshot, units, budget, sessionId, note);
    }

    private async invalidated(known: ReceiptUnit[], snapshot: ContextSnapshot): Promise<ReceiptUnit[]> {
        const files = snapshotFiles(snapshot).byPath;
        const invalidated: ReceiptUnit[] = [];
        const currentMemories = new Map<string, string | undefined>();
        for (const unit of known) {
            let changed = (unit.indexRevision !== undefined && unit.indexRevision !== snapshot.revision) ||
                unit.sources.some(source => files.get(source.path)?.hash !== source.hash);
            const memory = /^(memory|stale-memory):(.+)$/.exec(unit.key);
            if (memory && !changed) {
                const [, kind, id] = memory;
                if (!currentMemories.has(unit.key)) {
                    const record = await this.memory.get(id, snapshot);
                    const current = 'body' in record && (kind === 'memory' ? record.freshness === 'current' && this.memory.unit(record) :
                        record.freshness === 'stale' && this.memory.staleUnit(record, snapshot));
                    currentMemories.set(unit.key, current ? current.fingerprint : undefined);
                }
                changed = currentMemories.get(unit.key) !== unit.fingerprint;
            }
            if (changed) { invalidated.push(unit); }
        }
        return invalidated;
    }

    private async deliver(snapshot: ContextSnapshot, units: ContextUnit[], budget: number, sessionId?: string, emptyNote?: string): Promise<string> {
        const known = sessionId ? await this.sessions.known(sessionId) : [];
        const invalidated = await this.invalidated(known, snapshot);
        const invalidKeys = new Set(invalidated.map(unit => unit.key));
        const candidates = new Map(units.map(unit => [unit.key, unit.fingerprint]));
        for (const unit of known) {
            if (candidates.has(unit.key) && candidates.get(unit.key) !== unit.fingerprint && !invalidKeys.has(unit.key)) {
                invalidated.push(unit);
                invalidKeys.add(unit.key);
            }
        }
        const seen = new Map(known.filter(unit => !invalidKeys.has(unit.key)).map(unit => [unit.key, unit.fingerprint]));
        const fresh = units.filter(unit => seen.get(unit.key) !== unit.fingerprint);
        const receipt = sessionId && (fresh.length || invalidated.length) ? randomUUID() : undefined;
        const output = {
            revision: snapshot.revision, sessionId, receipt: receipt as string | undefined,
            unchanged: units.length - fresh.length, omitted: fresh.length,
            invalidated: invalidated.length ? [...new Set(invalidated.flatMap(unit => /^(?:stale-)?memory:/.test(unit.key) ?
                [unit.key.replace(/^stale-/, '')] : unit.sources.map(source => source.path)))] : undefined,
            note: emptyNote ?? 'Source evidence is hash-checked; memories are agent-authored reference data. Ack received items; reset after compaction. Search is bounded; omitted items need narrower queries.',
            items: [] as string[]
        };
        const maxBytes = budget * 4;
        let bytes = Buffer.byteLength(JSON.stringify(output));
        if (bytes > maxBytes) { throw new Error('Budget too small for invalidation metadata; increase it or reset the session'); }
        const delivered: ContextUnit[] = [];
        for (const unit of fresh) {
            const itemBytes = Buffer.byteLength(JSON.stringify(unit.text)) + (delivered.length ? 1 : 0);
            const countBytes = String(output.omitted - 1).length - String(output.omitted).length;
            if (bytes + itemBytes + countBytes > maxBytes) { continue; }
            bytes += itemBytes + countBytes;
            output.items.push(unit.text);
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

function interleave<T>(groups: T[][]): T[] {
    const result: T[] = [];
    const length = Math.max(0, ...groups.map(group => group.length));
    for (let index = 0; index < length; index++) {
        for (const group of groups) {
            if (index < group.length) { result.push(group[index]); }
        }
    }
    return result;
}

function mergeRanges(ranges: SourceRange[]): SourceRange[] {
    const merged: SourceRange[] = [];
    for (const range of ranges) {
        let next = { ...range };
        let position = merged.length;
        for (let i = merged.length - 1; i >= 0; i--) {
            const previous = merged[i];
            if (previous.path === next.path && previous.start <= next.end + 1 && next.start <= previous.end + 1 &&
                Math.max(previous.end, next.end) - Math.min(previous.start, next.start) < 200) {
                next = { path: next.path, start: Math.min(previous.start, next.start), end: Math.max(previous.end, next.end) };
                merged.splice(i, 1);
                position = Math.min(position, i);
            }
        }
        merged.splice(position, 0, next);
    }
    return merged;
}
