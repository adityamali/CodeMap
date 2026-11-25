const { test, expect, _electron: electron } = require('@playwright/test');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');

let application, page, root, userData;
test.beforeAll(async () => {
  root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'codemap-desktop-project-')));
  userData = await fs.mkdtemp(path.join(os.tmpdir(), 'codemap-desktop-user-'));
  await fs.mkdir(path.join(root, 'src'));
  await fs.writeFile(path.join(root, 'src/auth.ts'), 'export function authenticate(token: string) {\n if (!token) throw new Error("Missing token");\n return token.length > 2;\n}\n');
  await fs.writeFile(path.join(root, 'src/main.ts'), "import { authenticate } from './auth';\nexport const allowed = authenticate('test');\n");
  await fs.writeFile(path.join(root, 'src/markup.ts'), 'export const markup = "<img src=x onerror=window.injected=true>";\n');
  await fs.writeFile(path.join(root, 'README.md'), '# Test project\nLocal source evidence.');
  const env = { ...process.env, CODEMAP_USER_DATA: userData }; delete env.ELECTRON_RUN_AS_NODE;
  application = await electron.launch({ executablePath: require('electron'), args: [...(process.platform === 'linux' && process.env.CI ? ['--no-sandbox'] : []), path.resolve('desktop-dist/main.js'), `--project=${root}`], env });
  page = await application.firstWindow();
  await expect(page.locator('#project-name')).toHaveText(path.basename(root));
});
test.afterAll(async () => { await application?.close(); await fs.rm(root, { recursive: true, force: true }); await fs.rm(userData, { recursive: true, force: true }); });

test('opens a real local graph and inspects source without a VS Code runtime', async () => {
  await expect(page.locator('#graph-stage canvas').first()).toBeVisible();
  await page.locator('.file-row').filter({ hasText: 'auth.ts' }).click();
  await expect(page.locator('#source-code')).toContainText('return token.length > 2');
  await expect(page.locator('.inspector')).toContainText('authenticate');
  await page.screenshot({ path: 'test-results/desktop/project-graph.png' });
});
test('batches context with source evidence and suppresses acknowledged duplicates', async () => {
  await page.getByRole('button', { name: 'Context', exact: true }).click();
  await page.getByRole('textbox', { name: 'Context query' }).fill('authenticate token\nallowed');
  await page.getByRole('button', { name: 'Find context', exact: true }).click();
  await expect(page.locator('#context-results')).toContainText('Missing token');
  await expect(page.locator('#context-results')).toContainText('Current source evidence');
  await page.getByRole('button', { name: 'Find context', exact: true }).click();
  await expect(page.locator('#context-results')).toContainText('No new context');
  await page.getByRole('button', { name: 'Reset session', exact: true }).click();
  await page.getByRole('button', { name: 'Find context', exact: true }).click();
  await expect(page.locator('#context-results')).toContainText('Missing token');
});
test('creates, edits, and tombstones source-linked shared memory', async () => {
  await page.getByRole('button', { name: 'Shared memory', exact: true }).click();
  await page.getByRole('button', { name: 'New memory', exact: true }).click();
  await page.getByLabel('TITLE', { exact: true }).fill('Token validation');
  await page.getByLabel('FINDING / DECISION', { exact: true }).fill('Empty tokens are rejected.');
  await page.getByRole('button', { name: 'Save memory', exact: true }).click();
  await expect(page.locator('#memory-list')).toContainText('Token validation');
  await page.getByRole('row').filter({ hasText: 'Token validation' }).click();
  await page.getByLabel('FINDING / DECISION', { exact: true }).fill('Empty tokens throw Missing token.');
  await page.getByRole('button', { name: 'Save memory', exact: true }).click();
  await page.getByRole('row').filter({ hasText: 'Token validation' }).click();
  await expect(page.getByLabel('FINDING / DECISION', { exact: true })).toHaveValue('Empty tokens throw Missing token.');
  await page.getByRole('button', { name: 'Delete', exact: true }).click();
  await page.getByRole('button', { name: 'Delete memory', exact: true }).click();
  await expect(page.locator('#memory-list')).toContainText('No memories yet');
});
test('connects to the desktop executable itself as a compact MCP server', async () => {
  await page.getByRole('button', { name: 'Agents', exact: true }).click();
  await expect(page.locator('.setup-code')).toContainText('--compact');
  await page.getByRole('button', { name: 'Test local server', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Server ready', exact: true })).toBeVisible({ timeout: 20000 });
  await page.getByRole('button', { name: 'JSON config', exact: true }).click();
  await expect(page.locator('.setup-code')).toContainText('mcpServers');
});
test('shows real benchmark counters, applies appearance and project exclusions', async () => {
  await page.getByRole('button', { name: 'Benchmarks', exact: true }).click();
  await expect(page.locator('.benchmark-metrics')).toContainText('NORMAL EXPLORATION');
  await expect(page.locator('.data-table')).toContainText('privacy');
  await page.getByRole('button', { name: 'Settings', exact: true }).click();
  await page.getByLabel('Appearance', { exact: true }).selectOption('light');
  await page.getByLabel('Project exclusion patterns').fill('src/markup.ts\n');
  await page.getByRole('button', { name: 'Save settings', exact: true }).click();
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'light');
  await expect(page.locator('#file-list')).not.toContainText('markup.ts');
  expect(await fs.readFile(path.join(root, '.codemapignore'), 'utf8')).toBe('src/markup.ts\n');
});
test('isolates the renderer and rejects arbitrary actions and unindexed source paths', async () => {
  expect(await page.evaluate(() => typeof require)).toBe('undefined');
  const invalid = await page.evaluate(async () => {
    try { await window.codemap.request({ action: 'source', path: '../outside.ts', start: 1 }); return 'unsafe'; } catch (error) { return error.message; }
  });
  expect(invalid).toContain('not indexed');
  const arbitrary = await page.evaluate(async () => { try { await window.codemap.request({ action: 'execute', command: 'whoami' }); return 'unsafe'; } catch { return 'rejected'; } });
  expect(arbitrary).toBe('rejected');
  expect(await page.evaluate(() => window.injected)).toBeUndefined();
  await application.evaluate(({ BrowserWindow }) => { const windows = BrowserWindow.getAllWindows(); if (windows.length !== 1) throw new Error('Unexpected browser window'); });
});
