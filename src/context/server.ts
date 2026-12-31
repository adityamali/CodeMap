import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import { ContextIndex } from './ContextIndex';
import { ContextService } from './ContextService';
import { captureSchema, memoryInputSchema } from './Memory';
import { rangeSchema } from './Evidence';
import { agentInstructions } from './connections';
import { impactSchema } from './Impact';

// Preserve the original JSON shape when it fits. Larger results travel in
// independently valid envelopes with a Unicode code-point continuation offset.
export function memoryPage(value: unknown, budget: number, cursor = 0): string {
    const json = JSON.stringify(value);
    if (!cursor && Buffer.byteLength(json) <= budget * 4) { return json; }
    const points = Array.from(json);
    if (cursor >= points.length) { throw new Error('Invalid memory cursor'); }
    let end = cursor, bytes = 0;
    while (end < points.length) {
        bytes += Buffer.byteLength(JSON.stringify(points[end])) - 2;
        if (bytes > budget * 4 - 100) { break; }
        end++;
    }
    return JSON.stringify({ chunk: points.slice(cursor, end).join(''), truncated: end < points.length,
        nextCursor: end < points.length ? end : undefined });
}

export function createContextServer(index: ContextIndex, compact = false, {
    autoSession = compact, graph = false, canWrite = () => true, principal, shared, beforeContext, onContext
}: { autoSession?: boolean; graph?: boolean; canWrite?: () => boolean; principal?: string; shared?: import('./SharedState').SharedState; beforeContext?: () => Promise<void>; onContext?: () => Promise<void> } = {}): McpServer {
    const server = new McpServer({ name: 'codemap', version: '0.0.11' }, { instructions: agentInstructions });
    const service = new ContextService(index, { principal, canWrite, shared });
    const sessionId = z.string().uuid().optional().describe('Own returned session ID. Omit for a fresh conversation.');
    const ackReceipt = z.string().uuid().optional().describe('Explicit acknowledgement of the previous received response; requires sessionId');
    const acknowledge = async (session?: string, receipt?: string) => {
        if (receipt) {
            if (!session) { throw new Error('ackReceipt requires sessionId'); }
            await service.sessions.acknowledge(session, receipt);
        }
    };
    const budget = z.number().int().min(200).max(8000).default(1200).describe('Approximate response tokens, UTF-8 bytes / 4');
    const respond = async (operation: () => Promise<string>) => {
        try { return { content: [{ type: 'text' as const, text: await operation() }] }; }
        catch (error) { return { isError: true, content: [{ type: 'text' as const, text: error instanceof Error ? error.message : 'Context retrieval failed' }] }; }
    };
    server.registerTool('codemap_context', {
        description: 'Start project exploration here. Send task topics in queries to recall previous decisions, requirements, investigations and source evidence. After useful project work, save concise reusable context with capture if this connection has write access. Before editing, use impact with a file or symbol to find callers, related tests, and stale findings. Session-aware receipts avoid repeating evidence; reset after compaction.',
        inputSchema: { query: z.string().max(1000).default(''), queries: z.array(z.string().max(1000)).max(6).optional(),
            ranges: z.array(rangeSchema).max(12).optional(), evidence: z.boolean().default(true), agent: z.string().trim().min(1).max(100).optional(),
            impact: impactSchema.optional(), remember: memoryInputSchema.optional(),
            capture: captureSchema.optional().describe('Save 1–8 shareable project notes in one call, with sources when verified. Call separately from retrieval. Exclude secrets, private conversation, and raw transcripts.'),
            reset: z.boolean().optional(), budget: budget.default(6000), sessionId, ackReceipt },
        annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false }
    }, ({ query, queries, ranges, evidence, agent, impact, remember, capture, reset, budget, sessionId, ackReceipt }) => respond(async () => {
        if ((remember || capture) && !canWrite()) { throw new Error('Shared memory is read-only'); }
        const retrieval = !!(query || queries?.length || ranges?.length);
        if (impact && (retrieval || reset || remember || capture)) {
            throw new Error('Send impact separately from queries, source ranges, reset, or memory writes');
        }
        if (capture && (retrieval || reset || remember)) {
            throw new Error('Send capture separately from queries, source ranges, reset, or remember');
        }
        await beforeContext?.();
        if ((autoSession || capture) && !sessionId && !reset && !remember && !ackReceipt) {
            sessionId = (await service.sessions.open(agent ?? 'connected agent')).sessionId;
        }
        await acknowledge(sessionId, ackReceipt);
        if (capture) {
            if (!sessionId) { throw new Error('capture requires a session when acknowledging a receipt'); }
            return JSON.stringify({ sessionId, ...await service.memory.capture(capture, sessionId, await index.refresh()) });
        }
        if (reset) {
            if (!sessionId) { throw new Error('reset requires sessionId'); }
            return JSON.stringify(await service.sessions.reset(sessionId));
        }
        if (remember) {
            if (!sessionId || query || queries?.length || ranges?.length) { throw new Error('remember requires sessionId and no queries/ranges'); }
            return JSON.stringify(await service.memory.put(remember, sessionId, await index.refresh()));
        }
        if (impact) {
            if (!sessionId && agent) { sessionId = (await service.sessions.open(agent)).sessionId; }
            return service.impact(impact, budget, sessionId);
        }
        const result = await service.context(query, budget, sessionId, { queries, ranges, evidence, agent });
        await onContext?.();
        return result;
    }));
    if (compact) { return server; }
    if (graph) {
        server.registerTool('codemap_graph', {
            description: 'Follow static dependencies or dependents from an exact indexed file path. Each directed edge cites the import, require, or re-export line. Use codemap_source to read it.',
            inputSchema: { path: z.string().min(1).max(1000), depth: z.number().int().min(1).max(3).default(1),
                direction: z.enum(['imports', 'dependents', 'both']).default('both'), budget },
            annotations: { readOnlyHint: true, openWorldHint: false }
        }, ({ path, depth, direction, budget }) => respond(() => service.graph(path, depth, direction, budget)));
    }
    server.registerTool('codemap_source', {
        description: 'Read up to 12 exact source ranges in one call. Each range is at most 200 lines. Legacy path/start/end reads remain supported.',
        inputSchema: { ranges: z.array(rangeSchema).min(1).max(12).optional(), path: z.string().max(1000).optional(),
            start: z.number().int().min(1).optional(), end: z.number().int().min(1).optional(), budget, sessionId, ackReceipt },
        annotations: { readOnlyHint: true, openWorldHint: false }
    }, ({ ranges, path, start, end, budget, sessionId, ackReceipt }) => respond(async () => {
        await acknowledge(sessionId, ackReceipt);
        if (ranges) { return service.sources(ranges, budget, sessionId); }
        if (!path || start === undefined || end === undefined) { throw new Error('Supply ranges or path/start/end'); }
        return service.source(path, start, end, budget, sessionId);
    }));
    server.registerTool('codemap_session', {
        description: 'Open a private context-receipt session. Explicitly ack receipts after receiving items to suppress exact duplicates. Reset after compaction or lost context; returns a new ID. Sessions expire after 24h or 256 receipts.',
        inputSchema: { action: z.enum(['open', 'ack', 'reset']), agent: z.string().trim().min(1).max(100).optional(), sessionId, receipt: z.string().uuid().optional() },
        annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false }
    }, ({ action, agent, sessionId, receipt }) => respond(async () => {
        if (action === 'open') { return JSON.stringify(await service.sessions.open(agent ?? 'agent')); }
        if (!sessionId) { throw new Error('sessionId is required'); }
        if (action === 'reset') { return JSON.stringify(await service.sessions.reset(sessionId)); }
        if (!receipt) { throw new Error('receipt is required'); }
        return JSON.stringify(await service.sessions.acknowledge(sessionId, receipt));
    }));
    server.registerTool('codemap_memory', {
        description: 'Search and manage shared project context from prior agent sessions. Search includes current source-linked memories and uncited conversation notes. Changed sources make memories stale; excluded/missing sources redact them. For chunked results concatenate chunk strings using nextCursor as cursor, then parse JSON. Search pages contain up to 20 results, advance offset by 20. Put/delete need own sessionId; updates/deletes require expectedRevision.',
        inputSchema: { action: z.enum(['search', 'get', 'put', 'delete']), query: z.string().max(1000).default(''),
            id: z.string().uuid().optional(), expectedRevision: z.number().int().positive().optional(), sessionId,
            cursor: z.number().int().nonnegative().default(0), offset: z.number().int().nonnegative().default(0),
            input: memoryInputSchema.optional(), includeStale: z.boolean().default(false), budget },
        annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: false }
    }, ({ action, query, id, expectedRevision, sessionId, input, includeStale, budget, cursor, offset }) => respond(async () => {
        if ((action === 'put' || action === 'delete') && !canWrite()) { throw new Error('Shared memory is read-only'); }
        if (action === 'delete') {
            if (!id || expectedRevision === undefined || !sessionId) { throw new Error('delete requires id, expectedRevision, and sessionId'); }
            return JSON.stringify(await service.memory.remove(id, expectedRevision, sessionId));
        }
        const snapshot = await index.refresh();
        if (action === 'put') {
            if (!input || !sessionId) { throw new Error('put requires input and sessionId'); }
            return JSON.stringify(await service.memory.put(input, sessionId, snapshot, id, expectedRevision));
        }
        if (action === 'get') {
            if (!id) { throw new Error('get requires id'); }
            return memoryPage(await service.memory.get(id, snapshot), budget, cursor);
        }
        const records = await service.memory.search(query, snapshot, includeStale, offset);
        return memoryPage(records.map(record => ({ freshness: service.memory.freshness(record, snapshot), trust: 'agent-authored reference', ...record })), budget, cursor);
    }));
    return server;
}

export async function serve(index: ContextIndex, compact = false): Promise<void> {
    await createContextServer(index, compact).connect(new StdioServerTransport());
}
