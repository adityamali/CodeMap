import * as vscode from 'vscode';
import * as path from 'node:path';
import { ContextIndex } from './ContextIndex';
import { ContextService } from './ContextService';
import { connectionGuide } from './connections';

export function registerContextCommands(context: vscode.ExtensionContext): void {
    const run = (name: string, action: (index: ContextIndex) => Promise<void>) =>
        vscode.commands.registerCommand(name, async () => {
            try {
                if (!vscode.workspace.isTrusted) { throw new Error('Trust the workspace before indexing project context'); }
                const folders = vscode.workspace.workspaceFolders;
                if (!folders?.length) { throw new Error('Open a local project folder first'); }
                const folder = folders.length === 1 ? folders[0] : await vscode.window.showWorkspaceFolderPick();
                if (!folder) { return; }
                if (folder.uri.scheme !== 'file') { throw new Error('CodeMap context requires a filesystem workspace'); }
                await action(new ContextIndex(folder.uri.fsPath));
            } catch (error) { vscode.window.showErrorMessage(`CodeMap: ${error instanceof Error ? error.message : error}`); }
        });
    context.subscriptions.push(
        run('codemap.indexContext', async index => {
            const snapshot = await vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title: 'Indexing project context' }, () => index.refresh());
            vscode.window.showInformationMessage(`CodeMap: ${snapshot.files.length} files indexed, ${snapshot.reused} unchanged parses reused, ${snapshot.skipped} skipped. Context stays in .codemap/index.json.`);
        }),
        run('codemap.queryContext', async index => {
            const query = await vscode.window.showInputBox({ prompt: 'Find project context (symbol, path, or task)', placeHolder: 'ProjectAnalyzer dependencies' });
            if (query === undefined) { return; }
            const text = await vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title: 'Finding project context' }, () => new ContextService(index).context(query));
            await vscode.window.showTextDocument(await vscode.workspace.openTextDocument({ content: text, language: 'plaintext' }));
        }),
        run('codemap.connectAgent', async index => {
            const guide = connectionGuide(index.root, path.join(context.extensionPath, 'dist', 'context-cli.js'));
            await vscode.window.showTextDocument(await vscode.workspace.openTextDocument({ content: guide, language: 'markdown' }));
        })
    );
}
