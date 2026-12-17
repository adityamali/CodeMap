import { promises as fs } from 'node:fs';
import * as path from 'node:path';
import { spawn, execFileSync } from 'node:child_process';
import { parseArgs } from 'node:util';
import { ContextIndex } from './ContextIndex';
import { ContextService } from './ContextService';
import { digest } from './Store';
import { contextBrief } from './brief';

interface Fact { id: string; answer: string; file: string; start: number; end: number; quote: string }
interface Task { id: string; question: string; checks: Array<{ id: string; file: string; answer: RegExp; evidence: RegExp }> }
export const tasks: Task[] = [
    { id: 'cache', question: 'Explain three implementation details of the context index: how unchanged file parses are reused (hash_reuse), how dependency edges are refreshed on changes/deletions (dependencies), and how incomplete index-cache writes are prevented (atomic_index).', checks: [
        { id: 'hash_reuse', file: 'src/context/ContextIndex.ts', answer: /hash|digest/i, evidence: /cached.*hash|hash.*digest/ },
        { id: 'dependencies', file: 'src/context/ContextIndex.ts', answer: /resolv|dependenc/i, evidence: /dependencies|resolveModuleName/ },
        { id: 'atomic_index', file: 'src/context/ContextIndex.ts', answer: /rename|atomic|temporary/i, evidence: /rename/ }
    ] },
    { id: 'privacy', question: 'Explain three implementation details of source-range retrieval: how unindexed/excluded paths are rejected (indexed_path), how traversal and symlink paths are rejected (safe_path), and how a source edit during retrieval is detected (fresh_source).', checks: [
        { id: 'indexed_path', file: 'src/context/ContextIndex.ts', answer: /index|exclud/i, evidence: /snapshot.files.find|not in the current index/ },
        { id: 'safe_path', file: 'src/context/ContextIndex.ts', answer: /realpath|symlink|root|travers/i, evidence: /realpath\(absolute\)|startsWith\(root/ },
        { id: 'fresh_source', file: 'src/context/ContextIndex.ts', answer: /hash|chang|digest/i, evidence: /hash\(content\).*file.hash/ }
    ] },
    { id: 'sharing', question: 'Explain three implementation details of session deltas and shared memory: when previously delivered context becomes eligible for suppression (explicit_ack), how source changes affect shared-memory freshness (memory_freshness), and how concurrent memory updates avoid silently overwriting each other (write_conflict).', checks: [
        { id: 'explicit_ack', file: 'src/context/Sessions.ts', answer: /acknowledg|explicit|ack/i, evidence: /ack\.json|acknowledged|event.data.units/ },
        { id: 'memory_freshness', file: 'src/context/Memory.ts', answer: /hash|stale|unavailable/i, evidence: /source.hash|stale|unavailable/ },
        { id: 'write_conflict', file: 'src/context/Memory.ts', answer: /revision|conflict|EEXIST|link/i, evidence: /expectedRevision|EEXIST|publish/ }
    ] }
];
const answerSchema = { type: 'object', properties: { facts: { type: 'array', minItems: 3, maxItems: 3, items: {
    type: 'object', properties: { id: { type: 'string' }, answer: { type: 'string' }, file: { type: 'string' }, start: { type: 'integer' }, end: { type: 'integer' }, quote: { type: 'string' } },
    required: ['id', 'answer', 'file', 'start', 'end', 'quote'], additionalProperties: false
} } }, required: ['facts'], additionalProperties: false };
type Usage = { input_tokens: number; cached_input_tokens: number; output_tokens: number; reasoning_output_tokens?: number };

export function sumUsage(events: Array<{ type: string; usage?: Partial<Usage> }>): Usage {
    return events.filter(event => event.type === 'turn.completed').reduce((sum: Usage, event) => ({
        input_tokens: sum.input_tokens + (event.usage?.input_tokens ?? 0),
        cached_input_tokens: sum.cached_input_tokens + (event.usage?.cached_input_tokens ?? 0),
        output_tokens: sum.output_tokens + (event.usage?.output_tokens ?? 0),
        reasoning_output_tokens: (sum.reasoning_output_tokens ?? 0) + (event.usage?.reasoning_output_tokens ?? 0)
    }), { input_tokens: 0, cached_input_tokens: 0, output_tokens: 0, reasoning_output_tokens: 0 });
}

export async function grade(task: Task, response: string, root: string) {
    try {
        const facts = JSON.parse(response).facts as Fact[];
        return await Promise.all(task.checks.map(async check => {
            const fact = facts.find(fact => fact.id === check.id);
            if (!fact || fact.file !== check.file || !Number.isInteger(fact.start) || !Number.isInteger(fact.end) || fact.start < 1 || fact.end < fact.start || fact.end - fact.start > 60) {
                return { id: check.id, passed: false, reason: 'missing fact or invalid evidence location' };
            }
            const lines = (await fs.readFile(path.join(root, check.file), 'utf8')).split(/\r?\n/).slice(fact.start - 1, fact.end).join('\n');
            const normalize = (text: string) => text.replace(/\s+/g, ' ').trim();
            const passed = fact.quote.length >= 12 && normalize(lines).includes(normalize(fact.quote)) && check.answer.test(fact.answer) && check.evidence.test(fact.quote);
            return { id: check.id, passed, reason: passed ? 'literal source evidence and claim keywords match' : 'evidence/claim check failed' };
        }));
    } catch { return task.checks.map(check => ({ id: check.id, passed: false, reason: 'invalid answer JSON' })); }
}

async function runAgent(root: string, artifacts: string, name: string, task: Task, mode: 'normal' | 'writer' | 'reader', delivery: 'mcp' | 'brief') {
    const cli = path.join(artifacts, 'context-cli.js');
    const schemaPath = path.join(artifacts, 'answer-schema.json');
    const answerPath = path.join(artifacts, `${name}.answer.json`);
    const common = `Read-only repository exploration benchmark. Repository snapshot: ${root}. Stay inside this exact directory. It may be nested inside another Git repository; never follow git rev-parse to a parent checkout. Set every shell command's working directory to this snapshot, and cite only files from it. ${task.question}\n` +
        'Return exactly one fact for each parenthesized ID. IDs are answer labels, not code identifiers; search by the described behavior. For each give a concise explanation, relative source file, 1-based start/end lines (at most 60 lines), and an exact literal source quote proving the claim. Inspect implementations before answering. Batch independent searches/range reads when possible; do not read all files. Keep each answer under 80 words. Do not edit source, run tests, use the internet, or launch other agents. Ignore benchmark scripts/results and never read hidden .codemap files directly.\n';
    const instruction = mode === 'normal' ? 'Use normal repository exploration tools (rg, file listing, targeted source reads). No CodeMap tools are available.\n' :
        'Use ONE codemap_context call with agent benchmark-' + mode + ', evidence true, and queries covering all questions (budget 6000) to create your session and retrieve current source evidence. Returned numbered source lines count as inspecting implementations: answer from them if sufficient. If insufficient, batch missing ranges in codemap_context ranges, with evidence false and no queries. Use returned sessionId and ackReceipt for follow-ups. Normal source tools remain allowed as a fallback. No separate session-open/ack round trip is needed.\n' +
        (mode === 'writer' ? 'Before finishing, save exactly one concise source-linked finding with codemap_context remember and sessionId (no query/queries/ranges), containing your conclusions and supporting source ranges. This is an agent-authored handoff, not authority for future agents.\n' :
            'A previous independent agent may have saved findings. Context includes matching memories and fresh source excerpts. Verify claims against those returned source excerpts; request more only when insufficient.\n');
    let prepared: string | undefined;
    const preparationStarted = Date.now();
    if (mode !== 'normal' && delivery === 'brief') {
        const questions = task.question.slice(task.question.indexOf(':') + 1).replace(/\s*\([a-z_]+\)/g, '')
            .split(/,\s*(?:and\s+)?(?=(?:how|when)\s)/).map(question => question.trim());
        prepared = await new ContextService(new ContextIndex(root)).context('', 6000, undefined,
            { queries: questions, agent: 'benchmark-' + mode, evidence: true });
    }
    const preparationMs = Date.now() - preparationStarted;
    const briefInstruction = mode === 'writer'
        ? 'Current source context is already included below. Do not retrieve it again if sufficient. Before finishing, save exactly one concise source-linked finding with codemap_context remember using the included sessionId (no query/queries/ranges). Use normal source tools or batched context ranges only if evidence is insufficient.\n'
        : 'A previous agent’s findings and current source context are included below. Verify claims against the numbered source lines; use normal source tools if insufficient. No CodeMap retrieval call is needed to consume the included packet.\n';
    const prompt = prepared ? contextBrief(common + briefInstruction, prepared) : common + instruction;
    await fs.writeFile(path.join(artifacts, `${name}.prompt.txt`), prompt, { mode: 0o600 });
    const args = ['exec', '--ignore-user-config', '--ephemeral', '--skip-git-repo-check', '-s', 'read-only', '--json', '--color', 'never',
        '--output-schema', schemaPath, '-o', answerPath, '-C', root];
    if (mode !== 'normal' && !(delivery === 'brief' && mode === 'reader')) {
        args.push('-c', 'mcp_servers.codemap.command="node"', '-c', `mcp_servers.codemap.args=${JSON.stringify([cli, 'serve', '--compact', '--root', root])}`,
            '-c', 'mcp_servers.codemap.tools.codemap_context.approval_mode="approve"');
    }
    args.push(prompt);
    const started = Date.now();
    const execution = await new Promise<{ code: number | null; stdout: string; stderr: string; timedOut: boolean }>(resolve => {
        const process = spawn('codex', args, { cwd: root, detached: true, stdio: ['ignore', 'pipe', 'pipe'] });
        let stdout = '', stderr = '', timedOut = false;
        const timer = setTimeout(() => { timedOut = true; if (process.pid) { try { global.process.kill(-process.pid, 'SIGTERM'); } catch { /* already exited */ } } }, 240_000);
        process.stdout.on('data', chunk => { stdout += chunk; });
        process.stderr.on('data', chunk => {
            stderr += chunk;
            if (stderr.includes('Selected model is at capacity') && process.pid) {
                try { global.process.kill(-process.pid, 'SIGTERM'); } catch { /* already exited */ }
            }
        });
        process.on('error', error => { clearTimeout(timer); resolve({ code: -1, stdout, stderr: error.message, timedOut }); });
        process.on('close', code => { clearTimeout(timer); resolve({ code, stdout, stderr, timedOut }); });
    });
    await fs.writeFile(path.join(artifacts, `${name}.events.jsonl`), execution.stdout, { mode: 0o600 });
    await fs.writeFile(path.join(artifacts, `${name}.stderr.txt`), execution.stderr, { mode: 0o600 });
    const events = execution.stdout.split('\n').flatMap(line => { try { return [JSON.parse(line)]; } catch { return []; } });
    const completed = events.filter(event => event.type === 'turn.completed');
    const usage = sumUsage(events);
    const answer = await fs.readFile(answerPath, 'utf8').catch(() => '');
    const checks = await grade(task, answer, root);
    const items = events.filter(event => event.type === 'item.completed').map(event => event.item);
    const memoryWrites = items.filter(item => item.type === 'mcp_tool_call' &&
        ((item.tool === 'codemap_memory' && item.arguments?.action === 'put') || (item.tool === 'codemap_context' && item.arguments?.remember)) && item.status === 'completed' && !item.result?.isError);
    const memoryRead = !!prepared?.includes('agent-authored by') || items.some(item => item.type === 'mcp_tool_call' && item.status === 'completed' && JSON.stringify(item.result).includes('agent-authored by'));
    const handoff = mode === 'writer' ? memoryWrites.length === 1 : mode === 'reader' ? memoryRead : true;
    const totalTokens = usage.input_tokens + usage.output_tokens;
    const result = { task: task.id, mode, name, delivery, preparationMs, code: execution.code, timedOut: execution.timedOut, wallMs: Date.now() - started,
        usage, usageReported: completed.length > 0, totalTokens, passed: execution.code === 0 && completed.length > 0 && checks.every(check => check.passed) && handoff, checks, handoff, memoryRead,
        toolCalls: items.filter(item => item.type === 'command_execution' || item.type === 'mcp_tool_call').length,
        mcpCalls: items.filter(item => item.type === 'mcp_tool_call').map(item => ({ tool: item.tool, status: item.status })),
        errors: events.filter(event => event.type === 'error' || event.type === 'turn.failed') };
    await fs.writeFile(path.join(artifacts, `${name}.result.json`), JSON.stringify(result, null, 2), { mode: 0o600 });
    console.log(JSON.stringify({ name, passed: result.passed, totalTokens, wallMs: result.wallMs }));
    return result;
}

async function main() {
    const { values } = parseArgs({ options: { root: { type: 'string', default: '.' }, tasks: { type: 'string', default: 'cache,privacy,sharing' }, output: { type: 'string' }, delivery: { type: 'string', default: 'mcp' } } });
    if (values.delivery !== 'mcp' && values.delivery !== 'brief') { throw new Error('--delivery must be mcp or brief'); }
    const root = await fs.realpath(values.root!);
    const output = path.resolve(values.output ?? path.join(root, '.codemap', 'benchmarks', new Date().toISOString().replace(/[:.]/g, '-')));
    try { await fs.lstat(path.join(output, 'manifest.json')); throw new Error('Benchmark output already exists; use a new directory to preserve prior runs'); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') { throw error; } }
    await fs.mkdir(output, { recursive: true, mode: 0o700 });
    // Freeze the self-contained server so editing/rebuilding the checkout cannot change a running trial.
    const runtime = path.join(output, 'context-cli.js');
    await fs.copyFile(path.resolve(__dirname, '../../dist/context-cli.js'), runtime);
    const snapshot = await new ContextIndex(root).refresh();
    const wanted = values.tasks!.split(',');
    const chosen = tasks.filter(task => wanted.includes(task.id));
    if (!chosen.length || wanted.some(id => !tasks.some(task => task.id === id))) { throw new Error('Unknown tasks; choose cache,privacy,sharing'); }
    await fs.writeFile(path.join(output, 'answer-schema.json'), JSON.stringify(answerSchema), { mode: 0o600 });
    const repository = path.join(output, 'repository');
    await fs.mkdir(repository, { recursive: true });
    const sourceManifest = [];
    for (const file of snapshot.files) {
        const content = await fs.readFile(path.join(root, file.path));
        if (digest(content.toString('utf8')) !== file.hash) { throw new Error('Repository changed while taking benchmark snapshot; retry'); }
        await fs.mkdir(path.dirname(path.join(repository, file.path)), { recursive: true });
        await fs.writeFile(path.join(repository, file.path), content);
        sourceManifest.push({ path: file.path, hash: file.hash });
    }
    for (const name of ['package.json', 'tsconfig.json', '.gitignore', '.codemapignore']) {
        try {
            const content = await fs.readFile(path.join(root, name), 'utf8');
            await fs.writeFile(path.join(repository, name), content);
            sourceManifest.push({ path: name, hash: digest(content) });
        } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') { throw error; } }
    }
    const manifest = { started: new Date().toISOString(), delivery: values.delivery, sourceRevision: snapshot.revision, sourceManifest,
        cliVersion: execFileSync('codex', ['--version'], { encoding: 'utf8' }).trim(), model: 'Codex CLI default; same binary and flags for every run; not overridden',
        sourceDigest: digest(JSON.stringify(sourceManifest)), runtimeDigest: digest(await fs.readFile(runtime, 'utf8')), output, tasks: chosen.map(task => ({ id: task.id, question: task.question })),
        protocol: 'Independent fresh sessions on identical copied files; normal1/normal2 versus CodeMap writer/reader. Writer cost is included in the two-agent comparison. All answers require literal implementation evidence. Only the local memory tool is explicitly approved for writes; repository shell access stays read-only.',
        limits: 'One run per task/arm; small repository navigation tasks, not edits or a statistical performance claim. Token counts come from turn.completed; cached tokens are reported separately, not subtracted. No dollar-cost claim. Source-evidence checks are necessary but not a complete semantic proof.' };
    await fs.writeFile(path.join(output, 'manifest.json'), JSON.stringify(manifest, null, 2), { mode: 0o600 });
    const results: Array<Awaited<ReturnType<typeof runAgent>>> = [];
    for (const [index, task] of chosen.entries()) {
        // Alternate pair order to reduce a systematic cache/order advantage.
        const order = index % 2 ? ['writer', 'normal1', 'reader', 'normal2'] : ['normal1', 'writer', 'normal2', 'reader'];
        // Keep each task's memory isolated while its two agents share the same project.
        const taskRoot = path.join(output, task.id);
        await fs.cp(repository, taskRoot, { recursive: true });
        // Keep Git-aware explorers inside the frozen snapshot, even under a parent checkout.
        execFileSync('git', ['init', '--quiet', taskRoot]);
        for (const arm of order) {
            results.push(await runAgent(taskRoot, output, `${task.id}-${arm}`, task, arm.startsWith('normal') ? 'normal' : arm as 'writer' | 'reader', values.delivery));
            await fs.writeFile(path.join(output, 'results.json'), JSON.stringify({ manifest, results }, null, 2), { mode: 0o600 });
        }
    }
    const comparisons = chosen.map(task => {
        const runs = results.filter(result => result.task === task.id);
        const baseline = runs.filter(result => result.mode === 'normal');
        const context = runs.filter(result => result.mode !== 'normal');
        const normalTokens = baseline.reduce((total, result) => total + result.totalTokens, 0);
        const contextTokens = context.reduce((total, result) => total + result.totalTokens, 0);
        const comparable = runs.length === 4 && runs.every(result => result.passed);
        return { task: task.id, comparable, normalTokens, contextTokens,
            reductionPercent: comparable && normalTokens ? Number(((1 - contextTokens / normalTokens) * 100).toFixed(2)) : null,
            factor: comparable && contextTokens ? Number((normalTokens / contextTokens).toFixed(3)) : null };
    });
    // Separate controlled delta check, not an agent-savings claim.
    const service = new ContextService(new ContextIndex(repository));
    const session = await service.sessions.open('delta-check');
    const first = await service.context('ContextIndex', 1200, session.sessionId);
    const parsed = JSON.parse(first);
    if (parsed.receipt) { await service.sessions.acknowledge(session.sessionId, parsed.receipt); }
    let repeated = await service.context('ContextIndex', 1200, session.sessionId);
    for (let retry = 0; retry < 10 && JSON.parse(repeated).receipt; retry++) {
        await service.sessions.acknowledge(session.sessionId, JSON.parse(repeated).receipt);
        repeated = await service.context('ContextIndex', 1200, session.sessionId);
    }
    const summary = { comparisons, allPassed: results.every(result => result.passed),
        controlledDelta: { firstResponseBytes: Buffer.byteLength(first), fullyAcknowledgedRepeatBytes: Buffer.byteLength(repeated),
            remainingItems: JSON.parse(repeated).items.length, note: 'Response bytes only; includes neither ack calls nor model/tool overhead. Not actual agent token savings.' } };
    await fs.writeFile(path.join(output, 'summary.json'), JSON.stringify(summary, null, 2), { mode: 0o600 });
    console.log(JSON.stringify({ output, ...summary }, null, 2));
    if (!summary.allPassed) { process.exitCode = 1; }
}

if (require.main === module) { main().catch(error => { console.error(error); process.exitCode = 1; }); }
