import { constants, promises as fs } from 'node:fs';
import { homedir } from 'node:os';
import * as path from 'node:path';
import { createInterface } from 'node:readline';
import type { z } from 'zod';
import { captureId, type memoryInputSchema } from './Memory';
import type { ContextService } from './ContextService';

type Note = z.input<typeof memoryInputSchema>;
type Provider = 'Codex' | 'Claude Code';
export interface ChatBatch { provider: Provider; notes: Note[] }
interface ChatRecord {
    type?: string; cwd?: string; isMeta?: boolean; isSidechain?: boolean; parent_thread_id?: string; error?: unknown;
    role?: string; phase?: string; source?: unknown; last_agent_message?: unknown;
    content?: unknown; stop_reason?: string; message?: unknown; payload?: unknown;
}

const maxTranscriptBytes = 64 * 1024 * 1024;
const categories: Array<[Note['kind'], RegExp]> = [
    ['decision', /\b(decisions?|tradeoffs?|chose|opted|agreed|settled on|will use)\b/i],
    ['requirement', /\b(requirements?|constraints?|must|always|needs? to|should support)\b/i],
    ['investigation', /\b(root cause|findings?|because|failed approach|ruled out|observed|confirmed|learned)\b/i],
    ['workflow', /\b(workflows?|runbook|verification steps?|reproduce|workaround|procedure)\b/i],
    ['open-question', /\b(open questions?|unresolved|follow[- ]up|blockers?)\b/i]
];
const sensitive = /-----BEGIN|\b(?:authorization|bearer|password|passphrase|client[ _-]?secret|api[ _-]?key|access[ _-]?token|refresh[ _-]?token)\b|\b(?:sk-[\w-]{8,}|gh[pousr]_[\w-]{8,}|cma_[\w-]{8,}|AKIA[A-Z0-9]{16})\b|:\/\/[^\s/]+@/i;

function object(value: unknown): ChatRecord {
    return value && typeof value === 'object' ? value : {};
}

function visibleText(content: unknown): string {
    if (typeof content === 'string') { return content; }
    if (!Array.isArray(content)) { return ''; }
    return content.filter(block => block && ['text', 'output_text', 'input_text'].includes(block.type) && typeof block.text === 'string')
        .map(block => block.text).join('\n');
}

function extract(text: string, user: boolean, notes: Map<string, Note>) {
    if (/^\s*(?:<|#+\s*AGENTS\.md\b|\[?(?:system|developer|environment)\b)/i.test(text)) { return; }
    let section: Note['kind'] | undefined;
    let fence = '';
    for (const line of text.split('\n')) {
        const marker = /^\s*(`{3,}|~{3,})/.exec(line)?.[1];
        if (marker) {
            if (!fence) { fence = marker[0]; }
            else if (fence === marker[0]) { fence = ''; }
            continue;
        }
        if (fence || /^\s*>/.test(line)) { continue; }
        const label = /^\s*(?:#{1,6}\s+(.+?)\s*#*|\*\*([^*]+?)\*\*:?)[\s]*$/.exec(line);
        if (label) {
            const heading = (label[1] ?? label[2]).trim();
            section = categories.find(([, pattern]) => pattern.test(heading))?.[0];
            continue;
        }
        const body = line.trim().replace(/^(?:[-*+]\s+|\d+[.)]\s+)/, '').trim();
        if (body.length < 35 || body.length > 700 || sensitive.test(body) || /^(?:<|\{|`{1,3}\s|\?)/.test(body)) { continue; }
        const kind = section ?? categories.find(([, pattern]) => pattern.test(body))?.[0];
        if (!kind || (user && kind !== 'decision' && kind !== 'requirement')) { continue; }
        const firstSentence = body.replace(/[*`]/g, '').split(/(?<=[.!?])\s/)[0];
        const title = firstSentence.length > 115 ? firstSentence.slice(0, 115).replace(/\s+\S*$/, '') + '…' : firstSentence;
        if (!notes.has(body)) { notes.set(body, { title, body, kind }); }
    }
}

async function* transcripts(directory: string, depth: number): AsyncGenerator<string> {
    let entries;
    try {
        if (!(await fs.lstat(directory)).isDirectory()) { return; }
        entries = await fs.readdir(directory, { withFileTypes: true });
    } catch (error) {
        if (['ENOENT', 'ENOTDIR'].includes((error as NodeJS.ErrnoException).code ?? '')) { return; }
        throw error;
    }
    for (const entry of entries) {
        const file = path.join(directory, entry.name);
        if (entry.isDirectory() && depth) { yield* transcripts(file, depth - 1); }
        if (entry.isFile() && entry.name.endsWith('.jsonl')) { yield file; }
    }
}

export async function scanChatHistory(root: string, homes = {
    codex: process.env.CODEX_HOME || path.join(homedir(), '.codex'),
    claude: process.env.CLAUDE_CONFIG_DIR || path.join(homedir(), '.claude')
}) {
    const project = await fs.realpath(root);
    const directories = new Map<string, boolean>();
    async function inProject(cwd: unknown) {
        if (typeof cwd !== 'string' || !path.isAbsolute(cwd)) { return false; }
        if (!directories.has(cwd)) { directories.set(cwd, await fs.realpath(cwd).then(resolved => resolved === project, () => false)); }
        return directories.get(cwd);
    }
    const batches: ChatBatch[] = [];
    const stats = { matched: 0, skipped: 0 };
    const unique = new Set<string>();
    const locations: Array<[Provider, string, number]> = [
        ['Codex', path.join(homes.codex, 'sessions'), 3],
        ['Codex', path.join(homes.codex, 'archived_sessions'), 0],
        ['Claude Code', path.join(homes.claude, 'projects'), 1]
    ];
    for (const [provider, directory, depth] of locations) {
        for await (const file of transcripts(directory, depth)) {
            const handle = await fs.open(file, constants.O_RDONLY | constants.O_NOFOLLOW).catch(error => {
                if (!['ENOENT', 'ELOOP'].includes(error.code)) { throw error; }
            });
            if (!handle) { continue; }
            try {
                const stat = await handle.stat();
                if (!stat.isFile() || stat.size > maxTranscriptBytes) { stats.skipped++; continue; }
                if (!stat.size) { continue; }
                const input = handle.createReadStream({ end: stat.size - 1, autoClose: false });
                const lines = createInterface({ input, crlfDelay: Infinity });
                const notes = new Map<string, Note>();
                let matched = false, active = false, completed = false;
                let finalText = '';
                try {
                    for await (const line of lines) {
                        if (line.length > 1024 * 1024) { continue; }
                        let record;
                        try { record = object(JSON.parse(line)); } catch { continue; }
                        if (provider === 'Codex') {
                            const payload = object(record.payload);
                            if (record.type === 'session_meta') {
                                const source = object(payload.source);
                                if (payload.parent_thread_id || 'subagent' in source || !await inProject(payload.cwd)) { break; }
                                active = matched = true;
                            } else if (record.type === 'turn_context') {
                                active = matched && !!await inProject(payload.cwd);
                                completed = false;
                                finalText = '';
                            } else if (active && record.type === 'response_item' && payload.type === 'message') {
                                if (payload.role === 'assistant' && payload.phase === 'final_answer') { finalText = visibleText(payload.content); }
                                if (payload.role === 'user') { extract(visibleText(payload.content), true, notes); }
                            } else if (active && record.type === 'event_msg' && payload.type === 'task_complete' && !completed && !payload.error) {
                                const text = typeof payload.last_agent_message === 'string' ? payload.last_agent_message : finalText;
                                extract(text, false, notes);
                                completed = true;
                            }
                        } else {
                            if (record.isMeta || record.isSidechain || !['assistant', 'user'].includes(record.type ?? '') || !await inProject(record.cwd)) { continue; }
                            const message = object(record.message);
                            matched = true;
                            if (record.type === 'user' && message.role === 'user') { extract(visibleText(message.content), true, notes); }
                            if (record.type === 'assistant' && message.role === 'assistant' && !record.error &&
                                ['end_turn', 'stop_sequence'].includes(message.stop_reason ?? '')) {
                                extract(visibleText(message.content), false, notes);
                            }
                        }
                    }
                } finally { lines.close(); input.destroy(); }
                if (matched) { stats.matched++; }
                const newNotes = [...notes.values()].filter(note => {
                    if (unique.has(note.body)) { return false; }
                    unique.add(note.body);
                    return true;
                });
                for (let start = 0; start < newNotes.length; start += 8) {
                    batches.push({ provider, notes: newNotes.slice(start, start + 8) });
                }
            } finally { await handle.close(); }
        }
    }
    return { batches, stats };
}

export async function importChatHistory(service: ContextService, { batches, stats }: Awaited<ReturnType<typeof scanChatHistory>>) {
    const snapshot = await service.index.refresh();
    const sessions = new Map<Provider, string>();
    let saved = 0, existing = 0;
    for (const { provider, notes } of batches) {
        let sessionId = sessions.get(provider);
        if (!sessionId) {
            sessionId = (await service.sessions.open(`${provider} chat history`)).sessionId;
            sessions.set(provider, sessionId);
        }
        const result = await service.memory.capture(notes, sessionId, snapshot);
        saved += result.entries.filter(entry => entry.status === 'saved').length;
        existing += result.entries.filter(entry => entry.status === 'existing').length;
    }
    return { ...stats, saved, existing };
}

// Publishing reads the already imported snapshot. Never rescan private chats during a network operation.
export async function savedChatBatches(service: ContextService) {
    const snapshot = await service.index.refresh();
    const batches: ChatBatch[] = [];
    const records = await service.memory.search('', snapshot, false, 0, Number.MAX_SAFE_INTEGER);
    for (const provider of ['Codex', 'Claude Code'] as const) {
        const notes = records.filter(record => record.author === provider + ' chat history' &&
            record.revision === 1 && !record.sources.length && record.id === captureId(record))
            .map(({ title, body, kind }) => ({ title, body, kind }));
        for (let start = 0; start < notes.length; start += 8) {
            batches.push({ provider, notes: notes.slice(start, start + 8) });
        }
    }
    return batches;
}
