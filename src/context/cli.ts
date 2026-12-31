import * as path from 'node:path';
import { parseArgs } from 'node:util';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { ContextIndex } from './ContextIndex';
import { boundedText } from './retrieve';
import { ContextService } from './ContextService';
import { connectionGuide } from './connections';
import { serve } from './server';
import { contextBrief } from './brief';
import { captureSchema } from './Memory';
import { readJson } from './Store';
import { type ChatBatch, importChatHistory, savedChatBatches, scanChatHistory } from './ChatHistory';

async function publishChatNotes(url: string, batches: ChatBatch[]) {
    const endpoint = new URL(url);
    const loopback = endpoint.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(endpoint.hostname);
    if ((!loopback && endpoint.protocol !== 'https:') || endpoint.username || endpoint.password || endpoint.search || endpoint.hash ||
        !/^\/workspaces\/[a-z0-9-]+\/mcp$/.test(endpoint.pathname)) {
        throw new Error('Use a CodeMap workspace MCP URL over HTTPS or loopback HTTP');
    }
    const token = process.env.CODEMAP_AGENT_TOKEN;
    if (!token) { throw new Error('Set CODEMAP_AGENT_TOKEN to a credential with shared memory write access'); }
    if (!batches.length) { throw new Error('No saved chat imports to publish. Import and review project notes first.'); }
    let saved = 0, existing = 0;
    const client = new Client({ name: 'codemap-chat-import', version: '1' });
    const transport = new StreamableHTTPClientTransport(endpoint, {
        requestInit: { headers: { Authorization: `Bearer ${token}` }, redirect: 'error' }
    });
    const sessions = new Map<string, string>();
    try {
        await client.connect(transport);
        for (const { provider, notes } of batches) {
            const result = await client.callTool({ name: 'codemap_context', arguments: {
                capture: notes, agent: `${provider} chat history`, sessionId: sessions.get(provider)
            } });
            const item = Array.isArray(result.content) ? result.content[0] : undefined;
            if (result.isError || !item || item.type !== 'text') {
                throw new Error('Workspace rejected the chat notes. Check the memory-write grant and workspace URL.');
            }
            const response = JSON.parse(item.text);
            if (typeof response.sessionId !== 'string' || response.entries?.length !== notes.length) {
                throw new Error('Workspace returned an invalid capture response');
            }
            for (const entry of response.entries) {
                if (entry.revision !== 1 || !['saved', 'existing'].includes(entry.status)) {
                    throw new Error('A workspace note was revised or deleted. Review the workspace before retrying.');
                }
                if (entry.status === 'saved') { saved++; } else { existing++; }
            }
            sessions.set(provider, response.sessionId);
        }
        return { saved, existing };
    } finally { await client.close(); }
}

async function main(): Promise<void> {
    const { values, positionals } = parseArgs({ options: {
        root: { type: 'string', default: '.' }, query: { type: 'string', default: '' },
        budget: { type: 'string', default: '1200' }, path: { type: 'string' },
        symbol: { type: 'string' }, line: { type: 'string' }, depth: { type: 'string' },
        start: { type: 'string', default: '1' }, end: { type: 'string', default: '80' },
        session: { type: 'string' }, agent: { type: 'string', default: 'cli' }, compact: { type: 'boolean', default: false },
        action: { type: 'string' }, receipt: { type: 'string' }, 'ack-receipt': { type: 'string' }, input: { type: 'string' }, 'input-file': { type: 'string' },
        id: { type: 'string' }, revision: { type: 'string' }, 'include-stale': { type: 'boolean', default: false },
        preview: { type: 'boolean', default: false }, 'publish-to': { type: 'string' }
    }, allowPositionals: true });
    const root = path.resolve(values.root!);
    const index = new ContextIndex(root);
    const service = new ContextService(index);
    const command = positionals[0];
    if (positionals.length > 1) { throw new Error('Unexpected positional arguments; pass query text with --query'); }
    if (values['ack-receipt']) {
        if (!values.session || !['query', 'brief', 'source', 'impact'].includes(command)) { throw new Error('--ack-receipt requires --session and query, brief, source, or impact'); }
        await service.sessions.acknowledge(values.session, values['ack-receipt']);
    }
    if (command === 'serve') { await serve(index, values.compact); return; }
    if (command === 'setup') { console.log(connectionGuide(root, path.resolve(process.argv[1]))); return; }
    if (command === 'index') {
        const snapshot = await index.refresh();
        console.log(JSON.stringify({ revision: snapshot.revision, files: snapshot.files.length,
            parsed: snapshot.parsed, reused: snapshot.reused, skipped: snapshot.skipped }, null, 2));
        return;
    }
    if (command === 'session') {
        if (values.action === 'open') { console.log(JSON.stringify(await service.sessions.open(values.agent!))); return; }
        if (!values.session) { throw new Error('--session is required'); }
        if (values.action === 'reset') { console.log(JSON.stringify(await service.sessions.reset(values.session))); return; }
        if (values.action === 'ack' && values.receipt) { console.log(JSON.stringify(await service.sessions.acknowledge(values.session, values.receipt))); return; }
        throw new Error('session requires --action open|ack|reset (ack also requires --receipt)');
    }
    if (command === 'memory') {
        if (values.action === 'import-chats') {
            if (values.preview && values['publish-to']) { throw new Error('--preview and --publish-to are separate import modes'); }
            if (values['publish-to']) {
                const result = await publishChatNotes(values['publish-to'], await savedChatBatches(service));
                console.log(JSON.stringify({ ...result, workspace: values['publish-to'] }));
                return;
            }
            const history = await scanChatHistory(root);
            const report = values.preview
                ? { ...history.stats, candidates: history.batches.reduce((count, batch) => count + batch.notes.length, 0) }
                : await importChatHistory(service, history);
            console.log(JSON.stringify(report));
            return;
        }
        if (values.action === 'capture') {
            if (!values['input-file'] || values.input) { throw new Error('memory capture requires --input-file with a JSON array of reviewed project notes'); }
            const entries = captureSchema.parse(await readJson(path.resolve(values['input-file'])));
            const snapshot = await index.refresh();
            const sessionId = values.session ?? (await service.sessions.open(values.agent!)).sessionId;
            console.log(JSON.stringify({ sessionId, ...await service.memory.capture(entries, sessionId, snapshot) }));
            return;
        }
        if (values.action === 'delete' && values.id && values.revision && values.session) {
            console.log(JSON.stringify(await service.memory.remove(values.id, Number(values.revision), values.session))); return;
        }
        const snapshot = await index.refresh();
        if (values.action === 'put' && values.input && values.session) {
            console.log(JSON.stringify(await service.memory.put(JSON.parse(values.input), values.session, snapshot, values.id, values.revision ? Number(values.revision) : undefined))); return;
        }
        if (values.action === 'get' && values.id) { console.log(boundedText(JSON.stringify(await service.memory.get(values.id, snapshot)), Number(values.budget))); return; }
        if (values.action === 'search') {
            const records = await service.memory.search(values.query!, snapshot, values['include-stale']);
            console.log(boundedText(JSON.stringify(records.map(record => ({ freshness: service.memory.freshness(record, snapshot), trust: 'agent-authored reference', ...record }))), Number(values.budget)));
            return;
        }
        throw new Error('memory requires --action import-chats|capture|search|get|put|delete');
    }
    if (command === 'query') { console.log(await service.context(values.query, Number(values.budget), values.session)); return; }
    if (command === 'impact') {
        if (!values.path) { throw new Error('impact requires --path'); }
        console.log(await service.impact({ path: values.path, symbol: values.symbol,
            line: values.line === undefined ? undefined : Number(values.line), depth: values.depth === undefined ? undefined : Number(values.depth) },
            Number(values.budget), values.session));
        return;
    }
    if (command === 'brief') {
        if (!values.query?.trim()) { throw new Error('brief requires --query with the task or questions, one per line'); }
        const packet = await service.context('', Number(values.budget), values.session, {
            queries: values.query.split('\n').map(query => query.trim()).filter(Boolean), evidence: true, agent: values.agent
        });
        console.log(contextBrief(values.query, packet)); return;
    }
    if (command === 'source') {
        if (!values.path) { throw new Error('source requires --path'); }
        console.log(await service.source(values.path, Number(values.start), Number(values.end), Number(values.budget), values.session));
        return;
    }
    throw new Error('Usage: node dist/context-cli.js <index|query|brief|source|impact|session|memory|serve|setup> --root <project> [--query text] [--budget 1200] [--session UUID] [--path file]');
}

main().catch(error => { console.error(error instanceof Error ? error.message : error); process.exitCode = 1; });
