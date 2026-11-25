import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import { ContextIndex } from './ContextIndex';
import { boundedText } from './retrieve';
import { ContextService } from './ContextService';
import { memoryInputSchema } from './Memory';
import { rangeSchema } from './Evidence';

export function createContextServer(index: ContextIndex, compact = false): McpServer {
    const server = new McpServer({ name: 'codemap', version: '0.0.11' });
    const service = new ContextService(index);
    const sessionId = z.string().uuid().optional().describe('Own session ID from codemap_session; never reuse another agent conversation');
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
        description: 'Batch task queries, source ranges and current memory evidence. agent opens a session inline. Numbered source is evidence. To save a new finding, send remember with sessionId and no queries/ranges. reset retires a session.',
        inputSchema: { query: z.string().max(1000).default(''), queries: z.array(z.string().max(1000)).max(6).optional(),
            ranges: z.array(rangeSchema).max(12).optional(), evidence: z.boolean().default(true), agent: z.string().trim().min(1).max(100).optional(),
            remember: memoryInputSchema.optional(), reset: z.boolean().optional(), budget: budget.default(3000), sessionId, ackReceipt },
        annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false }
    }, ({ query, queries, ranges, evidence, agent, remember, reset, budget, sessionId, ackReceipt }) => respond(async () => {
        await acknowledge(sessionId, ackReceipt);
        if (reset) {
            if (!sessionId) { throw new Error('reset requires sessionId'); }
            return JSON.stringify(await service.sessions.reset(sessionId));
        }
        if (remember) {
            if (!sessionId || query || queries?.length || ranges?.length) { throw new Error('remember requires sessionId and no queries/ranges'); }
            return JSON.stringify(await service.memory.put(remember, sessionId, await index.refresh()));
        }
        return service.context(query, budget, sessionId, { queries, ranges, evidence, agent });
    }));
    if (compact) { return server; }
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
        description: 'Share source-linked decisions, findings, and handoffs across agents in this project. Current memories appear in context search. Changed sources make them stale; excluded/missing sources redact them. Put/delete need own sessionId; updates/deletes require expectedRevision.',
        inputSchema: { action: z.enum(['search', 'get', 'put', 'delete']), query: z.string().max(1000).default(''),
            id: z.string().uuid().optional(), expectedRevision: z.number().int().positive().optional(), sessionId,
            input: memoryInputSchema.optional(), includeStale: z.boolean().default(false), budget },
        annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: false }
    }, ({ action, query, id, expectedRevision, sessionId, input, includeStale, budget }) => respond(async () => {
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
            return boundedText(JSON.stringify(await service.memory.get(id, snapshot)), budget);
        }
        const records = await service.memory.search(query, snapshot, includeStale);
        return boundedText(JSON.stringify(records.map(record => ({ freshness: service.memory.freshness(record, snapshot), trust: 'agent-authored reference', ...record }))), budget);
    }));
    return server;
}

export async function serve(index: ContextIndex, compact = false): Promise<void> {
    await createContextServer(index, compact).connect(new StdioServerTransport());
}
