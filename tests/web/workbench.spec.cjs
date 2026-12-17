const { test, expect } = require('@playwright/test');
const { createCloudServer } = require('../../out/cloud/server');
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const { randomBytes } = require('node:crypto');
let server, base, dir, root;
const token = randomBytes(32).toString('hex');
test.beforeAll(async () => {
    dir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'map-web-')));
    root = path.join(dir, 'repo');
    const state = path.join(dir, 'state');
    await fs.mkdir(root);
    await fs.mkdir(state);
    await fs.writeFile(path.join(root, 'a.md'), 'abc');
    server = await createCloudServer({ CODEMAP_WORKSPACES: JSON.stringify([{ id: 'local', root, token }]),
        CODEMAP_STATE_DIR: state }, { assetsDir: path.resolve('dist/cloud-web') });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    base = 'http://127.0.0.1:' + server.address().port;
});
test.afterAll(async () => {
    server?.close();
    if (dir) { await fs.rm(dir, { recursive: true, force: true }); }
});
test.beforeEach(async ({ page }) => {
    page.on('pageerror', error => { throw error; });
    await page.goto(base);
    await expect(page.locator('#file-name')).toHaveText('checkout.py');
});
for (const mobile of [false, true]) {
    test.describe(mobile ? 'Phone' : 'Desktop', () => {
        test.use({ viewport: mobile ? { width: 390, height: 844 } : { width: 1440, height: 900 }, hasTouch: mobile });
        test('GitHub picker, graph, agent grant and revocation with simulated GitHub', async ({ page }) => {
            const press = selector => mobile ? page.locator(selector).tap() : page.locator(selector).click();
            const repo = { id: 'gh-1-2', repository: 'team/store', revision: '12345678', state: 'ready', admin: true };
            let agents = [];
            await page.route('**/github/ui/**', async route => {
                const url = new URL(route.request().url());
                const action = url.pathname.split('/').pop();
                if (action === 'agent-create') {
                    expect(url.searchParams.get('scope')).toBe('read');
                    agents = [{ name: 'Helper', id: '1', expires: Date.now() + 60000 }];
                }
                if (action === 'agent-revoke') { agents = []; }
                const responses = {
                    session: { enabled: true, login: 'reader', browserOnly: true, installUrl: 'https://github.com/' },
                    installations: { installations: [{ id: 1, account: 'team' }] },
                    repositories: { repositories: [{ id: 2, name: repo.repository }] },
                    connect: repo, dashboard: { repositories: [repo] }, agents: { agents },
                    'agent-create': { credential: 'temporary-test-value', endpoint: base + '/workspaces/gh-1-2/mcp' },
                    'agent-revoke': {}
                };
                await route.fulfill({ json: responses[action] });
            });
            await page.route('**/workspaces/gh-1-2/**', async route => {
                if (route.request().url().endsWith('/status')) { return route.fulfill({ json: repo }); }
                await route.continue({ url: route.request().url().replace('/gh-1-2/', '/local/'),
                    headers: { Authorization: 'Bearer ' + token } });
            });
            await page.goto(base + '/?view=dashboard');
            await press('#home-repositories');
            await page.locator('#github-filter').fill('store');
            await press('#github-repos button');
            await expect(page.locator('#selection-name')).toHaveText('a.md');
            if (mobile) { await press('#menu-open'); }
            await press('#dashboard');
            await press('#dashboard-repos button:text("Connect agent")');
            await page.locator('#agent-name').fill('Helper');
            await press('#web-agent-create');
            await expect(page.locator('#web-agent-list')).toContainText('Helper · Read only');
            await press('#web-agent-list button');
            await expect(page.locator('#web-agent-token')).toHaveValue('');
            await expect(page.locator('#web-agent-list')).toBeEmpty();
            await press('#web-agent-close');
            await press('#dashboard-repos button:text("Open graph")');
            await expect(page.locator('#network-canvas')).toBeVisible();
            await expect(page.locator('#network-key')).toContainText('Root');
            await expect(page.locator('#selection-name')).toHaveText('a.md');
        });
        test('explore, trace, recover credentials, connect and inspect source', async ({ page }) => {
            const press = selector => mobile ? page.locator(selector).tap() : page.locator(selector).click();
            await page.locator('#node-language').selectOption('Go');
            await expect(page.locator('#network-key')).toContainText('worker');
            await press('#reset-network');
            await expect(page.locator('#node-language')).toHaveValue('');
            await page.locator('#node-find').fill('checkout.py');
            await press('#graph-search button:not([type=reset])');
            await expect(page.locator('#selection-name')).toHaveText('checkout.py');
            await press('#selection-trace');
            await press('#outgoing button[title="app/orders.py"]');
            await expect(page.locator('#trace-status')).toContainText('1 import');
            await press('#close-trace');
            await press('[data-graph=network]');
            await press(mobile ? '#mobile-connect' : '#connect');
            await page.locator('#workspace-id').fill('local');
            await page.locator('#workspace-token').fill('wrong');
            await press('#connect-submit');
            await expect(page.locator('#connect-error')).toContainText('Check the workspace ID');
            await page.locator('#workspace-token').fill(token);
            await press('#connect-submit');
            await expect(page.locator('#selection-name')).toHaveText('a.md');
            await expect(page.locator('#workspace-token')).toHaveValue('');
            await press('#selection-source');
            await expect(page.locator('#source')).toBeVisible();
            await expect(page.locator('#source')).toContainText('abc');
            await press('#details-tab');
            await press('#code-tab');
            await press(mobile ? 'button[data-pane=diagram]' : '#expand-source');
            await expect(page.locator('#network-canvas')).toBeVisible();
            expect(page.url()).not.toContain(token);
            expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
        });
    });
}
test('graph filters, find, usage and browser history', async ({ page }) => {
    await page.locator('[data-page=usage]').click();
    await expect(page.locator('#metrics .stat').first()).toContainText('File opens0');
    await page.reload();
    await expect(page.locator('#usage-page')).toBeVisible();
    await page.goBack();
    await page.locator('#node-language').selectOption('Python');
    await page.locator('#node-folder').selectOption('app/');
    await page.locator('#node-find').fill('orders.py');
    await page.locator('#node-find').press('Enter');
    await expect(page.locator('#file-name')).toHaveText('orders.py');
    await page.locator('[data-graph=dependencies]').click();
    await page.reload();
    await expect(page.locator('#file-name')).toHaveText('orders.py');
    await expect(page.locator('#trace-imports')).toBeVisible();
    await page.locator('#dashboard').click();
    await page.reload();
    await expect(page.locator('#web-home')).toBeVisible();
    await page.goBack();
    await expect(page.locator('#file-name')).toHaveText('orders.py');
});
test('trace from mobile file explorer returns to diagram', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await page.locator('[data-graph=dependencies]').click();
    await page.locator('#trace-imports').click();
    await page.locator('button[data-pane=files]').click();
    await page.locator('#file-list [data-path="app/orders.py"]').click();
    await expect(page.locator('#trace-status')).toBeVisible();
    await expect(page.locator('#trace-status')).toContainText('1 import');
});
test('revision mismatch blocks mixed views and refresh discards deleted source', async ({ page }) => {
    await page.locator('#connect').click();
    await page.locator('#workspace-id').fill('local');
    await page.locator('#workspace-token').fill(token);
    await page.locator('#workspace-token').press('Enter');
    await expect(page.locator('#file-name')).toHaveText('a.md');
    expect(page.url()).not.toContain(token);
    await fs.unlink(path.join(root, 'a.md'));
    await fs.writeFile(path.join(root, 'b.md'), 'replacement source');
    await page.locator('#filter').fill('b');
    await expect(page.locator('#stale-index')).toBeVisible();
    await page.locator('#stale-index').click();
    await expect(page.locator('#file-name')).toHaveText('b.md');
    await expect(page.locator('#source')).toContainText('replacement source');
    await expect(page.locator('#source')).not.toContainText('abc');
    await expect(page.locator('#file-list')).toContainText('b.md');
});

test('slow dashboard requests never overlap and queued work is visibly disabled', async ({ page }) => {
    await page.clock.install();
    await page.route('**/github/ui/session', route => route.fulfill({ json: { enabled: true, login: 'reader' } }));
    let requests = 0, finish;
    const pending = new Promise(resolve => { finish = resolve; });
    await page.route('**/github/ui/dashboard', async route => {
        requests++;
        await pending;
        await route.fulfill({ json: { partial: true, repositories: [{ id: 'gh-1-1', repository: 'org/test', state: 'queued' }] } });
    });
    await page.goto(base + '/?view=dashboard', { waitUntil: 'domcontentloaded' });
    await expect.poll(() => requests).toBe(1);
    await page.clock.fastForward(21000);
    expect(requests).toBe(1);
    finish();
    await expect(page.locator('#dashboard-repos')).toContainText('Queued');
    await expect(page.getByRole('button', { name: 'Reindex' })).toBeDisabled();
    await expect(page.locator('#dashboard-message')).toContainText('Some installations');
});

test('large network renders, zooms and finds a file within the interaction budget', async ({ page }) => {
    const paths = Array.from({ length: 5000 }, (_, i) => 'src/file' + i + '.ts');
    await page.route('**/workspaces/local/map*', route => route.fulfill({ json: { revision: 'test', total: paths.length,
        edges: 10000, matches: paths.length, counts: { TypeScript: paths.length }, files: [] } }));
    await page.route('**/workspaces/local/network*', route => route.fulfill({ json: { revision: 'test', paths,
        languages: paths.map(() => 'TypeScript'), imports: paths.map((_, i) => [(i+1)%5000, (i+11)%5000]) } }));
    await page.route('**/workspaces/local/file*', route => route.fulfill({ json: { revision: 'test', file: {
        path: paths.at(-1), language: 'TypeScript', symbols: 0 }, source: '1: export {}', declarations: [],
        counts: { incoming: 0, outgoing: 0 }, incoming: [], outgoing: [], lines: 1, start: 1, end: 1 } }));
    await page.locator('#connect').click();
    await page.locator('#workspace-id').fill('local');
    await page.locator('#workspace-token').fill(token);
    const start = Date.now();
    await page.locator('#workspace-token').press('Enter');
    await expect(page.locator('#network-key')).toHaveText('src');
    const canvas = page.locator('#network-canvas');
    await canvas.hover();
    await page.mouse.wheel(0, -240);
    await expect(page.locator('#zoom-reset')).not.toHaveText('100%');
    await page.mouse.down();
    await page.mouse.move(400, 380, { steps: 3 });
    await page.mouse.up();
    await page.locator('#node-find').fill('file4999.ts');
    await page.locator('#node-find').press('Enter');
    await expect(page.locator('#file-name')).toHaveText('file4999.ts');
    const elapsed = Date.now() - start;
    console.log('5,000 nodes and 10,000 edges, load through selection in ms', elapsed);
    expect(elapsed).toBeLessThan(5000);
});

test('per-tab previous page and coverage for mixed-language repositories', async ({ page }) => {
    await fs.writeFile(path.join(root, 'untouched.rs'), 'fn foo() {}');
    await fs.writeFile(path.join(root, 'many.md'), Array.from({length: 250}, (_, n) =>
        'x'.repeat(n % 2 ? 1900 : 300)).join('\n'));
    await page.locator('#connect').click();
    await page.locator('#workspace-id').fill('local');
    await page.locator('#workspace-token').fill(token);
    await page.locator('#workspace-token').press('Enter');
    await page.getByRole('button', { name: 'Index coverage' }).click();
    await expect(page.locator('#unsupported-list')).toContainText('untouched.rs');
    await page.locator('#coverage-details button').click();
    await page.locator('#file-list [data-path="many.md"]').click();
    await expect(page.locator('#line-range')).toContainText('of 250');
    const ranges = [];
    for (let n = 0; n < 3; n++) {
        ranges.push(await page.locator('#line-range').innerText());
        await page.locator('#next-lines').click();
        await expect(page.locator('#line-range')).not.toHaveText(ranges.at(-1));
    }
    for (const range of ranges.reverse()) {
        await page.locator('#previous-lines').click();
        await expect(page.locator('#line-range')).toHaveText(range);
    }
});
