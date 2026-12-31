import * as vscode from 'vscode';
import { randomUUID } from 'node:crypto';
import * as path from 'node:path';
import { OpenAIService } from '../services/OpenAIService';
import { ProjectAnalyzer } from '../services/ProjectAnalyzer';
import { VisualizationGenerator } from '../services/VisualizationGenerator';

export class ArchitectureViewProvider implements vscode.WebviewViewProvider {
    public static readonly viewType = 'codemap.sidebar';

    private _view?: vscode.WebviewView;
    private readonly _imageExports = new Map<string, { resolve: (png: string) => void; reject: (error: Error) => void }>();

    constructor(
        private readonly _extensionUri: vscode.Uri,
        private readonly _openaiService: OpenAIService,
        private readonly _projectAnalyzer: ProjectAnalyzer,
        private readonly _visualizationGenerator: VisualizationGenerator
    ) {}

    public resolveWebviewView(
        webviewView: vscode.WebviewView,
        context: vscode.WebviewViewResolveContext,
        _token: vscode.CancellationToken,
    ) {
        this._view = webviewView;

        webviewView.webview.options = {
            enableScripts: true,
            localResourceRoots: [
                this._extensionUri,
                vscode.Uri.joinPath(this._extensionUri, 'dist'),
                vscode.Uri.joinPath(this._extensionUri, 'dist', 'vendor')
            ]
        };

        webviewView.webview.html = this._getHtmlForWebview(webviewView.webview);

        // Handle messages from webview
        webviewView.webview.onDidReceiveMessage(
            message => {
                void this._handleWebviewMessage(message).catch(error => vscode.window.showErrorMessage(`CodeMap action failed: ${error}`));
            }
        );
    }

    public showVisualization(type: string, data: any) {
        if (this._view) {
            this._view.webview.postMessage({
                command: 'showVisualization',
                type: type,
                data: data
            });
        }
    }

    public showAISuggestions(suggestions: any[]) {
        if (this._view) {
            this._view.webview.postMessage({
                command: 'showAISuggestions',
                suggestions: suggestions
            });
        }
    }

    public refresh() {
        if (this._view) {
            this._view.webview.html = this._getHtmlForWebview(this._view.webview);
        }
    }

    private async _handleWebviewMessage(message: any) {
        switch (message.command) {
            case 'checkAuthStatus':
                this._view?.webview.postMessage({ command: 'updateAuthStatus', authenticated: this._openaiService.isAuthenticated() });
                break;
            case 'indexContext':
            case 'queryContext':
            case 'importChatHistory':
            case 'showAgentMemory':
            case 'connectAgent':
                await vscode.commands.executeCommand(`codemap.${message.command}`);
                break;
            case 'generateVisualization':
                await this._generateVisualization(message.type);
                break;
            case 'authenticateOpenAI':
                await vscode.commands.executeCommand('codemap.authenticate');
                this._view?.webview.postMessage({ command: 'updateAuthStatus', authenticated: this._openaiService.isAuthenticated() });
                break;
            case 'analyzeWithAI':
                await vscode.commands.executeCommand('codemap.analyzeWithAI');
                break;
            case 'exportVisualization':
                await this._exportVisualization(message.type, message.data, message.svg);
                break;
            case 'exportImage': {
                const pending = this._imageExports.get(message.id);
                if (!pending) { break; }
                if (typeof message.png === 'string' && message.png.length <= 32 * 1024 * 1024) { pending.resolve(message.png); }
                else { pending.reject(new Error(typeof message.error === 'string' ? message.error : 'Invalid PNG export')); }
                break;
            }
        }
    }

    private async _generateVisualization(type: string) {
        try {
            let analysis: any;
            let visualization: any;

            switch (type) {
                case 'architecture':
                    analysis = await this._projectAnalyzer.analyzeProjectStructure();
                    visualization = await this._visualizationGenerator.generateArchitectureDiagram(analysis);
                    break;
                case 'dataflow':
                    analysis = await this._projectAnalyzer.analyzeDataFlow();
                    visualization = await this._visualizationGenerator.generateDataFlowDiagram(analysis);
                    break;
                case 'class':
                    analysis = await this._projectAnalyzer.analyzeClassStructure();
                    visualization = await this._visualizationGenerator.generateClassDiagram(analysis);
                    break;
                case 'heatmap':
                    analysis = await this._projectAnalyzer.analyzeComplexity();
                    visualization = await this._visualizationGenerator.generateHeatmap(analysis);
                    break;
            }

            this.showVisualization(type, visualization);
        } catch (error) {
            vscode.window.showErrorMessage(`Failed to generate ${type}: ${error}`);
        }
    }

    private async _exportVisualization(type: string, data: any, svg?: string) {
        const uri = await vscode.window.showSaveDialog({
            defaultUri: vscode.Uri.file(`${type}-diagram.svg`),
            filters: {
                'SVG Files': ['svg'],
                'PNG Files': ['png'],
                'JSON Files': ['json']
            }
        });

        if (uri) {
            const extension = path.extname(uri.path).toLowerCase();
            let bytes: Uint8Array;
            if (extension === '.json') {
                bytes = Buffer.from(JSON.stringify(data, null, 2), 'utf8');
            } else {
                if (typeof svg !== 'string' || !svg.startsWith('<svg') || Buffer.byteLength(svg) > 16 * 1024 * 1024) {
                    throw new Error('The visualization could not be captured for image export');
                }
                if (extension === '.svg') { bytes = Buffer.from(svg, 'utf8'); }
                else if (extension === '.png') { bytes = await this._renderPng(svg); }
                else { throw new Error('Choose an SVG, PNG, or JSON filename'); }
            }
            await vscode.workspace.fs.writeFile(uri, bytes);
            vscode.window.showInformationMessage(`Visualization exported to ${uri.fsPath}`);
        }
    }

    private async _renderPng(svg: string): Promise<Uint8Array> {
        const id = randomUUID();
        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
            const png = await new Promise<string>((resolve, reject) => {
                this._imageExports.set(id, { resolve, reject });
                timer = setTimeout(() => reject(new Error('PNG export timed out. Try exporting again.')), 30000);
                if (!this._view) { reject(new Error('Open the CodeMap sidebar to export PNG')); return; }
                void this._view.webview.postMessage({ command: 'renderExportPng', id, svg }).then(delivered => {
                    if (!delivered) { reject(new Error('The visualization is no longer available')); }
                }, reject);
            });
            if (!png.startsWith('data:image/png;base64,')) { throw new Error('Invalid PNG export'); }
            const bytes = Buffer.from(png.slice('data:image/png;base64,'.length), 'base64');
            if (!bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) { throw new Error('Invalid PNG export'); }
            return bytes;
        } finally {
            if (timer) { clearTimeout(timer); }
            this._imageExports.delete(id);
        }
    }

    private _getHtmlForWebview(webview: vscode.Webview) {
    // Get URIs for resources
    const scriptUri = webview.asWebviewUri(vscode.Uri.joinPath(this._extensionUri, 'dist', 'webview.bundle.js'));
    const styleUri = webview.asWebviewUri(vscode.Uri.joinPath(this._extensionUri, 'dist', 'webview.css'));
    // Load D3 copied into dist/vendor by webpack
    const d3LocalUri = webview.asWebviewUri(vscode.Uri.joinPath(this._extensionUri, 'dist', 'vendor', 'd3.min.js'));

        const nonce = this._getNonce();

        return `<!DOCTYPE html>
<html lang="en">
<head>
    <meta charset="UTF-8">
    <meta name="viewport" content="width=device-width, initial-scale=1.0">
    <meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data: blob:; style-src ${webview.cspSource} 'nonce-${nonce}'; script-src 'nonce-${nonce}' ${webview.cspSource};">
    <link href="${styleUri}" rel="stylesheet">
    <title>CodeMap</title>
</head>
<body>
    <div class="container">
        <!-- Header with glassmorphism design -->
        <div class="glass-header">
            <div class="header-content">
                <div class="logo">
                    <svg width="24" height="24" viewBox="0 0 24 24" fill="currentColor">
                        <path d="M12 2l3.09 6.26L22 9.27l-5 4.87 1.18 6.88L12 17.77l-6.18 3.25L7 14.14 2 9.27l6.91-1.01L12 2z"/>
                    </svg>
                    <h2>CodeMap</h2>
                </div>
                <div class="auth-status" id="authStatus">
                    <div class="auth-indicator offline" id="authIndicator"></div>
                    <span id="authText">Not authenticated</span>
                </div>
            </div>
        </div>

        <!-- Main content area -->
        <div class="content-area">
            <!-- Control Panel -->
            <div class="glass-panel control-panel">
                <h3>Generate Visualizations</h3>

                <div class="button-group">
                    <button class="glass-button" id="btnArchitecture">
                        <svg width="16" height="16" viewBox="0 0 24 24" fill="currentColor">
                            <path d="M10 20v-6h4v6h5v-8h3L12 3 2 12h3v8z"/>
                        </svg>
                        Architecture
                    </button>

                    <button class="glass-button" id="btnDataflow">
                        <svg width="16" height="16" viewBox="0 0 24 24" fill="currentColor">
                            <path d="M1 9l2 2c4.97-4.97 13.03-4.97 18 0l2-2C16.93 2.93 7.08 2.93 1 9zm8 8l3 3 3-3c-1.65-1.66-4.34-1.66-6 0zm-4-4l2 2c2.76-2.76 7.24-2.76 10 0l2-2C15.14 9.14 8.87 9.14 5 13z"/>
                        </svg>
                        Data Flow
                    </button>

                    <button class="glass-button" id="btnClass">
                        <svg width="16" height="16" viewBox="0 0 24 24" fill="currentColor">
                            <path d="M12 2C8.13 2 5 5.13 5 9c0 5.25 7 13 7 13s7-7.75 7-13c0-3.87-3.13-7-7-7zm0 9.5c-1.38 0-2.5-1.12-2.5-2.5s1.12-2.5 2.5-2.5 2.5 1.12 2.5 2.5-1.12 2.5-2.5 2.5z"/>
                        </svg>
                        Class Diagram
                    </button>

                    <button class="glass-button" id="btnHeatmap">
                        <svg width="16" height="16" viewBox="0 0 24 24" fill="currentColor">
                            <path d="M12 2l3.09 6.26L22 9.27l-5 4.87 1.18 6.88L12 17.77l-6.18 3.25L7 14.14 2 9.27l6.91-1.01L12 2z"/>
                        </svg>
                        Heatmap
                    </button>
                </div>

                <div class="ai-section">
                    <h4>Agent Context</h4>
                    <p>Local project context for your coding agents. No API key needed.</p>
                    <button class="glass-button" id="btnIndexContext">Index Project</button>
                    <button class="glass-button" id="btnQueryContext">Find Context</button>
                    <button class="glass-button" id="btnImportChatHistory">Import Codex and Claude Code Chats</button>
                    <button class="glass-button" id="btnShowAgentMemory">Browse Agent Memory</button>
                    <button class="glass-button" id="btnConnectAgent">Connect an Agent</button>
                </div>

                <!-- AI Section -->
                <div class="ai-section">
                    <h4>AI Analysis</h4>
                    <button class="glass-button ai-button" id="authButton">
                        🔑 Configure API Key
                    </button>
                    <button class="glass-button ai-button" id="analyzeButton" disabled>
                        🤖 Analyze Architecture
                    </button>
                </div>
            </div>

            <!-- Visualization Area -->
            <div class="glass-panel visualization-panel">
                <div class="viz-header">
                    <h3 id="vizTitle">Select a visualization type</h3>
                    <div class="viz-controls">
                        <button class="control-btn" id="btnZoomIn" title="Zoom In" aria-label="Zoom In">🔍+</button>
                        <button class="control-btn" id="btnZoomOut" title="Zoom Out" aria-label="Zoom Out">🔍−</button>
                        <button class="control-btn" id="btnResetZoom" title="Reset Zoom" aria-label="Reset Zoom">⌂</button>
                        <button class="control-btn" id="btnExport" title="Export Visualization" aria-label="Export Visualization">💾</button>
                    </div>
                </div>

                <div class="visualization-container" id="vizContainer">
                    <div class="empty-state">
                        <div class="empty-icon">📊</div>
                        <p>Generate a visualization to get started</p>
                    </div>
                </div>

                <!-- Loading overlay -->
                <div class="loading-overlay" id="loadingOverlay">
                    <div class="loading-spinner"></div>
                    <p>Generating visualization...</p>
                </div>
            </div>

            <!-- AI Suggestions Panel -->
            <div class="glass-panel suggestions-panel" id="suggestionsPanel" style="display: none;">
                <h3>🤖 AI Suggestions</h3>
                <div class="suggestions-list" id="suggestionsList">
                    <!-- AI suggestions will be populated here -->
                </div>
            </div>
        </div>
    </div>

    <!-- Load D3 from dist/vendor dependency -->
    <script nonce="${nonce}" src="${d3LocalUri}" onload="console.log('D3 loaded successfully (vendor)')" onerror="console.error('Failed to load D3 from vendor path')"></script>
    <script nonce="${nonce}" src="${scriptUri}" onload="console.log('Webview script loaded successfully')" onerror="console.error('Failed to load Webview script')"></script>
</body>
</html>`;
    }

    private _getNonce() {
        let text = '';
        const possible = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
        for (let i = 0; i < 32; i++) {
            text += possible.charAt(Math.floor(Math.random() * possible.length));
        }
        return text;
    }
}
