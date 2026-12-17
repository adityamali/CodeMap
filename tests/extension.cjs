const { spawn } = require('node:child_process');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');

async function main() {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'codemap-vscode-'));
    try {
        const folders = [{ path: 'one' }, { path: 'two' }];
        for (const item of folders) {
            const root = path.join(dir, item.path);
            await fs.mkdir(root);
            await fs.writeFile(path.join(root, 'a.ts'), "import { B } from './b'; export const a = new B();");
            await fs.writeFile(path.join(root, 'b.ts'), 'export class B {}');
            await fs.writeFile(path.join(root, 'a.test.ts'), 'export class Excluded {}');
            await fs.writeFile(path.join(root, 'skip.ts'), 'export class Excluded {}');
        }
        const workspace = path.join(dir, 'test.code-workspace');
        await fs.writeFile(workspace, JSON.stringify({ folders, settings: {
            'codemap.includeTests': false, 'codemap.excludePatterns': ['skip.ts']
        } }));
        const command = process.env.VSCODE_EXECUTABLE || (process.platform === 'darwin' ?
            '/Applications/Visual Studio Code.app/Contents/MacOS/Code' : 'code');
        const args = ['--disable-extensions', '--disable-workspace-trust', '--disable-updates', '--disable-telemetry',
            '--skip-welcome', '--skip-release-notes', '--user-data-dir=' + path.join(dir, 'profile'),
            '--extensions-dir=' + path.join(dir, 'extensions'), '--extensionDevelopmentPath=' + path.resolve(__dirname, '..'),
            '--extensionTestsPath=' + path.resolve(__dirname, '../out/test/extension.test.js'), workspace];
        await new Promise((resolve, reject) => {
            const child = spawn(command, args, { stdio: 'inherit', timeout: 90000 });
            child.on('error', reject);
            child.on('exit', code => code === 0 ? resolve() : reject(new Error('Extension tests exited ' + code)));
        });
    } finally { await fs.rm(dir, { force: true, recursive: true, maxRetries: 3 }); }
}
main().catch(error => { console.error(error); process.exitCode = 1; });
