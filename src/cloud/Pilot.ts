import { enrolledWorkspaceId } from './WorkspaceId';
import { createHash, randomUUID } from 'node:crypto';
import { promises as fs } from 'node:fs';
import * as path from 'node:path';
import type { IncomingMessage } from 'node:http';
import { Records } from './Records';
import { z } from 'zod';
import { ContextIndex, ContextSnapshot, importTargets } from '../context/ContextIndex';
import { readJson, isMissing, storageDirectory } from '../context/Store';

const text = z.string().trim().min(1).max(120);
const relative = z.string().max(500).refine(value => value === '' ||
    (!value.includes('\\') && !value.includes(':') && !value.includes('\0') && value.split('/').every(part => !!part && part !== '.' && part !== '..')),
    'Use a repository-relative folder without a trailing slash');
const component = z.object({ id: z.string().uuid(), name: text, type: z.enum(['service', 'library', 'application']).default('service'), root: relative, owner: z.string().trim().max(120),
    docs: z.string().max(500), lifecycle: z.enum(['experimental', 'production', 'deprecated']), verifiedRevision: z.string(), updatedAt: z.string() }).strict();
type Component = z.infer<typeof component>;
const job = z.object({ id: z.string().uuid(), kind: z.enum(['fleet', 'agent']), title: text, revision: z.string(),
    status: z.enum(['draft', 'running', 'succeeded', 'failed', 'cancelled', 'interrupted']),
    createdAt: z.string(), updatedAt: z.string(), tasks: z.array(z.object({ component: z.string().uuid(), name: text,
        root: relative, instruction: z.string().min(1).max(4000) })).max(20),
    preview: z.array(z.object({ path: z.string(), before: z.string(), after: z.string(), occurrences: z.number() })).max(100),
    output: z.string().max(20000).optional(), approvedBy: z.string().optional() }).strict();
type Job = z.infer<typeof job>;
const stateSchema = z.object({ version: z.literal(1), billingIdentity: z.string().uuid().default(() => randomUUID()), sequence: z.number().int(), components: z.array(component).max(200),
    jobs: z.array(job).max(100), billing: z.object({ customer: z.string().optional(), checkout: z.string().optional(),
        status: z.string(), subscription: z.string().optional(), checkedAt: z.string().optional() }),
    audit: z.array(z.object({ at: z.string(), actor: z.string(), action: z.string() })).max(200),
    agentVerifiedAt: z.string().optional() });
type State = z.infer<typeof stateSchema>;
const queues = new Map<string, Promise<unknown>>();
const now = () => new Date().toISOString();
const under = (file: string, root: string) => !root || file.startsWith(root + '/');
export class PilotError extends Error {
    constructor(readonly status: number, message: string) { super(message); }
}
export async function pilotBody(request: IncomingMessage): Promise<unknown> {
    let body = '';
    for await (const chunk of request) {
        body += chunk.toString();
        if (Buffer.byteLength(body) > 64 * 1024) { throw new PilotError(413, 'Request exceeds 64 KB'); }
    }
    try { return JSON.parse(body); } catch { throw new PilotError(400, 'Supply a JSON request'); }
}

/** Classification is intentionally conservative: bare aliases are not asserted to be packages. */
export function importCoverage(snapshot: ContextSnapshot) {
    const cached = coverageCache.get(snapshot.files);
    if (cached) { return cached; }
    const unresolved = snapshot.files.flatMap(file => (file.importSites ?? []).filter(site => !importTargets(site).length)
        .map(site => ({ path: file.path, line: site.line, specifier: site.specifier })));
    const internal = unresolved.filter(site => site.specifier.startsWith('.'));
    const builtin = unresolved.filter(site => site.specifier.startsWith('node:'));
    const unknown = unresolved.filter(site => !site.specifier.startsWith('.') && !site.specifier.startsWith('node:'));
    const result = { unresolvedInternal: internal.length, externalBuiltins: builtin.length, unclassified: unknown.length,
        examples: [...internal, ...unknown, ...builtin].slice(0, 30) };
    coverageCache.set(snapshot.files, result);
    return result;
}
const coverageCache = new WeakMap<ContextSnapshot['files'], { unresolvedInternal: number; externalBuiltins: number; unclassified: number;
    examples: Array<{ path: string; line: number; specifier: string }> }>();

export class Pilot {
    constructor(readonly index: ContextIndex, readonly workspace: string, private env: NodeJS.ProcessEnv,
        private request: typeof fetch = fetch) {}

    private async transact<T>(work: (state: State) => Promise<T> | T, write = true): Promise<T> {
        if (this.env.SUPABASE_URL) {
            const store = new Records<State>('workflows', this.env, this.request);
            const initial = () => stateSchema.parse({ version: 1, sequence: 0, components: [], jobs: [], billing: { status: 'free' }, audit: [] });
            const stored = await store.get(this.workspace) ?? await store.update(this.workspace, state => state ?? initial());
            const state = stateSchema.parse(stored);
            // Never retry callbacks that may already have contacted a billing provider.
            const result = await work(state);
            if (write) {
                state.sequence++;
                const value = stateSchema.parse(state);
                if (Buffer.byteLength(JSON.stringify(value)) > 900000) { throw new PilotError(409, 'Workspace history is full. Archive completed jobs.'); }
                await store.update(this.workspace, current => {
                    if (current?.sequence !== stored.sequence) { throw new PilotError(409, 'Workspace changed. Reload and retry.'); }
                    return value;
                });
            }
            return result;
        }
        const directory = await storageDirectory(this.index.stateRoot, 'pilot');
        const file = path.join(directory, 'state.json');
        const previous = queues.get(file) ?? Promise.resolve();
        const pending = previous.catch(() => {}).then(async () => {
            let state: State;
            try { state = stateSchema.parse(await readJson(file)); }
            catch (error) {
                if (!isMissing(error)) { throw error; }
                state = { version: 1, billingIdentity: randomUUID(), sequence: 0, components: [], jobs: [], billing: { status: 'free' }, audit: [] };
            }
            const result = await work(state);
            if (write) {
                state.sequence++;
                const serialized = JSON.stringify(stateSchema.parse(state));
                const reserved = state.jobs.filter(item => ['draft', 'running', 'interrupted'].includes(item.status)).length * 80_000;
                if (Buffer.byteLength(serialized) + reserved > 1_800_000) { throw new PilotError(409, 'Workspace history is full. Archive completed jobs before adding more.'); }
                const temporary = path.join(directory, randomUUID() + '.tmp');
                try {
                    await fs.writeFile(temporary, serialized, { flag: 'wx', mode: 0o600 });
                    await fs.rename(temporary, file);
                } finally { await fs.rm(temporary, { force: true }); }
            }
            return result;
        });
        queues.set(file, pending);
        try { return await pending; } finally { if (queues.get(file) === pending) { queues.delete(file); } }
    }

    async view(snapshot: ContextSnapshot, canManage: boolean) {
        await this.syncJobs();
        return this.transact(state => {
            const components = state.components.map(item => {
                const files = snapshot.files.filter(file => under(file.path, item.root));
                const docs = files.some(file => file.path === item.docs);
                const checks = [
                    { name: 'Owner assigned', passed: !!item.owner, detail: item.owner || 'Assign a team or person' },
                    { name: 'Documentation indexed', passed: docs, detail: docs ? item.docs : 'Choose an indexed documentation path' },
                    { name: 'Source available', passed: files.length > 0, detail: `${files.length} indexed files` },
                    { name: 'Verified at current revision', passed: item.verifiedRevision === snapshot.revision,
                        detail: item.verifiedRevision === snapshot.revision ? 'Ownership and metadata reviewed' : 'Review and save after source changes' }
                ];
                return { ...item, files: files.length, checks, score: checks.filter(check => check.passed).length };
            });
            const roots = [...new Set(snapshot.files.map(file => file.path.split('/').length > 1 ? file.path.split('/')[0] : ''))].slice(0, 30);
            return { sequence: state.sequence, components, candidates: roots.filter(root => !state.components.some(item => item.root === root)),
                jobs: state.jobs, audit: state.audit.slice(-20).reverse(), agentVerifiedAt: state.agentVerifiedAt,
                billing: { status: state.billing.status, checkedAt: state.billing.checkedAt, configured: this.billingConfigured(),
                    managed: !!state.billing.customer }, canManage,
                runner: !!(this.env.CODEMAP_RUNNER_URL && this.env.CODEMAP_RUNNER_TOKEN),
                revision: snapshot.revision, checkedAt: now(), coverage: importCoverage(snapshot),
                templates: [{ id: 'service', name: 'Service starter', description: 'Service metadata, ownership and a README. Download and commit to your repository.' },
                    { id: 'runbook', name: 'Operational runbook', description: 'A practical incident and recovery checklist for an existing component.' }] };
        }, false);
    }

    async mutate(input: unknown, snapshot: ContextSnapshot, actor: string) {
        const command = z.object({ action: z.string() }).passthrough().parse(input);
        return this.transact(async state => {
            if (command.expectedSequence !== undefined && command.expectedSequence !== state.sequence) {
                throw new PilotError(409, 'Workspace changed. Refresh before saving your changes.');
            }
            let result: object = { saved: true };
            if (command.action === 'component.save') {
                const data = component.omit({ id: true, updatedAt: true, verifiedRevision: true }).extend({ id: z.string().uuid().optional() }).strict().parse(command.data);
                if (data.root && !snapshot.files.some(file => under(file.path, data.root))) { throw new PilotError(422, 'Choose a folder containing indexed source'); }
                if (data.docs && !snapshot.files.some(file => file.path === data.docs && under(file.path, data.root))) {
                    throw new PilotError(422, 'Documentation must be an indexed file inside the component');
                }
                if (state.components.some(item => item.root === data.root && item.id !== data.id)) { throw new PilotError(409, 'This folder already has a component'); }
                if (data.id && !state.components.some(item => item.id === data.id)) { throw new PilotError(404, 'Component no longer exists'); }
                if (!data.id && state.components.length >= 200) { throw new PilotError(409, 'Component limit reached'); }
                const record = { ...data, id: data.id ?? randomUUID(), updatedAt: now(), verifiedRevision: snapshot.revision };
                state.components = [...state.components.filter(item => item.id !== record.id), record];
                result = record;
            } else if (command.action === 'component.remove') {
                const id = z.string().uuid().parse(command.id);
                state.components = state.components.filter(item => item.id !== id);
            } else if (command.action === 'template.render') {
                const data = z.object({ template: z.enum(['service', 'runbook']), name: text.regex(/^[a-zA-Z0-9][a-zA-Z0-9 _-]*$/), owner: text, root: relative }).parse(command.data);
                const name = data.name.toLowerCase().replace(/ +/g, '-');
                const files = data.template === 'service' ? {
                    'codemap-component.json': JSON.stringify({ name: data.name, owner: data.owner, root: data.root, lifecycle: 'experimental', docs: 'README.md' }, null, 2),
                    'README.md': `# ${data.name}\n\nOwner: ${data.owner}\n\n## Purpose\n\nDescribe the service and its users.\n\n## Development\n\nDocument setup and tests.\n\n## Operations\n\nLink deployments, alerts and the runbook.\n`
                } : { 'RUNBOOK.md': `# ${data.name} runbook\n\nOwner: ${data.owner}\n\n## Symptoms and impact\n\n## Triage\n\n## Recovery and rollback\n\n## Verification\n\n## Escalation\n` };
                result = { name, files };
            } else if (command.action === 'job.create') {
                const data = z.object({ kind: z.enum(['fleet', 'agent']), title: text, components: z.array(z.string().uuid()).min(1).max(20),
                    instruction: z.string().trim().min(1).max(4000), find: z.string().min(1).max(200).optional(), replace: z.string().max(500).optional() }).parse(command.data);
                if (state.jobs.length >= 100) { throw new PilotError(409, 'Job history limit reached. Archive completed jobs first.'); }
                const targets = [...new Set(data.components)].map(id => {
                    const item = state.components.find(item => item.id === id);
                    if (!item) { throw new PilotError(422, 'A selected component no longer exists'); }
                    return item;
                });
                const preview: Job['preview'] = [];
                if (data.kind === 'fleet') {
                    if (!data.find || data.replace === undefined || data.find === data.replace) { throw new PilotError(422, 'Supply different find and replacement text'); }
                    let size = 0;
                    for (const file of snapshot.files.filter(file => targets.some(target => under(file.path, target.root)))) {
                        const before = (await this.index.readContent(file.path, snapshot)).content;
                        if (!before.includes(data.find)) { continue; }
                        const after = before.split(data.find).join(data.replace);
                        size += Buffer.byteLength(before) + Buffer.byteLength(after);
                        if (preview.length >= 100 || size > 300_000) { throw new PilotError(422, 'Change is too large. Narrow the selected components or search text.'); }
                        preview.push({ path: file.path, before, after, occurrences: before.split(data.find).length - 1 });
                    }
                    if (!preview.length) { throw new PilotError(422, 'No matching text in the selected indexed files'); }
                }
                const record: Job = { id: randomUUID(), kind: data.kind, title: data.title, revision: snapshot.revision, status: 'draft',
                    createdAt: now(), updatedAt: now(), tasks: targets.map(item => ({ component: item.id, name: item.name, root: item.root,
                        instruction: data.instruction })), preview };
                state.jobs.push(record);
                result = record;
            } else if (command.action === 'job.cancel' || command.action === 'job.archive') {
                const id = z.string().uuid().parse(command.id);
                const item = state.jobs.find(item => item.id === id);
                if (!item) { throw new PilotError(404, 'Job not found'); }
                if (item.status === 'running') { throw new PilotError(409, 'This job is executing. Wait for the runner result before archiving.'); }
                if (command.action === 'job.archive') { state.jobs = state.jobs.filter(item => item.id !== id); }
                else { item.status = 'cancelled'; item.updatedAt = now(); }
            } else { throw new PilotError(400, 'Unknown pilot action'); }
            state.audit.push({ at: now(), actor, action: command.action });
            state.audit = state.audit.slice(-200);
            return result;
        }, command.action !== 'template.render');
    }

    async dispatch(id: string, snapshot: ContextSnapshot, actor: string) {
        const url = this.env.CODEMAP_RUNNER_URL;
        const secret = this.env.CODEMAP_RUNNER_TOKEN;
        if (!url || !secret) { throw new PilotError(503, 'An operator must configure the workflow runner before execution'); }
        if (new URL(url).protocol !== 'https:') { throw new PilotError(503, 'The workflow runner must use HTTPS'); }
        const record = await this.transact(state => {
            const item = state.jobs.find(item => item.id === id);
            if (!item) { throw new PilotError(404, 'Job not found'); }
            if (item.status !== 'draft') { throw new PilotError(409, 'Only a draft can be approved. Create a new job to retry.'); }
            if (item.revision !== snapshot.revision) { throw new PilotError(409, 'Source changed. Create a fresh preview before approving.'); }
            if (item.tasks.some(task => !state.components.some(component => component.id === task.component && component.root === task.root))) {
                throw new PilotError(409, 'A target component changed. Create a fresh draft before approving.');
            }
            item.status = 'running'; item.approvedBy = actor; item.updatedAt = now();
            state.audit.push({ at: now(), actor, action: `job.approve ${id}` }); state.audit = state.audit.slice(-200);
            return structuredClone(item);
        });
        let status: Job['status'] = 'interrupted';
        let output = 'Runner did not return a confirmed result. Check its job log before creating another job.';
        try {
            const response = await this.request(url, { method: 'POST', redirect: 'error', signal: AbortSignal.timeout(10_000),
                headers: { Authorization: `Bearer ${secret}`, 'Content-Type': 'application/json', 'Idempotency-Key': record.id },
                body: JSON.stringify({ workspace: this.workspace, job: record }) });
            const result = z.object({ status: z.enum(['running', 'succeeded', 'failed']), output: z.string().max(20000) }).parse(await response.json());
            if (!response.ok) { throw new Error('Runner failed'); }
            status = result.status; output = result.output;
        } catch { /* Ambiguous delivery must never be automatically retried. */ }
        return this.transact(state => {
            const item = state.jobs.find(item => item.id === id)!;
            item.status = status; item.output = output; item.updatedAt = now();
            state.audit.push({ at: now(), actor, action: `job.${status} ${id}` }); state.audit = state.audit.slice(-200);
            return item;
        });
    }

    async recover() { await this.transact(() => {}, !this.env.SUPABASE_URL); }

    private async syncJobs() {
        const url = this.env.CODEMAP_RUNNER_URL, secret = this.env.CODEMAP_RUNNER_TOKEN;
        if (!url || !secret || new URL(url).protocol !== 'https:') { return; }
        const pending = await this.transact(state => state.jobs.filter(item => ['running', 'interrupted'].includes(item.status)).slice(0, 4), false);
        await Promise.all(pending.map(async item => {
            try {
                const response = await this.request(url.replace(/\/$/, '') + '/' + item.id, { redirect: 'error', signal: AbortSignal.timeout(4000),
                    headers: { Authorization: `Bearer ${secret}` } });
                if (!response.ok) { return; }
                const result = z.object({ status: z.enum(['running', 'succeeded', 'failed', 'interrupted']), output: z.string().max(20000) }).parse(await response.json());
                await this.transact(state => {
                    const current = state.jobs.find(job => job.id === item.id);
                    if (current && ['running', 'interrupted'].includes(current.status)) {
                        current.status = result.status; current.output = result.output; current.updatedAt = now();
                    }
                });
            } catch { /* Keep the last known status while the runner is unavailable. */ }
        }));
    }

    private billingConfigured() {
        return !!(this.env.CODEMAP_STRIPE_SECRET_KEY && this.env.CODEMAP_STRIPE_PRICE_ID && this.env.CODEMAP_PUBLIC_ORIGIN);
    }
    private async stripe(resource: string, body?: URLSearchParams, key?: string) {
        const response = await this.request(`https://api.stripe.com/v1/${resource}`, {
            method: body ? 'POST' : 'GET', signal: AbortSignal.timeout(8000), redirect: 'error',
            headers: { Authorization: `Bearer ${this.env.CODEMAP_STRIPE_SECRET_KEY}`, ...(body ? { 'Content-Type': 'application/x-www-form-urlencoded' } : {}),
                ...(key ? { 'Idempotency-Key': key } : {}) }, body });
        if (!response.ok) { throw new PilotError(502, 'Billing provider is unavailable. Try again shortly.'); }
        return response.json();
    }
    async disconnectBlocker() {
        return this.transact(state => state.jobs.some(job => job.status === 'running') ? 'A workflow is running. Wait for its result before disconnecting.' :
            state.billing.customer ? 'Open Billing, cancel any subscription in Stripe, then release the billing connection before disconnecting.' : undefined, false);
    }
    async billing(action: 'refresh' | 'checkout' | 'portal' | 'release', actor = 'workspace-operator') {
        if (!this.billingConfigured()) { throw new PilotError(503, 'Hosted billing is not configured on this deployment. Core features remain available.'); }
        const origin = new URL(this.env.CODEMAP_PUBLIC_ORIGIN!);
        if (origin.protocol !== 'https:') { throw new PilotError(503, 'Billing requires an HTTPS public origin'); }
        const returnUrl = origin.origin + '/?' + (enrolledWorkspaceId.test(this.workspace) ? 'repo=' : 'workspace=') +
            encodeURIComponent(this.workspace) + '&page=pilot&section=billing';
        return this.transact(async state => {
            const namespace = 'codemap-' + createHash('sha256').update(origin.origin + ':' + this.workspace + ':' + state.billingIdentity).digest('hex').slice(0, 24);
            state.audit.push({ at: now(), actor, action: 'billing.' + action }); state.audit = state.audit.slice(-200);
            if (!state.billing.customer) {
                const customer = await this.stripe('customers', new URLSearchParams({ 'metadata[workspace]': this.workspace }), namespace + '-customer');
                state.billing.customer = z.string().regex(/^cus_/).parse(customer.id);
            }
            const subscriptions = await this.stripe('subscriptions?customer=' + encodeURIComponent(state.billing.customer!) + '&status=all&limit=100');
            const list = z.object({ data: z.array(z.object({ id: z.string(), status: z.string(), items: z.object({ data: z.array(z.object({ price: z.object({ id: z.string() }) })) }) })) }).parse(subscriptions);
            const subscription = list.data.find(item => ['active', 'trialing', 'past_due', 'unpaid', 'incomplete', 'paused'].includes(item.status));
            state.billing.status = subscription?.status ?? 'free';
            state.billing.subscription = subscription?.id; state.billing.checkedAt = now();
            if (action === 'release') {
                if (subscription) { throw new PilotError(409, 'A subscription is still open. Cancel it in Stripe before releasing billing.'); }
                if (state.billing.checkout) {
                    const previous = await this.stripe('checkout/sessions/' + encodeURIComponent(state.billing.checkout));
                    if (previous.status === 'open') { await this.stripe('checkout/sessions/' + encodeURIComponent(state.billing.checkout) + '/expire', new URLSearchParams()); }
                }
                state.billing = { status: 'free', checkedAt: now() };
                return { released: true };
            }
            if (action === 'refresh') { return { status: state.billing.status }; }
            if (action === 'portal' || subscription) {
                const portal = await this.stripe('billing_portal/sessions', new URLSearchParams({ customer: state.billing.customer!, return_url: returnUrl }));
                return { url: z.string().url().parse(portal.url) };
            }
            if (state.billing.checkout) {
                const session = await this.stripe('checkout/sessions/' + encodeURIComponent(state.billing.checkout));
                if (session.status === 'open') { return { url: z.string().url().parse(session.url) }; }
                if (session.status === 'complete') {
                    if (typeof session.subscription !== 'string') { throw new PilotError(409, 'Checkout completed. Refresh billing before starting another subscription.'); }
                    const previous = await this.stripe('subscriptions/' + encodeURIComponent(session.subscription));
                    if (!['canceled', 'incomplete_expired'].includes(previous.status)) {
                        throw new PilotError(409, 'Checkout completed. Refresh billing before starting another subscription.');
                    }
                }
            }
            const session = await this.stripe('checkout/sessions', new URLSearchParams({ mode: 'subscription', customer: state.billing.customer!,
                'line_items[0][price]': this.env.CODEMAP_STRIPE_PRICE_ID!, 'line_items[0][quantity]': '1',
                client_reference_id: this.workspace, 'subscription_data[metadata][workspace]': this.workspace,
                success_url: returnUrl, cancel_url: returnUrl }), namespace + '-checkout-' + (state.billing.checkout ?? 'initial'));
            state.billing.checkout = z.string().regex(/^cs_/).parse(session.id);
            return { url: z.string().url().parse(session.url) };
        });
    }

    async agentVerified() {
        if (await this.transact(state => !!state.agentVerifiedAt, false)) { return; }
        await this.transact(state => { state.agentVerifiedAt ??= now(); });
    }
}
