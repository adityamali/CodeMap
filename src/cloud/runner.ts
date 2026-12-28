import { createServer, IncomingMessage } from 'node:http';
import { promises as fs } from 'node:fs';
import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import { timingSafeEqual, randomUUID } from 'node:crypto';
import * as path from 'node:path';
import { z } from 'zod';
import { ContextIndex } from '../context/ContextIndex';
import { readJson } from '../context/Store';
import { reply } from './http';

const git = promisify(execFile);
const identifier = z.string().uuid();
const relative = z.string().min(1).max(1000).refine(value => !value.includes('\\') && !value.includes(':') && !value.includes('\0') &&
    value.split('/').every(part => !!part && part !== '.' && part !== '..'));
const payload = z.object({ workspace: z.string().regex(/^[a-z0-9][a-z0-9-]{0,62}$/), job: z.object({
    id: identifier, kind: z.enum(['agent', 'fleet']), revision: z.string().min(1), title: z.string().max(120),
    tasks: z.array(z.object({ root: z.string().max(500).refine(value => !value || relative.safeParse(value).success),
        instruction: z.string().max(4000), name: z.string().max(120), component: identifier })).min(1).max(20),
    preview: z.array(z.object({ path: relative, before: z.string().max(512000), after: z.string().max(512000), occurrences: z.number() })).max(100)
}) });
type Payload = z.infer<typeof payload>;
type Result = { status: 'running' | 'succeeded' | 'failed' | 'interrupted'; output: string };

async function body(request: IncomingMessage) {
    const parts: Buffer[] = []; let size = 0;
    for await (const part of request) { size += part.length; if (size > 600000) { throw new Error('Request too large'); } parts.push(part); }
    return JSON.parse(Buffer.concat(parts).toString('utf8'));
}
async function regularFile(root: string, name: string) {
    let target = root;
    for (const part of name.split('/')) {
        target = path.join(target, part);
        if ((await fs.lstat(target)).isSymbolicLink()) { throw new Error('Symlink targets are not supported'); }
    }
    if (!(await fs.stat(target)).isFile()) { throw new Error('Change target must be a regular file'); }
    return target;
}
const pinnedImage = z.string().regex(/^[a-z0-9][a-z0-9._/:-]*@sha256:[a-f0-9]{64}$/);
async function runAgent(command: string[], cwd: string, input: string, image: string): Promise<string> {
    if (await fs.realpath(cwd) !== cwd || !(await fs.stat(cwd)).isDirectory() || /[,"]/.test(cwd)) {
        throw new Error('Invalid component mount');
    }
    const uid = process.getuid?.(), gid = process.getgid?.();
    if (!uid || !gid) { throw new Error('Run the adapter under a dedicated non-root Unix account'); }
    const name = 'codemap-' + randomUUID();
    const args = ['run', '--rm', '--name', name, '--pull=never', '-i', '--network=none', '--read-only', '--cap-drop=ALL',
        '--security-opt=no-new-privileges', '--pids-limit=128', '--memory=512m', '--cpus=1', '--log-driver=none',
        '--tmpfs=/tmp:rw,nosuid,nodev,noexec,size=64m', '--user', uid + ':' + gid, '--workdir=/workspace',
        '--mount', 'type=bind,src=' + cwd + ',dst=/workspace', image, ...command];
    const env = { PATH: process.env.PATH, HOME: process.env.HOME, DOCKER_HOST: process.env.DOCKER_HOST };
    return new Promise((resolve, reject) => {
        const child = spawn('docker', args, { env, shell: false, stdio: ['pipe', 'pipe', 'pipe'] });
        let output = '', stopped = false;
        const timer = setTimeout(() => {
            stopped = true;
            execFile('docker', ['rm', '--force', name], { env, timeout: 15000 }, () => child.kill('SIGKILL'));
        }, 10 * 60_000);
        const collect = (chunk: Buffer) => {
            if (output.length < 20000) { output += chunk.toString().slice(0, 20000 - output.length); }
        };
        child.stdout.on('data', collect); child.stderr.on('data', collect);
        child.on('error', error => { clearTimeout(timer); reject(error); });
        child.stdin.on('error', () => {});
        child.on('close', code => {
            clearTimeout(timer);
            if (code === 0 && !stopped) { resolve(output); }
            else { reject(new Error(stopped ? 'Agent timed out. Inspect its isolated worktree.' : 'Agent failed. Inspect its isolated worktree and agent logs.')); }
        });
        child.stdin.end(input);
    });
}

/** A deliberately separate, operator-owned executor. Never run it in the web service container. */
export async function createWorkflowRunner(env: NodeJS.ProcessEnv = process.env) {
    const token = z.string().min(32).parse(env.CODEMAP_RUNNER_TOKEN);
    const configured = z.record(z.string(), z.string().refine(value => path.isAbsolute(value))).parse(JSON.parse(env.CODEMAP_RUNNER_ROOTS ?? '{}'));
    const directory = z.string().refine(value => path.isAbsolute(value)).parse(env.CODEMAP_RUNNER_STATE_DIR);
    await fs.mkdir(directory, { recursive: true, mode: 0o700 });
    if (await fs.realpath(directory) !== directory) { throw new Error('Runner state must not be a symlink'); }
    const roots: Record<string, string> = Object.create(null);
    for (const [id, value] of Object.entries(configured)) {
        roots[id] = await fs.realpath(value);
        if (directory === roots[id] || directory.startsWith(roots[id] + path.sep) || roots[id].startsWith(directory + path.sep)) {
            throw new Error('Runner state and repository roots must not overlap');
        }
    }
    const command = env.CODEMAP_AGENT_COMMAND ? z.array(z.string().min(1)).min(1).max(30).parse(JSON.parse(env.CODEMAP_AGENT_COMMAND)) : undefined;
    const image = command ? pinnedImage.parse(env.CODEMAP_AGENT_IMAGE) : undefined;
    const records = new Map<string, Result>();
    for (const file of await fs.readdir(directory)) {
        if (!/^[0-9a-f-]{36}\.json$/.test(file)) { continue; }
        const result = z.object({ status: z.enum(['running', 'succeeded', 'failed', 'interrupted']), output: z.string() }).parse(await readJson(path.join(directory, file)));
        if (result.status === 'running') {
            result.status = 'interrupted'; result.output = 'Runner restarted. Inspect the retained worktrees before creating another job.';
            await fs.writeFile(path.join(directory, file), JSON.stringify(result), { mode: 0o600 });
        }
        records.set(file.slice(0, -5), result);
    }
    let active = 0;
    async function persist(id: string, result: Result) {
        const temporary = path.join(directory, id + '.tmp');
        await fs.writeFile(temporary, JSON.stringify(result), { mode: 0o600 });
        await fs.rename(temporary, path.join(directory, id + '.json'));
        records.set(id, result);
    }
    async function execute(input: Payload) {
        const { job, workspace } = input;
        const root = roots[workspace];
        let output = '';
        try {
            const revision = (await new ContextIndex(root, directory).refresh()).revision;
            if (revision !== job.revision) { throw new Error('Runner source differs from the approved index revision. Sync the checkout and create a new draft.'); }
            const { stdout } = await git('git', ['rev-parse', 'HEAD'], { cwd: root });
            const base = stdout.trim();
            const groups = job.kind === 'fleet' ? [job.tasks] : job.tasks.map(task => [task]);
            for (const [position, tasks] of groups.entries()) {
                const worktree = path.join(directory, `${job.id}-${position}`);
                await git('git', ['worktree', 'add', '--detach', worktree, base], { cwd: root, timeout: 60000 });
                const actual = await new ContextIndex(worktree, directory).refresh();
                if (actual.revision !== job.revision) { throw new Error('Committed source differs from the preview. Commit source changes before execution.'); }
                if (job.kind === 'fleet') {
                    if (!job.preview.length) { throw new Error('Fleet preview has no changes'); }
                    for (const change of job.preview) {
                        if (!tasks.some(task => !task.root || change.path.startsWith(task.root + '/'))) { throw new Error('Change is outside the approved components'); }
                        const file = await regularFile(worktree, change.path);
                        if (await fs.readFile(file, 'utf8') !== change.before) { throw new Error('Source changed since preview'); }
                        await fs.writeFile(file, change.after);
                    }
                    output += `Applied ${job.preview.length} file changes in ${worktree}. Review with git diff. No push or deployment was performed.\n`;
                } else {
                    if (!command) { throw new Error('No agent command configured'); }
                    const task = tasks[0];
                    const result = await runAgent(command, path.join(worktree, task.root), JSON.stringify({ task: task.instruction, component: task.name,
                        root: '.', revision: job.revision, instructions: 'Work only in this isolated checkout. Do not push or deploy. Return a concise result and test evidence.' }), image!);
                    output += `${task.name}: ${result}\nWorktree: ${worktree}\n`;
                }
            }
            await persist(job.id, { status: 'succeeded', output: output.slice(0, 20000) });
        } catch (error) {
            await persist(job.id, { status: 'failed', output: (output + (error instanceof Error ? error.message : 'Runner failed')).slice(0, 20000) });
        } finally { active--; }
    }
    const server = createServer((request, response) => {
        void (async () => {
            response.setHeader('Cache-Control', 'no-store');
            const supplied = Buffer.from(request.headers.authorization?.replace(/^Bearer /, '') ?? '');
            const expected = Buffer.from(token);
            if (supplied.length !== expected.length || !timingSafeEqual(supplied, expected)) { return reply(response, 401, { error: 'Invalid runner credential' }); }
            const match = request.url?.match(/^\/jobs\/([0-9a-f-]{36})$/);
            if (request.method === 'GET' && match) {
                const result = records.get(match[1]); return reply(response, result ? 200 : 404, result ?? { error: 'Job not found' });
            }
            if (request.url !== '/jobs' || request.method !== 'POST') { return reply(response, 404, { error: 'Not found' }); }
            const input = payload.parse(await body(request));
            if (!roots[input.workspace]) { return reply(response, 403, { error: 'Workspace is not allowed on this runner' }); }
            const previous = records.get(input.job.id);
            if (previous) { return reply(response, 200, previous); }
            if (active >= 2) { return reply(response, 429, { error: 'Runner is busy' }); }
            if (records.size >= 1000) { return reply(response, 409, { error: 'Runner history is full. Operator maintenance required.' }); }
            // Reserve before awaiting persistence so duplicate deliveries cannot execute twice.
            const result: Result = { status: 'running', output: 'Execution accepted. Results will appear after the runner finishes.' };
            records.set(input.job.id, result); active++;
            try { await persist(input.job.id, result); }
            catch (error) { records.delete(input.job.id); active--; throw error; }
            reply(response, 202, result);
            void execute(input).catch(() => {});
        })().catch(error => { if (!response.headersSent) { reply(response, 400, { error: error instanceof z.ZodError ? 'Invalid job payload' : 'Runner request failed' }); } });
    });
    return server;
}
