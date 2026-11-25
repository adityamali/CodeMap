import { app, BrowserWindow, clipboard, dialog, ipcMain, Menu, nativeTheme, net, protocol, shell } from 'electron';
import { promises as fs } from 'node:fs';
import * as path from 'node:path';
import { pathToFileURL } from 'node:url';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { DesktopProject, connections, reportSchema } from './project';
import { requestSchema, Preferences, DesktopState } from './protocol';

const APP_URL = 'codemap://app/index.html';
const APP_VERSION = require('../../package.json').version as string;
const preferenceSchema = z.object({ theme: z.enum(['dark', 'light', 'system']).default('dark'), recent: z.array(z.string()).max(12).default([]),
    bounds: z.object({ width: z.number().min(900).max(4000), height: z.number().min(600).max(2500) }).optional() });
let preferences: Preferences = { theme: 'dark', recent: [] };
let window: BrowserWindow | undefined;
let project: DesktopProject | undefined;
let preferencesPath = '';
let preferenceWrite = Promise.resolve();

async function savePreferences() {
    const serialized = JSON.stringify(preferences);
    preferenceWrite = preferenceWrite.catch(() => {}).then(async () => {
        const temporary = preferencesPath + '.' + randomUUID();
        try { await fs.writeFile(temporary, serialized, { mode: 0o600 }); await fs.rename(temporary, preferencesPath); }
        finally { await fs.rm(temporary, { force: true }); }
    });
    return preferenceWrite;
}
async function state(): Promise<DesktopState> {
    return { project: project ? await project.view() : null, preferences, platform: process.platform, version: APP_VERSION };
}
async function openProject(root?: string) {
    if (!root) {
        const result = await dialog.showOpenDialog(window!, { title: 'Open a project', properties: ['openDirectory'] });
        if (result.canceled || !result.filePaths[0]) { return state(); }
        root = result.filePaths[0];
    }
    const canonical = await fs.realpath(root);
    if (!(await fs.stat(canonical)).isDirectory()) { throw new Error('Choose a project folder'); }
    const next = new DesktopProject(canonical);
    await next.view();
    project?.close(); project = next;
    next.startWatching(change => { if (project === next && !window?.isDestroyed()) { window?.webContents.send('codemap:change', change); } });
    preferences.recent = [canonical, ...preferences.recent.filter(item => item !== canonical)].slice(0, 12);
    await savePreferences();
    return state();
}
function connectionInfo() {
    if (!project) { throw new Error('Open a project first'); }
    const serverScript = app.isPackaged ? path.join(process.resourcesPath, 'mcp', 'context-cli.js') : path.join(__dirname, 'mcp-cli.js');
    return connections(process.execPath, serverScript, project.root, process.platform);
}
async function handle(input: unknown) {
    const request = requestSchema.parse(input);
    if (request.action === 'state') { return state(); }
    if (request.action === 'open') {
        if (request.recent && !preferences.recent.includes(request.recent)) { throw new Error('Choose an existing recent project or use the folder picker'); }
        return openProject(request.recent);
    }
    if (request.action === 'copy') { clipboard.writeText(request.text); return true; }
    if (request.action === 'help') { await shell.openExternal('https://github.com/adityamali/CodeMap'); return true; }
    if (request.action === 'report') {
        let file = path.join(__dirname, 'benchmark-results.json');
        if (request.import) {
            const result = await dialog.showOpenDialog(window!, { title: 'Import benchmark report', filters: [{ name: 'Benchmark JSON', extensions: ['json'] }], properties: ['openFile'] });
            if (result.canceled || !result.filePaths[0]) { return null; }
            file = result.filePaths[0];
        }
        if ((await fs.stat(file)).size > 2_000_000) { throw new Error('Report exceeds 2 MB'); }
        return reportSchema.parse(JSON.parse(await fs.readFile(file, 'utf8')));
    }
    if (request.action === 'settings') {
        if (request.ignores !== undefined) { if (!project) { throw new Error('Open a project first'); } await project.setIgnores(request.ignores); }
        preferences.theme = request.theme; nativeTheme.themeSource = request.theme;
        await savePreferences(); return state();
    }
    const active = project;
    if (!active) { throw new Error('Open a project first'); }
    if (request.action === 'refresh') { return state(); }
    if (request.action === 'resetSession') { return active.resetSession(); }
    if (request.action === 'connections') { return connectionInfo(); }
    if (request.action === 'context') {
        const sessionId = request.delta ? await active.session() : undefined;
        if (request.ack && sessionId) { await active.service.sessions.acknowledge(sessionId, request.ack); }
        const queries = request.query.split(/\r?\n/).map(value => value.trim()).filter(Boolean);
        active.lastContext = await active.service.context(queries.length > 1 ? '' : request.query, request.budget, sessionId, { evidence: request.evidence, queries: queries.length > 1 ? queries : undefined });
        return { text: active.lastContext, root: active.root };
    }
    if (request.action === 'source') {
        const snapshot = await active.service.index.refresh();
        const file = snapshot.files.find(file => file.path === request.path);
        if (!file) { throw new Error('File is not indexed'); }
        const end = Math.min(file.lines, request.start + 119);
        return { ...await active.service.index.readSourceDetails(request.path, request.start, end, snapshot), start: request.start, end };
    }
    if (request.action === 'memoryPut') {
        return active.service.memory.put(request.input, await active.session(), await active.service.index.refresh(), request.id, request.revision);
    }
    if (request.action === 'memoryDelete') { return active.service.memory.remove(request.id, request.revision, await active.session()); }
    if (request.action === 'memoryList') {
        const snapshot = await active.service.index.refresh();
        return (await active.service.memory.search(request.query, snapshot, true, request.offset)).map(record => ({ ...record, freshness: active.service.memory.freshness(record, snapshot) }));
    }
    if (request.action === 'testConnection') {
        const info = connectionInfo();
        const client = new Client({ name: 'CodeMap Desktop connection check', version: APP_VERSION });
        const env = { ...process.env, ...info.env };
        const transport = new StdioClientTransport({ command: info.executable, args: info.args, env: Object.fromEntries(Object.entries(env).filter((entry): entry is [string, string] => entry[1] !== undefined)), stderr: 'pipe' });
        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
            const check = async () => { await client.connect(transport); return (await client.listTools()).tools.map(tool => tool.name); };
            const tools = await Promise.race([check(), new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error('Connection check timed out')), 15000); })]);
            return { tools, message: 'Local MCP server responded. Register it in your agent with the setup command.' };
        } finally { if (timer) { clearTimeout(timer); } await client.close(); }
    }
    if (request.action === 'export') {
        const snapshot = await active.service.index.refresh();
        let content = active.lastContext;
        let extension = 'txt';
        if (request.kind === 'graph') { content = JSON.stringify(snapshot, null, 2); extension = 'json'; }
        if (request.kind === 'mermaid') {
            const ids = new Map(snapshot.files.map((file, index) => [file.path, `n${index}`]));
            content = 'flowchart LR\n' + snapshot.files.map(file => `  ${ids.get(file.path)}[${JSON.stringify(file.path)}]`).join('\n') + '\n' +
                snapshot.files.flatMap(file => file.dependencies.filter(dependency => ids.has(dependency)).map(dependency => `  ${ids.get(file.path)} --> ${ids.get(dependency)}`)).join('\n');
            extension = 'mmd';
        }
        if (!content) { throw new Error('Run a context query before exporting it'); }
        const target = await dialog.showSaveDialog(window!, { title: 'Export CodeMap', defaultPath: `codemap-${request.kind}.${extension}` });
        if (!target.canceled && target.filePath) { await fs.writeFile(target.filePath, content, { mode: 0o600 }); return target.filePath; }
        return null;
    }
}

async function createWindow() {
    window = new BrowserWindow({ width: preferences.bounds?.width ?? 1440, height: preferences.bounds?.height ?? 920, minWidth: 960, minHeight: 640,
        title: 'CodeMap', backgroundColor: '#101014', show: false, titleBarStyle: process.platform === 'darwin' ? 'hiddenInset' : 'default',
        webPreferences: { preload: path.join(__dirname, 'preload.js'), contextIsolation: true, nodeIntegration: false, sandbox: true, webSecurity: true, spellcheck: false } });
    window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
    window.webContents.on('will-navigate', event => event.preventDefault());
    window.webContents.session.setPermissionRequestHandler((_contents, _permission, callback) => callback(false));
    window.webContents.session.setPermissionCheckHandler(() => false);
    window.on('close', () => { if (window) { const { width, height } = window.getBounds(); preferences.bounds = { width, height }; void savePreferences(); } });
    window.on('closed', () => { window = undefined; });
    await window.loadURL(APP_URL);
    window.show();
}

async function desktop() {
    if (process.env.CODEMAP_USER_DATA) { app.setPath('userData', path.resolve(process.env.CODEMAP_USER_DATA)); }
    app.setName('CodeMap');
    if (!app.requestSingleInstanceLock()) { app.quit(); return; }
    app.on('second-instance', () => { window?.show(); window?.focus(); });
    protocol.registerSchemesAsPrivileged([{ scheme: 'codemap', privileges: { standard: true, secure: true, supportFetchAPI: true } }]);
    await app.whenReady();
    app.setAboutPanelOptions({ applicationName: 'CodeMap', applicationVersion: APP_VERSION });
    preferencesPath = path.join(app.getPath('userData'), 'preferences.json');
    await fs.mkdir(path.dirname(preferencesPath), { recursive: true });
    try { preferences = preferenceSchema.parse(JSON.parse(await fs.readFile(preferencesPath, 'utf8'))); } catch { /* Start safely with defaults for absent/invalid app preferences. */ }
    nativeTheme.themeSource = preferences.theme;
    const assets = new Set(['index.html', 'renderer.js', 'style.css', 'icon.svg']);
    protocol.handle('codemap', request => {
        const url = new URL(request.url), file = url.pathname.slice(1);
        if (url.hostname !== 'app' || !assets.has(file)) { return new Response('Not found', { status: 404 }); }
        return net.fetch(pathToFileURL(path.join(__dirname, file)).href);
    });
    ipcMain.handle('codemap:request', async (event, input) => {
        if (!window || event.sender !== window.webContents || event.senderFrame !== window.webContents.mainFrame || event.senderFrame.url !== APP_URL) { throw new Error('Untrusted request origin'); }
        try { return await handle(input); } catch (error) { throw new Error(error instanceof Error ? error.message : 'CodeMap request failed'); }
    });
    const menu: Electron.MenuItemConstructorOptions[] = [
        ...(process.platform === 'darwin' ? [{ label: 'CodeMap', submenu: [{ role: 'about' }, { type: 'separator' }, { role: 'hide' }, { role: 'quit' }] } as Electron.MenuItemConstructorOptions] : []),
        { label: 'File', submenu: [{ label: 'Open Project…', accelerator: 'CmdOrCtrl+O', click: () => { void openProject().then(() => window?.webContents.send('codemap:change', { kind: 'files', root: project?.root ?? '' })).catch(error => dialog.showErrorBox('Cannot open project', String(error))); } }, { role: 'close' }] },
        { role: 'editMenu' }, { label: 'View', submenu: [{ role: 'resetZoom' }, { role: 'zoomIn' }, { role: 'zoomOut' }, { role: 'togglefullscreen' }] },
        { role: 'windowMenu' }
    ];
    Menu.setApplicationMenu(Menu.buildFromTemplate(menu));
    const projectArg = process.argv.find(arg => arg.startsWith('--project='));
    if (projectArg) { try { await openProject(projectArg.slice(10)); } catch (error) { dialog.showErrorBox('Cannot open project', String(error)); } }
    await createWindow();
    app.on('activate', () => { if (!window) { void createWindow(); } });
    app.on('window-all-closed', () => { if (process.platform !== 'darwin') { app.quit(); } });
    let quitting = false;
    app.on('before-quit', event => {
        project?.close();
        if (quitting) { return; }
        event.preventDefault(); quitting = true;
        if (window && !window.isDestroyed()) { const { width, height } = window.getBounds(); preferences.bounds = { width: Math.min(width, 4000), height: Math.min(height, 2500) }; }
        void savePreferences().catch(() => console.error('Could not persist desktop preferences')).finally(() => app.quit());
    });
}

void desktop().catch(error => { dialog.showErrorBox('CodeMap could not start', String(error)); app.exit(1); });
