import * as path from 'node:path';
import { parseArgs } from 'node:util';
import { ContextIndex } from './ContextIndex';
import { boundedText } from './retrieve';
import { ContextService } from './ContextService';
import { connectionGuide } from './connections';
import { serve } from './server';
import { contextBrief } from './brief';

async function main(): Promise<void> {
    const { values, positionals } = parseArgs({ options: {
        root: { type: 'string', default: '.' }, query: { type: 'string', default: '' },
        budget: { type: 'string', default: '1200' }, path: { type: 'string' },
        symbol: { type: 'string' }, line: { type: 'string' }, depth: { type: 'string' },
        start: { type: 'string', default: '1' }, end: { type: 'string', default: '80' },
        session: { type: 'string' }, agent: { type: 'string', default: 'cli' }, compact: { type: 'boolean', default: false },
        action: { type: 'string' }, receipt: { type: 'string' }, 'ack-receipt': { type: 'string' }, input: { type: 'string' },
        id: { type: 'string' }, revision: { type: 'string' }, 'include-stale': { type: 'boolean', default: false }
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
        throw new Error('memory requires --action search|get|put|delete and the corresponding --id, --session, --revision, --input JSON');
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
