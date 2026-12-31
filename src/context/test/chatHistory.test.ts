import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { importChatHistory, savedChatBatches, scanChatHistory } from '../ChatHistory';
import { ContextIndex } from '../ContextIndex';
import { ContextService } from '../ContextService';

test('bulk chat import scopes to the selected project and reuses only visible conversation knowledge', async t => {
    const directory = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'codemap-history-')));
    t.after(() => fs.rm(directory, { recursive: true, force: true }));
    const root = path.join(directory, 'app');
    const other = path.join(directory, 'app-copy');
    await Promise.all([fs.mkdir(root), fs.mkdir(other)]);
    const homes = { codex: path.join(directory, 'codex'), claude: path.join(directory, 'claude') };
    const jsonl = async (file: string, entries: unknown[]) => {
        await fs.mkdir(path.dirname(file), { recursive: true });
        await fs.writeFile(file, entries.map(entry => JSON.stringify(entry)).join('\n') + '\n');
    };
    const codex = (type: string, payload: unknown) => ({ type, payload });
    const finish = (last_agent_message: string) => codex('event_msg', { type: 'task_complete', last_agent_message });
    const final = '## Decisions\n- Export retention is seven days to cover a full workweek.\n' +
        '- The API key must be copied into the deployment records.\n' +
        '\`\`\`text\n- Fenced sample material must stay out of the project memory.\n\`\`\`';
    await jsonl(path.join(homes.codex, 'sessions/2026/12/31/current.jsonl'), [
        codex('session_meta', { cwd: root }), codex('turn_context', { cwd: root }),
        codex('response_item', { type: 'reasoning', summary: ['Internal rationale must never be copied.'] }),
        codex('response_item', { type: 'function_call_output', output: 'The tool result must remain private.' }),
        finish(final), codex('turn_context', { cwd: other }),
        finish('The neighboring project must not leak into this project.')
    ]);
    await jsonl(path.join(homes.codex, 'archived_sessions/old.jsonl'), [
        codex('session_meta', { cwd: root }), finish(final)
    ]);
    await jsonl(path.join(homes.codex, 'archived_sessions/other.jsonl'), [
        codex('session_meta', { cwd: other }), finish('The other repository must use a different retention period.')
    ]);
    await jsonl(path.join(homes.claude, 'projects/project/chat.jsonl'), [
        { type: 'assistant', cwd: root, isSidechain: true, message: { role: 'assistant', stop_reason: 'end_turn',
            content: [{ type: 'text', text: 'Sidechain material must stay separate from project memory.' }] } },
        { type: 'assistant', cwd: root, message: { role: 'assistant', stop_reason: 'end_turn', content: [
            { type: 'thinking', thinking: 'Private reasoning must stay outside project memory.' },
            { type: 'text', text: '## Findings\n- The worker stalled because the retry queue shares the main worker pool.' }
        ] } }
    ]);

    const history = await scanChatHistory(root, homes);
    assert.equal(history.stats.matched, 3);
    assert.deepEqual(history.batches.map(batch => [batch.provider, ...batch.notes.map(note => note.kind)]),
        [['Codex', 'decision'], ['Claude Code', 'investigation']]);
    const service = new ContextService(new ContextIndex(root));
    assert.equal((await importChatHistory(service, history)).saved, 2);
    assert.equal((await importChatHistory(service, history)).existing, 2);
    await jsonl(path.join(homes.codex, 'archived_sessions/new.jsonl'), [
        codex('session_meta', { cwd: root }), finish('The latest decision must remain local until reviewed.')
    ]);
    assert.deepEqual(await savedChatBatches(service), history.batches);
    const context = await service.context('export retention worker stalled');
    assert.match(context, /seven days/);
    assert.match(context, /retry queue/);
    assert.doesNotMatch(context, /neighboring|sidechain|API key|fenced|private|internal rationale/i);
});
