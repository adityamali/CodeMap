import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { randomBytes } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { createCloudServer } from '../server';
import { createWorkflowRunner } from '../runner';
import { Pilot } from '../Pilot';
import { ContextIndex } from '../../context/ContextIndex';

const exec = promisify(execFile);
async function listen(server: Server) {
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}
async function close(server: Server) {
    server.closeAllConnections();
    await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
}
async function fixture() {
    const directory = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'codemap-pilot-')));
    const root = path.join(directory, 'repo'), state = path.join(directory, 'state');
    await fs.mkdir(root); await fs.mkdir(state);
    await fs.writeFile(path.join(root, 'main.ts'), 'import fs from "node:fs";\nimport x from "./missing";\nimport thing from "alias";\nexport const feature = "before";\n');
    await fs.writeFile(path.join(root, 'README.md'), '# Example\n');
    const token = randomBytes(32).toString('hex');
    const env = { CODEMAP_STATE_DIR: state, CODEMAP_WORKSPACES: JSON.stringify([{ id: 'pilot', root, token }]) };
    let server = await createCloudServer(env); let base = await listen(server);
    const call = async (resource = 'pilot', body?: unknown, credential = token) => fetch(`${base}/workspaces/pilot/${resource}`, {
        method: body ? 'POST' : 'GET', headers: { Authorization: `Bearer ${credential}`, 'Content-Type': 'application/json' },
        body: body ? JSON.stringify(body) : undefined });
    return { directory, root, state, env, token, call, get base() { return base; },
        async restart(extra: NodeJS.ProcessEnv = {}, request = fetch) {
            await close(server); server = await createCloudServer({ ...env, ...extra }, { request }); base = await listen(server);
        },
        async cleanup() { await close(server); await fs.rm(directory, { recursive: true, force: true }); } };
}
const component = { name: 'Example', root: '', owner: 'Platform', docs: 'README.md', lifecycle: 'production' };

test('pilot catalog persists, scorecards explain freshness, and credentials and origins are enforced', async t => {
    const f = await fixture(); t.after(() => f.cleanup());
    assert.equal((await f.call('pilot', undefined, '0'.repeat(64))).status, 401);
    assert.equal((await fetch(f.base + '/workspaces/pilot/pilot', { method: 'POST', headers: { Authorization: `Bearer ${f.token}`,
        Origin: 'https://other.example', 'Content-Type': 'application/json' }, body: '{}' })).status, 403);
    const saved = await (await f.call('pilot', { action: 'component.save', data: component })).json();
    assert.ok(saved.id);
    let view = await (await f.call()).json();
    assert.equal(view.components[0].score, 4);
    assert.equal(view.coverage.unresolvedInternal, 1);
    assert.equal(view.coverage.externalBuiltins, 1);
    assert.equal(view.coverage.unclassified, 1);
    const sequence = view.sequence;
    assert.equal((await f.call('pilot', { action: 'component.save', expectedSequence: sequence - 1, data: { ...component, id: saved.id } })).status, 409);
    await f.restart();
    view = await (await f.call()).json();
    assert.equal(view.components[0].id, saved.id);
    await fs.appendFile(path.join(f.root, 'main.ts'), 'export const another = 2;\n');
    view = await (await f.call()).json();
    assert.equal(view.components[0].score, 3);
    assert.equal(view.components[0].checks[3].passed, false);
    assert.equal((await f.call('pilot', { action: 'component.save', data: { ...component, root: '../escape' } })).status, 400);
    assert.equal((await f.call('pilot', { action: 'component.save', data: { ...component, docs: 'missing.md' } })).status, 422);
});

test('templates render files, fleet previews are exact, stale approval fails, and drafts survive restart', async t => {
    const f = await fixture(); t.after(() => f.cleanup());
    const saved = await (await f.call('pilot', { action: 'component.save', data: component })).json();
    const rendered = await (await f.call('pilot', { action: 'template.render', data: { template: 'service', name: 'New service', owner: 'Team', root: 'services/new' } })).json();
    assert.match(rendered.files['README.md'], /Owner: Team/);
    assert.equal(JSON.parse(rendered.files['codemap-component.json']).root, 'services/new');
    const draft = await (await f.call('pilot', { action: 'job.create', data: { kind: 'fleet', title: 'Rename', components: [saved.id],
        instruction: 'Rename the feature string', find: '"before"', replace: '"after"' } })).json();
    assert.equal(draft.preview.length, 1); assert.match(draft.preview[0].after, /"after"/);
    assert.match(await fs.readFile(path.join(f.root, 'main.ts'), 'utf8'), /"before"/);
    await f.restart({ CODEMAP_RUNNER_URL: 'https://runner.example/jobs', CODEMAP_RUNNER_TOKEN: 'runner-token' }, async () => { throw new Error('Should not dispatch stale source'); });
    assert.equal((await (await f.call()).json()).jobs[0].id, draft.id);
    await fs.appendFile(path.join(f.root, 'main.ts'), '\n// changed\n');
    assert.equal((await f.call('execute', { id: draft.id })).status, 409);
});

test('checkout is serialized and reused, Stripe status is authoritative, and unavailable billing is explicit', async t => {
    const f = await fixture(); t.after(() => f.cleanup());
    assert.equal((await f.call('billing', { action: 'checkout' })).status, 503);
    let checkouts = 0, active = false;
    const requests: string[] = [];
    const provider: typeof fetch = async (input, init) => {
        const url = String(input); requests.push(url);
        assert.equal((init?.headers as Record<string, string>).Authorization, 'Bearer sk_test_example');
        let result: object;
        if (url.endsWith('/customers')) { result = { id: 'cus_pilot' }; }
        else if (url.includes('/subscriptions?')) { result = { data: active ? [{ id: 'sub_pilot', status: 'active', items: { data: [{ price: { id: 'price_pilot' } }] } }] : [] }; }
        else if (url.endsWith('/checkout/sessions')) { checkouts++; result = { id: 'cs_pilot', url: 'https://checkout.stripe.com/test' }; }
        else if (url.endsWith('/checkout/sessions/cs_pilot')) { result = { status: 'open', url: 'https://checkout.stripe.com/test' }; }
        else if (url.endsWith('/checkout/sessions/cs_pilot/expire')) { result = { id: 'cs_pilot', status: 'expired' }; }
        else if (url.endsWith('/billing_portal/sessions')) { result = { url: 'https://billing.stripe.com/test' }; }
        else { throw new Error('Unexpected provider call'); }
        return Response.json(result);
    };
    await f.restart({ CODEMAP_STRIPE_SECRET_KEY: 'sk_test_example', CODEMAP_STRIPE_PRICE_ID: 'price_pilot', CODEMAP_PUBLIC_ORIGIN: 'https://codemap.example' }, provider);
    const responses = await Promise.all([f.call('billing', { action: 'checkout' }), f.call('billing', { action: 'checkout' })]);
    assert.deepEqual(responses.map(response => response.status), [200, 200]); assert.equal(checkouts, 1);
    active = true;
    assert.equal((await (await f.call('billing', { action: 'refresh' })).json()).status, 'active');
    assert.equal((await (await f.call()).json()).billing.status, 'active');
    assert.equal((await (await f.call('billing', { action: 'checkout' })).json()).url, 'https://billing.stripe.com/test');
    assert.equal((await f.call('billing', { action: 'release' })).status, 409);
    assert.equal(checkouts, 1); assert.ok(requests.length > 3);
    const service = new Pilot(new ContextIndex(f.root, path.join(f.state, 'pilot')), 'pilot', {}, provider);
    assert.match((await service.disconnectBlocker())!, /billing/i);
    active = false;
    assert.equal((await f.call('billing', { action: 'release' })).status, 200);
    assert.equal(await service.disconnectBlocker(), undefined);
});

test('fleet and agent jobs execute in isolated worktrees through the reference runner, with duplicate protection', { timeout: 30000 }, async t => {
    const f = await fixture(); t.after(() => f.cleanup());
    await exec('git', ['init', '-q', f.root]);
    await exec('git', ['add', '.'], { cwd: f.root });
    await exec('git', ['-c', 'user.name=CodeMap Test', '-c', 'user.email=test@example.invalid', '-c', 'core.hooksPath=/dev/null', 'commit', '-qm', 'Fixture'], { cwd: f.root });
    const runner = await createWorkflowRunner({ CODEMAP_RUNNER_TOKEN: 'test-runner-credential-32-characters',
        CODEMAP_RUNNER_ROOTS: JSON.stringify({ pilot: f.root }), CODEMAP_RUNNER_STATE_DIR: path.join(f.directory, 'runner'),
        ...(process.env.CODEMAP_TEST_IMAGE ? { CODEMAP_AGENT_IMAGE: process.env.CODEMAP_TEST_IMAGE,
            CODEMAP_AGENT_COMMAND: JSON.stringify(['node', '-e', `const fs = require('fs');
                if (!process.getuid() || process.env.HOME === '/root' || fs.existsSync('/var/run/docker.sock') ||
                    fs.existsSync('/workspace/../runner') || process.env.CODEMAP_RUNNER_TOKEN ||
                    Object.keys(require('os').networkInterfaces()).some(name => name !== 'lo')) process.exit(1);
                fs.writeFileSync('agent-result.txt', 'done');`]) } : {}) });
    const runnerBase = await listen(runner); t.after(() => close(runner));
    let dispatched = 0;
    await f.restart({ CODEMAP_RUNNER_URL: 'https://runner.example/jobs', CODEMAP_RUNNER_TOKEN: 'test-runner-credential-32-characters' }, async (input, init) => {
        if (init?.method === 'POST') { dispatched++; }
        return fetch(String(input).replace('https://runner.example', runnerBase), init);
    });
    const saved = await (await f.call('pilot', { action: 'component.save', data: component })).json();
    for (const kind of ['fleet', 'agent']) {
        const draft = await (await f.call('pilot', { action: 'job.create', data: { kind, title: 'Test ' + kind, components: [saved.id],
            instruction: 'Complete the task', ...(kind === 'fleet' ? { find: '"before"', replace: '"after"' } : {}) } })).json();
        assert.equal((await f.call('execute', { id: draft.id })).status, 200);
        assert.equal((await f.call('execute', { id: draft.id })).status, 409);
        let view;
        for (let i = 0; i < 100; i++) {
            view = await (await f.call()).json();
            if (view.jobs.find((item: { id: string }) => item.id === draft.id).status !== 'running') { break; }
            await new Promise(resolve => setTimeout(resolve, 50));
        }
        const result: { status: string; output: string } = view.jobs.find((item: { id: string }) => item.id === draft.id);
        if (kind === 'agent' && !process.env.CODEMAP_TEST_IMAGE) {
            assert.equal(result.status, 'failed');
            assert.match(result.output, /No agent command/);
            continue;
        }
        assert.equal(result.status, 'succeeded', result.output);
        const worktree = path.join(f.directory, 'runner', draft.id + '-0');
        if (kind === 'fleet') { assert.match(await fs.readFile(path.join(worktree, 'main.ts'), 'utf8'), /"after"/); }
        else { assert.equal(await fs.readFile(path.join(worktree, 'agent-result.txt'), 'utf8'), 'done'); }
    }
    assert.equal(dispatched, 2);
    assert.match(await fs.readFile(path.join(f.root, 'main.ts'), 'utf8'), /"before"/);
    assert.equal((await fetch(runnerBase + '/jobs')).status, 401);
});
