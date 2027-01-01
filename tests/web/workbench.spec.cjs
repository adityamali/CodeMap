const { test, expect } = require('@playwright/test');
const { createCloudServer } = require('../../out/cloud/server');
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const { randomBytes } = require('node:crypto');
const { Client } = require('@modelcontextprotocol/sdk/client/index.js');
const { StreamableHTTPClientTransport } = require('@modelcontextprotocol/sdk/client/streamableHttp.js');
let server, base, dir, root;
const token = randomBytes(32).toString('hex');
const checkoutToken = randomBytes(32).toString('hex');
test.beforeAll(async () => {
    dir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'map-web-')));
    root = path.join(dir, 'repo');
    const state = path.join(dir, 'state');
    await fs.mkdir(root);
    await fs.mkdir(state);
    await fs.writeFile(path.join(root, 'a.md'), 'abc');
    const checkout = path.join(__dirname, 'fixtures', 'checkout');
    server = await createCloudServer({ CODEMAP_WORKSPACES: JSON.stringify([
        { id: 'local', root, token }, { id: 'checkout', root: checkout, token: checkoutToken }
    ]),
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
    await expect(page.locator('#web-home')).toBeVisible();
    await expect(page.locator('#workspace')).toBeHidden();
});

async function openCheckout(page) {
    await page.locator('#home-repositories').click();
    await page.locator('#workspace-id').fill('checkout');
    await page.locator('#workspace-token').fill(checkoutToken);
    await page.locator('#connect-submit').click();
    await expect(page.locator('#file-name')).toHaveText('checkout.py');
}

for (const mobile of [false, true]) {
    test.describe(mobile ? 'Mobile pilot' : 'Desktop pilot', () => {
        test.use({ viewport: mobile ? { width: 390, height: 844 } : { width: 1440, height: 900 }, hasTouch: mobile });
        test('Agent memory browses and searches captured notes in the workspace', async ({ page }) => {
            const client = new Client({ name: 'web-memory-test', version: '1' });
            try {
                await client.connect(new StreamableHTTPClientTransport(new URL('/workspaces/checkout/mcp', base), {
                    requestInit: { headers: { Authorization: `Bearer ${checkoutToken}` } }
                }));
                const result = await client.callTool({ name: 'codemap_context', arguments: { agent: 'Claude Code chat history', capture: [
                    { kind: 'decision', title: 'Receipt retention', body: 'Keep receipts for seven days.' },
                    { kind: 'finding', title: 'Pricing rules', body: 'Pricing applies before checkout.',
                        sources: [{ path: 'app/pricing.py', start: 1, end: 1 }] }
                ] } });
                expect(result.isError).toBeUndefined();
            } finally { await client.close(); }
            await openCheckout(page);
            if (mobile) { await page.locator('.panes [data-pane=inspector]').click(); }
            const memoryTab = page.getByRole('tab', { name: 'Agent Memory', exact: true });
            await memoryTab.click();
            const memory = page.getByRole('tabpanel', { name: 'Agent Memory' });
            if (!mobile) { await expect(page.locator('#network-canvas')).toBeVisible(); }
            await expect(memory.getByText('Keep receipts for seven days.')).toBeVisible();
            await expect(memory.getByText('Uncited', { exact: true })).toBeVisible();
            await memory.getByRole('searchbox').fill('unused keyword');
            await memory.getByRole('button', { name: 'Search', exact: true }).click();
            await expect(memory.getByText('No shared notes match this search.')).toBeVisible();
            await memory.getByRole('searchbox').fill('pricing');
            await memory.getByRole('searchbox').press('Enter');
            await expect(memory.getByRole('button', { name: 'app/pricing.py:1–1' })).toBeVisible();
            await page.getByRole('tab', { name: 'Code', exact: true }).click();
            await expect(page.locator('#source')).toBeVisible();
            await memoryTab.click();
            await expect(memory.getByRole('searchbox')).toHaveValue('pricing');
            await memory.getByRole('button', { name: 'app/pricing.py:1–1' }).click();
            await expect(memory).toBeHidden();
            await expect(page.locator('#file-name')).toHaveText('pricing.py');
        });
        test('old sample links open the dashboard without a workspace', async ({ page }) => {
            await page.goto(base + '/?view=sample&graph=dependencies&file=app%2Fcheckout.py');
            await expect(page.locator('#web-home')).toBeVisible();
            await expect(page.locator('#workspace')).toBeHidden();
            await expect(page.locator('#project-nav')).toBeHidden();
            await expect(page.getByRole('button', { name: 'Connect workspace' }).last()).toBeVisible();
            await expect(page.getByText(/sample project/i)).toHaveCount(0);
        });
        test('in-house account sign in, separate GitHub connection, profile and local sign out', async ({ page }) => {
            let user;
            let githubUser;
            let interruptLogout = true;
            await page.route('**/auth/session', route => route.fulfill({ json: { enabled: true, user } }));
            await page.route('**/auth/sign-out', route => {
                if (interruptLogout) { interruptLogout = false; return route.abort('failed'); }
                expect(route.request().method()).toBe('POST'); user = undefined;
                return route.fulfill({ json: { signedOut: true } });
            });
            await page.route('**/github/ui/session', route => route.fulfill({ json: { enabled: true, browserOnly: true,
                login: user ? githubUser : undefined, connectedLogin: user ? githubUser : undefined } }));
            await page.route('**/github/ui/dashboard', route => route.fulfill({ json: { repositories: [] } }));
            await page.goto(base + '/?view=dashboard');
            await expect(page.locator('#home-sign-in')).toHaveText('Sign in');
            await expect(page.locator('#home-title')).toHaveText('Welcome to CodeMap');
            await expect(page.locator('#home-create-organization')).toBeHidden();
            await expect(page.locator('#signin-steps li').nth(0)).toHaveAttribute('aria-current', 'step');
            await expect(page.locator('#connect-label')).toHaveText('Sign in');
            await expect(page.locator('#home-sign-in')).toHaveAttribute('href', /\/auth\/sign-in/);
            user = { issuer: 'https://auth.netgarage.in/api/oidc', sub: 'staff-1', name: 'Pilot teammate', emailVerified: true };
            await page.reload();
            await expect(page.locator('#home-sign-in')).toHaveText('Connect GitHub');
            await expect(page.locator('#home-title')).toHaveText('Connect your GitHub account');
            const organizationUrl = 'https://auth.netgarage.in/companies?from=codemap';
            await expect(page.locator('#home-create-organization')).toBeVisible();
            await expect(page.locator('#home-create-organization')).toHaveAttribute('href', organizationUrl);
            await expect(page.locator('#signin-steps li').nth(1)).toHaveAttribute('aria-current', 'step');
            await expect(page.locator('#home-repositories')).toBeHidden();
            await expect(page.locator('#home-sign-in')).toHaveAttribute('href', '/github/ui/sign-in');
            if (mobile) { await page.locator('#menu-open').click(); }
            await page.locator('[data-page=settings]').click();
            await expect(page.locator('#profile-login')).toHaveText('Pilot teammate');
            await expect(page.locator('#profile-description')).toContainText('GitHub not connected');
            await expect(page.locator('#account-type')).toHaveText('NetGarage account');
            const account = page.locator('#profile-account');
            await expect(account).toHaveAttribute('href', 'https://auth.netgarage.in/');
            await expect(account).toHaveAttribute('target', '_blank');
            await page.context().route('https://auth.netgarage.in/', route => route.fulfill({ body: 'NetGarage' }));
            const popup = page.waitForEvent('popup');
            await account.click();
            const opened = await popup;
            await expect(opened).toHaveURL('https://auth.netgarage.in/');
            await opened.close();
            await expect(page.locator('#settings-page #profile-signout')).toBeVisible();
            await expect(page.locator('#settings-create-organization')).toBeVisible();
            await expect(page.locator('#settings-create-organization')).toHaveAttribute('href', organizationUrl);
            await expect(page.getByRole('link', { name: 'Manage organizations' })).toHaveAttribute('href', 'https://auth.netgarage.in/companies');
            await expect(page.locator('#sidebar').getByRole('button', { name: 'Sign out', exact: true })).toHaveCount(0);
            await expect(page.getByRole('button', { name: 'Sign out', exact: true })).toHaveCount(1);
            await expect(page.locator('#settings-page #display-name')).toBeVisible();
            await expect(page.locator('#settings-page #default-graph')).toBeVisible();
            await expect(page.locator('#settings-page .settings-shortcuts')).toBeVisible();
            githubUser = 'github-person';
            await page.reload();
            await expect(page.locator('#profile-login')).toHaveText('Pilot teammate');
            await expect(page.locator('#profile-description')).toContainText('GitHub connected as @github-person');
            await expect(page.locator('#profile-github-disconnect')).toBeVisible();
            await page.locator('#profile-signout').click();
            await expect(page.locator('#profile-signout')).toBeEnabled();
            await expect(page.locator('#notice')).toContainText('Connection interrupted');
            await page.locator('#profile-signout').click();
            await expect(page.locator('#home-sign-in')).toHaveText('Sign in');
            await expect(page.locator('#home-create-organization')).toBeHidden();
            user = { issuer: 'https://auth.netgarage.in/api/oidc', sub: 'staff-1', name: 'Pilot teammate', emailVerified: true };
            await page.reload();
            if (mobile) { await page.locator('#menu-open').click(); }
            await page.locator('[data-page=settings]').click();
            await expect(page.locator('#profile-description')).toContainText('GitHub connected as @github-person');
            expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
        });
        test('signing out clears another open CodeMap tab', async ({ page, context }) => {
            let user = { issuer: 'https://auth.netgarage.in/api/oidc', sub: 'staff-tabs', name: 'Pilot teammate' };
            await context.route('**/auth/session', route => route.fulfill({ json: { enabled: true, user } }));
            await context.route('**/github/ui/session', route => route.fulfill({ json: { enabled: true, browserOnly: true } }));
            await context.route('**/auth/sign-out', route => { user = undefined; return route.fulfill({ json: { signedOut: true } }); });
            await page.goto(base + '/?view=dashboard');
            await expect(page.locator('#home-title')).toHaveText('Connect your GitHub account');
            const other = await context.newPage();
            await other.goto(base + '/?view=dashboard');
            await expect(other.locator('#home-title')).toHaveText('Connect your GitHub account');
            if (mobile) { await page.locator('#menu-open').click(); }
            await page.locator('[data-page=settings]').click();
            await page.locator('#profile-signout').click();
            await expect(page.locator('#home-title')).toHaveText('Welcome to CodeMap');
            await expect(other.locator('#home-title')).toHaveText('Welcome to CodeMap');
            await expect(other.locator('#workspace')).toBeHidden();
            await other.close();
        });
        test('account entry actions retain the requested repository and skip redundant dialogs', async ({ page }) => {
            let user;
            await page.route('**/auth/session', route => route.fulfill({ json: { enabled: true, user } }));
            await page.route('**/github/ui/session', route => route.fulfill({ json: { enabled: true, browserOnly: true } }));
            await page.route('**/auth/sign-in?*', route => route.fulfill({ contentType: 'text/html', body: '<title>Account redirect checked</title>' }));
            await page.route('**/github/ui/sign-in?*', route => route.fulfill({ contentType: 'text/html', body: '<title>GitHub redirect checked</title>' }));
            const destination = base + '/?repo=gh-1-2&file=src%2Fmain.ts';
            await page.goto(destination);
            await expect(page.locator('#home-title')).toHaveText('Welcome to CodeMap');
            if (mobile) { await page.locator('#mobile-connect').click(); }
            else { await page.locator('#connect').click(); }
            await page.waitForURL(url => url.pathname === '/auth/sign-in');
            const returnTo = new URL(page.url()).searchParams.get('returnTo');
            expect(new URL(returnTo, base).searchParams.get('repo')).toBe('gh-1-2');
            expect(new URL(returnTo, base).searchParams.get('file')).toBe('src/main.ts');
            user = { issuer: 'https://auth.netgarage.in/api/oidc', sub: 'staff-deep-link', name: 'Pilot teammate' };
            await page.goto(destination);
            await expect(page.locator('#home-title')).toHaveText('Connect your GitHub account');
            if (mobile) { await page.locator('#mobile-connect').click(); }
            else { await page.locator('#connect').click(); }
            await page.waitForURL(url => url.pathname === '/github/ui/sign-in');
            expect(new URL(page.url()).searchParams.get('repo')).toBe('gh-1-2');
        });
        test('connect, ownership, scorecards, templates, fleet and agent drafts, billing and agent setup', async ({ page, request }) => {
            const headers = { Authorization: 'Bearer ' + token };
            const state = await (await request.get(base + '/workspaces/local/pilot', { headers })).json();
            for (const item of state.components) { await request.post(base + '/workspaces/local/pilot', { headers, data: { action: 'component.remove', id: item.id } }); }
            for (const job of state.jobs) { await request.post(base + '/workspaces/local/pilot', { headers, data: { action: 'job.archive', id: job.id } }); }
            await page.locator(mobile ? '#mobile-connect' : '#connect').click();
            await page.locator('#workspace-id').fill('local'); await page.locator('#workspace-token').fill(token);
            await page.locator('#connect-submit').click();
            await expect(page.locator('#selection-name')).toHaveText('a.md');
            if (mobile) { await page.locator('#menu-open').click(); }
            await page.locator('[data-page=pilot]').click();
            await expect(page.getByText('Repository setup', { exact: true })).toBeVisible();
            await page.getByRole('button', { name: 'Add component', exact: true }).click();
            await page.getByLabel('Component name', { exact: true }).fill('Pilot service');
            await page.getByLabel('Owner · team or person').fill('Platform');
            await page.getByLabel('Documentation · indexed file path').fill('a.md');
            await page.getByRole('button', { name: 'Add component', exact: true }).click();
            await expect(page.getByRole('heading', { name: 'Pilot service', exact: true })).toBeVisible();
            await page.screenshot({ path: '/tmp/codemap-pilot-' + (mobile ? 'mobile' : 'desktop') + '.png' });
            await page.locator('#pilot-tabs').getByRole('button', { name: 'Scorecards', exact: true }).click();
            await expect(page.getByText('4 of 4 checks passing', { exact: true })).toBeVisible();
            await page.locator('#pilot-tabs').getByRole('button', { name: 'Templates', exact: true }).click();
            await page.getByRole('button', { name: 'Use template', exact: true }).first().click();
            await page.getByLabel('Name', { exact: true }).fill('Example'); await page.getByLabel('Owner', { exact: true }).fill('Platform');
            await page.getByRole('button', { name: 'Preview files' }).click();
            await expect(page.getByRole('heading', { name: 'README.md', exact: true })).toBeVisible();
            const downloading = page.waitForEvent('download'); await page.getByRole('button', { name: 'Download file bundle' }).click();
            expect((await downloading).suggestedFilename()).toBe('example.json');
            await page.locator('#pilot-tabs').getByRole('button', { name: 'Workflows', exact: true }).click();
            await page.getByRole('button', { name: 'New fleet change', exact: true }).click();
            await page.getByLabel('Job title', { exact: true }).fill('Rename example');
            await page.getByLabel('Instructions for the runner').fill('Update the text');
            await page.getByLabel('Find exact text', { exact: true }).fill('abc'); await page.getByLabel('Replace with', { exact: true }).fill('def');
            await page.getByLabel('Pilot service', { exact: true }).check();
            await page.getByRole('button', { name: 'Create reviewable draft' }).click();
            await expect(page.getByRole('heading', { name: 'Rename example', exact: true })).toBeVisible();
            await expect(page.getByRole('button', { name: 'Review execution' })).toBeDisabled();
            await page.getByText('Review tasks and 1 file changes', { exact: true }).click();
            await page.getByText('a.md · 1 replacements', { exact: true }).click();
            await expect(page.locator('.pilot-preview').filter({ hasText: /^def$/ })).toBeVisible();
            await page.getByRole('button', { name: 'New agent job', exact: true }).click();
            await page.getByLabel('Job title', { exact: true }).fill('Review service'); await page.getByLabel('Instructions for the runner').fill('Review ownership');
            await page.getByLabel('Pilot service', { exact: true }).check(); await page.getByRole('button', { name: 'Create reviewable draft' }).click();
            await expect(page.getByRole('heading', { name: 'Review service', exact: true })).toBeVisible();
            await page.locator('#pilot-tabs').getByRole('button', { name: 'Billing', exact: true }).click();
            await expect(page.getByText(/Billing is not enabled on this deployment/)).toBeVisible();
            expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
            if (mobile) { await page.locator('#menu-open').click(); }
            await page.locator('[data-page=connections]').click();
            await expect(page.getByRole('button', { name: 'Set up agent', exact: true })).toBeVisible();
            await expect(page.locator('#connection-verified')).toContainText('Waiting for the first codemap_context request');
            await page.getByRole('button', { name: 'Set up agent', exact: true }).click();
            await expect(page.locator('#mcp-url')).toHaveValue(base + '/workspaces/local/mcp');
        });
    });
}
for (const mobile of [false, true]) {
    test.describe(mobile ? 'Phone' : 'Desktop', () => {
        test.use({ viewport: mobile ? { width: 390, height: 844 } : { width: 1440, height: 900 }, hasTouch: mobile });
        test('GitHub picker, graph, agent grant and revocation with simulated GitHub', async ({ page, browserName }) => {
            const press = selector => mobile ? page.locator(selector).tap() : page.locator(selector).click();
            const repo = { id: 'ghp-' + 'a'.repeat(40), repository: 'team/store', revision: '12345678', state: 'ready', admin: true };
            let agents = [];
            let connected = false;
            await page.route('**/github/ui/**', async route => {
                const url = new URL(route.request().url());
                const action = url.pathname.split('/').pop();
                if (action === 'agent-create') {
                    expect(url.searchParams.get('scope')).toBe('read');
                    agents = [{ name: 'Helper', id: '1', persistent: true }];
                }
                if (action === 'connect') { connected = true; }
                if (action === 'agent-revoke') { agents = []; }
                const responses = {
                    session: { enabled: true, login: 'reader', browserOnly: true, installUrl: 'https://github.com/' },
                    installations: { installations: [{ id: 1, account: 'team' }] },
                    repositories: { repositories: [{ id: 2, name: repo.repository, connected, workspace: connected ? repo.id : undefined }] },
                    connect: repo, dashboard: { repositories: [repo] }, agents: { agents },
                    'agent-create': { persistent: true, credential: 'temporary-test-value', endpoint: base + '/workspaces/' + repo.id + '/mcp' },
                    'agent-revoke': {}
                };
                await route.fulfill({ json: responses[action] });
            });
            await page.route('**/workspaces/' + repo.id + '/**', async route => {
                if (route.request().url().endsWith('/status')) { return route.fulfill({ json: repo }); }
                await route.continue({ url: route.request().url().replace('/' + repo.id + '/', '/local/'),
                    headers: { Authorization: 'Bearer ' + token } });
            });
            await page.goto(base + '/?view=dashboard');
            await press('#home-repositories');
            await page.locator('#github-filter').fill('store');
            await press('#github-repos button');
            await expect(page.locator('#selection-name')).toHaveText('a.md');
            if (mobile) { await press('#menu-open'); }
            await press('#dashboard');
            const connectAgent = page.locator('#dashboard-repos').getByRole('button', { name: 'Connect agent' });
            if (mobile) { await connectAgent.tap(); } else { await connectAgent.click(); }
            await page.locator('#agent-name').fill('Helper');
            await press('#web-agent-create');
            await expect(page.locator('#web-agent-list')).toContainText('Helper · Read only');
            await expect(page.locator('#web-agent-list')).toContainText('Persistent · No scheduled expiry');
            await expect(page.locator('#web-agent-copy-prompt')).toBeVisible();
            await expect(page.locator('#web-agent-prompt')).toHaveValue(/temporary-test-value/);
            await expect(page.locator('#web-agent-prompt')).toHaveValue(/read-only repository overview/);
            await expect(page.locator('#web-agent-message')).toContainText('survives logout and deployments');
            await page.context().grantPermissions(browserName === 'webkit' ? ['clipboard-read'] : ['clipboard-read', 'clipboard-write']);
            await press('#web-agent-copy-prompt');
            const setupPrompt = await page.evaluate(() => navigator.clipboard.readText());
            expect(setupPrompt).toContain('Authorization header: Bearer temporary-test-value');
            expect(setupPrompt).toContain(base + '/workspaces/' + repo.id + '/mcp');
            expect(setupPrompt).toContain('verify access');
            await press('#web-agent-list button:text("Revoke")');
            await expect(page.locator('#web-agent-token')).toHaveValue('');
            await expect(page.locator('#web-agent-prompt')).toHaveValue('');
            await expect(page.locator('#web-agent-list')).toBeEmpty();
            await press('#web-agent-close');
            await press('#dashboard-repos button:text("Open graph")');
            await expect(page.locator('#network-canvas')).toBeVisible();
            await expect(page.locator('#graph-summary')).toContainText('1 of 1 files');
            await expect(page.locator('#selection-name')).toHaveText('a.md');
            await expect(page).toHaveURL(new RegExp('repo=' + repo.id));
            await page.reload();
            await expect(page.locator('#selection-name')).toHaveText('a.md');
        });
        test('persistent search, accessible file browser and code preserve graph context', async ({ page }) => {
            await openCheckout(page);
            if (mobile) { await page.locator('#mobile-map-options').click(); }
            await page.locator('#graph-help summary').click();
            await expect(page.locator('#graph-instructions')).toBeVisible();
            if (mobile) { await page.locator('[data-close-sheet=mobile-map-sheet]').click(); }
            await page.locator('#zoom-in').click();
            await expect(page.locator('#zoom-reset')).not.toHaveText('100%');
            await page.locator('#zoom-reset').click();
            if (!mobile) { await page.locator('#graph-help summary').click(); }
            if (mobile) { await page.locator('#mobile-map-search').click(); }
            await page.locator('#node-find').fill('checkout');
            await page.locator('#node-find').press('Enter');
            await expect(page.locator('#graph-match-count')).toContainText('1 of 2');
            await page.locator('#match-next').click();
            await expect(page.locator('#graph-match-count')).toContainText('2 of 2');
            await page.locator('#match-previous').click();
            await expect(page.locator('#selection-name')).toHaveText('app/checkout.py');
            if (mobile) { await page.locator('#mobile-map-search').click(); }
            await page.locator('#node-find').fill('not-a-real-file');
            await page.locator('#node-find').press('Enter');
            await expect(page.locator('#graph-match-count')).toContainText('No matches');
            await page.locator('#reset-network').click();
            if (mobile) { await page.locator('[data-close-sheet=mobile-search-sheet]').first().click(); await page.locator('#mobile-map-options').click(); }
            await page.locator('#browse-graph').click();
            if (mobile) {
                await page.locator('#graph-file-query').fill('app/orders.py');
                await page.locator('#graph-file-list button').click();
            } else {
                await page.locator('#graph-file-options').selectOption('app/orders.py');
                await expect(page.locator('#graph-file-relations')).toContainText('Imports 0');
                await page.locator('#graph-file-open').click();
            }
            await expect(page.locator('#selection-name')).toHaveText('app/orders.py');
            const canvas = page.locator('#network-canvas');
            await canvas.focus();
            await page.keyboard.press('ArrowRight');
            await expect(canvas).toHaveAttribute('aria-label', /Imports.*Imported by/);
            await expect(page.locator('#selection-name')).not.toHaveText('app/orders.py');
            const file = await page.locator('#selection-name').innerText();
            await page.keyboard.press('+');
            await expect(page.locator('#zoom-reset')).not.toHaveText('100%');
            const zoom = await page.locator('#zoom-reset').innerText();
            await page.keyboard.press('Enter');
            await expect(page.locator('#source')).toBeVisible();
            if (mobile) { await page.locator('button[data-pane=diagram]').click(); }
            await expect(canvas).toBeVisible();
            await expect(page.locator('#zoom-reset')).toHaveText(zoom);
            await expect(page.locator('#selection-name')).toHaveText(file);
            if (mobile) { await page.locator('#mobile-map-search').click(); }
            await page.locator('#node-language').selectOption('Java');
            await expect(page.locator('#graph-summary')).toContainText('Connections outside these filters are hidden');
            if (mobile) { await page.locator('[data-close-sheet=mobile-search-sheet]').first().click(); }
            if (mobile) {
                await page.setViewportSize({width:844,height:390});
                expect(await page.evaluate(() => document.documentElement.scrollHeight <= innerHeight)).toBe(true);
            }
        });
        test('graph fetch failure has inline retry and source failure keeps previous file identified', async ({ page }) => {
            await page.route('**/workspaces/local/network*', route => route.fulfill({status:503,json:{error:'Repository temporarily unavailable'}}));
            await page.locator(mobile ? '#mobile-connect' : '#connect').click();
            await page.locator('#workspace-id').fill('local');
            await page.locator('#workspace-token').fill(token);
            await page.locator('#connect-submit').click();
            await expect(page.locator('#network-status')).toContainText('temporarily unavailable');
            await expect(page.locator('#network-retry')).toBeVisible();
            await page.unroute('**/workspaces/local/network*');
            await page.locator('#network-retry').click();
            await expect(page.locator('#graph-summary')).toContainText('1 of 1 files');
            await page.route('**/workspaces/local/file*', route => route.fulfill({status:503,json:{error:'Please retry'}}));
            if (mobile) { await page.locator('#mobile-map-options').click(); }
            await page.locator('#browse-graph').click();
            await page.locator(mobile ? '#graph-file-list button' : '#graph-file-open').click();
            if (mobile) { await page.locator('button[data-pane=inspector]').click(); }
            await expect(page.locator('#source-message')).toContainText('previous file is still shown');
            await expect(page.locator('#source')).toContainText('abc');
            await page.unroute('**/workspaces/local/file*');
            await page.route('**/workspaces/local/file*', route => route.fulfill({status:401,json:{code:'sign_in_required',
                error:'Your CodeMap session expired. Sign in again; your saved repositories and maps are kept.'}}));
            await page.locator('#source-retry').click();
            await expect(page.locator('#source-message')).toContainText('Your CodeMap session expired');
            await expect(page.locator('#source-message')).toContainText('saved repositories and maps are kept');
            await expect(page.locator('#source-message')).not.toContainText('Check your GitHub connection');
            await expect(page.locator('#source-auth')).toHaveText('Sign in to CodeMap');
            await expect(page.locator('#source-auth')).toHaveAttribute('href', /^\/auth\/sign-in/);
            await expect(page.locator('#source')).toContainText('abc');
            await page.unroute('**/workspaces/local/file*');
            await page.locator('#source-retry').click();
            await expect(page.locator('#source-feedback')).toBeHidden();
        });
        if (mobile) {
            test('view-specific tools never operate on a hidden map and results can be dismissed', async ({ page }) => {
                await openCheckout(page);
                await page.locator('#mobile-map-search').tap();
                await page.locator('#node-find').fill('orders');
                await page.locator('#mobile-search-apply').tap();
                await expect(page.locator('#mobile-map-results')).toBeVisible();
                for (const view of ['dependencies','folders','languages']) {
                    await page.locator('#mobile-graph-view').selectOption(view);
                    await expect(page.locator('#mobile-map-search')).toBeHidden();
                    await expect(page.locator('#mobile-map-options')).toBeHidden();
                    await expect(page.locator('#mobile-map-summary')).toBeHidden();
                    await expect(page.locator('#mobile-map-results')).toBeHidden();
                }
                await page.locator('#mobile-graph-view').selectOption('network');
                await expect(page.locator('#mobile-map-results')).toBeVisible();
                await page.locator('#mobile-match-clear').tap();
                await expect(page.locator('#graph-matches')).toBeHidden();
                await expect(page.locator('#selection-name')).toHaveText('app/orders.py');
            });
            test('bottom tabs retain the map and browser back restores the current screen', async ({ page }) => {
                await openCheckout(page);
                const tabs = page.locator('.panes');
                const box = await tabs.boundingBox();
                expect(box.y + box.height).toBeLessThanOrEqual(844);
                expect(box.y).toBeGreaterThan(760);
                await page.locator('#zoom-in').tap();
                await expect(page.locator('#zoom-reset')).toHaveText('125%');
                await page.locator('#mobile-projects').tap();
                await expect(page.locator('#web-home')).toBeVisible();
                await expect(page.locator('#mobile-projects')).toHaveAttribute('aria-pressed','true');
                await page.locator('button[data-pane=diagram]').tap();
                await expect(page.locator('#zoom-reset')).toHaveText('125%');
                await page.locator('button[data-pane=files]').tap();
                await page.locator('#file-list [data-folder="app"]').click();
                await page.locator('#file-list [data-path="app/orders.py"]').tap();
                await expect(page.locator('#source')).toBeVisible();
                await expect(page.locator('button[data-pane=inspector]')).toHaveAttribute('aria-pressed','true');
                await expect(page).toHaveURL(/panel=inspector/);
                await page.goBack();
                await expect(page.locator('.files')).toBeVisible();
                await page.goForward();
                await expect(page.locator('#source')).toBeVisible();
                await expect(page.locator('#file-name')).toHaveText('orders.py');
            });
            test('custom graph menus work on touch and Escape closes only the open menu', async ({ page }) => {
                await openCheckout(page);
                const graph = page.getByRole('combobox', { name: 'Graph view' });
                await graph.tap();
                await page.getByRole('option', { name: 'Dependencies' }).tap();
                await expect(graph).toHaveText('Dependencies');
                await graph.tap();
                await page.getByRole('option', { name: 'Network' }).tap();
                await page.locator('#mobile-map-search').tap();
                const language = page.getByRole('combobox', { name: 'Graph language' });
                await language.tap();
                await expect(page.getByRole('listbox')).toBeVisible();
                await language.press('Escape');
                await expect(page.getByRole('listbox')).toBeHidden();
                await expect(page.locator('#mobile-search-sheet')).toBeVisible();
                await language.tap();
                await page.getByRole('option', { name: 'Python' }).tap();
                await expect(language).toContainText('Python');
                await page.locator('#reset-network').tap();
                await expect(page.locator('#node-language')).toHaveValue('');
                await expect(language).not.toContainText('Python');
            });
            test('search sheets fit a reduced viewport and return controls to desktop', async ({ page }) => {
                await openCheckout(page);
                await page.locator('#mobile-map-search').tap();
                await expect(page.locator('#mobile-search-sheet')).toBeVisible();
                await page.locator('#node-find').fill('orders.py');
                await page.setViewportSize({width:390,height:500});
                await expect(page.locator('.panes')).toBeHidden();
                const sheet = await page.locator('#mobile-search-sheet').boundingBox();
                expect(sheet.y).toBeGreaterThanOrEqual(0);
                expect(sheet.y + sheet.height).toBeLessThanOrEqual(500);
                await page.setViewportSize({width:390,height:844});
                await page.locator('#node-find').press('Enter');
                await expect(page.locator('#mobile-search-sheet')).toBeHidden();
                await expect(page.locator('#selection-name')).toHaveText('app/orders.py');
                await expect(page.locator('.panes')).toBeVisible();
                await page.locator('#mobile-map-search').tap();
                await page.setViewportSize({width:1440,height:900});
                await expect(page.locator('#mobile-search-sheet')).toBeHidden();
                await expect(page.locator('#node-find')).toBeVisible();
                await expect(page.locator('#graph-tools #graph-search')).toBeVisible();
                await expect(page.locator('#selection-trace')).toBeVisible();
                await expect(page.locator('.panes')).toBeHidden();
            });
            test('peripheral nodes remain tappable clear of help and zoom controls', async ({ page }) => {
                await openCheckout(page);
                for (const helpOpen of [false, true]) {
                    if (helpOpen) { await page.locator('#mobile-map-options').click(); await page.locator('#graph-help summary').click(); await page.locator('[data-close-sheet=mobile-map-sheet]').click(); }
                    for (const target of ['client/Order.java', 'README.md']) {
                        let point;
                        await expect.poll(async () => {
                            point = await page.locator('#network-canvas').evaluate((canvas, target) => {
                                const box = canvas.getBoundingClientRect();
                                for (let y = 6; y < box.height - 6; y += 6) {
                                    for (let x = 6; x < box.width - 6; x += 6) {
                                        canvas.dispatchEvent(new PointerEvent('pointermove', {clientX:box.x+x,clientY:box.y+y,pointerType:'mouse'}));
                                        if (canvas.title === target && document.elementFromPoint(box.x+x,box.y+y) === canvas) { return {x:box.x+x,y:box.y+y}; }
                                    }
                                }
                            }, target);
                            return !!point;
                        }, { message: target + " help open=" + helpOpen }).toBe(true);
                        await page.touchscreen.tap(point.x, point.y);
                        await expect(page.locator('#selection-name')).toHaveText(target);
                    }
                }
            });
            test('opening a file from Files always shows Code after inspecting Details', async ({ page }) => {
                await openCheckout(page);
                await page.locator('#selection-source').click();
                await page.locator('#details-tab').click();
                await page.locator('button[data-pane=files]').click();
                await page.locator('#file-list [data-folder="app"]').click();
                await page.locator('#file-list [data-path="app/orders.py"]').click();
                await expect(page.locator('#source')).toBeVisible();
                await expect(page.locator('#code-tab')).toHaveAttribute('aria-selected','true');
                await expect(page.locator('#file-name')).toHaveText('orders.py');
            });
            test('two finger pinch zooms and touch cancellation does not change selection', async ({ page, context, browserName }) => {
                test.skip(browserName !== 'chromium', 'Two-finger touch injection requires the Chrome DevTools Protocol.');
                await openCheckout(page);
                const client = await context.newCDPSession(page);
                const box = await page.locator('#network-canvas').boundingBox();
                const x = box.x+box.width/2, y = box.y+box.height*.55;
                const touch = (id, offset) => ({id, x:x+offset,y,radiusX:5,radiusY:5});
                await client.send('Input.dispatchTouchEvent',{type:'touchStart',touchPoints:[touch(1,-35),touch(2,35)]});
                for (const distance of [45,55,65,75]) {
                    await client.send('Input.dispatchTouchEvent',{type:'touchMove',touchPoints:[touch(1,-distance),touch(2,distance)]});
                }
                await client.send('Input.dispatchTouchEvent',{type:'touchEnd',touchPoints:[]});
                await expect(page.locator('#zoom-reset')).not.toHaveText('100%');
                await expect(page.locator('#selection-name')).toHaveText('app/checkout.py');
                await client.send('Input.dispatchTouchEvent',{type:'touchStart',touchPoints:[touch(3,-30)]});
                await client.send('Input.dispatchTouchEvent',{type:'touchMove',touchPoints:[touch(3,-10)]});
                await client.send('Input.dispatchTouchEvent',{type:'touchCancel',touchPoints:[]});
                await expect(page.locator('#selection-name')).toHaveText('app/checkout.py');
                await page.locator('#zoom-reset').click();
                await expect(page.locator('#zoom-reset')).toHaveText('100%');
                await client.detach();
            });
        }
        test('explore, trace, recover credentials, connect and inspect source', async ({ page }) => {
            await openCheckout(page);
            const press = selector => mobile ? page.locator(selector).tap() : page.locator(selector).click();
            if (mobile) { await press('#mobile-map-search'); }
            await page.locator('#node-language').selectOption('Go');
            await expect(page.locator('#graph-summary')).toContainText('2 of 14 files');
            await press('#reset-network');
            await expect(page.locator('#node-language')).toHaveValue('');
            await page.locator('#node-find').fill('checkout.py');
            await press(mobile ? '#mobile-search-apply' : '#graph-search button:not([type])');
            await expect(page.locator('#selection-name')).toHaveText('app/checkout.py');
            if (mobile) { await press('#mobile-file-actions'); }
            await press('#selection-trace');
            await press('#outgoing button[title="app/orders.py"]');
            await expect(page.locator('#trace-status')).toContainText('1 import');
            await press('#close-trace');
            if (mobile) { await page.locator('#mobile-graph-view').selectOption('network'); }
            else { await press('[data-graph=network]'); }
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
            if (mobile) { await press('button[data-pane=diagram]'); }
            await expect(page.locator('#network-canvas')).toBeVisible();
            expect(page.url()).not.toContain(token);
            expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
        });
    });
}
test('repository picker isolates GitHub owners and sorts every page by push time', async ({ page }) => {
    const requests = [];
    await page.route('**/github/ui/**', async route => {
        const url = new URL(route.request().url());
        const query = url.searchParams;
        const owner = query.get('installationId');
        const first = query.get('page') === '1';
        const action = url.pathname.split('/').pop();
        if (action === 'repositories') { requests.push(owner); }
        const responses = {
            session: { enabled: true, login: 'reader', browserOnly: true, installUrl: 'https://github.com/' },
            installations: first ? { installations: [{ id: 12, account: 'studio', type: 'Organization' }], next: 2 }
                : { installations: [{ id: 3, account: 'reader', type: 'User' }] },
            repositories: owner === '3' ? { repositories: [{ id: 6, name: 'reader/personal' }] } :
                first ? { repositories: [{ id: 7, name: 'studio/empty', pushedAt: null },
                    { id: 8, name: 'studio/old', pushedAt: '2025-06-22T00:00:00Z' }], next: 2 } :
                    { repositories: [{ id: 9, name: 'studio/team', private: true, pushedAt: '2026-01-04T00:00:00Z' }] },
            dashboard: { repositories: [] }
        };
        if (action === 'connect') { return route.fulfill({ status: 403, json: { error: 'Access changed' } }); }
        await route.fulfill({ json: responses[action] });
    });
    await page.goto(base + '/?view=dashboard');
    await page.locator('#home-repositories').click();
    const names = page.locator('#github-repos strong');
    await expect(names).toHaveText(['reader/personal']);
    expect(requests).toEqual(['3']);
    await page.getByRole('combobox', { name: /account or organization/i }).click();
    await page.getByRole('option', { name: 'studio · Organization' }).click();
    await expect(names).toHaveText(['studio/team', 'studio/old', 'studio/empty']);
    expect(requests).toEqual(['3', '12', '12']);
    const rows = page.locator('#github-repos button');
    await rows.first().press('ArrowDown');
    await expect(rows.nth(1)).toBeFocused();
    await page.locator('#github-filter').fill('team');
    await expect(names).toHaveText(['studio/team']);
    const connect = page.waitForRequest(req => req.url().includes('/github/ui/connect?'));
    await rows.first().click();
    const query = new URL((await connect).url()).searchParams;
    expect(query.get('installationId')).toBe('12');
    expect(query.get('repositoryId')).toBe('9');
    await expect(page.locator('#github-message')).toHaveText('Access changed');
});

test('React Bits follows the active workspace controls and respects reduced motion', async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await openCheckout(page);
    await expect(page.locator('.files-title .gradient-text__content')).toHaveText('Explorer');
    const zoom = page.locator('#zoom-in');
    await zoom.hover();
    await expect.poll(() => zoom.locator('svg').evaluate(icon => parseFloat(getComputedStyle(icon).scale))).toBeGreaterThan(1);
    await expect(page.locator('.graph-controls .spotlight-card__light')).toHaveCount(0);
    await page.emulateMedia({ reducedMotion: 'reduce' });
    await expect(page.locator('.bits-dock, .card-light')).toHaveCount(0);
    await zoom.click();
    await expect(page.locator('#zoom-reset')).not.toHaveText('100%');
});

test('focus follows search and restores the full network', async ({ page }) => {
    await openCheckout(page);
    const toggle = page.locator('#focus-connections');
    const summary = page.locator('#graph-summary');
    await expect(summary).toContainText('14 of 14 files');
    const original = await summary.textContent();
    await toggle.click();
    await expect(toggle).toHaveAttribute('aria-pressed', 'true');
    await expect(summary).toContainText('Focus ·');
    await page.locator('#node-find').fill('README.md');
    await page.locator('#node-find').press('Enter');
    await expect(page.locator('#file-name')).toHaveText('README.md');
    await expect(summary).toHaveText('Focus · 1 of 14 files · 0 visible imports');
    await toggle.click();
    await expect(summary).toHaveText(original);
    await expect(page.locator('#file-name')).toHaveText('README.md');
});

test('graph filters, find, usage and browser history', async ({ page }) => {
    await page.locator('[data-page=usage]').click();
    await expect(page.locator('#metrics .stat').first()).toContainText('File opens0');
    await page.reload();
    await expect(page.locator('#usage-page')).toBeVisible();
    await page.goBack();
    await openCheckout(page);
    await page.locator('#node-language').selectOption('Python');
    await page.locator('#node-folder').selectOption('app/');
    await page.locator('#node-find').fill('orders.py');
    await page.locator('#node-find').press('Enter');
    await expect(page.locator('#file-name')).toHaveText('orders.py');
    await page.locator('[data-graph=dependencies]').click();
    await expect(page.locator('#trace-imports')).toBeVisible();
    await page.locator('#dashboard').click();
    await expect(page.locator('#web-home')).toBeVisible();
    await page.goBack();
    await expect(page.locator('#file-name')).toHaveText('orders.py');
    await expect(page.locator('#trace-imports')).toBeVisible();
    await page.reload();
    await expect(page.locator('#web-home')).toBeVisible();
    await expect(page.locator('#home-status')).toContainText('Reconnect this workspace');
});
test('trace from mobile file explorer returns to diagram', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await openCheckout(page);
    await page.locator('#mobile-graph-view').selectOption('dependencies');
    await page.locator('#trace-imports').click();
    await page.locator('button[data-pane=files]').click();
    await page.locator('#file-list [data-folder="app"]').click();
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
    await expect(page.locator('#graph-summary')).toContainText('5000 of 5000 files');
    const canvas = page.locator('#network-canvas');
    await canvas.focus();
    await page.keyboard.press('ArrowLeft');
    await expect(canvas).toHaveAttribute('aria-label', /^src\/file4999.ts/);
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
    await page.locator('#browse-graph').click();
    await expect(page.locator('#graph-file-options option')).toHaveCount(100);
    await page.locator('#graph-file-query').fill('file4999.ts');
    await expect(page.locator('#graph-file-options option')).toHaveCount(1);
    await expect(page.locator('#graph-file-relations')).toContainText('Imports 2');
    await page.locator('#graph-file-open').click();
    await expect(canvas).toHaveAttribute('aria-label', /file4999.ts/);
});

test('per-tab previous page and coverage for mixed-language repositories', async ({ page }) => {
    await fs.writeFile(path.join(root, 'untouched.rs'), 'fn foo() {}');
    await fs.writeFile(path.join(root, 'untouched.rb'), 'def foo; end');
    await fs.writeFile(path.join(root, 'many.md'), Array.from({length: 250}, (_, n) =>
        'x'.repeat(n % 2 ? 1900 : 300)).join('\n'));
    await page.locator('#connect').click();
    await page.locator('#workspace-id').fill('local');
    await page.locator('#workspace-token').fill(token);
    await page.locator('#workspace-token').press('Enter');
    await page.getByRole('button', { name: 'Index coverage' }).click();
    await expect(page.locator('#unsupported-list')).toContainText('untouched.rb');
    await expect(page.locator('#unsupported-list')).not.toContainText('untouched.rs');
    await page.locator('#coverage-details button').click();
    await page.locator('#node-language').selectOption('Rust');
    await expect(page.locator('#graph-summary')).toContainText('1 of');
    await page.locator('#file-list [data-path="untouched.rs"]').click();
    await expect(page.locator('#file-language')).toHaveText('Rust');
    await expect(page.locator('#source')).toContainText('fn foo()');
    await expect(page.locator('#source .keyword')).toContainText('fn');
    await page.locator('#node-language').selectOption('');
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

test('project bar, map centering and agent scope follow the workspace selection', async ({ page }) => {
    await page.emulateMedia({ reducedMotion: 'reduce' });
    await openCheckout(page);
    await expect(page.locator('#repo-mode')).toHaveText('Workspace');
    const canvas = page.locator('#network-canvas');
    await page.locator('#file-list [data-folder="app"]').click();
    await page.locator('#file-list [data-path="app/orders.py"]').click();
    await expect(page.locator('#file-name')).toHaveText('orders.py');
    await page.locator('#recenter').click();
    await expect.poll(async () => {
        const box = await canvas.boundingBox();
        await page.mouse.move(box.x + box.width/2, box.y + box.height/2);
        return canvas.getAttribute('title');
    }).toBe('app/orders.py');
    await page.locator('#agent-access').click();
    await expect(page.locator('#connections-page')).toContainText('map filters do not restrict access');
    await expect(page.locator('#connection-status')).toContainText('Your workspace token grants full access');
    await page.locator('#account-close').click();
    await expect(page.locator('#selection-name')).toHaveText('app/orders.py');
    await page.locator('#repo-access').click();
    await expect(page.locator('#workspace-id')).toBeVisible();
});

test('handoff preview limits source to an explicit opt-in and resets on dismissal', async ({ page }) => {
    await openCheckout(page);
    await page.locator('#handoff-open').click();
    const preview = page.locator('#handoff-content');
    await expect(preview).toHaveValue(/app\/checkout.py:1–19/);
    await expect(preview).toHaveValue(/tests\/test_checkout.py/);
    await expect(preview).not.toHaveValue(/def checkout/);
    await page.locator('#handoff-source').check();
    await expect(preview).toHaveValue(/7: def checkout/);
    await page.keyboard.press('Escape');
    await page.locator('#handoff-open').click();
    await expect(preview).not.toHaveValue(/def checkout/);
});

test('docked explorer and inspector preserve selection across resizing and focused views', async ({ page }) => {
    await openCheckout(page);
    await page.setViewportSize({ width: 1440, height: 900 });
    const map = page.locator('#network-canvas');
    const initial = await map.boundingBox();
    await page.locator('#hide-inspector').click();
    await page.locator('#toggle-nav').click();
    await expect(page.locator('#file-scroll')).toBeHidden();
    await expect.poll(async () => (await map.boundingBox()).width).toBeGreaterThan(initial.width);
    await page.keyboard.press('/');
    await expect(page.locator('#filter')).toBeFocused();
    await page.locator('#filter').fill('total_for');
    await page.locator('#file-list [data-path="app/pricing.py"]').click();
    await page.locator('#selection-source').click();
    await expect(page.locator('#source')).toContainText('def total_for');
    const inspector = page.getByRole('complementary', {name:'File inspector'});
    const width = (await inspector.boundingBox()).width;
    await page.getByRole('separator', {name:'Resize inspector'}).press('ArrowLeft');
    await expect.poll(async () => (await inspector.boundingBox()).width).toBeGreaterThan(width);
    await page.setViewportSize({ width: 390, height: 844 });
    await expect(page.locator('#source')).toBeVisible();
    await page.setViewportSize({ width: 1280, height: 800 });
    await expect(page.locator('#file-name')).toHaveText('pricing.py');
    await expect(page.locator('#network-canvas')).toBeVisible();
});

test('signed-out visitors see only the account entry page on desktop and phone', async ({ page }) => {
    const { createServer } = require('node:http');
    let app;
    const gateway = createServer((request, response) => void app.handleRequest(request, response));
    await new Promise(resolve => gateway.listen(0, '127.0.0.1', resolve));
    const origin = 'http://127.0.0.1:' + gateway.address().port;
    try {
        const state = path.join(dir, 'auth-state'); await fs.mkdir(state);
        app = await createCloudServer({ CODEMAP_STATE_DIR: state,
            CODEMAP_WORKSPACES: JSON.stringify([{ id: 'local', root, token }]), CODEMAP_REQUIRE_AUTH: '1',
            CODEMAP_PUBLIC_ORIGIN: origin, NETGARAGE_AUTH_CLIENT_ID: 'test-client',
            NETGARAGE_AUTH_CLIENT_SECRET: 'test-secret', CODEMAP_CONNECTIONS_KEY: 'a'.repeat(64) },
            { assetsDir: path.resolve('dist/cloud-web') });
        for (const viewport of [{ width: 1440, height: 900 }, { width: 912, height: 768 }, { width: 390, height: 844 }, { width: 320, height: 640 }]) {
            await page.setViewportSize(viewport);
            const home = await page.goto(origin + '/');
            expect(home.status()).toBe(200);
            await expect(page.locator('h1 .gradient-text__content')).toHaveText('connects.');
            if (viewport.width === 1440) {
                const card = page.locator('#workflow li').first();
                await card.hover();
                await expect(card.locator('.spotlight-card__light')).toHaveCount(0);
            }
            await expect(page.locator('link[rel=canonical]')).toHaveAttribute('href', origin + '/');
            await expect(page.locator('h1')).toHaveCount(1);
            const schema = JSON.parse(await page.locator('script[type="application/ld+json"]').textContent());
            expect(schema.url).toBe(origin + '/');
            await expect(page.locator('meta[property="og:image"]')).toHaveAttribute('content', schema.image);
            const image = await page.request.get(schema.image);
            expect(image.headers()['content-type']).toBe('image/png');
            const bytes = await image.body();
            expect([bytes.readUInt32BE(16), bytes.readUInt32BE(20)]).toEqual([1200, 630]);
            await expect(page.locator('.layers')).toBeVisible();
            expect(await page.locator('.layers').evaluate(img => img.naturalWidth)).toBeGreaterThan(0);
            await page.getByRole('link', { name: 'Try the demo' }).click();
            await expect(page).toHaveURL(origin + '/#tour');
            expect(schema.offers.price).toBe('0');
            const pricing = page.getByRole('region', { name: 'Free for individual users.' });
            await expect(pricing.getByRole('link', { name: 'Get started for free' })).toHaveAttribute('href', /\/auth\/sign-in\?returnTo=/);
            await expect(pricing.getByRole('heading', { name: 'Heavy users and large teams' })).toBeVisible();
            await page.getByText('How much does CodeMap cost?').click();
            for (const section of [pricing, page.locator('#faq')]) {
                const email = section.getByRole('link', { name: 'adityamali@netgarage.in' });
                await expect(email).toBeVisible();
                await expect(email).toHaveAttribute('href', 'mailto:adityamali@netgarage.in');
            }
            expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
            await page.goto(origin + '/?workspace=local');
            await expect(page).toHaveURL(/\/auth\/login\?/);
            await expect(page.getByRole('heading', { name: 'See how your code connects.' })).toBeVisible();
            const logo = page.locator('nav .brand img');
            await expect(logo).toHaveAccessibleName('CodeMap');
            await expect.poll(() => logo.evaluate(img => img.naturalWidth)).toBeGreaterThan(0);
            const href = await page.locator('link[rel="icon"]').getAttribute('href');
            const favicon = await page.request.get(origin + href);
            expect(favicon.headers()['content-type']).toContain('image/svg+xml');
            const signin = page.getByRole('link', { name: 'Sign in or create an account' });
            await expect(signin).toHaveAttribute('href', /\/auth\/sign-in\?returnTo=/);
            await expect(page.locator('body')).toHaveCSS('color', 'rgb(250, 250, 250)');
            await expect(signin).toHaveAccessibleName(/Continue with NetGarage/);
            expect(await page.locator('.graph code').evaluateAll(nodes => nodes.every(node => {
                const box = node.getBoundingClientRect();
                return box.left >= 0 && box.right <= innerWidth && box.height < 48;
            }))).toBe(true);
            await page.locator('label[for=impact]').click();
            await expect(page.getByRole('heading', { name: 'Trace a change' })).toBeVisible();
            await page.locator('label[for=memory]').click();
            await expect(page.getByRole('heading', { name: 'Pick up a decision' })).toBeVisible();
            await expect(page.locator('#workspace')).toHaveCount(0);
            expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
            expect((await page.request.get(origin + '/workbench.js')).status()).toBe(401);
            expect((await page.request.get(origin + '/effects.js')).status()).toBe(401);
        }
    } finally {
        gateway.closeAllConnections(); await new Promise(resolve => gateway.close(resolve));
        app?.close();
    }
});

test('dashboard filters, project picker and page layouts stay usable across widths', async ({ page }) => {
    const repositories = ['ready', 'queued', 'stale'].map((state, i) => ({
        id: 'gh-1-' + (i + 1), repository: ['team/orders', 'team/gateway', 'team/checkout'][i],
        revision: 'abcdef012345', admin: true, state,
        preview: { files: 3, imports: 2, language: 'TypeScript', arcs: [[0, 1, 1], [0, 2, 1]], columns: 3 }
    }));
    await page.route('**/github/ui/**', route => route.fulfill({ json: route.request().url().includes('dashboard')
        ? { repositories } : { enabled: true, browserOnly: true, login: 'reader' } }));
    await page.goto(base + '/?view=dashboard');
    await expect(page.locator('#dashboard-repos li')).toHaveCount(3);
    await expect(page.locator('#dashboard-title .gradient-text__content')).toHaveText('Connected repositories');
    await expect(page.locator('#sync-percent')).toHaveText('33%');
    await expect(page.locator('#total-files')).toHaveText('9');
    await expect(page.locator('#total-imports')).toHaveText('6');
    await expect(page.locator('.import-arcs')).toHaveCount(3);
    const layout = page.getByRole('button', { name: 'Compact list' });
    await layout.click();
    await page.reload();
    await expect(layout).toHaveAttribute('aria-pressed', 'true');
    await expect(page.locator('#dashboard-repos')).toHaveClass(/compact-list/);
    await layout.click();
    await expect(layout).toHaveAttribute('aria-pressed', 'false');
    await page.locator('.repo-card').first().hover();
    await expect(page.locator('.repo-card .spotlight-card')).toHaveCount(0);
    await page.locator('#sync-breakdown button').filter({ hasText: 'Needs attention' }).click();
    await expect(page.locator('.repo-card:visible h3')).toHaveText('team/checkout');
    await page.locator('#repo-query').fill('orders');
    await page.locator('#clear-repo-filter').click();
    await expect(page.locator('.repo-card:visible')).toHaveCount(3);
    for (const width of [1360, 920, 390, 320]) {
        await page.setViewportSize({ width, height: 820 });
        for (const name of ['dashboard', 'connections', 'recent', 'pilot', 'usage', 'settings']) {
            if (width <= 730) { await page.locator('#menu-open').click(); }
            await page.locator(name === 'dashboard' ? '#dashboard' : '[data-page=' + name + ']').click();
            const surface = page.locator(name === 'dashboard' ? '#web-home' : '#account');
            await expect(surface).toBeVisible();
            if (name === 'dashboard') {
                await expect(page.locator('#home-repositories')).toBeVisible();
                await expect(page.locator('#dashboard-repos li')).toHaveCount(3);
                const row = page.locator('.repo-card').first();
                expect(await row.evaluate(card => {
                    const buttons = [...card.querySelectorAll('button')];
                    return buttons.every(b => b.getBoundingClientRect().top === buttons[0].getBoundingClientRect().top);
                }), 'Single action row at ' + width).toBe(true);
            }
            if (name === 'recent' || name === 'pilot') { await expect(page.locator('#picker-list button')).toHaveCount(3); }
            if (name === 'connections') {
                await page.locator('#connection-filter').fill('orders');
                await expect(page.locator('#connection-list .setting:visible')).toHaveCount(1);
            }
            expect(await surface.evaluate(el => el.scrollWidth - el.clientWidth), name + ' at ' + width).toBeLessThanOrEqual(1);
        }
    }
});

test('recent files restore selection and icon dismissals retain accessible names', async ({ page }) => {
    await openCheckout(page);
    await page.locator('#file-list [data-folder="app"]').click();
    await page.locator('#file-list [data-path="app/orders.py"]').click();
    await expect(page.locator('#file-name')).toHaveText('orders.py');
    await page.locator('[data-page=usage]').click();
    await expect(page.locator('#activity-log')).toContainText('app/orders.py');
    await page.locator('#reset-usage').click();
    await expect(page.locator('#activity-log .activity-entry')).toHaveCount(0);
    await page.locator('#dashboard').click();
    await page.locator('[data-page=recent]').click();
    await page.locator('#recent-filter').fill('app/orders');
    await page.locator('#recent-list button').click();
    await expect(page.locator('#workspace')).toBeVisible();
    await expect(page.locator('#file-name')).toHaveText('orders.py');
    const controls = page.locator('dialog .dialog-head button, #close-trace, #hide-inspector, [data-tab-action^="close:"]');
    expect(await controls.count()).toBeGreaterThan(10);
    expect(await controls.evaluateAll(nodes => nodes.every(button => button.getAttribute('aria-label') &&
        !button.textContent.trim() && button.querySelector('use[href="#i-close"]')))).toBe(true);
    await page.locator('#details-tab').press('ArrowRight');
    await expect(page.locator('#memory-tab')).toBeFocused();
    await expect(page.locator('#agent-memory')).toBeVisible();
    await page.locator('#code-tab').click();
    await expect(page.locator('#agent-memory')).toBeHidden();
});

test('status feedback, Escape and destructive confirmation work with reduced motion', async ({ page }) => {
    const states = ['ready', 'pending', 'stale', 'error'];
    const repositories = states.map((state, index) => ({ id: 'gh-1-' + (index + 1), state,
        admin: true, repository: 'team/' + state, revision: 'abcdef012345' }));
    let removals = 0;
    await page.emulateMedia({ reducedMotion: 'reduce' });
    await page.route('**/github/ui/session', route => route.fulfill({ json: { enabled: true, login: 'owner' } }));
    await page.route('**/github/ui/dashboard', route => route.fulfill({ json: { repositories } }));
    await page.route('**/github/ui/disconnect*', route => {
        removals++;
        repositories.shift();
        return route.fulfill({ json: {} });
    });
    await page.goto(base + '/?view=dashboard');
    const badges = page.locator('.sync-state');
    await expect(badges).toHaveText(['Up to date', 'Waiting to index', 'Update failed · previous index available', 'Index failed']);
    expect(await badges.evaluateAll(nodes => nodes.map(node => node.querySelector('use').getAttribute('href'))))
        .toEqual(['#i-success', '#i-progress', '#i-warning', '#i-error']);
    const remove = page.locator('.repo-card .disconnect').first();
    await remove.click();
    const dialog = page.getByRole('alertdialog');
    await expect(dialog).toHaveAccessibleName('Disconnect team/ready for everyone?');
    await expect(dialog.getByRole('button', { name: 'Cancel' })).toBeFocused();
    await expect(dialog).toHaveCSS('animation-name', 'none');
    await page.keyboard.press('Escape');
    await expect(dialog).toBeHidden();
    await expect(remove).toBeFocused();
    await remove.press('Enter');
    await page.keyboard.press('Enter');
    await expect(dialog).toBeHidden();
    expect(removals).toBe(0);
    await remove.click();
    await dialog.getByRole('button', { name: 'Disconnect' }).click();
    await expect(badges).toHaveCount(3);
    expect(removals).toBe(1);
    await page.locator('[data-page=connections]').click();
    const filter = page.locator('#connection-filter');
    await filter.fill('stale');
    await filter.press('Escape');
    await expect(filter).toHaveValue('');
    await expect(page.locator('#connections-page')).toBeVisible();
});

test('appearance and editor settings persist and reset together', async ({ page }) => {
    await page.evaluate(() => localStorage.setItem('codemap.ui.theme', 'midnight'));
    await page.goto(base + '/?view=dashboard&page=settings');
    await expect(page.locator('#profile-account')).not.toHaveAttribute('href', /.+/);
    await expect(page.locator('#desktop-scale')).toHaveValue('0.9');
    await expect(page.getByRole('radiogroup', { name: 'Color theme' })).toHaveCount(0);
    await expect(page.locator('body')).toHaveCSS('background-color', 'rgb(18, 18, 18)');
    await page.getByRole('radio', { name: 'Violet' }).check();
    await page.locator('#compactRepositories').check();
    await page.locator('#desktop-scale').selectOption('0.95', { force: true });
    for (const id of ['line-spacing', 'tab-width']) {
        await page.locator('#' + id).selectOption({ index: 0 }, { force: true });
    }
    await page.reload();
    await expect(page.locator('html')).toHaveAttribute('data-accent', 'violet');
    await expect(page.locator('#dashboard-repos')).toHaveClass(/compact-list/);
    await expect(page.locator('#desktop-scale')).toHaveValue('0.95');
    await expect(page.locator('#source')).toHaveCSS('tab-size', '2');
    await expect(page.locator('#source')).toHaveCSS('line-height', '19.5px');
    await page.locator('#restore-settings').click();
    await expect(page.locator('html')).toHaveAttribute('data-accent', 'mint');
    await expect(page.locator('#desktop-scale')).toHaveValue('0.9');
    await expect(page.locator('#compactRepositories')).not.toBeChecked();
    await expect(page.locator('#source')).toHaveCSS('tab-size', '4');
});

test('custom menus commit, cancel and reflect restored preferences', async ({ page }) => {
    const repositories = ['ready', 'queued'].map((state, i) => ({
        id: 'gh-1-' + (i + 1), repository: 'team/' + state, state, revision: 'abcdef012345'
    }));
    await page.route('**/github/ui/**', route => route.fulfill({ json: route.request().url().includes('dashboard')
        ? { repositories } : { enabled: true, browserOnly: true, login: 'reader' } }));
    await page.goto(base + '/?view=dashboard');
    const status = page.getByRole('combobox', { name: 'Sync status' });
    await status.click();
    await status.press('ArrowDown');
    await status.press('Escape');
    await expect(status).toBeFocused();
    await expect(status).toHaveText('All statuses');
    await expect(page.getByRole('listbox')).toBeHidden();
    await status.click();
    await page.getByRole('option', { name: 'Up to date' }).click();
    await expect(page.locator('.repo-card:visible h3')).toHaveText('team/ready');
    await status.press('i');
    await status.press('Enter');
    await expect(page.locator('.repo-card:visible h3')).toHaveText('team/queued');
    await page.locator('#repo-query').fill('absent');
    await page.locator('#clear-repo-filter').click();
    await expect(status).toHaveText('All statuses');
    await page.locator('[data-page=settings]').click();
    const font = page.getByRole('combobox', { name: 'Editor font size' });
    await font.click();
    await font.press('End');
    await font.press('Enter');
    await expect(font).toHaveText('16');
    await expect(page.locator('#source')).toHaveCSS('font-size', '16px');
    await page.locator('#restore-settings').click();
    await expect(font).toHaveText('13');
    await font.click();
    await font.press('Tab');
    await expect(page.getByRole('listbox')).toBeHidden();
});

for (const width of [1440, 390, 320]) {
    test('Razorpay billing displays seat totals and confirms cancellation at ' + width, async ({ page }) => {
        await page.setViewportSize({ width, height: 830 });
        await page.route('**/auth/session', route => route.fulfill({ json: { enabled: true, user: { name: 'Pilot' } } }));
        await page.route('**/github/ui/session', route => route.fulfill({ json: { enabled: true, browserOnly: true } }));
        const state = { enabled: true, own: true, tier: 'Free', used: 123, connected: 2, repositories: 3, requests: 2000,
            prices: [{ currency:'USD', tier:'Pro', period:'monthly', code:'USD_Pro_monthly', amount:900 },
                { currency:'USD', tier:'Team', period:'monthly', code:'USD_Team_monthly', amount:1500 }] };
        const actions = [];
        await page.route('**/billing/account', route => {
            if (route.request().method() === 'POST') {
                const input = route.request().postDataJSON();
                actions.push(input);
                if (input.action === 'checkout') {
                    Object.assign(state, { tier:'Team', members:[], seats:3, requests:150000, repositories:100,
                        subscription: { id:'sub_demo', status:'active', code:input.code, seats:3 } });
                } else if (input.action === 'cancel') { state.subscription.cancelling = true; }
            }
            return route.fulfill({ json: state });
        });
        await page.goto(base + '/?view=dashboard&page=settings&section=billing');
        const controls = page.locator('#billing-controls');
        await controls.getByRole('combobox', { name:'Subscription' }).click();
        await page.getByRole('option', { name:'Team · monthly' }).click();
        await controls.getByRole('spinbutton').fill('2');
        await controls.getByRole('button', { name:'Add one seat' }).click();
        await expect(controls).toContainText('45 per month');
        await controls.getByRole('button', { name:'Continue to Razorpay' }).click();
        const cancel = controls.getByRole('button', { name:'Cancel renewal' });
        await expect(cancel).toBeVisible();
        expect(actions).toEqual([{ action:'checkout', code:'USD_Team_monthly', seats:3 }]);
        expect(await controls.evaluate(el => el.scrollWidth <= el.clientWidth + 1)).toBe(true);
        await cancel.click();
        await page.keyboard.press('Escape');
        await expect(page.getByRole('alertdialog')).toBeHidden();
        expect(actions).toHaveLength(1);
        await cancel.click();
        await page.getByRole('alertdialog').getByRole('button', { name: 'Cancel renewal' }).click();
        await expect(controls).toContainText('Renewal cancelled');
        expect(actions[1]).toEqual({ action:'cancel', subscription:'sub_demo' });
    });
}
