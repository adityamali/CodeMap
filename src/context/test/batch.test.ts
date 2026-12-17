import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import * as path from 'node:path';
import * as os from 'node:os';
import { ContextService } from '../ContextService';
import { ContextIndex } from '../ContextIndex';
import { estimateTokens } from '../retrieve';

test('one call opens a session, batches discovery and returns literal source evidence with shared memory', async () => {
    const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'codemap-batch-')));
    try {
        await fs.writeFile(path.join(root, 'access.ts'), 'export function validateAccess(token: string) {\n if (!token) { throw new Error("Missing token"); }\n return token.length > 2;\n}\n');
        await fs.writeFile(path.join(root, 'cache.ts'), 'export function cacheResult(key: string) {\n return key.toLowerCase();\n}\n');
        const service = new ContextService(new ContextIndex(root));
        const firstText = await service.context('', 3000, undefined, { agent: 'codex', evidence: true, queries: ['validateAccess token', 'cacheResult key'] });
        const first = JSON.parse(firstText);
        assert.ok(first.sessionId && first.receipt);
        assert.match(first.items.join('\n'), /Missing token/);
        assert.match(first.items.join('\n'), /toLowerCase/);
        assert.ok(estimateTokens(firstText) <= 3000);
        await service.memory.put({ title: 'Access validation', kind: 'finding', body: 'Missing tokens throw an error.', sources: [{ path: 'access.ts', start: 1, end: 4 }] }, first.sessionId, await service.index.refresh());
        const reader = JSON.parse(await service.context('Access validation', 3000, undefined, { agent: 'claude', evidence: true }));
        assert.match(reader.items.join('\n'), /agent-authored by codex/);
        assert.match(reader.items.join('\n'), /2:  if \(!token\)/);
        assert.notEqual(reader.sessionId, first.sessionId);
        const ranges = [{ path: 'access.ts', start: 1, end: 4 }, { path: 'cache.ts', start: 1, end: 3 }];
        const batch = JSON.parse(await service.sources(ranges, 3000, reader.sessionId));
        assert.equal(batch.items.length, 2);
        await service.sessions.acknowledge(reader.sessionId, batch.receipt);
        assert.equal(JSON.parse(await service.sources(ranges, 3000, reader.sessionId)).items.length, 0);
        await assert.rejects(service.sources([...ranges, { path: '../outside.ts', start: 1, end: 1 }]), /not in the current index/);
        await fs.writeFile(path.join(root, 'access.ts'), 'export const changed = true;');
        const changed = JSON.parse(await service.context('Access validation', 3000, undefined, { evidence: true }));
        assert.doesNotMatch(changed.items.join('\n'), /Missing tokens throw/);
        assert.doesNotMatch(changed.items.join('\n'), /Missing token/);
    } finally { await fs.rm(root, { recursive: true, force: true }); }
});

test('a tight evidence packet reaches each batched query and preserves discovery alongside memory', async () => {
    const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'codemap-focused-')));
    try {
        const filler = Array.from({ length: 80 }, (_, i) => `export const unrelatedParcel${i} = 'unrelated filler';`).join('\n');
        await fs.writeFile(path.join(root, 'auth.ts'), filler + '\nexport function validateAccess(token: string) {\n return token === "access-secret";\n}\n');
        await fs.writeFile(path.join(root, 'cache.ts'), filler + '\nexport function cacheResult(key: string) {\n return key === "cache-secret";\n}\n');
        const service = new ContextService(new ContextIndex(root));
        const queries = ['validateAccess token', 'cacheResult key'];
        const first = await service.context('', 300, undefined, { evidence: true, queries });
        assert.ok(estimateTokens(first) <= 300);
        const evidence = JSON.parse(first).items.join('\n');
        assert.match(evidence, /81: export function validateAccess/);
        assert.match(evidence, /82:  return key === "cache-secret"/);
        assert.doesNotMatch(evidence, /unrelated filler/);

        const { sessionId } = await service.sessions.open('reader');
        await service.memory.put({
            title: 'validateAccess', kind: 'finding', body: 'Checks exact token text.',
            sources: [{ path: 'auth.ts', start: 81, end: 83 }]
        }, sessionId, await service.index.refresh());
        const next = await service.context('', 360, sessionId, { evidence: true, queries });
        assert.ok(estimateTokens(next) <= 360);
        assert.match(next, /Checks exact token text/);
        assert.match(next, /cache-secret/);
    } finally { await fs.rm(root, { recursive: true, force: true }); }
});

test('evidence returns a complete implementation and long memory citations instead of ranking template prose as code', async () => {
    const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'codemap-method-')));
    try {
        const lines = ['export class SourceStore {', ' readSource(path: string) {', '  const indexed = new Set<string>();',
            ...Array.from({ length: 48 }, (_, i) => `  indexed.add("entry${i}");`),
            '  if (!indexed.has(path)) throw new Error("Excluded source path");',
            '  const digest = path.length;', '  if (digest === 0) throw new Error("Source changed during retrieval");',
            '  return digest;', ' }', '}'];
        await fs.writeFile(path.join(root, 'SourceStore.ts'), lines.join('\n'));
        await fs.writeFile(path.join(root, 'sourceHelp.ts'), 'export function sourceHelp() { return `' +
            '\nsource path indexed excluded hash digest changed retrieval'.repeat(80) + '\n`; }');
        const service = new ContextService(new ContextIndex(root));
        const packet = JSON.parse(await service.context('', 6000, undefined,
            { agent: 'writer', evidence: true, queries: ['source path indexed excluded digest changed retrieval'] }));
        const evidence = packet.items.filter((item: string) => item.startsWith('SourceStore.ts:')).join('\n');
        assert.match(evidence, /readSource\(path/);
        assert.match(evidence, /return digest/);
        assert.match(evidence, /Excluded source path/);
        assert.ok(packet.items[0].startsWith('SourceStore.ts:'));
        await service.memory.put({ title: 'Storage validation', kind: 'finding', body: 'Validate paths and digest before returning source.',
            sources: [{ path: 'SourceStore.ts', start: 1, end: lines.length }] }, packet.sessionId, await service.index.refresh());
        const remembered = JSON.parse(await service.context('Storage validation', 6000, undefined, { evidence: true }));
        assert.match(remembered.items.join('\n'), /55:   return digest/);
    } finally { await fs.rm(root, { recursive: true, force: true }); }
});

test('evidence follows directly called named imports, including aliases, to verify delegated writes', async () => {
    const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'codemap-helper-')));
    try {
        await fs.writeFile(path.join(root, 'Counter.ts'), "import { writeOnce as persist } from './persist';\nimport { Journal } from './Journal';\nexport class Counter {\n constructor(private journal: Journal) {}\n async increment(revision: number) {\n  await persist(revision);\n  this.journal.record(revision);\n  return revision + 1;\n }\n}\n");
        await fs.writeFile(path.join(root, 'persist.ts'), "import { promises as fs } from 'node:fs';\nexport async function writeOnce(revision: number) {\n await fs.link('temporary', String(revision));\n}\n");
        await fs.writeFile(path.join(root, 'Journal.ts'), 'export class Journal {\n record(revision: number) {\n  return `recorded-${revision}`;\n }\n}\n');
        const service = new ContextService(new ContextIndex(root));
        const packet = JSON.parse(await service.context('Counter increment revision', 6000, undefined, { evidence: true }));
        assert.match(packet.items.join('\n'), /persist.ts:2-4/);
        assert.match(packet.items.join('\n'), /fs.link/);
        assert.match(packet.items.join('\n'), /recorded-/);
    } finally { await fs.rm(root, { recursive: true, force: true }); }
});

test('helper evidence stays bound to its import module when dependencies export the same name', async () => {
    const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'codemap-import-target-')));
    try {
        await fs.writeFile(path.join(root, 'Controller.ts'), "import { validate as check } from './auth';\nimport { other } from './fake';\nexport class Controller {\n authorize(token: string) { return check(token); }\n}\n");
        await fs.writeFile(path.join(root, 'auth.ts'), 'export function validate(token: string) { return token === "correct-helper"; }\n');
        await fs.writeFile(path.join(root, 'fake.ts'), 'export const other = true;\nexport function validate(token: string) { return "wrong-helper"; }\n');
        const service = new ContextService(new ContextIndex(root));
        const direct = await service.context('Controller authorize', 6000, undefined, { evidence: true });
        assert.match(direct, /correct-helper/);
        assert.doesNotMatch(direct, /wrong-helper/);
        await fs.writeFile(path.join(root, 'real.ts'), 'export function validate(token: string) { return token === "real-helper"; }\n');
        await fs.writeFile(path.join(root, 'auth.ts'), 'export { validate } from "./real";\n');
        const reexport = await service.context('Controller authorize', 6000, undefined, { evidence: true });
        assert.doesNotMatch(reexport, /wrong-helper/);
    } finally { await fs.rm(root, { recursive: true, force: true }); }
});

test('memory citations longer than 200 lines are delivered in bounded source ranges', async () => {
    const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'codemap-long-citation-')));
    try {
        await fs.writeFile(path.join(root, 'auth.ts'), Array.from({ length: 250 }, (_, i) => `// Citation line ${i + 1}`).join('\n'));
        const service = new ContextService(new ContextIndex(root));
        const { sessionId } = await service.sessions.open('writer');
        await service.memory.put({ title: 'Token validation', body: 'Check the complete citation.', kind: 'finding',
            sources: [{ path: 'auth.ts', start: 1, end: 250 }] }, sessionId, await service.index.refresh());
        const packet = await service.context('Token validation', 8000, sessionId, { evidence: true });
        assert.ok(estimateTokens(packet) <= 8000);
        const response = JSON.parse(packet);
        assert.match(response.items.join('\n'), /auth.ts:1-200/);
        assert.match(response.items.join('\n'), /auth.ts:201-250/);
        assert.match(response.items.join('\n'), /250: \/\/ Citation line 250/);
        await service.sessions.acknowledge(sessionId, response.receipt);
        assert.deepEqual(JSON.parse(await service.context('Token validation', 8000, sessionId, { evidence: true })).items, []);
    } finally { await fs.rm(root, { recursive: true, force: true }); }
});


test('secondary evidence includes imported confirmation logic instead of requiring another retrieval', async () => {
    const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'codemap-secondary-helper-')));
    try {
        await fs.writeFile(path.join(root, 'voice.ts'), "import { decide } from './confirmation';\nexport function voiceReview() { return 'voice action review'; }\nexport function voiceDispatch(message: string) { return decide(message); }\n");
        await fs.writeFile(path.join(root, 'confirmation.ts'), "export function decide(message: string) { return /^(approve)$/.test(message); }\n");
        const service = new ContextService(new ContextIndex(root));
        const packet = JSON.parse(await service.context('voice action review', 3000, undefined, { evidence: true }));
        assert.match(packet.items.join('\n'), /voiceReview/);
        assert.match(packet.items.join('\n'), /voiceDispatch/);
        assert.match(packet.items.join('\n'), /confirmation.ts:1-1/);
        assert.ok(packet.items.join('\n').includes('return /^(approve)$/.test(message)'));
    } finally { await fs.rm(root, { recursive: true, force: true }); }
});


test('merging adjacent evidence keeps the first query ahead of later queries', async () => {
    const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'codemap-order-')));
    try {
        await fs.writeFile(path.join(root, 'auth.ts'), "export function validateAccess(token: string) { return token.length > 2; }\nexport function accessDetails() { return 'access'; }\n");
        await fs.writeFile(path.join(root, 'cache.ts'), "export function cacheResult(key: string) { return key.toLowerCase(); }\n");
        const packet = JSON.parse(await new ContextService(new ContextIndex(root)).context('', 3000, undefined,
            { evidence: true, queries: ['validateAccess token', 'cacheResult key'] }));
        assert.ok(packet.items[0].startsWith('auth.ts:'), packet.items.join('\n'));
        assert.match(packet.items[0], /accessDetails/);
    } finally { await fs.rm(root, { recursive: true, force: true }); }
});

test('matching function names outrank generic platform filenames', async () => {
    const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'codemap-names-')));
    try {
        await fs.mkdir(path.join(root, 'platform'));
        for (let i = 0; i < 12; i++) {
            await fs.writeFile(path.join(root, 'platform', `token-policy-${i}.ts`), "export function configurePlatform() { return true; }\n");
        }
        await fs.writeFile(path.join(root, 'rules.ts'), "export function tokenPolicy(token: string) { return token.length > 3; }\n");
        const service = new ContextService(new ContextIndex(root));
        const packet = JSON.parse(await service.context('platform token policy', 1200, undefined, { evidence: true }));
        assert.ok(packet.items[0].startsWith('rules.ts:'), packet.items.join('\n'));
        assert.match(packet.items[0], /token.length > 3/);
    } finally { await fs.rm(root, { recursive: true, force: true }); }
});


test('exact environment identifiers outrank incidental database filename matches', async () => {
    const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'codemap-exact-env-')));
    try {
        await fs.writeFile(path.join(root, 'factory.ts'), "export function createService(value = process.env.SERVICE_BACKEND) { return value ? 'remote' : 'local'; }\n");
        await fs.writeFile(path.join(root, 'backend-service.ts'), "export function backendService() { return 'unrelated'; }\n");
        const service = new ContextService(new ContextIndex(root));
        const packet = JSON.parse(await service.context('backend service SERVICE_BACKEND', 1200, undefined, { evidence: true }));
        assert.ok(packet.items[0].startsWith('factory.ts:'), packet.items.join('\n'));
        assert.match(packet.items[0], /process.env.SERVICE_BACKEND/);
    } finally { await fs.rm(root, { recursive: true, force: true }); }
});
